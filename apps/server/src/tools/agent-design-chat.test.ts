import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { designNodeChats, type ProjectDesignView } from '@ruimte/contracts';
import { agentHostFixture, type CanvasFixture } from './agent-host-fixture-test-helpers.ts';

let fx: CanvasFixture;

const DESKTOP: ProjectDesignView = { kind: 'design', id: 'desktop', name: 'Desktop', node: { provider: 'claude' }, path: 'designs/desktop' };

beforeEach(async () => {
    fx = await agentHostFixture();
    const current = await fx.store.read(fx.projectId);
    await fx.replaceContent({ ...current, views: [...current.views, DESKTOP] });
});

afterEach(async () => {
    await fx.dispose();
});

async function chatsOf(designId: string) {
    const views = (await fx.store.read(fx.projectId)).views;
    const design = views.find((view) => view.id === designId);
    if (design !== undefined && design.kind === 'design') {
        return designNodeChats(design);
    }

    return views.flatMap((view) => (view.kind === 'canvas' ? view.nodes.filter((node) => node.id === designId).flatMap(designNodeChats) : []));
}

describe('a further chat of a design', () => {
    test('starts in a design a person pointed the chat at, named after its prompt until its CLI names it', async () => {
        await fx.pointAt('chat-1', ['desktop']);

        const { status, lines } = await fx.invoke('agent_start', { cli: 'claude', view: 'desktop', prompt: 'A darker sidebar\nwith more room' }, 'chat');

        expect(status).toBe(200);
        const [nodeId, kind, viewId, , edge] = lines[0]!.split('\t');
        expect([kind, viewId, edge]).toEqual(['chat', 'desktop', '-']);
        expect(await chatsOf('desktop')).toEqual([
            { id: nodeId!, name: 'A darker sidebar', titleSource: 'auto', node: { provider: 'claude', providerFixed: true } }
        ]);
        expect(fx.store.index.locate(nodeId!)).toMatchObject({ canvasId: null });
        expect(fx.held).toEqual([{ projectId: fx.projectId, nodeId: nodeId!, prompt: 'A darker sidebar\nwith more room' }]);
        expect(fx.lineage.startedBy(nodeId!)).toBe('chat-1');
    });

    test('keeps a title the caller gave, and goes by its CLI and its place without a prompt', async () => {
        await fx.pointAt('chat-1', ['desktop']);

        await fx.invoke('agent_start', { cli: 'claude', view: 'desktop', title: 'Dark mode', prompt: 'Make it dark' }, 'chat');
        await fx.invoke('agent_start', { cli: 'claude', view: 'desktop' }, 'chat');

        expect((await chatsOf('desktop')).map(({ name, titleSource }) => ({ name, titleSource }))).toEqual([
            { name: 'Dark mode', titleSource: 'user' },
            { name: 'Claude Code 3', titleSource: undefined }
        ]);
    });

    test('is refused in a design the chat reaches neither over a line nor through a #', async () => {
        const { lines } = await fx.invoke('agent_start', { cli: 'claude', view: 'desktop', prompt: 'A darker sidebar' }, 'chat');

        expect(lines[0]).toStartWith('refused\tdesign-not-reached\t');
        expect(await chatsOf('desktop')).toEqual([]);
        expect(fx.started).toEqual([]);
    });

    test('starts from a chat of the same design node without a #', async () => {
        await fx.withDesignNode([]);

        const { status, lines } = await fx.invoke('agent_start', { cli: 'claude', view: 'design-1', prompt: 'Another header' }, 'later');

        expect(status).toBe(200);
        expect(lines[0]!.split('\t')[2]).toBe('main');
        expect((await chatsOf('design-1')).map((chat) => chat.name)).toEqual(['Header', 'Another header']);
    });

    test('refuses a terminal and every field that would place it, writing nothing', async () => {
        await fx.pointAt('chat-1', ['desktop']);

        const refusals = await Promise.all([
            fx.invoke('agent_start', { cli: 'claude', view: 'desktop', terminal: true }, 'chat'),
            fx.invoke('agent_start', { cli: 'claude', view: 'desktop', beside: 'term-1', worktree: true }, 'chat')
        ]);

        expect(refusals.map((refusal) => refusal.lines[0])).toEqual([
            'refused\tdesign-needs-chat\tA design holds only chats; leave out terminal and pick a cli with a chat',
            'refused\tdesign-chat-place\tA further chat of a design works on its folder and stands in no place of its own; leave out beside and worktree'
        ]);
        expect(await chatsOf('desktop')).toEqual([]);
    });

    test('previews with dry_run and writes nothing', async () => {
        await fx.pointAt('chat-1', ['desktop']);

        const { lines } = await fx.invoke('agent_start', { cli: 'claude', view: 'desktop', dry_run: true }, 'chat');

        expect(lines[0]!.split('\t').slice(1, 3)).toEqual(['chat', 'desktop']);
        expect(await chatsOf('desktop')).toEqual([]);
    });
});

describe('the mode of a further chat of a design', () => {
    // RP-204: `startDesignChat` writes the ceiling to the lineage, and its start has to carry the same one.
    test('carries the ceiling its lineage has, with and without mode', async () => {
        fx.knobs.modes = { 'chat-1': 'auto' };
        await fx.pointAt('chat-1', ['desktop']);

        const plain = await fx.invoke('agent_start', { cli: 'claude', view: 'desktop', prompt: 'A darker sidebar' }, 'chat');
        const narrower = await fx.invoke('agent_start', { cli: 'claude', view: 'desktop', prompt: 'A lighter header', mode: 'supervised' }, 'chat');
        const ids = [plain, narrower].map((answer) => answer.lines[0]!.split('\t')[0]!);

        expect(ids.map((id) => fx.lineage.ceilingOf(id))).toEqual(['auto', 'auto']);
        expect(fx.started.map((start) => [start.nodeId, start.runtimeMode, start.ceiling])).toEqual([
            [ids[0], undefined, 'auto'],
            [ids[1], 'supervised', 'auto']
        ]);
    });

    test('in full access from a chat in full access starts in full access with that ceiling', async () => {
        fx.knobs.modes = { 'chat-1': 'full-access' };
        await fx.pointAt('chat-1', ['desktop']);

        const { lines } = await fx.invoke('agent_start', { cli: 'claude', view: 'desktop', prompt: 'A darker sidebar', mode: 'full-access' }, 'chat');
        const nodeId = lines[0]!.split('\t')[0]!;

        expect(fx.lineage.ceilingOf(nodeId)).toBe('full-access');
        expect(fx.started.at(-1)).toMatchObject({ nodeId, runtimeMode: 'full-access', ceiling: 'full-access' });
    });

    test('wider than its chat is refused and adds no chat to the design', async () => {
        fx.knobs.modes = { 'chat-1': 'supervised' };
        await fx.pointAt('chat-1', ['desktop']);

        const { lines } = await fx.invoke('agent_start', { cli: 'claude', view: 'desktop', prompt: 'A darker sidebar', mode: 'full-access' }, 'chat');

        expect(lines[0]).toStartWith('refused\tmode-above-parent\t');
        expect(await chatsOf('desktop')).toEqual([]);
        expect(fx.started).toEqual([]);
    });
});
