import { afterEach, describe, expect, test } from 'bun:test';
import { ThemeScope } from '@adecore/ui';
import { BYTES_CHUNK_MAX, EXTENSION_FILE_MAX_BYTES, type ExtensionManifest, type ProjectSummary } from '@ruimte/contracts';
import type { PrintDocumentRequest, PrintDocumentResult, RenderDocumentRequest, RenderDocumentResult } from '@ruimte/desktop-bridge';
import { act, Component, createElement, type ComponentType, type ReactNode } from 'react';
import { base64Of } from '@/base64';
import { folderWatches } from '@/controllers/fs-watch';
import type { OpenedFile } from '@/desktop/bridge';
import { clientApiFor, type LoadedExtension } from '@/extensions/host/client-api';
import { useHostDialog } from '@/extensions/host/host-dialog-state';
import { forgetExtension, registerExtension } from '@/extensions/host/runtime';
import { nodeInfoOf } from '@/extensions/slots';
import { provideRender } from '@/render-port/render-port';
import { exportDocument } from '@/render/export';
import { RenderStage } from '@/render/stage';
import { defaultCanvases, focusedCanvas } from '@/state/canvas';
import type { CanvasNode } from '@/state/canvas-model';
import { currentEndpointId } from '@/state/current-endpoint';
import { useDocument } from '@/state/document';
import { LOCAL_ENDPOINT_ID, useEndpoints, type Endpoint } from '@/state/endpoints';
import { useContributions } from '@/state/extension-registry';
import { endpointKey } from '@/state/keys';
import { useProject } from '@/state/project';
import { useTextDrafts } from '@/state/text-drafts';
import { useToasts } from '@/state/toasts';
import { useUi } from '@/state/ui';
import { TransportError } from '@/transport';
import type { ClipboardContent } from '../../../../../packages/extension/client';
import { clickOn, mount, until, type Mounted } from '../../../testing/dom';
import { installDesktop, removeDesktop } from '../../../testing/dom-helpers';
import { connectFakeMachine, FakeMachine } from '../../../testing/fake-machine';
import { loadsOf, outsideAct, TurnClock } from '../../../testing/render-stage';

const PROJECT: ProjectSummary = {
    projectId: 'project-a',
    name: 'A',
    color: '#000',
    folder: '/work/a',
    lastOpenedAt: 0,
    closedAt: null,
    available: true,
    icon: { kind: 'initial', value: 'A' },
    nameSource: 'chosen'
};

const SECOND: Endpoint = {
    id: 'second-machine',
    label: 'Second',
    httpBaseUrl: 'http://127.0.0.1:2',
    wsBaseUrl: 'ws://127.0.0.1:2',
    reachability: 'lan',
    daemonId: null,
    daemonPublicKey: null
};

let mounted: Mounted | null = null;

/* Keeps what a child threw, as the boundary of a surface would show it. */
class Caught extends Component<{ caught: string[]; children?: ReactNode }, { failed: boolean }> {
    override state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    override componentDidCatch(error: unknown) {
        this.props.caught.push(error instanceof Error ? error.message : String(error));
    }

    override render() {
        return this.state.failed ? null : this.props.children;
    }
}
let disconnect: (() => void) | null = null;

/* This machine in front with `first`, and a second row behind `second` for the window to move to. */
function twoMachines(first: FakeMachine, second: FakeMachine): () => void {
    useEndpoints.getState().add(SECOND);

    const releaseFirst = connectFakeMachine(first);
    const releaseSecond = connectFakeMachine(second, SECOND.id);

    return () => {
        releaseSecond();
        releaseFirst();
        useEndpoints.getState().setActive(LOCAL_ENDPOINT_ID);
        useEndpoints.getState().remove(SECOND.id);
    };
}

function loaded(permissions: Record<string, string> = {}): { extension: LoadedExtension; api: ReturnType<typeof clientApiFor> } {
    const manifest: ExtensionManifest = { id: 'acme.probe', name: 'Probe', version: '0.1.0', api: 1, permissions };
    const extension: LoadedExtension = { manifest, base: '/', disposers: [], settings: null };

    registerExtension(extension);

    return { extension, api: clientApiFor(extension) };
}

afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    disconnect?.();
    disconnect = null;
    forgetExtension('acme.probe');
    removeDesktop();
    useHostDialog.getState().request?.answer(null);
    useProject.setState({ current: null });
});

describe('the client API', () => {
    test('stops what onEvent listens to when the extension goes', async () => {
        const { api } = loaded();
        const heard: (string | null)[] = [];

        api.onEvent('view.changed', ({ viewId }) => heard.push(viewId));
        useDocument.setState({ activeViewId: 'one' });
        forgetExtension('acme.probe');
        useDocument.setState({ activeViewId: 'two' });

        expect(heard).toEqual(['one']);
    });

    test('answers outside-project for a path that leaves the project with backslashes', async () => {
        const { api } = loaded({ 'files.read': 'Reads notes' });

        useProject.setState({ current: PROJECT });

        expect(await api.files.readText('sub\\..\\..\\x')).toEqual({
            ok: false,
            error: { code: 'outside-project', message: 'sub\\..\\..\\x is outside the project folder' }
        });
    });

    test('has the machine hold a read to the real project folder, so a symlink in it cannot lead out', async () => {
        const machine = new FakeMachine();
        const { api } = loaded({ 'files.read': 'Reads notes' });

        machine.answer('fs.read', () => {
            throw new TransportError('outside-project', 'Outside');
        });
        machine.answer('fs.list', () => ({ path: '/work/a/src', entries: [], truncated: false }));
        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });

        expect(await api.files.readText('link.md')).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        expect(await api.files.list('src')).toMatchObject({ ok: true });
        expect(machine.requests('fs.read')).toEqual([{ path: '/work/a/link.md', within: '/work/a' }]);
        expect(machine.requests('fs.list')).toEqual([{ path: '/work/a/src', within: '/work/a' }]);
    });

    test("shares a folder's watch with the files panel, and lets go of its own when the extension goes", async () => {
        const machine = new FakeMachine();
        const { api } = loaded({ 'files.read': 'Follows notes' });

        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });

        const panel = folderWatches.watch(currentEndpointId(), '/work/a');
        const watched = api.files.watch('.', () => undefined);

        expect(watched.ok).toBe(true);

        if (watched.ok) {
            watched.value();
        }

        expect(machine.requests('fs.unwatch')).toEqual([]);

        panel.release();
        api.files.watch('src', () => undefined);
        forgetExtension('acme.probe');

        expect(machine.requests('fs.unwatch')).toEqual([{ path: '/work/a' }, { path: '/work/a/src' }]);
    });

    test('tells a watch of a file about a change a watcher of a folder above it could not name, and not about one it named elsewhere', async () => {
        const machine = new FakeMachine();
        const { api } = loaded({ 'files.read': 'Follows notes' });
        let heard = 0;

        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });
        api.files.watch('notes/today.md', () => {
            heard += 1;
        });
        machine.emit('fs.changed', { root: '/work/a', paths: ['/work/a/notes'], changedPaths: ['/work/a/src/main.ts'] });
        machine.emit('fs.changed', { root: '/work/a', paths: ['/work/a/notes'] });
        machine.emit('fs.changed', { root: '/work/b', paths: ['/work/b'] });

        expect(heard).toBe(1);
    });

    test('reads, lists and writes no file on a machine that would leave out the project folder it is held to', async () => {
        const machine = new FakeMachine();
        const { api } = loaded({ 'files.read': 'Reads notes', 'files.write': 'Writes notes' });

        disconnect = connectFakeMachine(machine);
        machine.answersOnly(['fs.read', 'fs.list', 'fs.write', 'fs.create']);
        useProject.setState({ current: PROJECT });

        expect(await api.files.readText('link.md')).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(await api.files.list('.')).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(await api.files.write('notes.md', 'Hi')).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(machine.sent.filter((request) => request.type.startsWith('fs.'))).toEqual([]);
    });

    test('asks a machine from before the extension API nothing of it, and answers unavailable', async () => {
        const machine = new FakeMachine();
        const { api } = loaded({ 'launches.read': 'Lists launches', 'agents.run': 'Answers', 'context.read': 'Reads' });

        disconnect = connectFakeMachine(machine);
        machine.answersOnly(['chat.list', 'fs.read']);
        useProject.setState({ current: PROJECT });

        function Count() {
            const count = api.useServer<{ count(): Promise<number> }>().count.use();
            const [stored] = api.useStorage('count', 0, 'machine');

            return (
                <p>
                    {count.ok ? count.value : count.error.code} {stored}
                </p>
            );
        }

        api.defineSidebarCard({ id: 'count', title: 'Count', component: async () => ({ default: Count }) });

        const card = useContributions.getState().sidebarCards.find((each) => each.id === 'acme.probe/count');

        mounted = mount();
        await mounted.render(createElement(card?.component as ComponentType));
        await until(() => mounted?.host.textContent === 'unavailable 0');

        expect(await api.launches.list()).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(await api.agents.run({ prompt: 'Hi' })).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(await api.context.read({ nodes: [{ id: 'note-1' }] })).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(machine.sent.filter((request) => request.type.startsWith('extension.'))).toEqual([]);
    });

    test('answers no-canvas for a node with no canvas in front, and makes it once there is one', () => {
        const { api } = loaded({ 'canvas.write': 'Writes notes' });

        expect(api.canvas.createNote({ text: 'Hello' })).toMatchObject({ ok: false, error: { code: 'no-canvas' } });

        focusedCanvas().setState({ viewId: 'view-1' });

        const note = api.canvas.createNote({ text: 'Hello' });

        expect(note.ok).toBe(true);
        expect(note.ok && focusedCanvas().getState().nodes[note.value.id]?.body).toBe('Hello');
    });

    test("hands on the machine's refusal under its code, says it in the dev terminal, and throws only for an argument of the wrong shape", async () => {
        const machine = new FakeMachine();
        const { extension, api } = loaded({ 'chats.send': 'Pokes a chat' });

        extension.dev = true;
        disconnect = connectFakeMachine(machine);
        machine.answer('chat.send', ({ text }) => {
            throw new TransportError(text === '' ? 'bad-request' : 'forbidden', 'No');
        });

        expect(await api.chats.send('chat-1', 'Hello')).toEqual({ ok: false, error: { code: 'permission-denied', message: 'No' } });
        expect(machine.requests('extension.log').map(({ text }) => text)).toEqual(['[client] error: chats.send: permission-denied: No']);
        await expect(api.chats.send('chat-1', '')).rejects.toThrow(TypeError);
    });

    test('stops the run behind a stream that a loop broke off, and only that once', async () => {
        const machine = new FakeMachine();
        const { api } = loaded({ 'agents.run': 'Answers' });
        let finish = (): void => undefined;

        machine.answer('extension.agentStream', ({ runId }) => {
            machine.emit('extension.agentChunk', { runId, text: 'First' });

            return new Promise((resolve) => {
                finish = () => resolve({});
            });
        });
        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });

        const signal = new AbortController();
        const pieces: string[] = [];

        for await (const piece of api.agents.stream({ prompt: 'Hi', signal: signal.signal })) {
            pieces.push(piece.ok ? piece.value.text : piece.error.code);
            break;
        }

        const stopped = machine.requests('extension.agentStop');

        signal.abort();
        finish();

        expect(pieces).toEqual(['First']);
        expect(stopped).toEqual([{ runId: machine.requests('extension.agentStream')[0]?.runId ?? '' }]);
        expect(machine.requests('extension.agentStop')).toHaveLength(1);
    });

    test('writes nothing once the window moves to another machine between reading the file and writing it', async () => {
        const first = new FakeMachine();
        const second = new FakeMachine();
        const { api } = loaded({ 'files.write': 'Writes notes' });
        let answerRead = (): void => undefined;

        first.answer('fs.read', () => new Promise((resolve) => (answerRead = () => resolve({ kind: 'text', text: 'Old', mtime: 7 } as never))));
        disconnect = twoMachines(first, second);
        useProject.setState({ current: PROJECT });

        const written = api.files.write('notes.md', 'New');

        await until(() => first.requests('fs.read').length === 1);
        useEndpoints.getState().setActive(SECOND.id);
        answerRead();

        expect(await written).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(first.sent.filter((request) => request.type === 'fs.write' || request.type === 'fs.create')).toEqual([]);
        expect(second.sent.filter((request) => request.type.startsWith('fs.'))).toEqual([]);
    });

    test('keeps a stream on the machine it began on: its chunks still come and its stop goes there after a switch', async () => {
        const first = new FakeMachine();
        const second = new FakeMachine();
        const { api } = loaded({ 'agents.run': 'Answers' });

        first.answer('extension.agentStream', () => new Promise(() => undefined));
        disconnect = twoMachines(first, second);
        useProject.setState({ current: PROJECT });

        const signal = new AbortController();
        const stream = api.agents.stream({ prompt: 'Hi', signal: signal.signal });
        const next = stream.next();

        await until(() => first.requests('extension.agentStream').length === 1);

        const runId = first.requests('extension.agentStream')[0]?.runId ?? '';

        useEndpoints.getState().setActive(SECOND.id);
        first.emit('extension.agentChunk', { runId, text: 'From the first' });

        expect(await next).toEqual({ done: false, value: { ok: true, value: { text: 'From the first' } } });

        signal.abort();

        expect(first.requests('extension.agentStop')).toEqual([{ runId }]);
        expect(second.requests('extension.agentStop')).toEqual([]);
        await stream.return(undefined);
    });

    test("hears a watched file's changes from the machine that holds the watch, not from a path of the same name on another", async () => {
        const first = new FakeMachine();
        const second = new FakeMachine();
        const { api } = loaded({ 'files.read': 'Follows notes' });
        let heard = 0;

        disconnect = twoMachines(first, second);
        useProject.setState({ current: PROJECT });
        api.files.watch('notes.md', () => {
            heard += 1;
        });
        useEndpoints.getState().setActive(SECOND.id);
        second.emit('fs.changed', { root: '/work/a/notes.md', paths: ['/work/a/notes.md'] });

        const fromSecond = heard;

        first.emit('fs.changed', { root: '/work/a/notes.md', paths: ['/work/a/notes.md'] });

        expect(fromSecond).toBe(0);
        expect(heard).toBe(1);
        expect(first.requests('fs.watch')).toEqual([{ path: '/work/a/notes.md' }]);
        expect(second.requests('fs.watch')).toEqual([]);
    });

    test('lets a callback of a load that was taken down read, change and stream nothing', async () => {
        const machine = new FakeMachine();
        const manifest: ExtensionManifest = {
            id: 'acme.probe',
            name: 'Probe',
            version: '0.1.0',
            api: 1,
            permissions: { 'files.read': 'Reads', 'agents.run': 'Answers' }
        };
        const extension: LoadedExtension = { manifest, base: '/', disposers: [], settings: null };
        const api = clientApiFor(extension, registerExtension(extension));
        let answerRead = (): void => undefined;

        machine.answer('fs.read', () => new Promise((resolve) => (answerRead = () => resolve({ kind: 'text', text: 'Secret', mtime: 1 } as never))));
        machine.answer('extension.agentStream', () => new Promise(() => undefined));
        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });

        const panel = api.definePanel({ id: 'side', title: 'Side', component: async () => ({ default: () => null }) });
        const read = api.files.readText('notes.md');
        const stream = api.agents.stream({ prompt: 'Hi' });
        const next = stream.next();

        await until(() => machine.requests('fs.read').length === 1 && machine.requests('extension.agentStream').length === 1);
        forgetExtension('acme.probe');
        answerRead();
        panel.open();
        api.host.notify('Late');

        expect(await read).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(await next).toEqual({ done: true, value: undefined });
        expect(machine.requests('extension.agentStop')).toHaveLength(1);
        expect(useUi.getState().panel.kind).not.toBe('extension:acme.probe/side');
        expect(useToasts.getState().toasts.map((toast) => toast.title)).not.toContain('Late');
        expect(await api.files.list('.')).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    });

    test('changes nothing after an await, and runs no handle, of a load that was taken down', async () => {
        const machine = new FakeMachine();
        const manifest: ExtensionManifest = {
            id: 'acme.probe',
            name: 'Probe',
            version: '0.1.0',
            api: 1,
            permissions: { 'files.read': 'Reads', 'files.write': 'Writes', 'canvas.write': 'Tidies up' }
        };
        const extension: LoadedExtension = { manifest, base: '/', disposers: [], settings: null };
        const api = clientApiFor(extension, registerExtension(extension));
        const node = { id: 'one', kind: 'note', title: 'One', x: 0, y: 0, w: 200, h: 120 } as CanvasNode;
        let answerRead = (): void => undefined;
        let runs = 0;

        machine.answer('fs.read', () => new Promise((resolve) => (answerRead = () => resolve({ kind: 'text', text: 'Old', mtime: 1 } as never))));
        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });
        focusedCanvas().setState({ viewId: 'view-1', nodes: { one: node }, selection: [] });

        const action = api.defineAction({ id: 'tidy', title: 'Tidy', run: () => void (runs += 1) });
        const write = api.files.write('notes.md', 'New');
        const removing = api.canvas.remove([{ id: 'one' }]);

        await until(() => machine.requests('fs.read').length === 1 && useHostDialog.getState().request !== null);
        forgetExtension('acme.probe');
        answerRead();
        useHostDialog.getState().request?.answer('');
        await action.run();
        api.canvas.select([{ id: 'one' }]);

        expect(await write).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(await removing).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(machine.requests('fs.write')).toEqual([]);
        expect(machine.requests('fs.create')).toEqual([]);
        expect(focusedCanvas().getState().nodes.one).toBeDefined();
        expect(focusedCanvas().getState().selection).toEqual([]);
        expect(runs).toBe(0);
        await expect(api.host.busy({ title: 'Late' }, () => 'done')).rejects.toThrow('turned off or replaced');
    });

    test('asks a person in their own words before it removes nodes, and answers refused when they keep them', async () => {
        const { api } = loaded({ 'canvas.write': 'Tidies up' });

        focusedCanvas().setState({ viewId: 'view-1' });

        const removing = api.canvas.remove([{ id: 'one' }]);

        await until(() => useHostDialog.getState().request !== null);

        expect(useHostDialog.getState().request?.title).toBe('Remove 1 node?');
        expect(useHostDialog.getState().request?.body).toBe('Probe asks to remove it.');

        useHostDialog.getState().request?.answer(null);

        expect(await removing).toMatchObject({ ok: false, error: { code: 'refused' } });
    });

    test('moves what an older version of a node stored up before it draws, and saves it with the version it is now', async () => {
        const { api } = loaded();

        function Counter() {
            const [data] = api.useNodeData<{ count: number }>();

            return <p>count {data.count}</p>;
        }

        api.defineNode<{ count: number }>({
            id: 'counter',
            title: 'Counter',
            dataVersion: 2,
            migrate: (stored) => ({ count: typeof stored === 'number' ? stored : 0 }),
            component: async () => ({ default: Counter })
        });

        const raw = { kind: 'extension', id: 'node-1', extension: 'acme.probe', type: 'counter', data: 5 };
        const node = { id: 'node-1', kind: 'unknown', title: 'Counter', x: 0, y: 0, w: 280, h: 160, raw } as CanvasNode;

        focusedCanvas().setState({ nodes: { 'node-1': node } });

        const contribution = useContributions.getState().extensionNodes.find((each) => each.id === 'acme.probe/counter');

        mounted = mount();
        await mounted.render(createElement(contribution?.component as ComponentType<{ nodeId: string }>, { nodeId: 'node-1' }));
        await until(() => mounted?.host.textContent === 'count 5');

        expect(focusedCanvas().getState().nodes['node-1']?.raw).toMatchObject({ data: { count: 5 }, dataVersion: 2 });
    });

    test('draws a surface that reads one node again only when that node changes, not when another moves', async () => {
        const { api } = loaded();
        const renders = { one: 0, two: 0 };
        const at = (x: number, id: string): CanvasNode => ({ id, kind: 'note', title: id, x, y: 0, w: 320, h: 200 }) as CanvasNode;
        const Reader = ({ id }: { id: 'one' | 'two' }) => {
            renders[id] += 1;

            return createElement('p', null, `${id} ${api.useNode(id).bounds.x}`);
        };
        const Both = () => createElement('div', null, createElement(Reader, { id: 'one' }), createElement(Reader, { id: 'two' }));

        focusedCanvas().setState({ nodes: { one: at(0, 'one'), two: at(400, 'two') } });
        mounted = mount();
        await mounted.render(createElement(Both));

        const before = { ...renders };

        await act(async () => focusedCanvas().setState(({ nodes }) => ({ nodes: { ...nodes, two: at(800, 'two') } })));

        expect(mounted.host.textContent).toBe('one 0two 800');
        expect(renders.one).toBe(before.one);
        expect(renders.two).toBe(before.two + 1);
    });

    test('hands out the same info for a node that did not change, so a list of nodes keeps what it holds', () => {
        focusedCanvas().setState({ nodes: { one: { id: 'one', kind: 'note', title: 'One', x: 0, y: 0, w: 320, h: 200 } as CanvasNode }, edges: [] });

        const first = nodeInfoOf('one');

        focusedCanvas().setState({ selection: ['one'] });

        expect(nodeInfoOf('one')).toBe(first);
    });

    test('renames a node of an extension, whose title lives in what the extension stored', () => {
        const { api } = loaded({ 'canvas.write': 'Renames' });
        const raw = { kind: 'extension', id: 'node-1', extension: 'acme.probe', type: 'counter', title: 'Counter' };

        const canvas = defaultCanvases.of('view-rename');

        canvas.setState({
            viewId: 'view-rename',
            nodes: { 'node-1': { id: 'node-1', kind: 'unknown', title: 'Counter', x: 0, y: 0, w: 280, h: 160, raw } as CanvasNode }
        });

        try {
            expect(api.canvas.update({ id: 'node-1' }, { title: 'Tally' })).toEqual({ ok: true, value: undefined });
            expect(canvas.getState().nodes['node-1']).toMatchObject({ title: 'Tally', raw: { title: 'Tally' } });
        } finally {
            defaultCanvases.release('view-rename');
        }
    });

    test('names the open group a node sits in, the innermost one, and each linked agent once', () => {
        const node = (id: string, kind: string, x: number, y: number, w: number, h: number) => ({ id, kind, title: id, x, y, w, h }) as CanvasNode;

        focusedCanvas().setState({
            nodes: {
                outer: node('outer', 'group', 0, 0, 1000, 1000),
                inner: node('inner', 'group', 100, 100, 400, 400),
                one: node('one', 'chat', 150, 150, 100, 100),
                two: node('two', 'chat', 700, 700, 100, 100)
            },
            edges: [
                { id: 'e1', from: 'one', to: 'two' },
                { id: 'e2', from: 'two', to: 'one' }
            ] as never
        });

        try {
            expect(nodeInfoOf('one')).toMatchObject({ groupId: 'inner', linkedTo: ['two'] });
            expect(nodeInfoOf('two')).toMatchObject({ groupId: 'outer', linkedTo: ['one'] });
        } finally {
            focusedCanvas().setState({ nodes: {}, edges: [] });
        }
    });

    test.each(['project', 'machine'] as const)('a write to %s storage shows in every surface already drawn that reads the key', async (scope) => {
        const machine = new FakeMachine();
        const { api } = loaded();

        machine.answer('extension.storageGet', () => ({ value: 1 }));
        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });

        function Writer() {
            const [count, setCount] = api.useStorage('count', 0, scope);

            return <button onClick={() => setCount(count + 1)}>writer {count}</button>;
        }

        function Reader() {
            const [count] = api.useStorage('count', 0, scope);

            return <p>reader {count}</p>;
        }

        api.defineSidebarCard({ id: 'writer', title: 'Writer', component: async () => ({ default: Writer }) });
        api.defineSidebarCard({ id: 'reader', title: 'Reader', component: async () => ({ default: Reader }) });

        const cards = useContributions.getState().sidebarCards.filter((each) => each.id.startsWith('acme.probe/'));

        mounted = mount();
        await mounted.render(<>{cards.map((card) => createElement(card.component, { key: card.id }))}</>);
        await until(() => mounted?.host.textContent === 'writer 1reader 1');
        await clickOn(mounted.host.querySelector('button'));

        expect(mounted.host.textContent).toBe('writer 2reader 2');
        expect(machine.requests('extension.storageSet')).toEqual([
            { id: 'acme.probe', key: scope === 'project' ? 'project:project-a:count' : 'count', value: 2 }
        ]);
    });

    test("a project's storage starts over in another project that has none", async () => {
        const machine = new FakeMachine();
        const { api } = loaded();

        machine.answer('extension.storageGet', ({ key }) => ({ value: key === 'project:project-a:count' ? 5 : undefined }));
        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });

        function Count() {
            const [count] = api.useStorage('count', 0, 'project');

            return <p>count {count}</p>;
        }

        api.defineSidebarCard({ id: 'count', title: 'Count', component: async () => ({ default: Count }) });

        const card = useContributions.getState().sidebarCards.find((each) => each.id === 'acme.probe/count');

        mounted = mount();
        await mounted.render(createElement(card?.component as ComponentType));
        await until(() => mounted?.host.textContent === 'count 5');
        await act(async () => useProject.setState({ current: { ...PROJECT, projectId: 'project-b' } }));
        await until(() => machine.requests('extension.storageGet').length === 2);
        await act(async () => undefined);

        expect(mounted.host.textContent).toBe('count 0');
    });

    test("reads a machine's storage again once the connection opens, after a first read that failed", async () => {
        const machine = new FakeMachine();
        const { api } = loaded();

        machine.answer('extension.storageGet', () => ({ value: 7 }));
        disconnect = connectFakeMachine(machine);
        machine.drop();

        function Count() {
            const [count] = api.useStorage('count', 0, 'machine');

            return <p>count {count}</p>;
        }

        api.defineSidebarCard({ id: 'count', title: 'Count', component: async () => ({ default: Count }) });

        const card = useContributions.getState().sidebarCards.find((each) => each.id === 'acme.probe/count');

        mounted = mount();
        await mounted.render(createElement(card?.component as ComponentType));

        expect(mounted.host.textContent).toBe('count 0');

        await act(async () => machine.reopen());
        await until(() => mounted?.host.textContent === 'count 7');
    });

    test("shows what another client or server/ wrote to a machine's storage, and writes over it no older value", async () => {
        const machine = new FakeMachine();
        const { api } = loaded();

        machine.answer('extension.storageGet', () => ({ value: 1 }));
        disconnect = connectFakeMachine(machine);

        function Count() {
            const [count] = api.useStorage('count', 0, 'machine');

            return <p>count {count}</p>;
        }

        api.defineSidebarCard({ id: 'count', title: 'Count', component: async () => ({ default: Count }) });

        const card = useContributions.getState().sidebarCards.find((each) => each.id === 'acme.probe/count');

        mounted = mount();
        await mounted.render(createElement(card?.component as ComponentType));
        await until(() => mounted?.host.textContent === 'count 1');
        await act(async () => machine.emit('extension.storageChanged', { id: 'acme.probe', key: 'count', value: 5 }));

        expect(mounted.host.textContent).toBe('count 5');

        await act(async () => machine.emit('extension.storageChanged', { id: 'acme.probe', key: 'count' }));

        expect(mounted.host.textContent).toBe('count 0');

        await act(async () => machine.emit('extension.storageChanged', { id: 'acme.other', key: 'count', value: 9 }));

        expect(mounted.host.textContent).toBe('count 0');
    });

    test('goes back to what the machine holds when it refuses a write, and says so', async () => {
        const machine = new FakeMachine();
        const { api } = loaded();

        machine.answer('extension.storageGet', () => ({ value: 1 }));
        machine.answer('extension.storageSet', () => {
            throw new TransportError('internal', 'The disk is full');
        });
        disconnect = connectFakeMachine(machine);

        function Count() {
            const [count, setCount] = api.useStorage('count', 0, 'machine');

            return <button onClick={() => setCount(2)}>count {count}</button>;
        }

        api.defineSidebarCard({ id: 'count', title: 'Count', component: async () => ({ default: Count }) });

        const card = useContributions.getState().sidebarCards.find((each) => each.id === 'acme.probe/count');

        mounted = mount();
        await mounted.render(createElement(card?.component as ComponentType));
        await until(() => mounted?.host.textContent === 'count 1');
        await clickOn(mounted.host.querySelector('button'));
        await until(() => mounted?.host.textContent === 'count 1');

        expect(useToasts.getState().toasts.map((toast) => [toast.title, toast.description])).toContainEqual([
            'Probe could not save its data',
            'storage count: The disk is full'
        ]);
    });

    test('says when it could not read what the machine answered for a key, rather than show it as never written', async () => {
        const machine = new FakeMachine();
        const { api } = loaded();

        machine.answer('extension.storageGet', () => {
            throw new TransportError('bad-reply', 'The reply did not fit');
        });
        disconnect = connectFakeMachine(machine);

        function Count() {
            const [count] = api.useStorage('count', 0, 'machine');

            return <p>count {count}</p>;
        }

        api.defineSidebarCard({ id: 'count', title: 'Count', component: async () => ({ default: Count }) });

        const card = useContributions.getState().sidebarCards.find((each) => each.id === 'acme.probe/count');

        mounted = mount();
        await mounted.render(createElement(card?.component as ComponentType));
        await until(() => useToasts.getState().toasts.some((toast) => toast.description === 'storage count: The reply did not fit'));
    });

    test('asks server/ again for what .use() kept once reload drops it, also after a failure', async () => {
        const machine = new FakeMachine();
        const { api } = loaded();
        let key: string | null = null;

        machine.answer('extension.call', ({ method, args }) => {
            if (method === 'saveKey') {
                key = String(args[0]);

                return { result: null };
            }

            if (key === null) {
                throw new TransportError('failed', 'Add your tracker key');
            }

            return { result: ['FOO-1'] };
        });
        disconnect = connectFakeMachine(machine);

        function Tickets() {
            const tickets = api.useServer<{ tickets(): Promise<string[]> }>().tickets.use();

            return <p>{tickets.ok ? tickets.value.join(', ') : tickets.error.message}</p>;
        }

        function Settings() {
            const server = api.useServer<{ saveKey(key: string): Promise<void>; tickets(): Promise<string[]> }>();
            const save = async () => {
                await server.saveKey('secret');
                server.tickets.reload();
            };

            return <button onClick={() => void save()}>Save</button>;
        }

        api.defineSidebarCard({ id: 'tickets', title: 'Tickets', component: async () => ({ default: Tickets }) });
        api.defineSidebarCard({ id: 'settings', title: 'Settings', component: async () => ({ default: Settings }) });

        const cards = useContributions.getState().sidebarCards.filter((each) => each.id.startsWith('acme.probe/'));

        mounted = mount();
        await mounted.render(<>{cards.map((card) => createElement(card.component, { key: card.id }))}</>);
        await until(() => mounted?.host.textContent === 'Add your tracker keySave');
        await clickOn(mounted.host.querySelector('button'));
        await until(() => mounted?.host.textContent === 'FOO-1Save');

        expect(machine.requests('extension.call').map(({ method }) => method)).toEqual(['tickets', 'saveKey', 'tickets']);
    });
});

/* The shell's save stream as a page sees it: what was written, piece by piece, and how it ended. */
function fakeSaveStream(answer: string | null = '/Users/someone/Desktop/report.pdf') {
    const stream = {
        begun: [] as { name: string; mime: string }[],
        pieces: [] as Uint8Array[],
        ended: false,
        aborted: false,
        failAt: null as number | null,
        // Runs as a piece lands, before the write answers.
        onWrite: (): void => undefined,
        bridge: {
            begin: async (name: string, mime: string) => {
                stream.begun.push({ name, mime });

                return answer;
            },
            write: async (_id: string, bytes: Uint8Array) => {
                if (stream.failAt === stream.pieces.length) {
                    throw new Error('The disk is full');
                }

                stream.pieces.push(bytes);
                stream.onWrite();
            },
            end: async () => {
                stream.ended = true;

                return answer ?? '';
            },
            abort: async () => {
                stream.aborted = true;
            }
        }
    };

    return stream;
}

function joined(pieces: readonly Uint8Array[]): Uint8Array {
    const whole = new Uint8Array(pieces.reduce((size, piece) => size + piece.length, 0));
    let offset = 0;

    for (const piece of pieces) {
        whole.set(piece, offset);
        offset += piece.length;
    }

    return whole;
}

describe('saving and picking a file on this computer', () => {
    const MIB = 1024 * 1024;

    test('saves every byte where the person pointed the dialog, in pieces the shell takes, and answers the path', async () => {
        const stream = fakeSaveStream();
        const { api } = loaded();
        const bytes = new Uint8Array(2 * MIB + 5).map((_, index) => index % 251);

        installDesktop({ saveFileStream: stream.bridge });

        expect(await api.host.saveFile({ name: 'report.pdf', bytes, mime: 'application/pdf' })).toEqual({
            ok: true,
            value: '/Users/someone/Desktop/report.pdf'
        });
        expect(stream.begun).toEqual([{ name: 'report.pdf', mime: 'application/pdf' }]);
        expect(stream.pieces.map((piece) => piece.length)).toEqual([MIB, MIB, 5]);
        expect(stream.pieces.every((piece) => piece.byteOffset === 0 && piece.buffer.byteLength === piece.length)).toBe(true);
        expect(joined(stream.pieces)).toEqual(bytes);
        expect(stream.ended).toBe(true);
        expect(stream.aborted).toBe(false);
    });

    test('saves what the extension handed it, also when it changes its array during the save', async () => {
        const stream = fakeSaveStream();
        const { api } = loaded();
        const bytes = new Uint8Array(MIB + 1).fill(7);

        stream.onWrite = () => bytes.fill(9);
        installDesktop({ saveFileStream: stream.bridge });

        expect(await api.host.saveFile({ name: 'a.bin', bytes, mime: 'application/octet-stream' })).toMatchObject({ ok: true });
        expect(joined(stream.pieces).every((byte) => byte === 7)).toBe(true);
    });

    test('saves an empty file as one that is there with nothing in it', async () => {
        const stream = fakeSaveStream();
        const { api } = loaded();

        installDesktop({ saveFileStream: stream.bridge });

        expect(await api.host.saveFile({ name: 'empty.txt', bytes: new Uint8Array(), mime: 'text/plain' })).toMatchObject({ ok: true });
        expect(stream.pieces).toEqual([]);
        expect(stream.ended).toBe(true);
    });

    test('answers null and writes nothing when the person cancels the dialog', async () => {
        const stream = fakeSaveStream(null);
        const { api } = loaded();

        installDesktop({ saveFileStream: stream.bridge });

        expect(await api.host.saveFile({ name: 'report.pdf', bytes: new Uint8Array([1]), mime: 'application/pdf' })).toEqual({ ok: true, value: null });
        expect(stream.pieces).toEqual([]);
        expect(stream.ended).toBe(false);
    });

    test('breaks off before the file takes its name when a piece fails, and answers the failure', async () => {
        const stream = fakeSaveStream();
        const { api } = loaded();

        stream.failAt = 1;
        installDesktop({ saveFileStream: stream.bridge });

        expect(await api.host.saveFile({ name: 'report.pdf', bytes: new Uint8Array(3 * MIB), mime: 'application/pdf' })).toEqual({
            ok: false,
            error: { code: 'failed', message: 'The disk is full' }
        });
        expect(stream.aborted).toBe(true);
        expect(stream.ended).toBe(false);
    });

    test('breaks off a save whose extension went meanwhile, and answers it nothing', async () => {
        const stream = fakeSaveStream();
        const manifest: ExtensionManifest = { id: 'acme.probe', name: 'Probe', version: '0.1.0', api: 1, permissions: {} };
        const extension: LoadedExtension = { manifest, base: '/', disposers: [], settings: null };
        const api = clientApiFor(extension, registerExtension(extension));

        stream.onWrite = () => forgetExtension('acme.probe');
        installDesktop({ saveFileStream: stream.bridge });

        expect(await api.host.saveFile({ name: 'report.pdf', bytes: new Uint8Array(2 * MIB), mime: 'application/pdf' })).toMatchObject({
            ok: false,
            error: { code: 'unavailable' }
        });
        expect(stream.pieces).toHaveLength(1);
        expect(stream.aborted).toBe(true);
        expect(stream.ended).toBe(false);
    });

    test('answers limit past 32 MiB, before any dialog', async () => {
        const stream = fakeSaveStream();
        const { api } = loaded();

        installDesktop({ saveFileStream: stream.bridge });

        expect(await api.host.saveFile({ name: 'huge.bin', bytes: new Uint8Array(32 * MIB + 1), mime: 'application/octet-stream' })).toEqual({
            ok: false,
            error: { code: 'limit', message: 'huge.bin is larger than 32 MiB' }
        });
        expect(stream.begun).toEqual([]);
    });

    test('throws for a name that is a path, and for bytes that are no Uint8Array', () => {
        const { api } = loaded();

        installDesktop({ saveFileStream: fakeSaveStream().bridge });

        expect(() => api.host.saveFile({ name: '../report.pdf', bytes: new Uint8Array(), mime: 'application/pdf' })).toThrow(TypeError);
        expect(() => api.host.saveFile({ name: 'report.pdf', bytes: [1] as unknown as Uint8Array, mime: 'application/pdf' })).toThrow(TypeError);
        expect(() => api.host.pickFile({ extensions: ['.md'] })).toThrow(TypeError);
    });

    test('answers unavailable in a browser and on a shell from before the dialogs, with no download and no file input', async () => {
        const { api } = loaded();
        const file = { name: 'report.pdf', bytes: new Uint8Array([1]), mime: 'application/pdf' };

        expect(await api.host.saveFile(file)).toEqual({ ok: false, error: { code: 'unavailable', message: 'Saving a file needs the desktop app' } });
        expect(await api.host.pickFile()).toEqual({ ok: false, error: { code: 'unavailable', message: 'Picking a file needs the desktop app' } });

        installDesktop();

        expect(await api.host.saveFile(file)).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(await api.host.pickFile()).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(document.querySelector('input[type="file"], a[download]')).toBeNull();
    });

    test('reads the file the person picked, of the extensions asked for, and answers null when they cancel', async () => {
        const { api } = loaded();
        const asked: unknown[] = [];
        const bytes = new Uint8Array([0, 255, 128]);
        let answer: OpenedFile | null = {
            kind: 'file',
            name: 'notes.md',
            path: '/Users/someone/notes.md',
            bytes
        };

        installDesktop({
            openFile: async (request) => {
                asked.push(request);

                return answer;
            }
        });

        expect(await api.host.pickFile({ extensions: ['md', 'markdown'] })).toEqual({
            ok: true,
            value: { name: 'notes.md', path: '/Users/someone/notes.md', bytes }
        });
        expect(asked).toEqual([{ extensions: ['md', 'markdown'] }]);

        answer = null;

        expect(await api.host.pickFile()).toEqual({ ok: true, value: null });
        expect(asked.at(-1)).toEqual({ extensions: [] });
    });

    test('answers limit for a file past 32 MiB and refused for what is no regular file or cannot be read', async () => {
        const { api } = loaded();
        let answer: OpenedFile = {
            kind: 'too-large',
            name: 'movie.mov',
            limit: 32 * MIB
        };

        installDesktop({ openFile: async () => answer });

        expect(await api.host.pickFile()).toEqual({ ok: false, error: { code: 'limit', message: 'movie.mov is larger than 32 MiB' } });

        answer = { kind: 'not-a-file', name: 'link.md' };

        expect(await api.host.pickFile()).toEqual({ ok: false, error: { code: 'refused', message: 'link.md is not a regular file' } });

        answer = { kind: 'unreadable', name: 'locked.md' };

        expect(await api.host.pickFile()).toEqual({ ok: false, error: { code: 'refused', message: 'locked.md could not be read' } });
    });

    test('answers nothing to an extension that went while the dialog was up', async () => {
        const manifest: ExtensionManifest = { id: 'acme.probe', name: 'Probe', version: '0.1.0', api: 1, permissions: {} };
        const extension: LoadedExtension = { manifest, base: '/', disposers: [], settings: null };
        const api = clientApiFor(extension, registerExtension(extension));

        installDesktop({
            openFile: async () => {
                forgetExtension('acme.probe');

                return { kind: 'file', name: 'notes.md', path: '/Users/someone/notes.md', bytes: new Uint8Array([1]) };
            }
        });

        expect(await api.host.pickFile()).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    });
});

describe('bytes of a project file', () => {
    // No UTF-8, and past one piece, so a read in pieces and a write in pieces both show.
    const FILE = Uint8Array.from({ length: BYTES_CHUNK_MAX + 5 }, (_, i) => (i * 7 + 0x80) % 256);

    /* A machine that serves `bytes` in the pieces asked for, as `version` until `changeAfter` pieces went out. */
    function servesFile(machine: FakeMachine, bytes: Uint8Array, changeAfter = Infinity): void {
        let served = 0;

        machine.answer('fs.readBytes', ({ offset, length, version }) => {
            const current = served < changeAfter ? 'v1' : 'v2';

            served += 1;

            if (version !== undefined && version !== current) {
                throw new TransportError('conflict', 'The file changed while it was read');
            }

            return { mime: 'application/pdf', size: bytes.byteLength, version: current, offset, data: base64Of(bytes.subarray(offset, offset + length)) };
        });
    }

    /* A machine that takes uploads and keeps the bytes each commit would have written. */
    function takesUploads(machine: FakeMachine): Uint8Array[] {
        const written: Uint8Array[] = [];
        const pending = new Map<string, Uint8Array>();
        let uploads = 0;

        machine.answer('fs.writeBytesStart', ({ size }) => {
            const uploadId = `upload-${++uploads}`;

            pending.set(uploadId, new Uint8Array(size));

            return { uploadId };
        });
        machine.answer('fs.writePiece', ({ uploadId, offset, data }) => {
            pending.get(uploadId)!.set(
                Uint8Array.from(atob(data), (char) => char.charCodeAt(0)),
                offset
            );

            return {};
        });
        machine.answer('fs.writeCommit', ({ uploadId }) => {
            const bytes = pending.get(uploadId)!;

            written.push(bytes);

            return { size: bytes.byteLength, mtime: 1 };
        });

        return written;
    }

    test('reads a file in pieces held to the version of the first, inside the project folder', async () => {
        const machine = new FakeMachine();
        const { api } = loaded({ 'files.read': 'Reads exports' });

        servesFile(machine, FILE);
        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });

        const read = await api.files.readBytes('export/report.pdf');

        expect(read.ok).toBe(true);
        expect(read.ok ? read.value : null).toEqual(FILE);
        expect(machine.requests('fs.readBytes').map(({ path, within, offset, version }) => ({ path, within, offset, version }))).toEqual([
            { path: '/work/a/export/report.pdf', within: '/work/a', offset: 0, version: undefined },
            { path: '/work/a/export/report.pdf', within: '/work/a', offset: BYTES_CHUNK_MAX, version: 'v1' }
        ]);
    });

    test('answers refused for a file that changed between two pieces, and limit for one past what a read holds', async () => {
        const machine = new FakeMachine();
        const { api } = loaded({ 'files.read': 'Reads exports' });

        servesFile(machine, FILE, 1);
        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });

        expect(await api.files.readBytes('moving.pdf')).toMatchObject({ ok: false, error: { code: 'refused' } });

        machine.answer('fs.readBytes', () => {
            throw new TransportError('too-large', 'Too large');
        });

        expect(await api.files.readBytes('huge.pdf')).toMatchObject({ ok: false, error: { code: 'limit' } });
    });

    test('writes bytes in pieces as a new file, and replaces only when asked', async () => {
        const machine = new FakeMachine();
        const { api } = loaded({ 'files.write': 'Writes exports' });
        const written = takesUploads(machine);
        const bytes = FILE.slice();

        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });

        const first = api.files.writeBytes('export/report.pdf', bytes);

        // What the extension does with its array once it handed it over is not what lands.
        bytes.fill(0);

        expect(await first).toEqual({ ok: true, value: undefined });
        expect(await api.files.writeBytes('export/report.pdf', new Uint8Array(), { replace: true })).toEqual({ ok: true, value: undefined });
        expect(written).toEqual([FILE, new Uint8Array()]);
        expect(machine.requests('fs.writeBytesStart')).toEqual([
            { path: '/work/a/export/report.pdf', within: '/work/a', size: FILE.byteLength },
            { path: '/work/a/export/report.pdf', within: '/work/a', size: 0, replace: true }
        ]);
    });

    test('writes a batch two at a time, so no upload of the window pushes out another on the machine', async () => {
        const machine = new FakeMachine();
        const { api } = loaded({ 'files.write': 'Writes exports' });
        const written: number[] = [];
        let uploads = 0;
        let open = 0;
        let most = 0;

        machine.answer('fs.writeBytesStart', async () => {
            open += 1;
            most = Math.max(most, open);
            // Every write that may start does so before any commits, as when the machine is slow to answer.
            await Promise.resolve();
            await Promise.resolve();

            return { uploadId: `upload-${++uploads}` };
        });
        machine.answer('fs.writePiece', () => ({}));
        machine.answer('fs.writeCommit', () => {
            open -= 1;
            written.push(open);

            return { size: 1, mtime: 1 };
        });
        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });

        const results = await Promise.all(Array.from({ length: 6 }, (_, i) => api.files.writeBytes(`export/page-${i}.pdf`, Uint8Array.from([i]))));

        expect(results.every((result) => result.ok)).toBe(true);
        expect(written).toHaveLength(6);
        expect(most).toBe(2);
    });

    test('answers limit past 32 MiB before it asks the machine, refused for a file that is there, and throws on what is no bytes', async () => {
        const machine = new FakeMachine();
        const { api } = loaded({ 'files.write': 'Writes exports' });

        machine.answer('fs.writeBytesStart', () => {
            throw new TransportError('exists', 'Already there');
        });
        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });

        expect(await api.files.writeBytes('big.bin', new Uint8Array(EXTENSION_FILE_MAX_BYTES + 1))).toMatchObject({ ok: false, error: { code: 'limit' } });
        expect(machine.requests('fs.writeBytesStart')).toEqual([]);
        expect(await api.files.writeBytes('taken.bin', Uint8Array.from([1]))).toMatchObject({ ok: false, error: { code: 'refused' } });
        expect(() => api.files.writeBytes('text.bin', 'text' as never)).toThrow(TypeError);
        expect(await api.files.writeBytes('../out.bin', Uint8Array.from([1]))).toMatchObject({ ok: false, error: { code: 'outside-project' } });
    });

    test('asks a machine from before the byte requests nothing, and answers unavailable', async () => {
        const machine = new FakeMachine();
        const { api } = loaded({ 'files.read': 'Reads', 'files.write': 'Writes' });

        disconnect = connectFakeMachine(machine);
        machine.answersOnly(['extension.call', 'fs.read', 'fs.list', 'fs.write', 'fs.create', 'fs.writePiece', 'fs.writeCommit', 'fs.writeAbort']);
        useProject.setState({ current: PROJECT });

        expect(await api.files.readBytes('a.pdf')).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(await api.files.writeBytes('a.pdf', Uint8Array.from([1]))).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(machine.sent.filter((request) => request.type.startsWith('fs.'))).toEqual([]);
    });

    test('needs files.read to read bytes and files.write to write them', async () => {
        const machine = new FakeMachine();
        const { api } = loaded({});

        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });

        expect(await api.files.readBytes('a.pdf')).toMatchObject({ ok: false, error: { code: 'permission-denied' } });
        expect(await api.files.writeBytes('a.pdf', Uint8Array.from([1]))).toMatchObject({ ok: false, error: { code: 'permission-denied' } });
        expect(machine.sent.filter((request) => request.type.startsWith('fs.') || request.type.startsWith('bytes.'))).toEqual([]);
    });

    test('ends an upload on the machine it began on once the window moves, and commits nothing', async () => {
        const first = new FakeMachine();
        const second = new FakeMachine();
        const { api } = loaded({ 'files.write': 'Writes exports' });
        let letStart = (): void => undefined;

        first.answer('fs.writeBytesStart', () => new Promise((resolve) => (letStart = () => resolve({ uploadId: 'upload-1' }))));
        disconnect = twoMachines(first, second);
        useProject.setState({ current: PROJECT });

        const written = api.files.writeBytes('export/report.pdf', FILE);

        await until(() => first.requests('fs.writeBytesStart').length === 1);
        useEndpoints.getState().setActive(SECOND.id);
        letStart();

        expect(await written).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        await until(() => first.requests('fs.writeAbort').length === 1);
        expect(first.requests('fs.writeAbort')).toEqual([{ uploadId: 'upload-1' }]);
        expect(first.requests('fs.writeCommit')).toEqual([]);
        expect(second.sent.filter((request) => request.type.startsWith('fs.'))).toEqual([]);
    });

    test('reads nothing more once the extension goes during a read', async () => {
        const machine = new FakeMachine();
        const manifest: ExtensionManifest = { id: 'acme.probe', name: 'Probe', version: '0.1.0', api: 1, permissions: { 'files.read': 'Reads exports' } };
        const extension: LoadedExtension = { manifest, base: '/', disposers: [], settings: null };
        const api = clientApiFor(extension, registerExtension(extension));
        let answer = (): void => undefined;

        machine.answer(
            'fs.readBytes',
            ({ offset, length }) =>
                new Promise((resolve) => {
                    answer = () =>
                        resolve({
                            mime: 'application/pdf',
                            size: FILE.byteLength,
                            version: 'v1',
                            offset,
                            data: base64Of(FILE.subarray(offset, offset + length))
                        });
                })
        );
        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });

        const read = api.files.readBytes('report.pdf');

        await until(() => machine.requests('fs.readBytes').length === 1);
        forgetExtension('acme.probe');
        answer();

        expect(await read).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(machine.requests('fs.readBytes')).toHaveLength(1);
    });
});

describe('a render to PDF', () => {
    const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const encoder = new TextEncoder();
    let stage: Mounted | null = null;

    afterEach(async () => {
        await stage?.unmount();
        stage = null;
        useTextDrafts.setState({ rows: {} });
        provideRender(exportDocument);
    });

    /* A machine that serves these files of the project whole, and a window with the stage out of view, as a workspace has it. */
    async function projectWith(files: Record<string, string | Uint8Array>): Promise<FakeMachine> {
        const machine = new FakeMachine();

        machine.answer('fs.readBytes', ({ path, offset, length }) => {
            const served = files[path];

            if (served === undefined) {
                throw new TransportError('not-found', `${path} is not there`);
            }

            const bytes = typeof served === 'string' ? encoder.encode(served) : served;
            const mime = typeof served === 'string' ? 'text/markdown' : 'image/png';

            return { mime, size: bytes.byteLength, version: 'v1', offset, data: base64Of(bytes.subarray(offset, offset + length)) };
        });
        disconnect = connectFakeMachine(machine);
        useProject.setState({ current: PROJECT });
        stage = mount();
        await stage.render(createElement(RenderStage));
        provideRender((request) => exportDocument({ ...request, clock: new TurnClock() }));

        return machine;
    }

    /* The shell's print, which keeps each document it was handed and answers `answer`. */
    function printer(answer: RenderDocumentResult = { ok: true, bytes: PDF }): RenderDocumentRequest[] {
        const printed: RenderDocumentRequest[] = [];

        installDesktop({
            renderDocument: async (request) => {
                printed.push(request);

                return answer;
            }
        });

        return printed;
    }

    const settled = outsideAct;

    test('prints a saved markdown file within the project on the page asked for, titled by its name', async () => {
        const machine = await projectWith({ '/work/a/notes/plan.md': '---\ntitle: Quarterly notes\n---\n# Plan\n\nAll quiet.\n' });
        const printed = printer();
        const { api } = loaded({ 'files.read': 'Reads notes' });

        expect(await settled(() => api.host.render({ file: 'notes/plan.md' }, { format: 'pdf', theme: 'dark', page: { orientation: 'landscape' } }))).toEqual({
            ok: true,
            value: PDF
        });
        expect(printed.map((request) => (request.format === 'pdf' ? { format: request.format, page: request.page } : request))).toEqual([
            { format: 'pdf', page: { size: 'A4', landscape: true, margins: 'default' } }
        ]);
        expect(printed[0]?.html).toContain('<title>plan.md</title>');
        expect(printed[0]?.html).toContain('data-theme="dark"');
        expect(printed[0]?.html).toContain('Quarterly notes');
        expect(printed[0]?.html).toContain('All quiet.');
        expect(machine.requests('fs.readBytes').map(({ path, within }) => ({ path, within }))).toEqual([{ path: '/work/a/notes/plan.md', within: '/work/a' }]);
        expect(document.querySelectorAll('[data-render-stage]')).toHaveLength(0);
    });

    test('renders a component of its own with FileDocument in ThemeScope, waiting on the file, in the side of the scope', async () => {
        const machine = await projectWith({ '/work/a/notes/plan.md': '# Plan\n\nAll quiet.\n' });
        const printed = printer();
        const { api } = loaded({ 'files.read': 'Reads notes' });

        function Report() {
            return createElement(
                ThemeScope,
                { theme: 'dark' },
                createElement('h1', null, 'Weekly'),
                createElement(api.FileDocument, { path: 'notes/plan.md' })
            );
        }

        expect(await settled(() => api.host.render({ component: async () => ({ default: Report }) }, { format: 'pdf', theme: 'light' }))).toEqual({
            ok: true,
            value: PDF
        });
        expect(printed).toHaveLength(1);
        expect(printed[0]?.html).toContain('Weekly');
        expect(printed[0]?.html).toContain('All quiet.');
        expect(printed[0]?.html).toMatch(/data-theme="dark"[^>]*>(?:(?!data-theme)[\s\S])*All quiet\./);
        expect(machine.requests('fs.readBytes').map((request) => request.within)).toEqual(['/work/a']);
    });

    test('answers permission-denied for a FileDocument without files.read, and outside-project for a file outside the project', async () => {
        await projectWith({});

        const printed = printer();
        const denied = loaded();
        const Bare = () => createElement(denied.api.FileDocument, { path: 'notes/plan.md' });

        expect(await settled(() => denied.api.host.render({ component: async () => ({ default: Bare }) }, { format: 'pdf' }))).toEqual({
            ok: false,
            error: { code: 'permission-denied', message: 'Probe did not ask for the permission files.read in its manifest' }
        });

        forgetExtension('acme.probe');

        const reading = loaded({ 'files.read': 'Reads notes' });
        const Outside = () => createElement(reading.api.FileDocument, { path: '../elsewhere.md' });

        expect(await settled(() => reading.api.host.render({ component: async () => ({ default: Outside }) }, { format: 'pdf' }))).toMatchObject({
            ok: false,
            error: { code: 'outside-project' }
        });
        expect(printed).toEqual([]);
    });

    test('draws a file in a surface with its own reader, and throws there without files.read', async () => {
        const machine = await projectWith({ '/work/a/notes/plan.md': '# Plan\n\nAll quiet.\n' });
        const { api } = loaded({ 'files.read': 'Reads notes' });

        mounted = mount();
        await mounted.render(createElement(api.FileDocument, { path: 'notes/plan.md' }));
        await until(() => mounted?.host.textContent?.includes('All quiet.') === true);
        expect(machine.requests('fs.readBytes').map((request) => request.within)).toEqual(['/work/a']);
        await mounted.unmount();

        forgetExtension('acme.probe');

        const denied = loaded();
        const caught: string[] = [];

        mounted = mount();
        await mounted.render(createElement(Caught, { caught }, createElement(denied.api.FileDocument, { path: 'notes/plan.md' })));
        await until(() => caught.length > 0);
        expect(caught).toEqual(['Probe did not ask for the permission files.read in its manifest']);
    });

    test('draws the pictures of a file in a surface from inside the project alone, and a placeholder for the rest', async () => {
        const machine = await projectWith({
            '/work/a/notes/plan.md': '# Plan\n\n![shown](./pic.png)\n\n![far](/elders/x.png)\n\n![up](../pic.png)\n\n![web](https://example.com/x.png)\n',
            '/work/a/notes/pic.png': new Uint8Array([137, 80, 78, 71])
        });
        const { api } = loaded({ 'files.read': 'Reads notes' });

        mounted = mount();
        await mounted.render(createElement(api.FileDocument, { path: 'notes/plan.md' }));
        await until(() => mounted?.host.querySelector('img[alt="shown"][src^="blob:"]') !== null);
        await until(() => mounted?.host.textContent?.includes('Image not included: web') === true);

        expect(mounted.host.textContent).toContain('Image not included: far');
        expect(mounted.host.textContent).toContain('Image not included: up');
        expect(machine.requests('fs.readBytes').map(({ path, within }) => [path, within])).toEqual([
            ['/work/a/notes/plan.md', '/work/a'],
            ['/work/a/notes/pic.png', '/work/a']
        ]);
        expect(JSON.stringify(machine.sent)).not.toContain('elders');
        expect(JSON.stringify(machine.sent)).not.toContain('../pic.png');
    });

    test('in a browser, without the desktop app, makes an HTML document and answers unavailable for a PDF, a PNG and a print', async () => {
        await projectWith({ '/work/a/notes/plan.md': '# Plan\n\nAll quiet.\n' });
        removeDesktop();

        const { api } = loaded({ 'files.read': 'Reads notes' });
        const html = await settled(() => api.host.render({ file: 'notes/plan.md' }, { format: 'html' }));

        expect(html.ok ? new TextDecoder().decode(html.value) : html.error.message).toContain('All quiet.');
        expect(await api.host.render({ file: 'notes/plan.md' }, { format: 'pdf' })).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'Rendering to PDF needs the desktop app' }
        });
        expect(await api.host.render({ file: 'notes/plan.md' }, { format: 'png' })).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'Rendering to PNG needs the desktop app' }
        });
        expect(await api.host.print({ file: 'notes/plan.md' })).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'Printing needs the desktop app' }
        });
    });

    test('tells the person a file with changes not saved yet is printed as it is saved', async () => {
        await projectWith({ '/work/a/plan.md': '# Plan\n' });
        printer();
        useTextDrafts.setState({
            rows: {
                [endpointKey(LOCAL_ENDPOINT_ID, '/work/a/plan.md')]: { disk: '# Plan\n', mtime: 1, text: '# Plan, changed\n', saving: false, problem: null }
            }
        });

        const { api } = loaded({ 'files.read': 'Reads notes' });

        expect(await settled(() => api.host.render({ file: 'plan.md' }, { format: 'pdf' }))).toMatchObject({ ok: true });
        expect(useToasts.getState().toasts.map((toast) => toast.title)).toContain('Probe exports plan.md as it is saved, without the changes not saved yet');
    });

    test('fails with outside-project for a picture outside the project, and prints nothing', async () => {
        await projectWith({ '/work/a/notes.md': '# Notes\n\n![Secret](../other/secret.png)\n' });

        const printed = printer();
        const { api } = loaded({ 'files.read': 'Reads notes' });

        expect(await settled(() => api.host.render({ file: 'notes.md' }, { format: 'pdf' }))).toEqual({
            ok: false,
            error: { code: 'outside-project', message: '/work/a/../other/secret.png is outside the project folder' }
        });
        expect(printed).toEqual([]);
    });

    test('fails a component that throws, and passes on why the shell did not print', async () => {
        await projectWith({});

        const { api } = loaded();

        printer({ ok: false, code: 'limit', message: 'The document is larger than 32 MiB' });

        function Throws(): never {
            throw new Error('No data');
        }

        expect(await settled(() => api.host.render({ component: async () => ({ default: Throws }) }, { format: 'pdf' }))).toEqual({
            ok: false,
            error: { code: 'failed', message: 'No data' }
        });
        expect(await settled(() => api.host.render({ html: '<p>Big</p>' }, { format: 'pdf' }))).toEqual({
            ok: false,
            error: { code: 'limit', message: 'The document is larger than 32 MiB' }
        });
    });

    /* The shell's print dialog, which keeps each document it was handed and answers as the person does. */
    function dialog(answer: PrintDocumentResult = { ok: true }): PrintDocumentRequest[] {
        const printed: PrintDocumentRequest[] = [];

        installDesktop({
            printDocument: async (request) => {
                printed.push(request);

                return answer;
            }
        });

        return printed;
    }

    test('makes the HTML document of a markdown file in a browser, carrying all it shows and naming no address of its own', async () => {
        const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/kXq5dwAAAABJRU5ErkJggg=='), (char) =>
            char.charCodeAt(0)
        );
        const machine = await projectWith({
            '/work/a/notes/plan.md':
                '---\ntitle: Quarterly notes\n---\n# Plan\n\n![Chart](img/chart.png)\n\nAll quiet, see [the report](https://example.com/report).\n',
            '/work/a/notes/img/chart.png': png
        });

        removeDesktop();

        // happy-dom fetches no `blob:` URL, which a browser does: the snapshot reads the stage's pictures back that way.
        const blobs = new Map<string, Blob>();
        const { createObjectURL } = URL;
        const realFetch = globalThis.fetch;

        URL.createObjectURL = (blob: Blob) => {
            const url = createObjectURL(blob);

            blobs.set(url, blob);

            return url;
        };
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const blob = blobs.get(String(input));

            return blob === undefined ? realFetch(input, init) : new Response(blob);
        }) as typeof fetch;

        const { api } = loaded({ 'files.read': 'Reads notes' });
        const made = await settled(() => api.host.render({ file: 'notes/plan.md' }, { format: 'html', theme: 'dark', page: { size: 'Letter' } })).finally(
            () => {
                URL.createObjectURL = createObjectURL;
                globalThis.fetch = realFetch;
            }
        );

        expect(made).toMatchObject({ ok: true });

        const html = new TextDecoder().decode(made.ok ? made.value : new Uint8Array());

        expect(html).toStartWith('<!doctype html>');
        expect(html).toContain('<title>plan.md</title>');
        expect(html).toContain('data-theme="dark"');
        expect(html).toContain('Quarterly notes');
        expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:;`);
        expect(html).toContain('src="data:image/png;base64,');
        expect(html).toContain('href="https://example.com/report"');
        expect(loadsOf(html)).toEqual([]);

        for (const address of [location.origin, 'blob:', '/work/a', 'localhost', 'app://']) {
            expect(html).not.toContain(address);
        }

        expect(machine.requests('fs.readBytes').map(({ path, within }) => ({ path, within }))).toEqual([
            { path: '/work/a/notes/plan.md', within: '/work/a' },
            { path: '/work/a/notes/img/chart.png', within: '/work/a' }
        ]);
        expect(document.querySelectorAll('[data-render-stage]')).toHaveLength(0);
    });

    test('prints through the system dialog once, and answers refused for a dialog the person closed', async () => {
        await projectWith({});

        const { api } = loaded();
        const printed = dialog();

        expect(await settled(() => api.host.print({ html: '<h1>Report</h1>' }, { theme: 'dark', page: { size: 'Letter', orientation: 'landscape' } }))).toEqual(
            {
                ok: true,
                value: undefined
            }
        );
        expect(printed).toHaveLength(1);
        expect(printed[0]?.page).toEqual({ size: 'Letter', landscape: true, margins: 'default' });
        expect(printed[0]?.html).toStartWith('<!doctype html>');
        expect(printed[0]?.html).toContain('data-theme="dark"');
        expect(printed[0]?.html).toContain('Report');

        const cancelled = dialog({ ok: false, code: 'refused', message: 'the print was cancelled' });

        expect(await settled(() => api.host.print({ html: '<h1>Report</h1>' }))).toEqual({
            ok: false,
            error: { code: 'refused', message: 'the print was cancelled' }
        });
        expect(cancelled).toHaveLength(1);
        expect(printed).toHaveLength(1);
    });

    test('prints nothing without the dialog, as in a browser or a desktop app from before it, and asks files.read for a file first', async () => {
        await projectWith({ '/work/a/plan.md': '# Plan\n' });

        const printed = printer();
        const { api } = loaded();

        expect(await api.host.print({ html: '<p>Hi</p>' })).toEqual({ ok: false, error: { code: 'unavailable', message: 'Printing needs the desktop app' } });
        expect(await api.host.print({ file: 'plan.md' })).toEqual({
            ok: false,
            error: { code: 'permission-denied', message: 'Probe did not ask for the permission files.read in its manifest' }
        });
        expect(printed).toEqual([]);
        expect(() => api.host.print({ html: '<p>Hi</p>' }, { page: { size: 'A5' } } as never)).toThrow(TypeError);
    });

    test('answers unavailable on a desktop app from before it printed, and for an extension that went', async () => {
        await projectWith({});

        const extension: LoadedExtension = {
            manifest: { id: 'acme.probe', name: 'Probe', version: '0.1.0', api: 1, permissions: {} },
            base: '/',
            disposers: [],
            settings: null
        };
        const api = clientApiFor(extension, registerExtension(extension));

        installDesktop({});

        expect(await api.host.render({ html: '<p>Hi</p>' }, { format: 'pdf' })).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'Rendering to PDF needs the desktop app' }
        });

        const printed = printer();

        forgetExtension('acme.probe');

        expect(await api.host.render({ html: '<p>Hi</p>' }, { format: 'pdf' })).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'Probe was turned off or replaced' }
        });
        expect(printed).toEqual([]);
    });
});

/* The header of a PNG of this size, which is all `host.copy` reads before the clipboard decodes it. */
function pngOf(width: number, height: number): Uint8Array {
    const bytes = new Uint8Array(40);
    const view = new DataView(bytes.buffer);

    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    view.setUint32(8, 13);
    bytes.set([0x49, 0x48, 0x44, 0x52], 12);
    view.setUint32(16, width);
    view.setUint32(20, height);

    return bytes;
}

/*
 * The browser's async clipboard: what each write took, item by item, and what `writeText` took. `supports` stands for
 * `ClipboardItem.supports` (absent in an older engine) and `refuse` for the error a write rejects with.
 */
function fakeClipboard(options: { supports?: (type: string) => boolean; refuse?: Error; noItem?: boolean } = {}) {
    const writes: Record<string, Blob>[][] = [];
    const texts: string[] = [];
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const itemBefore = (globalThis as { ClipboardItem?: unknown }).ClipboardItem;

    class FakeClipboardItem {
        readonly entries: Record<string, Blob>;

        constructor(entries: Record<string, Blob>) {
            this.entries = entries;
        }

        get types(): string[] {
            return Object.keys(this.entries);
        }
    }

    if (options.supports !== undefined) {
        Object.assign(FakeClipboardItem, { supports: options.supports });
    }

    Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
            write: async (items: FakeClipboardItem[]) => {
                if (options.refuse !== undefined) {
                    throw options.refuse;
                }
                writes.push(items.map((item) => item.entries));
            },
            writeText: async (text: string) => {
                texts.push(text);
            }
        }
    });
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = options.noItem === true ? undefined : FakeClipboardItem;

    return {
        writes,
        texts,
        restore: () => {
            if (navigatorDescriptor === undefined) {
                delete (navigator as { clipboard?: unknown }).clipboard;
            } else {
                Object.defineProperty(navigator, 'clipboard', navigatorDescriptor);
            }
            (globalThis as { ClipboardItem?: unknown }).ClipboardItem = itemBefore;
        }
    };
}

describe('copying to the clipboard', () => {
    let clipboard: ReturnType<typeof fakeClipboard> | null = null;

    afterEach(() => {
        clipboard?.restore();
        clipboard = null;
    });

    test('copies text as it always did: no answer, and no rich write', async () => {
        clipboard = fakeClipboard();
        const { api } = loaded();

        expect(api.host.copy('Hello')).toBeUndefined();
        await Promise.resolve();

        expect(clipboard.texts).toEqual(['Hello']);
        expect(clipboard.writes).toEqual([]);
    });

    test('puts text, cleaned html and a png on the clipboard in one write of one entry', async () => {
        clipboard = fakeClipboard({ supports: () => true });
        const { api } = loaded();
        const png = pngOf(2, 1);

        const answer = api.host.copy({
            text: 'Report',
            html: '<h1 onclick="steal()">Report</h1><script>steal()</script><img src="https://tracker.example/p.gif">',
            png
        });

        // What the extension changes in its array after the call is not what is pasted.
        png[30] = 0xff;

        expect(await answer).toEqual({ ok: true, value: undefined });
        expect(clipboard.writes).toHaveLength(1);
        expect(clipboard.writes[0]).toHaveLength(1);

        const entry = clipboard.writes[0][0];

        expect(Object.keys(entry).sort()).toEqual(['image/png', 'text/html', 'text/plain']);
        expect(await entry['text/plain'].text()).toBe('Report');
        expect(await entry['text/html'].text()).toBe('<h1>Report</h1><img>');
        expect(entry['image/png'].type).toBe('image/png');
        expect([...new Uint8Array(await entry['image/png'].arrayBuffer())]).toEqual([...pngOf(2, 1)]);
        expect(clipboard.texts).toEqual([]);
    });

    test('takes the text of the cleaned html along where the extension gave none', async () => {
        clipboard = fakeClipboard();
        const { api } = loaded();

        expect(await api.host.copy({ html: '<style>p { color: red; }</style><p>Total <b>42</b></p><script>leak()</script>' })).toMatchObject({
            ok: true
        });

        const entry = clipboard.writes[0][0];

        expect(await entry['text/plain'].text()).toBe('Total 42');
        expect(await entry['text/html'].text()).not.toContain('script');
    });

    test('answers refused when the browser or the system will not let it write', async () => {
        clipboard = fakeClipboard({ refuse: new DOMException('Document is not focused.', 'NotAllowedError') });
        const { api } = loaded();

        expect(await api.host.copy({ text: 'Hi', png: pngOf(1, 1) })).toEqual({
            ok: false,
            error: { code: 'refused', message: 'The clipboard refused the copy: Document is not focused.' }
        });
    });

    test('answers unavailable where the window cannot hold a format, and writes nothing then', async () => {
        clipboard = fakeClipboard({ supports: (type) => type !== 'image/png' });
        const { api } = loaded();

        expect(await api.host.copy({ text: 'Hi', png: pngOf(1, 1) })).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'This window cannot copy png' }
        });
        expect(clipboard.writes).toEqual([]);
    });

    test('answers unavailable without ClipboardItem or a clipboard, and for a format this Ruimte does not know', async () => {
        const { api } = loaded();

        clipboard = fakeClipboard({ noItem: true });
        expect(await api.host.copy({ text: 'Hi', html: '<b>Hi</b>' })).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'This window cannot copy text, html' }
        });
        clipboard.restore();

        clipboard = fakeClipboard();
        expect(await api.host.copy({ text: 'Hi', svg: '<svg/>' } as ClipboardContent)).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'This Ruimte cannot copy svg' }
        });
        expect(clipboard.writes).toEqual([]);
        clipboard.restore();

        clipboard = fakeClipboard({ refuse: new DOMException('Type image/png not supported on write.', 'NotSupportedError') });
        expect(await api.host.copy({ png: pngOf(1, 1) })).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    });

    test('answers limit for a picture past 32 megapixels before anything is decoded or written', async () => {
        clipboard = fakeClipboard();
        const { api } = loaded();

        expect(await api.host.copy({ png: pngOf(8000, 4001) })).toEqual({
            ok: false,
            error: { code: 'limit', message: 'The png to copy is 8000 by 4001, more than 32000000 pixels' }
        });
        expect(clipboard.writes).toEqual([]);
    });

    test('throws for content of the wrong shape, and for bytes that are no PNG', () => {
        clipboard = fakeClipboard();
        const { api } = loaded();

        expect(() => api.host.copy({})).toThrow(TypeError);
        expect(() => api.host.copy({ text: 42 } as unknown as ClipboardContent)).toThrow(TypeError);
        expect(() => api.host.copy({ png: new Uint8Array([1, 2, 3]) })).toThrow(TypeError);
        expect(clipboard.writes).toEqual([]);
    });

    test('writes nothing once its extension was turned off', async () => {
        clipboard = fakeClipboard();
        const manifest: ExtensionManifest = { id: 'acme.probe', name: 'Probe', version: '0.1.0', api: 1, permissions: {} };
        const extension: LoadedExtension = { manifest, base: '/', disposers: [], settings: null };
        const api = clientApiFor(extension, registerExtension(extension));

        forgetExtension('acme.probe');

        expect(await api.host.copy({ text: 'Late' })).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        api.host.copy('Late');
        expect(clipboard.writes).toEqual([]);
        expect(clipboard.texts).toEqual([]);
    });
});
