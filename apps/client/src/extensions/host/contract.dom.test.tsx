import { afterEach, expect } from 'bun:test';
import { useChats, useProvidersStore } from '@adecore/agents-react/state';
import { REQUEST_SCHEMAS, type ChatSubagentItem, type ExtensionManifest, type ProjectView, type RequestMap, type RequestType } from '@ruimte/contracts';
import { contextSelection } from '@ruimte/contracts/extension-context';
import type { DesktopBridge } from '@ruimte/desktop-bridge';
import { act, createElement, type ComponentType, type ReactElement } from 'react';
import { base64Of } from '@/base64';
import { runAction } from '@/extensions/action-runs';
import { clientApiFor, type LoadedExtension } from '@/extensions/host/client-api';
import * as ui from '@/extensions/host/extension-ui';
import { useHostDialog } from '@/extensions/host/host-dialog-state';
import { forgetExtension, registerExtension } from '@/extensions/host/runtime';
import { baseContext, nodeInfoOf, resolveSlot } from '@/extensions/slots';
import { provideViewFocus } from '@/extensions/view-focus';
import { provideRender } from '@/render-port/render-port';
import { exportDocument } from '@/render/export';
import { RenderStage } from '@/render/stage';
import { defaultCanvases, focusedCanvas } from '@/state/canvas';
import type { CanvasNode } from '@/state/canvas-model';
import { currentEndpointId } from '@/state/current-endpoint';
import { useDocument } from '@/state/document';
import { useContributions } from '@/state/extension-registry';
import { endpointKey } from '@/state/keys';
import { useProject } from '@/state/project';
import { useSessions } from '@/state/sessions';
import { useSnoozes } from '@/state/snooze';
import { useToasts } from '@/state/toasts';
import { TransportError } from '@/transport';
import { clientContract, NAME, SEED, type ContractScreen, type SeedNode } from '../../../../../extensions/poc/contract/contract/client';
import { chatInfoOf } from '../../../testing/chat-info';
import { clickOn, mount, until, type Mounted } from '../../../testing/dom';
import { installDesktop, removeDesktop } from '../../../testing/dom-helpers';
import { connectFakeMachine, FakeMachine } from '../../../testing/fake-machine';
import { fakeProvider } from '../../../testing/fake-provider';
import { emptyCanvas } from '../../../testing/project-fixtures';
import { outsideAct, TurnClock } from '../../../testing/render-stage';

const ID = 'poc.contract';
const mounts: Mounted[] = [];
let disconnect: (() => void) | null = null;
let stopAnswering: (() => void) | null = null;
let stopFocus: (() => void) | null = null;
let restoreClipboard: (() => void) | null = null;

afterEach(async () => {
    for (const mounted of mounts.splice(0)) {
        await mounted.unmount();
    }

    disconnect?.();
    disconnect = null;
    stopAnswering?.();
    stopAnswering = null;
    forgetExtension(ID);
    removeDesktop();
    provideRender(exportDocument);
    restoreClipboard?.();
    restoreClipboard = null;
    delete document.documentElement.dataset.theme;
    useChats.setState({ byKey: {}, statusByKey: {} });
    useSessions.setState({ byKey: {} });
    useSnoozes.setState({ byKey: {} });
    useProvidersStore.setState({ byScope: {} });

    for (const key of Object.keys(localStorage).filter((each) => each.startsWith(`ruimte.extension.${ID}.`))) {
        localStorage.removeItem(key);
    }
});

/*
 * The browser's async clipboard, as the window has it: each entry a rich copy wrote, and what it does with one. It
 * refuses as a window without focus does, or holds no picture, as `ClipboardItem.supports` says.
 */
function installClipboard(behavior: 'refused' | 'unavailable' | undefined): Record<string, Blob>[] {
    // A second world in one test starts from the window's own clipboard, so the first one's fake is never what comes back.
    restoreClipboard?.();

    const copies: Record<string, Blob>[] = [];
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const itemBefore = (globalThis as { ClipboardItem?: unknown }).ClipboardItem;

    class Item {
        readonly entries: Record<string, Blob>;

        constructor(entries: Record<string, Blob>) {
            this.entries = entries;
        }

        static supports(type: string): boolean {
            return behavior !== 'unavailable' || type !== 'image/png';
        }
    }

    Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
            write: async (items: Item[]) => {
                if (behavior === 'refused') {
                    throw new DOMException('Document is not focused.', 'NotAllowedError');
                }
                copies.push(...items.map((item) => item.entries));
            },
            writeText: async () => undefined
        }
    });
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = Item;
    restoreClipboard = () => {
        if (descriptor === undefined) {
            delete (navigator as { clipboard?: unknown }).clipboard;
        } else {
            Object.defineProperty(navigator, 'clipboard', descriptor);
        }
        (globalThis as { ClipboardItem?: unknown }).ClipboardItem = itemBefore;
    };

    return copies;
}

function entryOf(action: string) {
    const entry = useContributions.getState().slotEntries.find((each) => each.id === `${ID}/${action}`);

    if (entry === undefined) {
        throw new Error(`No action ${action}`);
    }

    return entry;
}

// The places of a context that hold nodes, as the test host reads them; a view's `target` is no node.
const NODE_PLACES = new Set(['node', 'nodes', 'from', 'to']);

/* What the client host tells a slot: the base context and each node it was handed, as it is now. */
function contextOf(extra: object): Record<string, unknown> {
    const nodes = (value: unknown): unknown =>
        Array.isArray(value) ? value.map(nodes) : typeof value === 'object' && value !== null && 'id' in value ? nodeInfoOf(String(value.id)) : value;

    return { ...baseContext(), ...Object.fromEntries(Object.entries(extra).map(([key, value]) => [key, NODE_PLACES.has(key) ? nodes(value) : value])) };
}

function screenOf(mounted: Mounted): ContractScreen {
    return {
        text: () => mounted.host.textContent ?? '',
        click: async (label) => {
            await until(() => [...mounted.host.querySelectorAll('button')].some((button) => button.textContent === label));
            await clickOn([...mounted.host.querySelectorAll('button')].find((button) => button.textContent === label) ?? null);
        },
        until: (check) =>
            until(() => {
                try {
                    return check() !== false;
                } catch {
                    return false;
                }
            })
    };
}

function viewOf(node: SeedNode | typeof SEED.node): string {
    return 'view' in node && node.view !== undefined ? node.view : SEED.view.id;
}

function throughJson<Value>(value: Value): Value {
    return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as Value);
}

function canvasNodeOf(node: SeedNode): CanvasNode {
    const frame = { id: node.id, x: 0, y: 400, w: 320, h: 200 };

    if (node.kind === 'extension') {
        const raw = {
            kind: 'extension',
            ...frame,
            extension: ID,
            type: node.type,
            data: node.data,
            ...(node.dataVersion === undefined ? {} : { dataVersion: node.dataVersion })
        };

        return { ...frame, kind: 'unknown', title: node.type, raw } as CanvasNode;
    }

    return { ...frame, ...node.at, kind: node.kind, title: node.title, ...(node.color === undefined ? {} : { accent: node.color }) } as CanvasNode;
}

// Far beyond any test: a snooze only counts while it stands, and no clock runs here to end it.
const SNOOZED_UNTIL = 4_102_444_800_000;

function subagentOf(id: string, child: string | undefined): ChatSubagentItem {
    return {
        id,
        kind: 'subagent',
        turnId: null,
        createdAt: 1,
        toolUseId: `spawn-${id}`,
        description: id,
        subagentType: null,
        prompt: null,
        background: false,
        status: 'running',
        startedAt: 1,
        finishedAt: null,
        summary: null,
        result: null,
        usage: null,
        lastTool: null,
        itemsTruncated: false,
        ...(child === undefined ? {} : { childId: child })
    };
}

/* What the machine reports of each seeded agent, in the stores the client keeps it in: a chat's thread, a terminal's session and a snooze. */
function seedAgents(nodes: readonly SeedNode[]): void {
    const endpointId = currentEndpointId();

    for (const node of nodes) {
        if (node.kind === 'extension' || node.agent === undefined) {
            continue;
        }

        const { agent } = node;
        const key = endpointKey(endpointId, node.id);
        const status = agent.doing === 'turn' ? 'running' : 'needs-you';

        if (node.kind === 'chat') {
            const items = (agent.subagents ?? []).map((kid, index) => subagentOf(`${node.id}-kid-${index}`, kid.node));
            const structure = Object.fromEntries(items.map((item) => [item.id, item]));
            const row = { info: chatInfoOf(node.id, { provider: agent.provider, status }), items: structure, structure, order: items.map((item) => item.id) };

            useChats.setState((state) => ({ byKey: { ...state.byKey, [key]: row }, statusByKey: { ...state.statusByKey, [key]: row } }));
        } else {
            const cli = { kind: agent.provider, agentSessionId: 'a1', transcriptPath: null, status, live: true, updatedAt: 0 } as const;

            useSessions.setState((state) => ({ byKey: { ...state.byKey, [key]: { attached: true, agent: cli } } }));
        }

        if (agent.doing === 'snoozed') {
            useSnoozes.setState((state) => ({ byKey: { ...state.byKey, [key]: SNOOZED_UNTIL } }));
        }
    }
}

/* The real client host of `poc.contract`, on a fake machine that keeps what it is told to store and answers by its own rules. */
clientContract(async (permissions, seed = {}) => {
    const manifest: ExtensionManifest = { id: ID, name: NAME, version: '0.1.0', api: 1, permissions };
    const extension: LoadedExtension = { manifest, base: '/', disposers: [], settings: null };
    const machine = new FakeMachine();
    const stored = new Map<string, unknown>();
    const before = useToasts.getState().toasts.length;
    const nodes = [{ ...SEED.node, text: '' }, ...(seed.nodes ?? []).flatMap((node) => (node.kind === 'extension' ? [] : [node]))];
    const stops = new Map<string, () => void>();
    const asked = Promise.withResolvers<void>();
    const start = Promise.withResolvers<void>();
    // A chat the machine runs, with or without a node, as `extension.chatRead` finds it.
    const chats = new Map(nodes.flatMap((node) => (node.kind === 'chat' ? [[node.id, node.text] as const] : [])));
    // What a request carries and answers crosses as JSON and is checked against its schema, as over a real link.
    const answer = <T extends RequestType>(type: T, run: (payload: RequestMap[T]['payload']) => unknown): void => {
        machine.answer(type, async (payload) => {
            const result = REQUEST_SCHEMAS[type].result.safeParse(JSON.parse(JSON.stringify((await run(throughJson(payload))) ?? null)));

            if (!result.success) {
                throw new TransportError('bad-reply', `The machine answered ${type} in a shape the client does not read`);
            }

            return result.data as RequestMap[T]['result'];
        });
    };

    // What the machine keeps itself, which a window that watches the machine asks for again on its own.
    answer('snooze.list', () => ({
        snoozes: (seed.nodes ?? []).flatMap((node) =>
            node.kind !== 'extension' && node.agent?.doing === 'snoozed' ? [{ projectId: SEED.project.id, nodeId: node.id, until: SNOOZED_UNTIL }] : []
        )
    }));
    answer('provider.list', () => ({ providers: (seed.providers ?? []).map((provider) => fakeProvider(provider.id, provider.name)) }));
    answer('extension.storageGet', ({ key }) => ({ value: stored.get(key) }));
    answer('extension.storageSet', ({ key, value }) => {
        if (value === undefined) {
            stored.delete(key);
        } else {
            stored.set(key, value);
        }

        return {};
    });
    // The machine's own rule over the nodes of the seed: it skips another kind before it reads.
    answer('extension.contextRead', (of) => ({
        sources: nodes
            .filter((node) => contextSelection(of)(node.id, viewOf(node)) && (of.kind === undefined || node.kind === of.kind))
            .map((node) => ({ id: node.id, kind: node.kind, title: node.title, text: node.text }))
    }));
    // The files of the seed, read whole inside the project as the stage and `<FileDocument>` read them.
    answer('fs.readBytes', ({ path, offset }) => {
        const relative = path.startsWith(`${SEED.project.folder}/`) ? path.slice(SEED.project.folder.length + 1) : null;

        if (relative === null || seed.files === undefined || !Object.hasOwn(seed.files, relative)) {
            throw new TransportError('not-found', `${path} is not there`);
        }

        const bytes = new TextEncoder().encode(seed.files[relative]);

        return { mime: 'text/markdown', size: bytes.byteLength, version: 'v1', offset, data: base64Of(bytes.subarray(offset)) };
    });
    answer('extension.chatRead', ({ chatId }) => {
        const text = chats.get(chatId);

        if (text === undefined) {
            throw new TransportError('not-found', `No chat ${chatId} on this machine`);
        }

        return { text };
    });
    // A canvas node where the client names the canvas, a chat view of its own where it names none.
    answer('extension.agentStart', ({ viewId }) => {
        const nodeId = viewId === undefined ? 'chat-view' : 'chat-node';

        chats.set(nodeId, '');

        return { nodeId };
    });
    // As the machine's runtime calls `server/`: only a method of its own, and any throw answers `failed`.
    answer('extension.call', async ({ method, args }) => {
        const run = seed.server !== undefined && Object.hasOwn(seed.server, method) ? seed.server[method] : undefined;

        if (run === undefined) {
            throw new TransportError('not-found', `No method ${method}`);
        }

        try {
            return { result: (await (run as (...values: unknown[]) => unknown)(...args)) ?? null };
        } catch (e) {
            throw new TransportError('failed', e instanceof Error ? e.message : String(e));
        }
    });
    answer('extension.agentStream', async ({ runId }) => {
        asked.resolve();

        // A machine that was slow to start gives what it had even after it was told to stop.
        if (seed.streamStart === 'held') {
            await start.promise;
        }

        for (const text of seed.stream ?? []) {
            machine.emit('extension.agentChunk', { runId, text });
        }

        const end = seed.streamEnd;

        if (end === 'waits') {
            const { promise, resolve } = Promise.withResolvers<void>();

            stops.set(runId, resolve);
            await promise;
        } else if (end !== undefined) {
            throw new TransportError('failed', end.fails);
        }

        return {};
    });
    // A run that waits ends once it is stopped, as the machine's own run does.
    answer('extension.agentStop', ({ runId }) => {
        stops.get(runId)?.();

        return {};
    });
    disconnect = connectFakeMachine(machine);
    // A person says yes to what the extension asks, as a test host answers by default.
    stopAnswering?.();
    stopAnswering = useHostDialog.subscribe(({ request }) => request?.answer(''));
    registerExtension(extension);
    useProject.setState({ current: { ...useProject.getState().current, ...PROJECT } });
    // A canvas on screen, so a node on it is on a canvas of this window. The client's events follow the canvas in front
    // once the view in front changes, which an earlier test file may have left on this one.
    defaultCanvases.of(SEED.view.id);
    defaultCanvases.focus(SEED.view.id);
    useDocument.setState({
        views: [
            emptyCanvas(SEED.view.id, SEED.view.name),
            ...(seed.views ?? []).map((view) => ({ ...view, url: '' }) as ProjectView),
            ...[...new Set(nodes.map(viewOf))].filter((view) => view !== SEED.view.id).map((view) => emptyCanvas(view, view))
        ],
        activeViewId: null
    });
    useDocument.setState({ activeViewId: SEED.view.id });
    document.documentElement.dataset.theme = 'dark';
    const onCanvas = [
        { id: SEED.node.id, kind: 'note', title: SEED.node.title, x: 0, y: 0, w: 320, h: 200 } as CanvasNode,
        ...(seed.nodes ?? []).filter((node) => viewOf(node) === SEED.view.id).map(canvasNodeOf)
    ];

    focusedCanvas().setState({
        viewId: SEED.view.id,
        nodes: Object.fromEntries(onCanvas.map((node) => [node.id, node])),
        order: onCanvas.map((node) => node.id),
        edges: [],
        selection: [],
        hidden: new Set((seed.nodes ?? []).flatMap((node) => (node.kind !== 'extension' && node.hidden === true ? [node.id] : []))),
        // At 100%, so what is on screen is the viewport from where the camera looks.
        camera: { x: -(seed.visible?.x ?? 0), y: -(seed.visible?.y ?? 0), zoom: 1 },
        viewport: { w: seed.visible?.width ?? 1280, h: seed.visible?.height ?? 800 }
    });

    seedAgents(seed.nodes ?? []);

    const focused: string[] = [];

    stopFocus?.();
    stopFocus = provideViewFocus(SEED.view.id, () => focused.push(SEED.view.id));

    if (seed.providers !== undefined) {
        useProvidersStore.getState().setProviders(
            currentEndpointId(),
            seed.providers.map((provider) => fakeProvider(provider.id, provider.name))
        );
    }

    const saved: { path: string; bytes: Uint8Array }[] = [];
    const shell: Partial<DesktopBridge> = {};

    if (seed.dialogs !== undefined) {
        const { save, pick } = seed.dialogs;
        const pieces: Uint8Array[] = [];

        // The shell's save stream and open dialog, which take a file only once it is whole.
        shell.saveFileStream = {
            begin: async () => save,
            write: async (_id, bytes) => void pieces.push(bytes),
            end: async () => {
                saved.push({ path: save ?? '', bytes: new Uint8Array(pieces.flatMap((piece) => [...piece])) });

                return save ?? '';
            },
            abort: async () => void pieces.splice(0)
        };
        shell.openFile = async () => (pick === null ? null : { kind: 'file', name: pick.name, path: pick.path ?? '', bytes: pick.bytes });
    }

    const copies = installClipboard(seed.clipboard);
    if (seed.printer !== undefined) {
        const { printer } = seed;

        // The shell's hidden print window, handed the whole document the stage and the snapshot made.
        shell.renderDocument = async (request) => {
            expect(request.html).toStartWith('<!doctype html>');

            return 'fails' in printer ? { ok: false, ...printer.fails } : { ok: true, bytes: printer.pdf };
        };
        shell.renderFormats = ['pdf', 'png'];
        // The same window's print dialog, and what the person does there.
        shell.printDocument = async (request) => {
            expect(request.html).toStartWith('<!doctype html>');

            if ('fails' in printer) {
                return { ok: false, ...printer.fails };
            }

            return printer.dialog === 'cancel' ? { ok: false, code: 'refused', message: 'the print was cancelled' } : { ok: true };
        };
    }

    // Ruimte draws an HTML document itself, so a world that makes one needs only the stage.
    if (seed.printer !== undefined || seed.htmlDocument !== undefined) {
        // The stage hangs in the workspace, out of view, and waits on a clock that turns with the event loop.
        mounts.push(mount());
        await mounts.at(-1)?.render(createElement(RenderStage));
        provideRender((request) => exportDocument({ ...request, clock: new TurnClock() }));
    }

    if (Object.keys(shell).length > 0) {
        installDesktop(shell);
    }

    const client = clientApiFor(extension);
    // A scenario awaits a render whole, which the stage draws on React's own schedule, as on a page.
    const api = {
        ...client,
        host: {
            ...client.host,
            render: ((...args: Parameters<typeof client.host.render>) => outsideAct(() => client.host.render(...args))) as typeof client.host.render,
            print: ((...args: Parameters<typeof client.host.print>) => outsideAct(() => client.host.print(...args))) as typeof client.host.print
        }
    };
    const draw = async (element: ReactElement): Promise<ContractScreen> => {
        const mounted = mount();

        mounts.push(mounted);
        await mounted.render(element);

        return screenOf(mounted);
    };

    return {
        api: api as never,
        ui,
        createElement: createElement as (type: unknown, props?: object | null, ...children: unknown[]) => unknown,
        async render(component) {
            api.defineSidebarCard({ id: `card-${mounts.length}`, title: 'Card', component: async () => ({ default: component as ComponentType }) });

            const card = useContributions.getState().sidebarCards.find((each) => each.id === `${ID}/card-${mounts.length}`);

            return draw(createElement(card?.component as ComponentType));
        },
        renderNode(type, nodeId) {
            const node = useContributions.getState().extensionNodes.find((each) => each.id === `${ID}/${type}`);

            return draw(createElement(node?.component as ComponentType<{ nodeId: string }>, { nodeId }));
        },
        async reconnect() {
            await act(async () => {
                machine.drop();
                machine.reopen();
            });
        },
        async fromOtherWindow(write) {
            const key = 'storage' in write ? `ruimte.extension.${ID}.${write.storage}` : `ruimte.extension.${ID}.setting.${write.setting}`;

            // Another window writes the key, and only the other windows hear `storage`.
            await act(async () => {
                localStorage.setItem(key, JSON.stringify(write.value));
                window.dispatchEvent(new StorageEvent('storage', { key }));
            });
        },
        async fromServer(write) {
            await act(async () => {
                if (write.value === undefined) {
                    stored.delete(write.storage);
                } else {
                    stored.set(write.storage, write.value);
                }
            });
        },
        async fileChanged(path) {
            const full = `${SEED.project.folder}/${path}`;

            await act(async () => {
                machine.emit('fs.changed', { root: full.slice(0, full.lastIndexOf('/')), paths: [full], changedPaths: [full] });
            });
        },
        started: () => machine.requests('extension.agentStart').map(({ viewId }) => (viewId === undefined ? 'view' : 'canvas')),
        streamStopped: () => machine.requests('extension.agentStop').length > 0,
        streamAsked: () => asked.promise,
        letStreamStart: () => start.resolve(),
        nodes: () => Object.keys(focusedCanvas().getState().nodes),
        slot: (action, place, extra) => resolveSlot([entryOf(action)], place, contextOf(extra))[0]?.title ?? null,
        async run(action, place, extra) {
            const entry = entryOf(action);
            const context = contextOf(extra);
            const shown = resolveSlot([entry], place, context)[0];

            if (shown === undefined) {
                return { ok: false, error: { code: 'refused', message: `${entry.title} does not show in ${place} here` } };
            }

            const toasts = useToasts.getState().toasts.length;

            await runAction({ ...entry, title: shown.title }, context, place);

            const failed = useToasts
                .getState()
                .toasts.slice(toasts)
                .find((toast) => toast.kind === 'error');

            return failed === undefined ? { ok: true, value: undefined } : { ok: false, error: { code: 'failed', message: String(failed.description) } };
        },
        select: (ids) => focusedCanvas().getState().select(ids),
        notes: () =>
            Object.values(focusedCanvas().getState().nodes)
                .filter((node) => node.kind === 'note' && node.id !== SEED.node.id)
                .map((node) => ({ title: node.title, text: node.body ?? '' })),
        links: () =>
            focusedCanvas()
                .getState()
                .edges.map((edge) => ({ from: edge.from, to: edge.to })),
        focused: () => [...focused],
        saved: () => [...saved],
        copied: async () =>
            Promise.all(
                copies.map(async (entry) => ({
                    ...(entry['text/plain'] === undefined ? {} : { text: await entry['text/plain'].text() }),
                    ...(entry['text/html'] === undefined ? {} : { html: await entry['text/html'].text() }),
                    ...(entry['image/png'] === undefined ? {} : { png: new Uint8Array(await entry['image/png'].arrayBuffer()) })
                }))
            ),
        settingsSections: () =>
            useContributions
                .getState()
                .settingsSections.filter((section) => section.id === ID)
                .map((section) => section.id),
        failures: () =>
            useToasts
                .getState()
                .toasts.slice(before)
                .filter((toast) => toast.kind === 'error')
                .map((toast) => ({ text: String(toast.title), detail: String(toast.description) }))
    };
});

const PROJECT = {
    projectId: SEED.project.id,
    name: SEED.project.name,
    color: '#000',
    folder: SEED.project.folder,
    lastOpenedAt: 0,
    closedAt: null,
    available: true,
    icon: { kind: 'initial' as const, value: 'A' },
    nameSource: 'chosen' as const
};
