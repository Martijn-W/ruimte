import { beforeEach, describe, expect, test } from 'bun:test';
import { AgentLineageStore } from '@adecore/agents/coordination';
import type { ChatItem, ProjectCanvasView } from '@ruimte/contracts';
import { ProjectIndex } from '../projects/project-index.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { ContextRefusal, ContextStore } from './context-store.ts';
import { openedChildSource } from './opened-child.ts';

/* Two parents side by side, each with a child, and a grandchild the first child opened; no line anywhere. */
const canvas: ProjectCanvasView = {
    id: 'main',
    name: 'Canvas',
    kind: 'canvas',
    nodes: [
        { id: 'parent', kind: 'chat', title: 'Planner', x: 0, y: 0, w: 400, h: 300 },
        { id: 'child', kind: 'chat', title: 'Worker', x: 500, y: 0, w: 400, h: 300 },
        { id: 'grandchild', kind: 'chat', title: 'Helper', x: 1000, y: 0, w: 400, h: 300 },
        { id: 'other', kind: 'chat', title: 'Other planner', x: 0, y: 400, w: 400, h: 300 },
        { id: 'others-child', kind: 'terminal', title: 'Other worker', x: 500, y: 400, w: 400, h: 300 },
        { id: 'shell', kind: 'terminal', title: 'Build', x: 1000, y: 400, w: 400, h: 300 },
        { id: 'memo', kind: 'note', title: 'Memo', body: 'hello', x: 0, y: 800, w: 200, h: 200 }
    ],
    texts: [],
    edges: [],
    layouts: []
};

function thread(text: string): ChatItem[] {
    return [
        { id: 'u', kind: 'user', createdAt: 1, turnId: 't', text },
        { id: 'a', kind: 'assistant', createdAt: 2, turnId: 't', text: `Done: ${text}`, streaming: false }
    ];
}

let home: string;
let lineage: AgentLineageStore;
let store: ContextStore;

const newHome = tempHomes('ruimte-opened-child-');

beforeEach(async () => {
    home = await newHome();
    lineage = new AgentLineageStore(home);
    await lineage.load();
    await lineage.put({ projectId: 'p', nodeId: 'child', openedBy: 'parent', depth: 1, agent: true });
    await lineage.put({ projectId: 'p', nodeId: 'grandchild', openedBy: 'child', depth: 2, agent: true });
    await lineage.put({ projectId: 'p', nodeId: 'others-child', openedBy: 'other', depth: 1, agent: true });
    await lineage.put({ projectId: 'p', nodeId: 'memo', openedBy: 'parent', depth: 1, agent: false });
    // An empty terminal the parent made with node new, which a person may use for anything later.
    await lineage.put({ projectId: 'p', nodeId: 'shell', openedBy: 'parent', depth: 1, agent: false });
    const index = new ProjectIndex();
    index.set('p', '/work/p', { views: [canvas] });
    // The daemon's own wiring, over a real lineage and index.
    store = new ContextStore({
        sources: () => [],
        extensionNode: async () => null,
        opened: (targetId, sourceId) =>
            openedChildSource(targetId, sourceId, { startedBy: (id) => lineage.startedBy(id), agentSource: (id) => index.agentSource(id) }),
        drawingElements: async () => null,
        diagramDocument: async () => null,
        terminalText: async (id) => (id === 'others-child' || id === 'shell' ? `${id} screen` : null),
        chat: (id) => ({ items: thread(`the thread of ${id}`) }),
        subagentItems: async (chatId, toolUseId) => thread(`${toolUseId} of ${chatId}`),
        canvasOf: (id) => index.canvasOf(id)
    });
});

async function refusalOf(reader: string, source: string): Promise<string> {
    try {
        await store.answer(reader, source, null, null);
    } catch (e) {
        return e instanceof ContextRefusal ? e.code : 'thrown';
    }
    return 'read';
}

describe('a node the caller opened itself', () => {
    test('reads without a line, whole, by tail and by subagent', async () => {
        expect((await store.answer('parent', 'child', null, null)).text).toBe('## User\n\nthe thread of child\n\n## Assistant\n\nDone: the thread of child');
        expect((await store.answer('parent', 'child', 1, null)).text).toBe('Done: the thread of child');
        expect((await store.answer('parent', 'child', null, 'toolu_1')).text).toContain('toolu_1 of child');
        expect((await store.answer('other', 'others-child', null, null)).text).toBe('others-child screen');
    });

    test('a child of another agent still needs a line', async () => {
        expect(await refusalOf('parent', 'others-child')).toBe('not-linked');
        expect(await refusalOf('other', 'child')).toBe('not-linked');
        expect(await refusalOf('parent', 'shell')).toBe('not-linked');
    });

    test('a grandchild is its own parent to read, never the grandparent', async () => {
        expect(await refusalOf('parent', 'grandchild')).toBe('not-linked');
        expect((await store.answer('child', 'grandchild', 1, null)).text).toBe('Done: the thread of grandchild');
    });

    test('a child reads its parent no more than before, and a note the caller made is no agent', async () => {
        expect(await refusalOf('child', 'parent')).toBe('not-linked');
        expect(await refusalOf('parent', 'memo')).toBe('not-linked');
    });
});
