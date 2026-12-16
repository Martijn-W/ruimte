import { describe, expect, test } from 'bun:test';
import { renderTranscript } from '@adecore/agents/context';
import type { ChatItem, ContextSource, DeviceInfo, DiagramDocument, DrawingElement, Plan, ProjectCanvasView } from '@ruimte/contracts';
import { serverActions } from '../actions/server-actions-test-helpers.ts';
import type { AgentHost } from '../agent-calls/host.ts';
import { ArtifactError } from '../artifacts/artifact-names.ts';
import { artifactReport } from '../artifacts/artifact-report.ts';
import { catalog } from '../mcp/catalog-test-helpers.ts';
import { callTool } from '../mcp/mcp-route.ts';
import type { ChatUsageInfo } from './chat-usage.ts';
import { ContextStore, MAX_SCREEN_LINES } from './context-store.ts';

interface ToolAnswer {
    refused: boolean;
    text: string;
}

/* The context tools in front of a store, for a caller no project places: `list` and `read` never ask where it stands. */
function toolsOf(context: ContextStore): (name: string, input?: Record<string, unknown>) => Promise<ToolAnswer> {
    const host = {
        projects: { locate: () => null, machineOfNode: () => null },
        context
    } as unknown as AgentHost;

    return async (name, input = {}) => {
        const result = await callTool(catalog(), name, input, {
            caller: 'agent',
            host,
            actions: serverActions,
            files: () => Promise.reject(new Error('no files in these tests'))
        });
        const first = result.content[0];

        return { refused: result.isError === true, text: first?.type === 'text' ? first.text : '' };
    };
}

function storeWith(readers: Partial<ConstructorParameters<typeof ContextStore>[0]>): ContextStore {
    return new ContextStore({
        sources: () => [],
        extensionNode: async () => null,
        terminalText: async () => null,
        chat: () => null,
        drawingElements: async () => null,
        diagramDocument: async () => null,
        ...readers
    });
}

const items: ChatItem[] = [
    { id: 'u', kind: 'user', createdAt: 1, turnId: 't', text: 'fix the bug' },
    {
        id: 'tool',
        kind: 'tool',
        createdAt: 2,
        turnId: 't',
        toolUseId: 'tool',
        name: 'Bash',
        input: { command: 'ls' },
        output: 'a.ts',
        state: 'done',
        parentToolUseId: null
    },
    { id: 'a', kind: 'assistant', createdAt: 3, turnId: 't', text: 'Done.', streaming: false }
];

const drawing: DrawingElement[] = [
    { kind: 'rect', id: 'el-1', x: 0, y: 0, w: 120, h: 60, stroke: 'ink', strokeWidth: 2, seed: 4 },
    { kind: 'text', id: 'el-2', x: 10, y: 20, w: 80, h: 24, stroke: 'ink', strokeWidth: 1, seed: 5, text: 'Client', size: 20 },
    { kind: 'text', id: 'el-3', x: 10, y: 220, w: 80, h: 24, stroke: 'ink', strokeWidth: 1, seed: 6, text: 'Daemon', size: 20 },
    { kind: 'text', id: 'el-4', x: 10, y: 420, w: 80, h: 24, stroke: 'ink', strokeWidth: 1, seed: 7, text: 'Disk', size: 20 }
];

const diagram: DiagramDocument = {
    version: 1,
    rev: 3,
    meta: { title: 'Wire', direction: 'right' },
    nodes: [
        { id: 'client', label: 'Client', sub: 'React' },
        { id: 'daemon', label: 'Daemon' },
        { id: 'disk', label: 'Disk', shape: 'cylinder' }
    ],
    groups: [{ id: 'machine', label: 'Machine', wraps: ['daemon', 'disk'] }],
    edges: [
        { from: 'client', to: 'daemon', label: 'socket' },
        { from: 'daemon', to: 'disk' }
    ]
};

// Stands in for the project index: what each target's document links into it.
const linked = new Map<string, ContextSource[]>();

/* The canvas the agent stands on, so a refused read can say what the id it was given is. */
const canvas: ProjectCanvasView = {
    id: 'main',
    name: 'Canvas',
    kind: 'canvas',
    nodes: [
        { id: 'agent', kind: 'chat', title: 'planner', x: 0, y: 0, w: 400, h: 300 },
        { id: 'term', kind: 'terminal', title: 'dev server', x: 0, y: 0, w: 400, h: 300 }
    ],
    texts: [],
    edges: [{ id: 'edge-1', from: 'agent', to: 'term' }],
    layouts: []
};

const phone: DeviceInfo = {
    deviceId: 'C0FFEE-1234',
    backendId: 'ios-simulator',
    platform: 'ios',
    kind: 'simulator',
    name: 'iPhone 17 Pro',
    runtime: 'iOS 26.2',
    state: 'booted',
    capabilities: { boot: true, shutdown: true, stream: true, input: true, screenshot: true }
};

const store = new ContextStore({
    sources: (targetId) => linked.get(targetId) ?? [],
    extensionNode: async () => null,
    terminalText: async (id) => (id === 'term' ? `${Array.from({ length: 2500 }, (_, i) => `line ${i}`).join('\n')}` : null),
    chat: (id) => (id === 'chat' ? { items } : null),
    browserPage: async (id) => {
        if (id === 'page') {
            return { url: 'https://ruimte.app/notes', text: 'Release notes\n\nEverything is new.' };
        }
        return id === 'moved' ? { url: 'https://ruimte.app/now', text: null } : null;
    },
    devices: async () => [phone],
    drawingElements: async (id) => (id === 'view-1' ? drawing : null),
    // Only the agent of the project that holds it reads the diagram, which is what the daemon's reader does too.
    diagramDocument: async (targetId, id) => (targetId === 'agent' && id === 'flow-1' ? diagram : null),
    canvasOf: (targetId) => (targetId === 'agent' ? canvas : null)
});

const tool = toolsOf(store);

function read(id: string, input: Record<string, unknown> = {}): Promise<ToolAnswer> {
    return tool('context_read', { id, ...input });
}

describe('ContextStore', () => {
    test('a source handed over with no line is read like a linked one, and one with nothing in it says so', async () => {
        linked.set('viewer', []);
        expect(await store.answerSource('viewer', { id: 'term', kind: 'terminal', title: 'dev server' }, 1, null)).toEqual({ text: 'line 2499' });
        await expect(store.answerSource('viewer', { id: 'gone', kind: 'terminal', title: 'old' }, null, null)).rejects.toMatchObject({
            code: 'unreadable',
            message: 'gone is there, but there is nothing to read in it right now'
        });
    });

    test('a file answers its path and a line telling the agent to read it itself', async () => {
        linked.set('agent', [{ id: 'node-1', kind: 'file', title: 'README.md', text: '/home/bas/app/README.md' }]);
        expect(store.list('agent')).toEqual([{ id: 'node-1', kind: 'file', title: 'README.md' }]);
        const read = await store.read('agent', 'node-1');
        expect(read).toContain('/home/bas/app/README.md');
        expect(read).toContain('Read it with your own tools');
        expect(read!.split('\n')).toHaveLength(3);
    });

    test('a browser answers its address and the text of the page this machine has open', async () => {
        linked.set('agent', [{ id: 'page', kind: 'browser', title: 'Release notes', text: 'https://ruimte.app/notes' }]);
        expect(store.list('agent')).toEqual([{ id: 'page', kind: 'browser', title: 'Release notes' }]);
        const read = (await store.read('agent', 'page')) ?? '';
        expect(read.split('\n')[0]).toBe('# Page: https://ruimte.app/notes');
        expect(read).toContain('Everything is new.');
    });

    test('a browser no page is open for says so, and keeps its address', async () => {
        linked.set('agent', [{ id: 'closed', kind: 'browser', title: 'Docs', text: 'https://ruimte.app' }]);
        const read = (await store.read('agent', 'closed')) ?? '';
        expect(read).toContain('https://ruimte.app');
        expect(read).toContain('No page of this node is open on this machine');
    });

    test('a browser open elsewhere reads under the address it is at now, and says when it gave no text', async () => {
        linked.set('agent', [{ id: 'moved', kind: 'browser', title: 'Docs', text: 'https://ruimte.app/start' }]);
        const read = (await store.read('agent', 'moved')) ?? '';
        expect(read.split('\n')[0]).toBe('# Page: https://ruimte.app/now');
        expect(read).toContain('The page is open, but it did not give its text');
    });

    test('a device is looked up among the devices this machine has, ids and all', async () => {
        const device = { platform: 'ios', kind: 'simulator', name: 'iPhone 17 Pro', runtime: 'iOS 26.2' } as const;
        linked.set('agent', [{ id: 'phone', kind: 'device', title: 'iPhone 17 Pro', device }]);
        expect(store.list('agent')).toEqual([{ id: 'phone', kind: 'device', title: 'iPhone 17 Pro' }]);
        const read = (await store.read('agent', 'phone')) ?? '';
        expect(read).toContain('state: booted');
        expect(read).toContain('deviceId: C0FFEE-1234');
        expect(read).toContain('backendId: ios-simulator');
    });

    test('a device this machine does not have says so instead of naming ids it has not got', async () => {
        const device = { platform: 'ios', kind: 'physical', name: 'Bas iPhone', runtime: 'iOS 27.0' } as const;
        linked.set('agent', [{ id: 'gone', kind: 'device', title: 'Bas iPhone', device }]);
        const read = (await store.read('agent', 'gone')) ?? '';
        expect(read).toContain('# Device: Bas iPhone');
        expect(read).toContain('has no such device right now');
        expect(read).not.toContain('deviceId:');
    });

    test('lists what the document links, without the text bodies, and reads each kind', async () => {
        linked.set('agent', [
            { id: 'note', kind: 'text', title: 'Sprint', text: 'ship it' },
            { id: 'term', kind: 'terminal', title: 'dev server' },
            { id: 'chat', kind: 'chat', title: 'planner' }
        ]);
        expect(store.list('agent')).toEqual([
            { id: 'note', kind: 'text', title: 'Sprint' },
            { id: 'term', kind: 'terminal', title: 'dev server' },
            { id: 'chat', kind: 'chat', title: 'planner' }
        ]);
        expect(await store.read('agent', 'note')).toBe('ship it');
        expect(await store.read('agent', 'chat')).toContain('## User\n\nfix the bug');
        expect(await store.read('agent', 'nope')).toBeNull();
    });

    test('tail is the last lines of each kind, and every kind really gets shorter', async () => {
        linked.set('agent', [
            { id: 'note', kind: 'text', title: 'Sprint', text: Array.from({ length: 10 }, (_, i) => `note line ${i}`).join('\n') },
            { id: 'term', kind: 'terminal', title: 'dev server' },
            { id: 'chat', kind: 'chat', title: 'planner' },
            { id: 'view-1', kind: 'drawing', title: 'Sketch' }
        ]);
        /* Every kind is read whole first, so the tail is held against a source that really is
           longer than it: a source of two lines would pass a tail that does nothing at all. */
        const whole = async (id: string): Promise<string[]> => ((await store.read('agent', id)) ?? '').split('\n');
        const tail = async (id: string, count: number): Promise<string[]> => ((await store.read('agent', id, count)) ?? '').split('\n');

        expect(await whole('note')).toHaveLength(10);
        expect(await tail('note', 3)).toEqual(['note line 7', 'note line 8', 'note line 9']);

        expect(await whole('term')).toHaveLength(MAX_SCREEN_LINES);
        const screen = await tail('term', 15);
        expect(screen).toHaveLength(15);
        expect(screen.at(-1)).toBe('line 2499');
        // Past the cap it reads what the daemon keeps, not what was asked for.
        expect(await tail('term', 9000)).toHaveLength(MAX_SCREEN_LINES);

        const thread = await whole('chat');
        expect(thread.length).toBeGreaterThan(3);
        expect(await tail('chat', 3)).toEqual(thread.slice(-3));

        // A drawing tails its reading order; the picture is the expensive half and stays behind.
        const reading = ['Client', 'Daemon', 'Disk'];
        expect(await whole('view-1')).toContain('## SVG');
        expect(await tail('view-1', 2)).toEqual(reading.slice(-2));
        expect((await store.read('agent', 'view-1', 2)) ?? '').not.toContain('<svg');
    });

    test('the context tools list and read what is linked', async () => {
        linked.set('agent', [{ id: 'note', kind: 'text', title: 'Sprint', text: 'ship it' }]);
        expect(await tool('context_list')).toEqual({ refused: false, text: 'note\ttext\tSprint\t-\t-' });
        expect(await read('note')).toEqual({ refused: false, text: 'ship it' });
        linked.set('agent', [{ id: 'note', kind: 'text', title: 'Sprint', text: 'one\ntwo' }]);
        expect(await read('note', { tail: 1 })).toEqual({ refused: false, text: 'two' });
        expect((await read('note', { tail: 0 })).text).toStartWith('refused bad-arguments:');
        expect((await read('note', { tail: 'two' })).text).toStartWith('refused bad-arguments:');
    });

    test('a read that finds nothing answers why, from the canvas the agent cannot see', async () => {
        linked.set('agent', [{ id: 'note', kind: 'text', title: 'Sprint', text: 'ship it' }]);
        const refused = await read('term');
        expect(refused.refused).toBe(true);
        expect(refused.text.split('\n')[0]).toStartWith('refused not-linked: term is a terminal node on main with a line from you into it');
        expect(refused.text).toInclude('link_new');
        // An id the canvas does not carry either is refused with what is linked under it.
        expect((await read('other')).text.split('\n')).toEqual([
            'refused unknown-source: other is not linked to this session, and no node of main carries that id either',
            'note\ttext\tSprint'
        ]);
    });

    test('a linked chat reads its plans above the thread, and a tail never cuts them off', async () => {
        const plan: Plan = {
            id: 'plan-1',
            rev: 2,
            createdAt: '2026-09-16T13:40:00Z',
            meta: { title: 'Ship it', kind: 'steps', checks: 'anyone' },
            items: [{ type: 'step', id: 'build', title: 'Build', state: 'done', by: 'agent', at: '2026-09-16T13:41:00Z' }]
        };
        const withPlans = storeWith({
            sources: () => [{ id: 'chat', kind: 'chat', title: 'Child' }],
            chat: (id) => (id === 'chat' ? { items } : null),
            chatPlans: async (id) => (id === 'chat' ? [plan] : [])
        });
        const whole = await withPlans.read('agent', 'chat');
        expect(whole).toStartWith('Plan "Ship it" (plan-1, steps, rev 2): 1 of 1 done');
        expect(whole).toContain('[x] 1 Build [build]');
        expect(whole).toEndWith(renderTranscript(items));
        const tailed = await withPlans.read('agent', 'chat', 1);
        expect(tailed).toStartWith('Plan "Ship it"');
        expect(tailed).toEndWith('\n\nDone.');
    });

    test('remembers what an agent was told, so the next turn hears what moved', () => {
        linked.set('agent', [{ id: 'note', kind: 'text', title: 'Sprint', text: 'ship it' }]);
        // The first answer carries the whole list, so there is nothing to report as a change.
        expect(store.changeSince('agent')).toBeNull();
        expect(store.changeSince('agent')).toBeNull();
        linked.set('agent', [
            { id: 'note', kind: 'text', title: 'Sprint', text: 'ship it' },
            { id: 'term', kind: 'terminal', title: 'dev server' }
        ]);
        expect(store.changeSince('agent')).toContain('Added: "dev server" (terminal).');
        expect(store.changeSince('agent')).toBeNull();
    });
});

describe('a chat read with its usage', () => {
    const NOW = Date.UTC(2026, 9, 22, 10, 0, 0);
    const info: ChatUsageInfo = {
        provider: 'claude',
        model: 'claude-opus-4-5',
        selection: { model: 'opus', options: {} },
        usage: { contextTokens: 50_000, contextWindow: 200_000, costUsd: 0.4, turns: 3, cacheTtlMs: 300_000, cacheExpiresAt: NOW + 252_000 }
    };
    const withUsage = storeWith({
        sources: () => [
            { id: 'chat', kind: 'chat', title: 'Child' },
            { id: 'note', kind: 'text', title: 'Sprint', text: 'ship it' }
        ],
        chat: (id) => (id === 'chat' ? { items, info } : null),
        subagentItems: async () => items,
        now: () => NOW
    });

    test('reads the chat once for its thread and its usage line', async () => {
        const read: string[] = [];
        const counted = storeWith({
            sources: () => [{ id: 'chat', kind: 'chat', title: 'Child' }],
            chat: (id) => {
                read.push(id);
                return { items, info };
            },
            now: () => NOW
        });

        expect(await counted.read('agent', 'chat')).toStartWith('> Usage: claude claude-opus-4-5');
        expect(read).toEqual(['chat']);
    });

    test('starts with one line of model, context and prompt cache, and a tail keeps it', async () => {
        const line =
            '> Usage: claude claude-opus-4-5, context 50000 of 200000 tokens (25%), prompt cache warm for 4m 12s more (until 2026-10-22T10:04:12.000Z, lifetime 5m 0s)';
        expect(await withUsage.read('agent', 'chat')).toBe(`${line}\n\n${renderTranscript(items)}`);
        expect(await withUsage.read('agent', 'chat', 1)).toBe(`${line}\n\nDone.`);
    });

    test('answers the same numbers beside the text, and none for a subagent or another kind', async () => {
        const reading = await withUsage.answer('agent', 'chat', null, null);
        expect(reading.usage).toEqual({
            provider: 'claude',
            model: 'claude-opus-4-5',
            contextTokens: 50_000,
            contextWindow: 200_000,
            contextPercent: 25,
            cache: { ttlMs: 300_000, expiresAt: '2026-10-22T10:04:12.000Z', expiresInMs: 252_000, expired: false }
        });
        expect((await withUsage.answer('agent', 'chat', null, 'toolu_1')).usage).toBeUndefined();
        expect(await withUsage.answer('agent', 'note', null, null)).toEqual({ text: 'ship it' });
    });
});

describe('a chat as a person reads it in an export', () => {
    const plan: Plan = {
        id: 'plan-1',
        rev: 2,
        createdAt: '2026-09-16T13:40:00Z',
        meta: { title: 'Ship it', kind: 'steps', checks: 'anyone' },
        items: [
            { type: 'step', id: 'build', title: 'Build', state: 'done', by: 'agent', at: '2026-09-16T13:41:00Z' },
            { type: 'step', id: 'test', title: 'Test' }
        ]
    };
    const info: ChatUsageInfo = {
        provider: 'claude',
        model: 'claude-opus-4-5',
        selection: { model: 'opus', options: {} },
        usage: { contextTokens: 50_000, contextWindow: 200_000, costUsd: 0.4, turns: 3, cacheTtlMs: 300_000, cacheExpiresAt: 1 }
    };
    const fenced: ChatItem[] = [
        ...items,
        {
            kind: 'tool',
            id: 't1',
            createdAt: 1,
            turnId: null,
            parentToolUseId: null,
            toolUseId: 't1',
            name: 'Bash',
            state: 'done',
            input: { command: 'ls' },
            output: 'one\ntwo\nthree'
        }
    ];
    const store = storeWith({
        sources: () => [],
        chat: (id) => (id === 'chat' ? { items: fenced, info } : null),
        chatPlans: async (id) => (id === 'chat' ? [plan] : [])
    });

    test('puts its plans first as task lists, one line per step, and leaves the usage line out', async () => {
        const text = await store.chatDocument('chat', null);
        expect(text).toStartWith('# Ship it\n\n- [x] Build\n- [ ] Test\n\n');
        expect(text).toEndWith(renderTranscript(fenced));
        expect(text).not.toContain('Usage');
    });

    test('with a tail reads the end of the thread alone, and opens a code block it cuts into again', async () => {
        expect(await store.chatDocument('chat', 3)).toBe('```\ntwo\nthree\n```');
        expect(await store.chatDocument('chat', 5)).toBe('```\none\ntwo\nthree\n```');
        expect(await store.chatDocument('gone', null)).toBeNull();
    });
});

describe('a subagent of a linked chat', () => {
    const subagentStore = storeWith({
        sources: () => [
            { id: 'chat', kind: 'chat', title: 'planner' },
            { id: 'note', kind: 'text', title: 'Sprint', text: 'ship it' }
        ],
        chat: (id) => (id === 'chat' ? { items } : null),
        subagentItems: async (chatId, toolUseId) => {
            if (chatId !== 'chat' || toolUseId !== 'toolu_1') {
                throw new Error('Claude has not written a transcript for this subagent');
            }
            return [
                { id: 'p', kind: 'user', createdAt: 1, turnId: null, text: 'Survey the docs' },
                { id: 'r', kind: 'assistant', createdAt: 2, turnId: null, text: 'A guide is missing.', streaming: false }
            ];
        }
    });

    const ask = toolsOf(subagentStore);

    test('subagent prints that conversation through the chat it belongs to, and tail counts its lines', async () => {
        expect(await ask('context_read', { id: 'chat', subagent: 'toolu_1' })).toEqual({
            refused: false,
            text: '## User\n\nSurvey the docs\n\n## Assistant\n\nA guide is missing.'
        });
        expect((await ask('context_read', { id: 'chat', subagent: 'toolu_1', tail: 1 })).text).toBe('A guide is missing.');
    });

    test('a subagent that is not there, or asked of something that is no chat, is refused with why', async () => {
        expect(await ask('context_read', { id: 'chat', subagent: 'toolu_2' })).toEqual({
            refused: true,
            text: 'refused unknown-subagent: Claude has not written a transcript for this subagent'
        });
        expect(await ask('context_read', { id: 'note', subagent: 'toolu_1' })).toEqual({
            refused: true,
            text: 'refused unknown-subagent: note is a text, and only a chat has subagents'
        });
        expect((await ask('context_read', { id: 'nope', subagent: 'toolu_1' })).text).toStartWith('refused unknown-source:');
    });
});

describe('a drawing as context', () => {
    test('an agent reads the texts first and the picture after them', async () => {
        linked.set('agent', [{ id: 'view-1', kind: 'drawing', title: 'Sketch' }]);
        const text = await store.read('agent', 'view-1');
        expect(text).toContain('Client');
        expect(text?.indexOf('Client')).toBeLessThan(text!.indexOf('## SVG'));
        expect(text).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    });
});

describe('a diagram as context', () => {
    test('an agent reads the title, the reading order and the SVG after it', async () => {
        linked.set('agent', [{ id: 'flow-1', kind: 'diagram', title: 'Wire' }]);
        expect(store.list('agent')).toEqual([{ id: 'flow-1', kind: 'diagram', title: 'Wire' }]);
        const text = (await store.read('agent', 'flow-1')) ?? '';
        const [head, svg] = text.split('\n## SVG\n');
        expect(head!.split('\n')).toEqual([
            '# Diagram: Wire',
            '',
            'Client (React)',
            'Daemon',
            'Disk',
            'Client -> Daemon: socket',
            'Daemon -> Disk',
            'Machine wraps: Daemon, Disk',
            ''
        ]);
        expect(svg).toContain('<svg');
    });

    test('tail counts the reading order alone and never reaches the SVG', async () => {
        linked.set('agent', [{ id: 'flow-1', kind: 'diagram', title: 'Wire' }]);
        expect(await store.read('agent', 'flow-1', 2)).toBe('Daemon -> Disk\nMachine wraps: Daemon, Disk');
        // A tail longer than the list is the whole list and still no heading and no markup.
        expect(await store.read('agent', 'flow-1', 100)).toBe(
            'Client (React)\nDaemon\nDisk\nClient -> Daemon: socket\nDaemon -> Disk\nMachine wraps: Daemon, Disk'
        );
        expect((await read('flow-1', { tail: 1 })).text).toBe('Machine wraps: Daemon, Disk');
    });

    test('the node it is linked through reads it too, and lists under the view id alone', async () => {
        linked.set('agent', [{ id: 'flow-1', kind: 'diagram', title: 'Wire', nodeId: 'diagram-node' }]);
        expect(store.list('agent')).toEqual([{ id: 'flow-1', kind: 'diagram', title: 'Wire' }]);
        expect(await read('diagram-node')).toEqual(await read('flow-1'));
        expect((await read('diagram-node', { tail: 1 })).text).toBe('Machine wraps: Daemon, Disk');
        // A node nothing links into the asker stays unreadable, whatever it mirrors.
        expect((await read('other-node')).refused).toBe(true);
    });
});

describe('an artifact node read', () => {
    const versions = ['ver-2', 'ver-1'].map((versionId, index) => ({
        versionId,
        number: 2 - index,
        createdAt: 0,
        files: [{ name: 'summary.md', mime: 'text/markdown', size: 6, sha256: versionId }],
        bytes: 6,
        provenance: { maker: 'agent' as const, machineId: 'machine-1' },
        copiedTo: []
    }));
    // Output as `Artifacts.read` answers: only the project it is asked for, and a version by id or the latest.
    const output = {
        read: async (projectId: string, query: { artifactId: string; versionId?: string }) => {
            const version = query.versionId === undefined ? versions[0] : versions.find((entry) => entry.versionId === query.versionId);
            if (projectId !== 'p1' || query.artifactId !== 'art-1' || version === undefined) {
                throw new ArtifactError('not-found', 'No such artifact in this project');
            }
            const artifact = { artifactId: 'art-1', projectId, projectName: 'One', title: 'Morning summary', kind: 'report', createdAt: 0 };
            return { artifact, version, file: version.files[0]!, text: `version ${version.number}`, truncated: false };
        }
    };
    const projectOf: Record<string, string> = { agent: 'p1', stranger: 'p2' };
    const sources: ContextSource[] = [
        { id: 'latest', kind: 'artifact', title: 'Morning summary', artifact: { id: 'art-1' } },
        { id: 'pinned', kind: 'artifact', title: 'Morning summary', artifact: { id: 'art-1', version: 'ver-1' } }
    ];
    const reading = storeWith({
        sources: () => sources,
        artifactReport: async (targetId, artifact) => (projectOf[targetId] ? artifactReport(output, projectOf[targetId], artifact) : null)
    });

    test('gives the version the node shows, the latest when it follows', async () => {
        expect(await reading.read('agent', 'latest')).toEndWith('\n\nversion 2');
        const pinned = (await reading.read('agent', 'pinned')) ?? '';
        expect(pinned).toContain('pinned\tthis version, whatever is newer');
        expect(pinned).toEndWith('\n\nversion 1');
    });

    test("reads nothing of another project's Output", async () => {
        expect(await reading.read('stranger', 'latest')).toBeNull();
    });
});

describe('a routine node read', () => {
    const sources: ContextSource[] = [{ id: 'morning-node', kind: 'routine', title: 'Morning summary', routine: 'morning' }];
    const reading = storeWith({
        sources: () => sources,
        routineReport: async (targetId, routineId) => (targetId === 'agent' && routineId === 'morning' ? 'routine\tmorning\nrun\trun-1' : null)
    });

    test("gives the report of the node's routine, and tail counts its lines", async () => {
        expect(await reading.read('agent', 'morning-node')).toEndWith('routine\tmorning\nrun\trun-1');
        expect(await reading.read('agent', 'morning-node', 1)).toEndWith('run\trun-1');
        expect(await reading.read('stranger', 'morning-node')).toBeNull();
    });
});
