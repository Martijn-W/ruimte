import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ProjectSavePayloadSchema, storedViewsOf, type ProjectCanvasView, type ProjectDocument, type ProjectNode, type ProjectView } from '@ruimte/contracts';
import type { StoreApi } from 'zustand';
import type { CameraHistory } from '@/canvas-model/camera-history';
import { viewIdsIn } from '@/layout/split';
import { historyOf, setHistory } from './camera-history';
import { defaultCanvases, focusedCanvas, type CanvasState } from './canvas';
import { useDocument } from './document';

function view(id: string, nodes: ProjectCanvasView['nodes'] = []): ProjectCanvasView {
    return {
        kind: 'canvas',
        id,
        name: id,
        nodes,
        texts: [],
        edges: [],
        layouts: []
    };
}

function node(id: string, x = 0, y = 0): ProjectCanvasView['nodes'][number] {
    return { id, kind: 'terminal', title: id, x, y, w: 100, h: 80 };
}

function document(views: ProjectCanvasView[]): ProjectDocument {
    return { version: 3, rev: 1, name: 'p', color: '#000', views };
}

function canvasAt(at: number): ProjectCanvasView {
    return useDocument.getState().views[at] as ProjectCanvasView;
}

/* An editor is made when its view goes into a cell and gets its size a frame later, from the cell. */
function measure(): void {
    return focusedCanvas().getState().setViewport({ w: 800, h: 600 });
}

beforeEach(() => {
    useDocument.getState().load(document([view('a', [node('n1', 40, 40)]), view('b', [node('n2', 900, 900)])]), {
        activeViewId: 'a',
        views: {
            a: { camera: { center: { x: 399, y: 298 }, zoom: 1 }, focusedNodeId: null },
            b: { camera: { center: { x: 196.5, y: 146 }, zoom: 2 }, focusedNodeId: null }
        }
    });
    measure();
});

describe('loading a project', () => {
    test('a reload keeps local state only for views still in the list and the latest copies in the trash', () => {
        const local = useDocument.getState().exportLocal();
        useDocument.getState().trashView('b');
        useDocument.getState().trashView('a');
        const renamed = { ...view('b'), name: 'Renamed' };
        const camera = { camera: { center: { x: 70, y: 30 }, zoom: 2 }, focusedNodeId: null };
        useDocument.getState().reload(document([view('c'), renamed, view('d')]), {
            activeViewId: 'd',
            views: { ...local.views, c: camera, gone: camera }
        });

        const state = useDocument.getState();
        expect(state.views.map((entry) => entry.id)).toEqual(['c', 'd']);
        expect(state.viewLocal).toEqual({ c: camera });
        expect(state.trashed.map((entry) => entry.view)).toEqual([renamed]);
    });

    test('an empty project stays empty until its first canvas is added', () => {
        useDocument.getState().load(document([]), { activeViewId: null, views: {} });
        expect(useDocument.getState().views).toEqual([]);
        expect(useDocument.getState().activeViewId).toBeNull();
        expect(useDocument.getState().layout).toBeNull();
        expect(useDocument.getState().exportViews()).toEqual([]);

        const id = useDocument.getState().addCanvasView('Canvas');
        expect(useDocument.getState().activeViewId).toBe(id);
        expect(viewIdsIn(useDocument.getState().layout!)).toEqual([id]);
        expect(useDocument.getState().views).toHaveLength(1);
        expect(canvasAt(0).nodes).toEqual([]);
    });

    test('the first view is on the canvas with its own camera, and the rest waits in the document', () => {
        expect(useDocument.getState().activeViewId).toBe('a');
        expect(focusedCanvas().getState().order).toEqual(['n1']);
        expect(focusedCanvas().getState().camera).toEqual({ x: 1, y: 2, zoom: 1 });
        expect(useDocument.getState().views.map((each) => each.id)).toEqual(['a', 'b']);
    });

    test('a view of its own comes back as the one that was open', () => {
        const views = [view('a'), { kind: 'browser' as const, id: 'page', name: 'Page', url: 'https://bas.dev' }];
        useDocument.getState().load({ version: 3, rev: 1, name: 'p', color: '#000', views }, { activeViewId: 'a', views: {} });
        useDocument.getState().setActiveView('page');
        const local = useDocument.getState().exportLocal();
        expect(local.activeViewId).toBe('page');
        useDocument.getState().load({ version: 3, rev: 1, name: 'p', color: '#000', views }, local);
        expect(useDocument.getState().activeViewId).toBe('page');
        expect(useDocument.getState().bodyFocused).toBe(true);
    });

    test('the view the machine had open wins over the first one, and a view that is gone falls back', () => {
        useDocument.getState().load(document([view('a'), view('b')]), { activeViewId: 'b', views: {} });
        expect(useDocument.getState().activeViewId).toBe('b');
        useDocument.getState().load(document([view('a'), view('b')]), { activeViewId: 'gone', views: {} });
        expect(useDocument.getState().activeViewId).toBe('a');
    });
});

describe('switching views', () => {
    test('the canvas is written back before the next one loads, and nothing moves', () => {
        focusedCanvas().getState().select(['n1']);
        focusedCanvas().getState().moveSelected(16, 16);
        useDocument.getState().setActiveView('b');

        expect(focusedCanvas().getState().order).toEqual(['n2']);
        expect(canvasAt(0).nodes[0]).toMatchObject({ id: 'n1', x: 56, y: 56 });

        useDocument.getState().setActiveView('a');
        expect(focusedCanvas().getState().nodes.n1).toMatchObject({ x: 56, y: 56 });
    });

    test('the camera of a view comes back, and the undo history does not travel with it', () => {
        focusedCanvas().getState().panBy(10, 10);
        useDocument.getState().setActiveView('b');
        measure();
        expect(focusedCanvas().getState().camera).toEqual({ x: 7, y: 8, zoom: 2 });
        expect(focusedCanvas().getState().past).toEqual([]);

        useDocument.getState().setActiveView('a');
        measure();
        expect(focusedCanvas().getState().camera).toEqual({ x: 11, y: 12, zoom: 1 });
    });

    test('the locks of a view come back after a switch and a reload', () => {
        focusedCanvas().getState().toggleLock('move');
        useDocument.getState().setActiveView('b');
        expect(focusedCanvas().getState().locks.move).toBe(false);

        useDocument.getState().setActiveView('a');
        expect(focusedCanvas().getState().locks).toEqual({ pan: false, zoom: false, move: true, resize: false });

        const local = useDocument.getState().exportLocal();
        useDocument.getState().load(document([view('a'), view('b')]), local);
        expect(focusedCanvas().getState().locks.move).toBe(true);
    });

    test('a switch is no edit of the document, adding a view is', () => {
        const before = useDocument.getState().edits;
        useDocument.getState().setActiveView('b');
        expect(useDocument.getState().edits).toBe(before);
        useDocument.getState().addCanvasView('Third');
        expect(useDocument.getState().edits).toBe(before + 1);
        expect(useDocument.getState().activeViewId).toBe(useDocument.getState().views[2]!.id);
    });
});

describe('a view an agent asked for', () => {
    test('takes the focused cell and says what stood there, so the toast can put it back, and is no edit', () => {
        const before = useDocument.getState().edits;
        const shown = useDocument.getState().showView('b')!;
        expect(useDocument.getState().activeViewId).toBe('b');
        expect(shown.replaced).toBe('a');
        useDocument.getState().undoShowView(shown);
        expect(useDocument.getState().activeViewId).toBe('a');
        expect(useDocument.getState().edits).toBe(before);
    });

    test('the view already in front is nothing to show, and a view this document has not got is ignored', () => {
        expect(useDocument.getState().showView('a')).toBeNull();
        expect(useDocument.getState().showView('gone')).toBeNull();
        expect(useDocument.getState().activeViewId).toBe('a');
    });

    test('a view standing in another cell takes the focus instead of appearing twice', () => {
        useDocument.getState().splitFocused('right', 'b');
        expect(useDocument.getState().activeViewId).toBe('b');
        const shown = useDocument.getState().showView('a')!;
        expect(useDocument.getState().activeViewId).toBe('a');
        expect(shown.replaced).toBeNull();
        expect(viewIdsIn(useDocument.getState().layout!)).toEqual(['a', 'b']);
        useDocument.getState().undoShowView(shown);
        expect(useDocument.getState().activeViewId).toBe('b');
    });
});

describe('changing the list of views', () => {
    test('deleting the view that is open opens its neighbor', () => {
        useDocument.getState().deleteView('a');
        expect(useDocument.getState().views.map((each) => each.id)).toEqual(['b']);
        expect(useDocument.getState().activeViewId).toBe('b');
        expect(focusedCanvas().getState().order).toEqual(['n2']);
    });

    test('deleting the last view leaves an empty project with no active cell', () => {
        useDocument.getState().deleteView('a');
        useDocument.getState().deleteView('b');
        expect(useDocument.getState().views).toEqual([]);
        expect(useDocument.getState().activeViewId).toBeNull();
        expect(useDocument.getState().layout).toBeNull();
        const local = useDocument.getState().exportLocal();
        useDocument.getState().load({ ...document([]), views: useDocument.getState().exportViews() }, local);
        expect(useDocument.getState().views).toEqual([]);
        expect(useDocument.getState().layout).toBeNull();
    });

    test('deleting the last openable view keeps dividers without creating a replacement canvas', () => {
        useDocument.getState().load({ ...document([view('a')]), views: [view('a'), { kind: 'subheader', id: 'heading', name: 'Agents' }] }, null);
        useDocument.getState().deleteView('a');
        expect(useDocument.getState().views).toEqual([{ kind: 'subheader', id: 'heading', name: 'Agents' }]);
        expect(useDocument.getState().activeViewId).toBeNull();
        expect(useDocument.getState().layout).toBeNull();

        const id = useDocument.getState().addCanvasView('Canvas');
        expect(useDocument.getState().activeViewId).toBe(id);
    });

    test('a duplicate lands next to its original with new ids and no session to resume', () => {
        focusedCanvas().getState().updateNode('n1', { resume: 'session-1' });
        const copyId = useDocument.getState().duplicateView('a');
        expect(useDocument.getState().views.map((each) => each.id)).toEqual(['a', copyId!, 'b']);
        const copy = canvasAt(1);
        expect(copy.name).toBe('a copy');
        expect(copy.nodes[0]!.id).not.toBe('n1');
        expect(copy.nodes[0]!.resume).toBeUndefined();
    });

    test('a view keeps the icon a person picked until it is handed back, and handing back one it never had claims no edit', () => {
        const before = useDocument.getState().edits;
        useDocument.getState().setViewIcon('a', null);
        expect(useDocument.getState().edits).toBe(before);
        useDocument.getState().setViewIcon('a', { kind: 'lucide', value: 'rocket' });
        expect(useDocument.getState().views[0]).toMatchObject({ icon: { kind: 'lucide', value: 'rocket' } });
        expect(useDocument.getState().edits).toBe(before + 1);

        useDocument.getState().setViewIcon('a', null);
        expect(canvasAt(0).icon).toBeUndefined();
    });

    test('a flag is an edit, one that changes nothing is not, and loading a document takes its flags', () => {
        const before = useDocument.getState().edits;
        useDocument.getState().setFlags(['a', 'n1'], 'red');
        expect(useDocument.getState().flags).toEqual({ a: 'red', n1: 'red' });
        expect(useDocument.getState().edits).toBe(before + 1);
        useDocument.getState().setFlags(['a'], 'red');
        expect(useDocument.getState().edits).toBe(before + 1);
        useDocument.getState().load({ ...document([]), flags: { b: 'blue' } }, null);
        expect(useDocument.getState().flags).toEqual({ b: 'blue' });
    });

    test('reordering writes the order into the document', () => {
        useDocument.getState().moveView('b', 0);
        expect(useDocument.getState().views.map((each) => each.id)).toEqual(['b', 'a']);
    });

    test('a node moved to another view keeps its id and leaves its lines behind', () => {
        focusedCanvas().getState().addText({ x: 0, y: 0 });
        const noteId = focusedCanvas().getState().addNode('note', { x: 200, y: 200 })!;
        focusedCanvas().getState().addEdge('n1', noteId);
        expect(focusedCanvas().getState().edges).toMatchObject([{ from: 'n1', to: noteId }]);
        useDocument.getState().moveNodeToView('n1', 'b');

        expect(focusedCanvas().getState().order).toEqual([noteId]);
        expect(focusedCanvas().getState().edges).toEqual([]);
        expect(canvasAt(1).nodes.map((each) => each.id)).toEqual(['n2', 'n1']);
    });

    test('a node moved onto the canvas in front lands in its editor', () => {
        useDocument.getState().moveNodeToView('n1', 'b');
        useDocument.getState().moveNodeToView('n1', 'a');

        expect(focusedCanvas().getState().order).toEqual(['n1']);
        expect(useDocument.getState().exportViews()[0]).toMatchObject({ id: 'a', nodes: [{ id: 'n1' }] });
        expect(useDocument.getState().exportViews()[1]).toMatchObject({ id: 'b', nodes: [{ id: 'n2' }] });
    });
});

describe('items moved to another canvas', () => {
    function group(id: string, x: number, y: number, memberIds: string[]): ProjectNode {
        return { id, kind: 'group', title: id, x, y, w: 600, h: 400, memberIds };
    }

    function rich(): ProjectDocument {
        return document([
            {
                ...view('a', [node('n1', 0, 0), node('n2', 200, 0), node('n3', 400, 0), group('g1', -20, -20, ['n2', 'n3']), node('stay', 0, 600)]),
                texts: [{ id: 't1', x: 10, y: 300, text: 'hi', size: 16 }],
                edges: [
                    { id: 'e-along', from: 'n1', to: 'n2' },
                    { id: 'e-cut', from: 'n1', to: 'stay', role: 'target' }
                ]
            },
            view('b', [node('far', 900, 900)])
        ]);
    }

    /* An editor keeps texts, lines and edges by id, so only the stacking of the nodes has an order to compare. */
    function settledViews(): ProjectView[] {
        const byId = <T extends { id: string }>(items: readonly T[]): T[] => [...items].sort((left, right) => left.id.localeCompare(right.id));
        return useDocument
            .getState()
            .exportViews()
            .map((each) =>
                each.kind === 'canvas'
                    ? { ...each, texts: byId(each.texts), edges: byId(each.edges), ...(each.lines ? { lines: byId(each.lines) } : {}) }
                    : each
            );
    }

    function nudge(store: StoreApi<CanvasState>, id: string, dx: number, dy: number): void {
        store.getState().select([id]);
        store.getState().moveSelected(dx, dy, true);
        store.getState().settleMove();
    }

    function nodeIdsOf(viewId: string): string[] {
        const found = useDocument
            .getState()
            .exportViews()
            .find((each) => each.id === viewId) as ProjectCanvasView | undefined;
        return found?.nodes.map((each) => each.id) ?? [];
    }

    beforeEach(() => {
        useDocument.getState().load(rich(), { activeViewId: 'a', views: {} });
        measure();
    });

    test('go in one write with their ids, lines between them and beside what the target has, and cut lines are named', () => {
        const before = useDocument.getState().edits;
        const moved = useDocument.getState().moveItemsToView('a', ['n1', 'n2', 't1'], { viewId: 'b' })!;

        expect(useDocument.getState().edits).toBe(before + 1);
        expect(moved.nodeIds).toEqual(['n1', 'n2']);
        expect(moved.textIds).toEqual(['t1']);
        expect(moved.edgeIds).toEqual(['e-along']);
        expect(moved.droppedEdges.map((edge) => edge.id)).toEqual(['e-cut']);
        expect(focusedCanvas().getState().order).toEqual(['n3', 'g1', 'stay']);
        expect(focusedCanvas().getState().nodes.g1?.memberIds).toEqual(['n3']);
        expect(focusedCanvas().getState().edges).toEqual([]);
        expect(nodeIdsOf('b')).toEqual(['far', 'n1', 'n2']);
        const target = useDocument.getState().views[1] as ProjectCanvasView;
        expect(target.edges.map((edge) => edge.id)).toEqual(['e-along']);
        // Right of what stands there, so nothing lands on the node already on it.
        expect(target.nodes.find((each) => each.id === 'n1')!.x).toBeGreaterThan(900 + 100);
    });

    test('a group goes with all it holds', () => {
        const moved = useDocument.getState().moveItemsToView('a', ['g1'], { viewId: 'b' })!;
        expect(moved.nodeIds.sort()).toEqual(['g1', 'n2', 'n3']);
        expect(moved.droppedEdges.map((edge) => edge.id)).toEqual(['e-along']);
    });

    test('a new canvas is made in the same write, under the source, and the source stays in front', () => {
        const before = useDocument.getState().edits;
        const moved = useDocument.getState().moveItemsToView('a', ['n1'], { newCanvas: { id: 'fresh', name: 'Split off' } })!;
        expect(moved.created).toBe(true);
        expect(useDocument.getState().edits).toBe(before + 1);
        expect(useDocument.getState().views.map((each) => each.id)).toEqual(['a', 'fresh', 'b']);
        expect(useDocument.getState().activeViewId).toBe('a');
        // An empty target keeps the places.
        expect((useDocument.getState().views[1] as ProjectCanvasView).nodes).toMatchObject([{ id: 'n1', x: 0, y: 0 }]);
    });

    test('nothing moves to the same canvas, a hidden or unknown one, or for an id the source has not got', () => {
        expect(useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'a' })).toBeNull();
        expect(useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'nowhere' })).toBeNull();
        expect(useDocument.getState().moveItemsToView('a', ['ghost'], { viewId: 'b' })).toBeNull();
        expect(nodeIdsOf('a')).toEqual(['n1', 'n2', 'n3', 'g1', 'stay']);
    });

    test('an undo on the source never brings a moved node back, and one on the target never takes it away', () => {
        nudge(focusedCanvas(), 'stay', 10, 0);
        useDocument.getState().splitFocused('right', 'b');
        const target = defaultCanvases.peek('b')!;
        nudge(target, 'far', 10, 0);
        useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' });
        const source = defaultCanvases.peek('a')!;

        source.getState().undo();
        target.getState().undo();

        expect(source.getState().nodes.n1).toBeUndefined();
        expect(source.getState().nodes.stay).toMatchObject({ x: 0 });
        expect(target.getState().nodes.n1).toBeDefined();
        expect(target.getState().nodes.far).toMatchObject({ x: 900 });
    });

    test('a node maximized on the source lets go of the full screen when it leaves', () => {
        focusedCanvas().getState().toggleMaximizedNode('n1');
        useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' });
        expect(focusedCanvas().getState().maximizedId).toBeNull();
    });

    test('lands in the editor of a target on screen, which keeps its history', () => {
        useDocument.getState().splitFocused('right', 'b');
        const target = defaultCanvases.peek('b')!;
        nudge(target, 'far', 10, 0);
        const depth = target.getState().past.length;
        useDocument.getState().moveItemsToView('a', ['n1', 'n2'], { viewId: 'b' });

        expect(target.getState().order).toEqual(['far', 'n1', 'n2']);
        expect(target.getState().past).toHaveLength(depth);
        expect(nodeIdsOf('a')).toEqual(['n3', 'g1', 'stay']);
    });

    test('an undo puts both canvases back exactly, even into a canvas that is not on screen', () => {
        const before = settledViews();
        const moved = useDocument.getState().moveItemsToView('a', ['n1', 'n2', 't1'], { viewId: 'b' })!;

        expect(useDocument.getState().restoreMovedItems(moved)).toEqual({ restored: true });
        expect(settledViews()).toEqual(before);
        expect(focusedCanvas().getState().order).toEqual(['n1', 'n2', 'n3', 'g1', 'stay']);
    });

    test('an undo puts a text back under the one that overlaps it, and a line and an edge where they stood', () => {
        const overlapping = document([
            {
                ...view('a', [node('n1', 0, 0), node('n2', 200, 0), node('n3', 400, 0)]),
                texts: [
                    { id: 'under', x: 10, y: 300, text: 'under', size: 16 },
                    { id: 'over', x: 14, y: 304, text: 'over', size: 16 }
                ],
                lines: [
                    { id: 'l1', x: 0, y: 500, endX: 100, endY: 500, stroke: 'red', strokeWidth: 2, strokeStyle: 'solid', arrowEnd: false },
                    { id: 'l2', x: 0, y: 520, endX: 100, endY: 520, stroke: 'red', strokeWidth: 2, strokeStyle: 'solid', arrowEnd: false }
                ],
                edges: [
                    { id: 'e1', from: 'n1', to: 'n2' },
                    { id: 'e2', from: 'n2', to: 'n3' }
                ]
            },
            view('b', [])
        ]);
        useDocument.getState().load(overlapping, { activeViewId: 'a', views: {} });
        const source = (): ProjectView => useDocument.getState().exportViews()[0]!;
        const before = source();
        const moved = useDocument.getState().moveItemsToView('a', ['under', 'l1', 'n1', 'n2'], { viewId: 'b' })!;

        expect(useDocument.getState().restoreMovedItems(moved)).toEqual({ restored: true });
        expect(source()).toEqual(before);
    });

    test('an undo puts both canvases back exactly with both on screen', () => {
        useDocument.getState().splitFocused('right', 'b');
        const before = settledViews();
        const moved = useDocument.getState().moveItemsToView('a', ['g1'], { viewId: 'b' })!;

        expect(useDocument.getState().restoreMovedItems(moved)).toEqual({ restored: true });
        expect(settledViews()).toEqual(before);
    });

    test('an undo takes the canvas made for the move along while it is empty', () => {
        const moved = useDocument.getState().moveItemsToView('a', ['n1'], { newCanvas: { id: 'fresh', name: 'Split off' } })!;
        expect(useDocument.getState().restoreMovedItems(moved)).toEqual({ restored: true });
        expect(useDocument.getState().views.map((each) => each.id)).toEqual(['a', 'b']);
    });

    test('an undo still holds after a change it does not touch, such as a moved chat renaming itself', () => {
        const moved = useDocument.getState().moveItemsToView('a', ['n1', 'n2'], { viewId: 'b' })!;
        useDocument.getState().renameNodeOnView('b', 'n1', 'Renamed', 'auto');
        nudge(focusedCanvas(), 'stay', 0, 40);

        expect(useDocument.getState().restoreMovedItems(moved)).toEqual({ restored: true });
        expect(focusedCanvas().getState().nodes.n1).toMatchObject({ title: 'Renamed', x: 0, y: 0 });
        expect(focusedCanvas().getState().nodes.stay).toMatchObject({ y: 640 });
    });

    test('an undo is stale once what it would put back changed', () => {
        useDocument.getState().splitFocused('right', 'b');
        const target = defaultCanvases.peek('b')!;
        const moved = useDocument.getState().moveItemsToView('a', ['n1', 'n2'], { viewId: 'b' })!;
        nudge(target, 'n1', 40, 0);

        expect(useDocument.getState().restoreMovedItems(moved)).toMatchObject({ restored: false });
        expect(nodeIdsOf('a')).toEqual(['n3', 'g1', 'stay']);
    });

    test('an undo is stale once the other end of a cut line is gone, or a line was drawn to what moved', () => {
        const first = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
        focusedCanvas().getState().select(['stay']);
        focusedCanvas().getState().deleteSelected();
        expect(useDocument.getState().restoreMovedItems(first)).toMatchObject({ restored: false });

        useDocument.getState().load(rich(), { activeViewId: 'a', views: {} });
        const second = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
        useDocument.getState().setActiveView('b');
        focusedCanvas().getState().addEdge('n1', 'far');
        expect(useDocument.getState().restoreMovedItems(second)).toMatchObject({ restored: false });
    });

    test('an old single node move goes the same way, keeping the history of the source', () => {
        nudge(focusedCanvas(), 'stay', 10, 0);
        useDocument.getState().moveNodeToView('n1', 'b');
        expect(focusedCanvas().getState().past.length).toBeGreaterThan(0);
        expect(nodeIdsOf('b')).toEqual(['far', 'n1']);
    });

    describe('remembered as one step of both canvases', () => {
        const NOTE = { targetName: 'b', shared: { source: false, target: false } };

        function marks(store: StoreApi<CanvasState>, side: 'past' | 'future'): (string | undefined)[] {
            return store.getState()[side].map((step) => step.crossMove);
        }

        test('both canvases on screen keep their past and get the step on top, as the canvas the move left', () => {
            useDocument.getState().splitFocused('right', 'b');
            const source = defaultCanvases.peek('a')!;
            const target = defaultCanvases.peek('b')!;
            nudge(source, 'stay', 10, 0);
            nudge(target, 'far', 10, 0);
            const moved = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
            const id = useDocument.getState().noteCrossMove({ ...NOTE, moved });

            expect(marks(source, 'past')).toEqual([undefined, id]);
            expect(marks(target, 'past')).toEqual([undefined, id]);
            expect(useDocument.getState().crossMoves).toMatchObject([{ id, undone: false, unheld: [] }]);
            // An older step of the source no longer holds what moved, and the step of the move is what stands there now.
            expect(source.getState().past[0]!.nodes.n1).toBeUndefined();
            expect(source.getState().past[1]!.nodes).toBe(source.getState().nodes);
            expect(target.getState().past[1]!.nodes.n1).toBeDefined();
        });

        test('a step put back by the canvas alone changes nothing and leaves no mark on the canvas', () => {
            const moved = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
            useDocument.getState().noteCrossMove({ ...NOTE, moved });
            const source = focusedCanvas();
            const before = source.getState().nodes;

            source.getState().undo();

            expect(source.getState().nodes).toBe(before);
            expect('crossMove' in source.getState()).toBe(false);
        });

        test('a change by another writer leaves the mark on its step', () => {
            const moved = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
            const id = useDocument.getState().noteCrossMove({ ...NOTE, moved });
            const source = focusedCanvas();
            source.getState().applyExternal({
                nodes: [node('new', 2000, 0)],
                texts: [],
                edges: [],
                removed: { nodes: [], texts: [], edges: [] },
                order: [...source.getState().order, 'new'],
                layouts: null
            });

            expect(marks(source, 'past')).toEqual([id]);
            expect(source.getState().past[0]!.nodes.new).toBeDefined();
        });

        test('a target in no cell is noted instead, since it has no history', () => {
            const moved = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
            const id = useDocument.getState().noteCrossMove({ ...NOTE, moved });

            expect(marks(focusedCanvas(), 'past')).toEqual([id]);
            expect(useDocument.getState().crossMoves).toMatchObject([{ id, unheld: ['b'] }]);
        });

        test('a canvas that lost its history before the move reached the file is noted once it does', () => {
            useDocument.getState().splitFocused('right', 'b');
            const source = defaultCanvases.peek('a')!;
            const moved = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
            const id = useDocument.getState().noteCrossMove({ ...NOTE, moved });
            expect(useDocument.getState().crossMoves).toMatchObject([{ id, unheld: [] }]);
            // As a canvas comes back in a cell after it left one.
            source.getState().loadView(
                useDocument
                    .getState()
                    .exportViews()
                    .find((view) => view.id === 'a') as ProjectCanvasView,
                null
            );

            useDocument.getState().noteCrossMoveLanded(id);

            expect(useDocument.getState().crossMoves).toMatchObject([{ id, unheld: ['a'] }]);
        });

        test('what a canvas had to redo goes once the move reached the file, and stays for a move that is let go of', () => {
            const source = focusedCanvas();
            nudge(source, 'stay', 10, 0);
            source.getState().undo();
            const moved = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
            const id = useDocument.getState().noteCrossMove({ ...NOTE, moved });
            expect(source.getState().future).toHaveLength(1);

            useDocument.getState().forgetCrossMove(id);
            expect(source.getState().future).toHaveLength(1);
            expect(source.getState().future[0]).not.toHaveProperty('emptiedBy');

            const again = useDocument.getState().noteCrossMove({ ...NOTE, moved });
            useDocument.getState().noteCrossMoveLanded(again);
            expect(source.getState().future).toEqual([]);
        });

        describe('with a move of the selection under way, which set the redo history aside', () => {
            function dragging() {
                const source = focusedCanvas();
                nudge(source, 'stay', 10, 0);
                source.getState().undo();
                const moved = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
                const id = useDocument.getState().noteCrossMove({ ...NOTE, moved });
                source.getState().select(['stay']);
                source.getState().moveSelected(10, 0, true);
                expect(source.getState().future).toEqual([]);

                return { source, id };
            }

            test('taking it back does not bring back what a move that reached the file emptied', () => {
                const { source, id } = dragging();
                useDocument.getState().noteCrossMoveLanded(id);

                source.getState().takeBackMove();

                expect(source.getState().future).toEqual([]);
            });

            test('taking it back brings the redo history back for a move that is let go of', () => {
                const { source, id } = dragging();
                useDocument.getState().forgetCrossMove(id);

                source.getState().takeBackMove();

                expect(source.getState().future).toHaveLength(1);
                expect(source.getState().future[0]).not.toHaveProperty('emptiedBy');
            });
        });

        test('a second move that is let go of leaves the first what it found to redo', () => {
            const source = focusedCanvas();
            nudge(source, 'stay', 10, 0);
            source.getState().undo();
            const first = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
            const id = useDocument.getState().noteCrossMove({ ...NOTE, moved: first });
            const second = useDocument.getState().moveItemsToView('a', ['stay'], { viewId: 'b' })!;
            const other = useDocument.getState().noteCrossMove({ ...NOTE, moved: second });
            expect(useDocument.getState().restoreMovedItems(second)).toEqual({ restored: true });
            useDocument.getState().forgetCrossMove(other);

            useDocument.getState().noteCrossMoveLanded(id);

            expect(source.getState().future).toEqual([]);
        });

        test('a move made again leaves what there is to redo', () => {
            const source = focusedCanvas();
            const moved = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
            const id = useDocument.getState().noteCrossMove({ ...NOTE, moved });
            useDocument.getState().noteCrossMoveLanded(id);
            nudge(source, 'stay', 10, 0);
            source.getState().undo();
            expect(useDocument.getState().restoreMovedItems(moved)).toEqual({ restored: true });
            useDocument.getState().noteCrossMoveUndone(id);

            const again = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' }, moved.offset)!;
            useDocument.getState().noteCrossMove({ ...NOTE, moved: again }, id);

            expect(marks(source, 'future')).toEqual([undefined]);
            expect(source.getState().future[0]).not.toHaveProperty('emptiedBy');
        });

        test('taken back, the step goes to the future of both, and made again it returns to their past', () => {
            useDocument.getState().splitFocused('right', 'b');
            const source = defaultCanvases.peek('a')!;
            const target = defaultCanvases.peek('b')!;
            const moved = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
            const id = useDocument.getState().noteCrossMove({ ...NOTE, moved });
            nudge(target, 'far', 10, 0);

            expect(useDocument.getState().restoreMovedItems(moved)).toEqual({ restored: true });
            useDocument.getState().noteCrossMoveUndone(id);
            expect(marks(source, 'past')).toEqual([]);
            expect(marks(source, 'future')).toEqual([id]);
            // The step under a newer one of the target leaves its past all the same.
            expect(marks(target, 'past')).toEqual([undefined]);
            expect(marks(target, 'future')).toEqual([id]);
            expect(useDocument.getState().crossMoves).toMatchObject([{ id, undone: true }]);

            const again = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' }, moved.offset)!;
            expect(useDocument.getState().noteCrossMove({ ...NOTE, moved: again }, id)).toBe(id);
            expect(marks(source, 'past')).toEqual([id]);
            expect(marks(source, 'future')).toEqual([]);
            expect(marks(target, 'past')).toEqual([undefined, id]);
            expect(marks(target, 'future')).toEqual([]);
            expect(useDocument.getState().crossMoves).toMatchObject([{ id, undone: false, moved: again }]);
        });

        test('a forgotten move leaves every history and the list', () => {
            useDocument.getState().splitFocused('right', 'b');
            const moved = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
            const id = useDocument.getState().noteCrossMove({ ...NOTE, moved });
            nudge(defaultCanvases.peek('b')!, 'far', 10, 0);

            useDocument.getState().forgetCrossMove(id);

            expect(marks(defaultCanvases.peek('a')!, 'past')).toEqual([]);
            expect(marks(defaultCanvases.peek('b')!, 'past')).toEqual([undefined]);
            expect(useDocument.getState().crossMoves).toEqual([]);
        });

        test('a project that is loaded again remembers no move', () => {
            const moved = useDocument.getState().moveItemsToView('a', ['n1'], { viewId: 'b' })!;
            useDocument.getState().noteCrossMove({ ...NOTE, moved });

            useDocument.getState().load(rich(), { activeViewId: 'a', views: {} });

            expect(useDocument.getState().crossMoves).toEqual([]);
        });
    });
});

describe('a node and a view of its own', () => {
    test('a promoted node keeps its id and loses the lines it was part of', () => {
        focusedCanvas().getState().addText({ x: 0, y: 0 });
        const noteId = focusedCanvas().getState().addNode('note', { x: 200, y: 200 })!;
        focusedCanvas().getState().addEdge('n1', noteId);
        expect(focusedCanvas().getState().edges).toMatchObject([{ from: 'n1', to: noteId }]);

        const viewId = useDocument.getState().openAsView('n1');
        expect(viewId).toBe('n1');
        expect(useDocument.getState().activeViewId).toBe('n1');
        expect(useDocument.getState().views.map((each) => each.id)).toEqual(['a', 'n1', 'b']);
        expect(useDocument.getState().views[1]).toMatchObject({ kind: 'terminal', name: 'n1' });
        // The canvas it left keeps the text, without the line that ran to the node.
        const left = useDocument.getState().views[0] as ProjectCanvasView;
        expect(left.nodes.map((node) => node.id)).toEqual([noteId]);
        expect(left.edges).toEqual([]);
        expect(left.texts).toHaveLength(1);
    });

    test('the keyboard starts in the body of a view of its own and the canvas keeps its own state', () => {
        useDocument.getState().openAsView('n1');
        expect(useDocument.getState().bodyFocused).toBe(true);
        useDocument.getState().setActiveView('b');
        expect(useDocument.getState().bodyFocused).toBe(false);
    });

    test('a view put back on a canvas becomes a node there, selected, under the same id', () => {
        useDocument.getState().openAsView('n1');
        expect(useDocument.getState().putOnCanvas('n1', 'a')).toBe(true);
        expect(useDocument.getState().views.map((each) => each.id)).toEqual(['a', 'b']);
        expect(useDocument.getState().activeViewId).toBe('a');
        expect(focusedCanvas().getState().order).toEqual(['n1']);
        expect(focusedCanvas().getState().selection).toEqual(['n1']);
        expect(focusedCanvas().getState().nodes.n1).toMatchObject({ id: 'n1', kind: 'terminal', title: 'n1' });
    });

    test('a view put on a canvas that stands in another cell lands in its editor and leaves the grid', () => {
        const shell = useDocument.getState().addStandaloneView({ kind: 'terminal', name: 'Shell', node: {} });
        useDocument.getState().setActiveView('a');
        useDocument.getState().splitFocused('right', shell);
        expect(useDocument.getState().putOnCanvas(shell, 'a')).toBe(true);
        expect(viewIdsIn(useDocument.getState().layout!)).toEqual(['a']);
        expect(useDocument.getState().activeViewId).toBe('a');
        expect(focusedCanvas().getState().order).toEqual(['n1', shell]);
        expect((useDocument.getState().exportViews()[0] as ProjectCanvasView).nodes.map((each) => each.id)).toEqual(['n1', shell]);
    });

    test('a view put on a canvas from a tab hands its tab to the canvas', () => {
        const shell = useDocument.getState().addStandaloneView({ kind: 'terminal', name: 'Shell', node: {} });
        useDocument.getState().dropLooseAsTab('/p/notes.md', useDocument.getState().layout!.focus, 0);
        expect(useDocument.getState().putOnCanvas(shell, 'a')).toBe(true);
        expect(useDocument.getState().layout!.columns[0]!.cells[0]).toMatchObject({ viewId: 'a', tabs: ['/p/notes.md', 'a'] });
        expect(focusedCanvas().getState().order).toEqual(['n1', shell]);
    });

    test('what a node carries travels both ways', () => {
        focusedCanvas().getState().updateNode('n1', { cwd: '/repo/apps', command: 'bun dev' });
        useDocument.getState().openAsView('n1');
        expect(useDocument.getState().views[1]).toMatchObject({ node: { cwd: '/repo/apps', command: 'bun dev' } });
        useDocument.getState().putOnCanvas('n1', 'a');
        expect(focusedCanvas().getState().nodes.n1).toMatchObject({ cwd: '/repo/apps', command: 'bun dev' });
    });

    test('only a session can leave the canvas, and a view of its own is not duplicated', () => {
        focusedCanvas().getState().addNode('group', { x: 0, y: 0 });
        const groupId = focusedCanvas().getState().selection[0]!;
        expect(useDocument.getState().openAsView(groupId)).toBeNull();
        useDocument.getState().openAsView('n1');
        expect(useDocument.getState().duplicateView('n1')).toBeNull();
    });

    test('a new standalone view opens on the spot and carries what it was made with', () => {
        const id = useDocument.getState().addStandaloneView({ kind: 'chat', name: 'Claude', node: { provider: 'claude', providerFixed: true } });
        expect(useDocument.getState().activeViewId).toBe(id);
        expect(useDocument.getState().views.at(-1)).toMatchObject({ kind: 'chat', name: 'Claude', node: { provider: 'claude' } });
        useDocument.getState().updateStandalone(id, { cwd: '/repo' });
        expect(useDocument.getState().views.at(-1)).toMatchObject({ node: { cwd: '/repo', provider: 'claude' } });
    });

    test('a later chat of a design view keeps what changes in the design list of chats, beside what it carried', () => {
        const design = { kind: 'design', id: 'd1', name: 'Landing', path: 'landing', node: {}, chats: [{ id: 'later-1', name: 'Second', node: {}, extra: 1 }] };
        useDocument.getState().load(document([view('a'), design as unknown as ProjectCanvasView]), { activeViewId: 'a', views: {} });
        useDocument.getState().updateStandalone('later-1', { cwd: '/repo/wt', url: 'https://ignored' });
        expect(useDocument.getState().views[1]).toMatchObject({ node: {}, chats: [{ id: 'later-1', node: { cwd: '/repo/wt' }, extra: 1 }] });
        expect(useDocument.getState().views[1]).not.toHaveProperty(['chats', 0, 'node', 'url']);
    });
});

describe('what a save would write', () => {
    test('the canvas on screen is folded back into the view it belongs to', () => {
        focusedCanvas().getState().addNode('chat', { x: 0, y: 0 });
        const views = useDocument.getState().exportViews() as ProjectCanvasView[];
        expect(views[0]!.nodes).toHaveLength(2);
        expect(views[1]!.nodes.map((each) => each.id)).toEqual(['n2']);
    });

    test('who made a view survives the trip through the editor, so a save never drops it', () => {
        const views: ProjectCanvasView[] = [{ ...view('a', [node('n1')]), createdBy: 'term-1' }, view('b')];
        useDocument.getState().load(document(views), { activeViewId: 'a', views: {} });
        focusedCanvas().getState().addNode('note', { x: 0, y: 0 });
        expect(useDocument.getState().exportViews()[0]).toMatchObject({ createdBy: 'term-1' });
    });

    test('the local file carries every view that was visited, with the live camera for the open one', () => {
        focusedCanvas().getState().panBy(4, 4);
        const local = useDocument.getState().exportLocal();
        expect(local.activeViewId).toBe('a');
        expect(local.views.a).toEqual({ camera: { center: { x: 395, y: 294 }, zoom: 1 }, focusedNodeId: null });
        expect(local.views.b).toEqual({ camera: { center: { x: 196.5, y: 146 }, zoom: 2 }, focusedNodeId: null });
    });
});

describe('a drawing view', () => {
    test('a new drawing opens on the spot and carries nothing but its name', () => {
        const id = useDocument.getState().addDrawingView('Sketch');
        expect(useDocument.getState().activeViewId).toBe(id);
        expect(useDocument.getState().views.at(-1)).toEqual({ kind: 'drawing', id, name: 'Sketch' });
        // It is not a canvas, so the canvas store lets go of the view it had.
        expect(focusedCanvas().getState().viewId).toBeNull();
        expect(useDocument.getState().bodyFocused).toBe(true);
    });

    test('a duplicate lands next to it under a new id, so the daemon can copy the file into it', () => {
        const id = useDocument.getState().addDrawingView('Sketch');
        const copyId = useDocument.getState().duplicateView(id);
        expect(copyId).not.toBe(id);
        expect(useDocument.getState().views.map((each) => each.id)).toEqual(['a', 'b', id, copyId!]);
        expect(useDocument.getState().views.at(-1)).toMatchObject({ kind: 'drawing', name: 'Sketch copy' });
    });

    test('it never becomes a node on a canvas: it is a file, not a session', () => {
        const id = useDocument.getState().addDrawingView('Sketch');
        expect(useDocument.getState().putOnCanvas(id, 'a')).toBe(false);
        expect(useDocument.getState().views.map((each) => each.id)).toContain(id);
    });

    test('deleting it takes its local state with it', () => {
        const id = useDocument.getState().addDrawingView('Sketch');
        useDocument.setState((state) => ({ viewLocal: { ...state.viewLocal, [id]: { camera: { center: { x: 17, y: 23 }, zoom: 2 }, focusedNodeId: null } } }));
        expect(useDocument.getState().exportLocal().views[id]).toBeDefined();
        useDocument.getState().deleteView(id);
        expect(useDocument.getState().viewLocal[id]).toBeUndefined();
        expect(useDocument.getState().exportLocal().views[id]).toBeUndefined();
    });
});

describe('a view in the trash', () => {
    afterEach(() => {
        useDocument.getState().purgeTrash();
    });

    test('leaves the list and the grid but stays in the file, and claims no edit until it is purged', () => {
        const edits = useDocument.getState().edits;
        expect(useDocument.getState().trashView('a')).toBe(true);
        expect(useDocument.getState().views.map((each) => each.id)).toEqual(['b']);
        expect(useDocument.getState().activeViewId).toBe('b');
        expect(
            useDocument
                .getState()
                .fileViews()
                .map((each) => each.id)
        ).toEqual(['a', 'b']);
        expect(useDocument.getState().edits).toBe(edits);

        useDocument.getState().purgeTrash('a');
        expect(
            useDocument
                .getState()
                .fileViews()
                .map((each) => each.id)
        ).toEqual(['b']);
        expect(useDocument.getState().edits).toBe(edits + 1);
        expect(useDocument.getState().restoreView('a')).toBe(false);
    });

    test('comes back in its place with its nodes, its camera and the grid it left', () => {
        focusedCanvas().getState().panBy(10, 0);
        const camera = focusedCanvas().getState().viewCamera();
        const layout = useDocument.getState().layout;
        useDocument.getState().trashView('a');
        expect(useDocument.getState().restoreView('a')).toBe(true);
        expect(useDocument.getState().views.map((each) => each.id)).toEqual(['a', 'b']);
        expect(useDocument.getState().layout).toBe(layout);
        expect(focusedCanvas().getState().order).toEqual(['n1']);
        expect(focusedCanvas().getState().viewCamera()).toEqual(camera);
        expect(useDocument.getState().trashed).toEqual([]);
    });

    test('opens in the focused cell when the grid moved on in the meantime', () => {
        const c = useDocument.getState().addCanvasView('c');
        useDocument.getState().setActiveView('a');
        useDocument.getState().trashView('a');
        useDocument.getState().setActiveView(c);
        useDocument.getState().restoreView('a');
        expect(useDocument.getState().activeViewId).toBe('a');
        expect(focusedCanvas().getState().order).toEqual(['n1']);
    });

    test('several go back into the file where each of them stood', () => {
        useDocument.getState().addCanvasView('c');
        const ids = useDocument.getState().views.map((each) => each.id);
        useDocument.getState().trashView('b');
        useDocument.getState().trashView('a');
        expect(
            useDocument
                .getState()
                .fileViews()
                .map((each) => each.id)
        ).toEqual(ids);
    });

    test('a merge keeps it out of the list and takes in what another writer changed on it', () => {
        useDocument.getState().trashView('a');
        const renamed = { ...view('a', [node('n1', 40, 40)]), name: 'Renamed' };
        useDocument.getState().applyMerge([renamed, view('b', [node('n2', 900, 900)])], {}, [], {});
        expect(useDocument.getState().views.map((each) => each.id)).toEqual(['b']);
        expect(useDocument.getState().trashed[0]!.view).toEqual(renamed);

        useDocument.getState().restoreView('a');
        expect(canvasAt(0).name).toBe('Renamed');
    });

    test('a merge without it lets it go, since another writer deleted it too', () => {
        useDocument.getState().trashView('a');
        useDocument.getState().applyMerge([view('b', [node('n2', 900, 900)])], {}, [], {});
        expect(useDocument.getState().trashed).toEqual([]);
        expect(useDocument.getState().restoreView('a')).toBe(false);
    });
});

describe('what a newer Ruimte wrote', () => {
    const hologram: ProjectNode = {
        id: 'holo',
        kind: 'unknown',
        title: 'Hologram',
        x: 300,
        y: 0,
        w: 100,
        h: 80,
        raw: { kind: 'hologram', id: 'holo', title: 'Hologram', x: 300, y: 0, w: 100, h: 80, beam: { lumens: [1, 2] } }
    };
    const timeline: ProjectView = { kind: 'unknown', id: 'timeline', name: 'Flow', raw: { kind: 'timeline', id: 'timeline', name: 'Flow', tracks: [] } };

    beforeEach(() => {
        const views = [timeline, view('a', [node('n1'), hologram])];
        useDocument.getState().load({ version: 3, rev: 1, name: 'p', color: '#000', views } as ProjectDocument, { activeViewId: 'timeline', views: {} });
        measure();
    });

    test('a view of an unknown kind never opens, so the canvas after it does', () => {
        expect(useDocument.getState().activeViewId).toBe('a');
        useDocument.getState().setActiveView('timeline');
        expect(useDocument.getState().activeViewId).toBe('a');
        expect(useDocument.getState().showView('timeline')).toBeNull();
    });

    test('an edit of the canvas keeps both entries, and what is sent is what the file held', () => {
        focusedCanvas().getState().addNode('note', { x: 0, y: 400 });
        const views = useDocument.getState().exportViews();
        expect(views[0]).toEqual(timeline);
        expect((views[1] as ProjectCanvasView).nodes[1]).toEqual(hologram);

        const sent = ProjectSavePayloadSchema.parse(JSON.parse(JSON.stringify({ projectId: 'p', baseRev: 1, content: { name: 'p', color: '#000', views } })));
        const stored = storedViewsOf(sent.content.views);
        expect(stored[0]).toEqual(timeline.raw);
        expect((stored[1] as { nodes: unknown[] }).nodes[1]).toEqual(hologram.raw);
    });

    test('a person may move or delete an unknown node, and nothing else about it changes', () => {
        const canvas = focusedCanvas().getState();
        canvas.renameNode('holo', 'Other');
        canvas.setNodeColor('holo', 'red');
        canvas.duplicateNode('holo');
        expect(focusedCanvas().getState().nodes.holo).toEqual(hologram);
        expect(focusedCanvas().getState().order).toEqual(['n1', 'holo']);

        focusedCanvas().getState().select(['holo']);
        focusedCanvas().getState().moveSelected(32, 48, true);
        focusedCanvas().getState().settleMove();
        expect(focusedCanvas().getState().nodes.holo).toEqual({ ...hologram, x: 336, y: 48 });
        const moved = storedViewsOf(useDocument.getState().exportViews())[1] as { nodes: unknown[] };
        expect(moved.nodes[1]).toEqual({ ...hologram.raw, x: 336, y: 48 });
        focusedCanvas().getState().deleteSelected();
        expect((useDocument.getState().exportViews()[1] as ProjectCanvasView).nodes.map((each) => each.id)).toEqual(['n1']);
    });

    test('a reload keeps the camera history of its views, a project that loads drops it', () => {
        const history: CameraHistory = { back: [{ camera: { x: 1, y: 2, zoom: 1 }, nodeId: null }], forward: [], at: null, burst: null };
        setHistory('a', history);
        useDocument.getState().reload(document([view('a'), view('b')]), { activeViewId: 'a', views: {} });
        expect(historyOf('a')).toBe(history);
        useDocument.getState().load(document([view('a'), view('b')]), { activeViewId: 'a', views: {} });
        expect(historyOf('a')).not.toBe(history);
    });
});
