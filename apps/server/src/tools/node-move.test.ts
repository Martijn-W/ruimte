import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ProjectCanvasView, ProjectContent } from '@ruimte/contracts';
import { box, agentHostFixture, content, type CanvasFixture } from './agent-host-fixture-test-helpers.ts';

let fx: CanvasFixture;

beforeEach(async () => {
    fx = await agentHostFixture();
});

afterEach(async () => {
    await fx.dispose();
});

/* The fixture's project with a context line from the caller's terminal to the note, which lets the terminal reach it. */
function withLineToNote(): ProjectContent {
    const next = content();
    (next.views[0] as ProjectCanvasView).edges.push({ id: 'edge-1', from: 'term-1', to: 'note-1' });
    return next;
}

function ids(view: ProjectCanvasView): string[] {
    return view.nodes.map((node) => node.id);
}

describe('node move', () => {
    test('moves a node to another canvas in one write, its id kept, and finds the canvas it stood on', async () => {
        const before = (await fx.onDisk()).rev;
        const { status, lines } = await fx.invoke('node_move', { nodes: 'note-1', to: 'board' }, 'chat');

        expect(status).toBe(200);
        expect(lines).toEqual(['moved\tmain\tboard\tBoard\t1', 'item\tnote-1']);
        expect(ids(await fx.canvasOnDisk('main'))).toEqual(['term-1']);
        expect(ids(await fx.canvasOnDisk('board'))).toEqual(['note-1']);
        expect((await fx.onDisk()).rev).toBe(before + 1);
    });

    test('a terminal keeps its id and session across the move, and a group takes what it holds', async () => {
        await fx.seed(box('inside', 1100, 1100), box('frame', 1000, 1000, { kind: 'group', w: 1200, h: 800, memberIds: ['inside'] }));

        expect((await fx.invoke('node_move', { nodes: 'frame,term-1', to: 'board' }, 'chat')).status).toBe(200);

        expect(ids(await fx.canvasOnDisk('board')).sort()).toEqual(['frame', 'inside', 'term-1']);
        expect(fx.store.index.locate('term-1')).toMatchObject({ canvasId: 'board' });
    });

    test('a node the caller did not make and has no line to is refused, with the nodes it may move', async () => {
        const { status, lines } = await fx.invoke('node_move', { nodes: 'note-1', to: 'board' });

        expect(status).toBe(422);
        expect(lines[0]).toStartWith('refused\tnot-linked\tnote-1 is a node you did not make');
        expect(ids(await fx.canvasOnDisk('main'))).toContain('note-1');
    });

    test('a line to what stays is refused with what it does, and drop_lines moves the node and removes it', async () => {
        await fx.replaceContent(withLineToNote());

        const refused = await fx.invoke('node_move', { nodes: 'note-1', to: 'board' });
        expect(refused.status).toBe(422);
        expect(refused.lines[0]).toStartWith('refused\tdrops-lines\tMoving note-1 cuts 1 line');
        expect(refused.lines).toContain('line\tedge-1\tterm-1\tnote-1\tcontext\tthe agent no longer reads the other end');
        expect(ids(await fx.canvasOnDisk('main'))).toContain('note-1');

        const moved = await fx.invoke('node_move', { nodes: 'note-1', to: 'board', drop_lines: true });
        expect(moved.lines).toEqual(['moved\tmain\tboard\tBoard\t1', 'item\tnote-1', 'lines\t1\tremoved']);
        expect((await fx.canvasOnDisk('main')).edges).toEqual([]);
    });

    test('a line between two moved nodes goes along without drop_lines', async () => {
        await fx.replaceContent(withLineToNote());

        expect((await fx.invoke('node_move', { nodes: 'term-1,note-1', to: 'board' }, 'chat')).status).toBe(200);

        expect((await fx.canvasOnDisk('board')).edges).toEqual([{ id: 'edge-1', from: 'term-1', to: 'note-1' }]);
    });

    test('a move between a shared and a private canvas is a person’s to make', async () => {
        const opened = await fx.store.openProject({ folder: fx.folder });
        await fx.store.save(fx.projectId, opened.document.rev, content(), ['main']);
        fx.store.release(fx.projectId);

        const { status, lines } = await fx.invoke('node_move', { nodes: 'note-1', to: 'board' }, 'chat');

        expect(status).toBe(422);
        expect(lines).toEqual([
            'refused\tcrosses-sharing\tmain and board are not in the same project file; only a person moves items between the shared and the private file'
        ]);
        expect(ids(await fx.canvasOnDisk('board'))).toEqual([]);

        // A caller that may move none of it hears only that, and nothing about the two canvases.
        const unlinked = await fx.invoke('node_move', { nodes: 'note-1', to: 'board' });
        expect(unlinked.lines[0]).toStartWith('refused\tnot-linked\t');
    });

    test('a drawn line is moved under the same rule: by a chat view, never by a terminal with no line to it', async () => {
        const next = content();
        (next.views[0] as ProjectCanvasView).lines = [
            { id: 'drawn-1', x: 0, y: 900, endX: 200, endY: 900, stroke: 'ink', strokeWidth: 2, strokeStyle: 'solid' }
        ];
        await fx.replaceContent(next);

        const refused = await fx.invoke('node_move', { nodes: 'drawn-1', to: 'board' });

        expect(refused.status).toBe(422);
        expect(refused.lines[0]).toStartWith('refused\tnot-linked\tdrawn-1 is a text or a drawn line');
        expect((await fx.invoke('node_move', { nodes: 'drawn-1', to: 'board' }, 'chat')).status).toBe(200);
        expect(((await fx.canvasOnDisk('board')).lines ?? []).map((line) => line.id)).toEqual(['drawn-1']);
    });

    test('a group the caller may move does not take a text along that it may not', async () => {
        const next = content();
        const main = next.views[0] as ProjectCanvasView;
        main.nodes.push(box('frame', 1000, 1000, { kind: 'group', w: 1200, h: 800, memberIds: ['text-1'] }));
        main.edges.push({ id: 'edge-1', from: 'term-1', to: 'frame' });
        await fx.replaceContent(next);

        const { status, lines } = await fx.invoke('node_move', { nodes: 'frame', to: 'board', drop_lines: true });

        expect(status).toBe(422);
        expect(lines[0]).toStartWith('refused\tnot-linked\ttext-1, which a group you named holds, is a text or a drawn line');
        expect(ids(await fx.canvasOnDisk('main'))).toContain('frame');
    });

    test('a text is moved under the same rule as a node: by a chat view, never by a terminal with no line to it', async () => {
        const refused = await fx.invoke('node_move', { nodes: 'text-1', to: 'board' });

        expect(refused.status).toBe(422);
        expect(refused.lines[0]).toStartWith('refused\tnot-linked\ttext-1 is a text or a drawn line that no line or # joins you to');
        expect((await fx.canvasOnDisk('main')).texts.map((text) => text.id)).toEqual(['text-1']);

        expect((await fx.invoke('node_move', { nodes: 'text-1', to: 'board' }, 'chat')).lines).toEqual(['moved\tmain\tboard\tBoard\t1', 'item\ttext-1']);
        expect((await fx.canvasOnDisk('board')).texts.map((text) => text.id)).toEqual(['text-1']);
    });

    test('dry_run says what would move and writes nothing', async () => {
        const before = (await fx.onDisk()).rev;

        expect((await fx.invoke('node_move', { nodes: 'note-1', to: 'board', dry_run: true }, 'chat')).lines).toEqual([
            'would move\tmain\tboard\tBoard\t1',
            'item\tnote-1'
        ]);
        expect((await fx.onDisk()).rev).toBe(before);
        expect(ids(await fx.canvasOnDisk('main'))).toContain('note-1');
    });

    test('the same canvas, a view that is no canvas and a node on another canvas are refused', async () => {
        expect((await fx.invoke('node_move', { nodes: 'note-1', to: 'main' }, 'chat')).lines[0]).toStartWith('refused\tsame-view');
        expect((await fx.invoke('node_move', { nodes: 'note-1', to: 'sketch-1' }, 'chat')).lines[0]).toStartWith('refused\tnot-a-canvas');

        const elsewhere = await fx.invoke('node_move', { nodes: 'note-1', to: 'main', view: 'board' }, 'chat');
        expect(elsewhere.lines[0]).toStartWith('refused\tunknown-node\tnote-1 is not on board');
        expect(elsewhere.lines).toContain('on\tnote-1\tmain\tname that canvas with view');
    });
});
