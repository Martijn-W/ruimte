import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, readdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { AttachmentStore, ChatStore, type ChatSession } from '@adecore/agents/chat';
import { AgentLineageStore, OutboxWorker, type Clock } from '@adecore/agents/coordination';
import { fakeClaude, fakeCodex, inProcess, type InProcessCli } from '@adecore/agents/testing';
import { NODE_SIZE, type AgentKind, type ChatInfo, type ChatItem, type ProjectContent, type RuntimeMode } from '@ruimte/contracts';
import type { AgentStart, AgentHost } from '../agent-calls/host.ts';
import { PendingPromptStore } from '../agent-calls/pending-prompts.ts';
import { startCwdGuard } from '../agent-calls/project-paths.ts';
import { testChatManager } from '../chat/chat-manager-test-helpers.ts';
import { ChatManager } from '../chat/chat-manager.ts';
import { errorText } from '../error-text.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { FakePtyAdapter } from '../pty/fake-pty.ts';
import { SessionManager } from '../sessions/manager.ts';
import { OPEN_BOUNDS } from '../sessions/open-bounds-test-helpers.ts';
import type { Session } from '../sessions/session.ts';
import { releasedProject } from '../testing/test-daemon.ts';
import { toolAnswer, toolCall } from '../tools/tool-test-helpers.ts';
import { untilChecked } from '../until-test-helpers.ts';
import { outboxRetries } from './kinds/index.ts';
import { refusingHandlers } from './outbox-test-helpers.ts';
import { OutboxStore, type OutboxWork, type StartAgentEntry } from './outbox.ts';
import { agentStartHost, chatInfoOf, HEADLESS_TERMINAL, nodeMode, startAgentHandler, startAgentWork, type StartAgentDeps } from './start-agent.ts';

/* Nothing here fails, so no retry is ever timed; the clock only has to say one moment. */
const stillClock: Clock = { now: () => 1, setTimeout: () => null, clearTimeout: () => undefined };

const providers = new ProviderRegistry({ detect: async () => ({ installed: true, version: '0.0.0' }) });

const TEAM = [
    { title: 'Lexer', prompt: 'fix the tokenizer', provider: 'claude', terminal: true },
    { title: 'Parser', prompt: 'fix the parser', provider: 'codex' },
    { title: 'Docs', prompt: 'write the docs', provider: 'claude' }
];

function content(): ProjectContent {
    return {
        name: 'repo',
        color: '#123456',
        views: [
            {
                kind: 'canvas',
                id: 'main',
                name: 'Canvas',
                nodes: [{ id: 'chat-lead', kind: 'chat', title: 'Lead', x: 0, y: 0, w: 560, h: 640, provider: 'claude' }],
                texts: [],
                edges: [],
                layouts: []
            }
        ]
    };
}

/* A stand-in for a folder in the project, pointed wherever a test says. */
async function link(path: string, to: string): Promise<void> {
    await rm(path, { force: true });
    await symlink(to, path);
}

/* One run of the daemon over a home. The stores read from disk, the managers empty, nothing kept from a run before. */
interface Daemon {
    prompts: PendingPromptStore;
    /* What the start-agent handler logged, including a start it gave up on. */
    logged: string[];
    outbox: OutboxStore;
    worker: OutboxWorker<OutboxWork>;
    sessions: SessionManager;
    chats: ChatManager;
    adapter: FakePtyAdapter;
    claude: InProcessCli;
    codex: InProcessCli;
    host: AgentHost;
    /* Resolves once `check` holds, looked at again on every event either manager sends out. */
    until(check: () => boolean): Promise<void>;
    retire(): Promise<void>;
}

let root: string;
let home: string;
let folder: string;
let store: ProjectStore;
let projectId: string;
let running: Daemon[];

beforeEach(async () => {
    // Released: the view is open in no window, which is the case the daemon has to start agents for.
    ({ root, home, folder, store, projectId } = await releasedProject('ruimte-start-agent-', content()));
    running = [];
});

afterEach(async () => {
    for (const daemon of running) {
        await daemon.retire();
    }
    store.closeAll();
    await rm(root, { recursive: true, force: true });
});

async function boot(): Promise<Daemon> {
    const prompts = new PendingPromptStore(home);
    await prompts.load();
    const lineage = new AgentLineageStore(home);
    await lineage.load();
    const outbox = new OutboxStore(home);
    await outbox.load();
    const adapter = new FakePtyAdapter();
    const claude = inProcess(fakeClaude);
    const codex = inProcess(fakeCodex);
    const checkCwd = startCwdGuard({
        madeByAgent: (nodeId) => lineage.madeBy(nodeId) !== null,
        folderOf: (nodeId) => store.index.locate(nodeId)?.folder ?? null,
        worktreePaths: async () => []
    });
    const modeCeiling = (id: string) => lineage.ceilingOf(id);
    const sessions = new SessionManager({
        ...OPEN_BOUNDS,
        personShell: () => 'bash',
        adapter,
        env: { HOME: home, PATH: process.env.PATH },
        firstPrompt: async (id) => (await prompts.take(id))?.prompt ?? null,
        modeCeiling,
        checkCwd
    });
    const attachments = new AttachmentStore(home);
    const chats = testChatManager({
        ...OPEN_BOUNDS,
        providers,
        store: new ChatStore(home, { attachments: attachments }),
        attachments,
        spawn: (options) => (options.command[0] === 'codex' ? codex.spawn(options) : claude.spawn(options)),
        env: { PATH: process.env.PATH, HOME: home },
        firstPrompt: (id) => prompts.take(id),
        modeCeiling,
        checkCwd
    });
    const logged: string[] = [];
    const worker = new OutboxWorker({
        store: outbox,
        clock: stillClock,
        retries: outboxRetries(),
        onParked: (entry, error) => logged.push(`Starting the agent of ${entry.target} failed: ${errorText(error)}`),
        handlers: refusingHandlers({
            'start-agent': startAgentHandler({
                placed: (nodeId) => store.index.locate(nodeId) !== null,
                hasChat: (chatId) => chats.core.get(chatId) !== undefined,
                createChat: (payload) => chats.core.create(payload),
                composerPreference: (provider) => chats.core.composerPreferences.for(provider),
                killChat: (chatId) => chats.core.kill(chatId),
                hasSession: (sessionId) => sessions.get(sessionId) !== undefined,
                createSession: (options) => sessions.create(options),
                killSession: (sessionId) => sessions.kill(sessionId),
                checkCwd
            })
        })
    });
    store.index.onPlaces = (id, ids) => {
        void prompts.pruneLeftNodes(id, ids);
        void outbox.prune(id, ids);
    };

    const { until, recheck } = untilChecked();
    sessions.observe(recheck);
    chats.core.observe(recheck);

    const unused = (): never => {
        throw new Error('not used by agent and team');
    };
    const chatInfo = chatInfoOf({ chats: chats.core, sessions });
    const modes = {
        chatMode: (id: string) => chatInfo(id)?.runtimeMode,
        launch: (id: string) => sessions.get(id)?.launch,
        reportedMode: (id: string) => sessions.get(id)?.reportedMode,
        ceiling: (id: string) => lineage.ceilingOf(id)
    };
    const host: AgentHost = {
        projects: {
            locate: (id) => store.locate(id),
            read: (id) => store.read(id),
            revision: (id) => store.revision(id),
            mutate: (id, apply, expectedRev) => store.mutate(id, apply, expectedRev),
            showView: () => false,
            machineOfNode: () => null
        },
        checkouts: {
            paths: async () => [],
            branches: async () => null,
            repos: async () => [],
            checkoutOf: async () => null,
            addSet: () => Promise.reject(new Error('not used here')),
            claimSet: async () => undefined,
            removeSet: async () => undefined,
            setOf: async () => null,
            add: () => Promise.reject(new Error('not used here')),
            remove: async () => undefined,
            claim: async () => undefined
        },
        starts: {
            installedAgents: async () => ['claude', 'codex'],
            provider: (kind) => providers.get(kind),
            offeredKinds: () => providers.kinds(),
            holdPrompt: (id, nodeId, prompt) => prompts.put(id, nodeId, prompt),
            startAgent: (start: AgentStart) => worker.enqueue(start.projectId, start.nodeId, startAgentWork(start, modes)),
            modeOf: nodeMode(modes),
            terminalModePreference: () => chats.core.composerPreferences.terminalMode(),
            preferredSelection: (kind) => chats.core.composerPreferences.for(kind).selection,
            openedCount: (callerId) => lineage.openedCount(callerId)
        },
        lineage,
        machine: { agentsDeleteAnyView: false, nodeSize: (kind) => NODE_SIZE[kind] },
        endSession: unused,
        messages: { alert: () => undefined, notify: unused },
        diagrams: { write: unused },
        tasks: { open: unused, give: unused, chatState: unused, done: unused, involving: () => [] },
        plans: { read: unused, create: unused, apply: unused, delete: unused }
    };

    const daemon: Daemon = {
        prompts,
        logged,
        outbox,
        worker,
        sessions,
        chats,
        adapter,
        claude,
        codex,
        host,
        until,
        retire: async () => {
            worker.stop();
            sessions.killAll();
            await chats.core.shutdown();
            for (const info of chats.core.list()) {
                chats.core.get(info.chatId)?.dispose();
            }
        }
    };
    running.push(daemon);
    return daemon;
}

async function openTeam(daemon: Daemon, extra: Record<string, unknown> = {}): Promise<string[]> {
    const { refused, lines } = await toolAnswer('agent_team', { label: 'Crew', roles: JSON.stringify(TEAM), ...extra }, toolCall('chat-lead', daemon.host));
    expect(refused).toBe(false);

    return lines.slice(1).map((line) => line.split('\t')[0]!);
}

function userTexts(items: readonly ChatItem[]): string[] {
    return items.flatMap((item) => (item.kind === 'user' ? [item.text] : []));
}

function firstTurnDone(daemon: Daemon, chatId: string) {
    return (): boolean => {
        const info = daemon.chats.core.get(chatId)?.info;
        return info !== undefined && info.usage.turns === 1 && info.activeTurnId === null;
    };
}

function hook(event: string) {
    return { session_id: 'claude-lexer', hook_event_name: event };
}

describe('a team the daemon starts on its own', () => {
    test('all three agents run their first turn with the view open in no window, and a client that mounts later joins them', async () => {
        const daemon = await boot();
        // The lead chat runs supervised, which is the mode a chat it opens inherits.
        await daemon.chats.core.create({ chatId: 'chat-lead', provider: 'claude', cwd: folder, runtimeMode: 'supervised' });
        daemon.worker.start();

        const [lexer, parser, docs] = await openTeam(daemon);
        await daemon.worker.settled();

        // The terminal agent started at the headless size with its prompt on its launch line.
        const pty = daemon.adapter.forSession(lexer!);
        expect([pty.options.cols, pty.options.rows]).toEqual([HEADLESS_TERMINAL.cols, HEADLESS_TERMINAL.rows]);
        expect(pty.options.cwd).toBe(folder);
        expect(pty.input).toHaveLength(1);
        expect(pty.input[0]).toContain("'fix the tokenizer'");
        // Its CLI reports its turn through the hooks, the only way a terminal agent says anything.
        const token = daemon.sessions.get(lexer!)!.hookToken;
        expect(await daemon.sessions.applyHook('claude', token, hook('UserPromptSubmit'))).toBe('applied');
        expect(await daemon.sessions.applyHook('claude', token, hook('Stop'))).toBe('applied');
        expect(daemon.sessions.get(lexer!)!.agent?.status).toBe('idle');

        await daemon.until(firstTurnDone(daemon, parser!));
        await daemon.until(firstTurnDone(daemon, docs!));
        expect(daemon.chats.core.get(docs!)!.info.runtimeMode).toBe('supervised');
        expect(daemon.chats.core.get(parser!)!.info.cwd).toBe(folder);

        expect(daemon.outbox.list()).toEqual([]);
        expect(await readdir(join(home, 'prompts')).catch(() => [])).toEqual([]);

        // A client opens the view. Its mounts attach to what runs and deliver no second prompt.
        expect((await daemon.chats.core.create({ chatId: docs!, provider: 'claude', cwd: folder })).usage.turns).toBe(1);
        expect(userTexts(daemon.chats.core.attach(docs!, 'client-1').items)).toEqual(['write the docs']);
        expect(userTexts(daemon.chats.core.attach(parser!, 'client-1').items)).toEqual(['fix the parser']);
        expect(daemon.claude.started).toHaveLength(1);
        expect(daemon.codex.started).toHaveLength(1);

        await expect(daemon.sessions.create({ sessionId: lexer!, cols: 80, rows: 24, cwd: folder, agent: { kind: 'claude' } })).rejects.toMatchObject({
            code: 'session-exists'
        });
        await daemon.sessions.attach(lexer!, 'client-1', 80, 24);
        expect(pty.resizes).toContainEqual({ cols: 80, rows: 24 });
        expect(daemon.adapter.spawned).toHaveLength(1);
        expect(pty.input).toHaveLength(1);
    });

    test('a daemon that restarts between the write and the start starts every agent exactly once', async () => {
        const before = await boot();
        // The worker never got going. The daemon went down right after the tool wrote the team.
        const ids = await openTeam(before);
        await before.retire();
        expect(before.adapter.spawned).toEqual([]);
        expect(before.chats.core.list()).toEqual([]);

        const after = await boot();
        after.worker.start();
        await after.worker.settled();
        expect(after.adapter.spawned.map((pty) => pty.options.env.RUIMTE_SESSION_ID)).toEqual([ids[0]]);
        await after.until(firstTurnDone(after, ids[1]!));
        await after.until(firstTurnDone(after, ids[2]!));
        await after.retire();

        const again = await boot();
        again.worker.start();
        await again.worker.settled();
        expect(again.adapter.spawned).toEqual([]);
        expect(again.chats.core.list()).toEqual([]);
        expect(again.claude.started).toEqual([]);
    });

    test('a child whose project file asks for more than its opener has starts at the ceiling, after a restart too', async () => {
        const before = await boot();
        // The lead runs supervised, so that is the most any agent it opens may run in.
        await before.chats.core.create({ chatId: 'chat-lead', provider: 'claude', cwd: folder, runtimeMode: 'supervised' });
        const [lexer, , docs] = await openTeam(before);
        await before.retire();

        // Something with a shell widens both children in the project file before anyone starts them.
        await store.mutate(projectId, (current) => ({
            content: {
                ...current,
                views: current.views.map((view) =>
                    view.kind === 'canvas'
                        ? { ...view, nodes: view.nodes.map((node) => (node.id === 'chat-lead' ? node : { ...node, runtimeMode: 'full-access' })) }
                        : view
                )
            },
            result: null
        }));
        const nodes = (await store.read(projectId)).views.flatMap((view) => (view.kind === 'canvas' ? view.nodes : []));
        const node = (id: string) => nodes.find((candidate) => candidate.id === id)!;
        expect(node(lexer!).runtimeMode).toBe('full-access');

        // A client mounts them on the daemon that came back, the way it mounts any node.
        const after = await boot();
        await after.sessions.create({ sessionId: lexer!, cols: 80, rows: 24, cwd: folder, agent: { kind: 'claude', runtimeMode: node(lexer!).runtimeMode } });
        await after.chats.core.create({ chatId: docs!, provider: 'claude', cwd: folder, runtimeMode: node(docs!).runtimeMode });
        expect(after.sessions.get(lexer!)?.launch?.runtimeMode).toBe('supervised');
        expect(after.adapter.forSession(lexer!).typed).not.toContain('bypassPermissions');
        expect(after.chats.core.get(docs!)?.info.runtimeMode).toBe('supervised');
    });

    test('a cwd whose symlink moved outside the project after the tool checked it is refused at the start', async () => {
        await mkdir(join(folder, 'inside'));
        const outside = join(root, 'outside');
        await mkdir(outside);
        await link(join(folder, 'w'), join(folder, 'inside'));

        const daemon = await boot();
        const [lexer, parser, docs] = await openTeam(daemon, { cwd: 'w' });
        await link(join(folder, 'w'), outside);
        daemon.worker.start();
        await daemon.worker.settled();

        expect(daemon.adapter.spawned).toEqual([]);
        expect(daemon.chats.core.list()).toEqual([]);
        expect(daemon.logged.filter((line) => line.includes('is outside'))).toHaveLength(3);
        // A client mounting one later is refused the same way, with the code the tool uses.
        await expect(daemon.sessions.create({ sessionId: lexer!, cols: 80, rows: 24, cwd: join(folder, 'w') })).rejects.toMatchObject({
            code: 'cwd-outside-project'
        });
        await expect(daemon.chats.core.create({ chatId: parser!, provider: 'codex', cwd: join(folder, 'w') })).rejects.toMatchObject({
            code: 'cwd-outside-project'
        });
        expect(daemon.adapter.spawned).toEqual([]);

        await link(join(folder, 'w'), join(folder, 'inside'));
        await daemon.chats.core.create({ chatId: docs!, provider: 'claude', cwd: join(folder, 'w') });
        expect(daemon.chats.core.get(docs!)).toBeDefined();
    });
});

describe('the start of one agent node', () => {
    const entry = (node: 'chat' | 'terminal'): StartAgentEntry => ({
        kind: 'start-agent',
        id: `start-agent-${node}`,
        projectId: 'project',
        target: `${node}-1`,
        createdAt: 1,
        attempts: 0,
        notBefore: 1,
        payload: { node, provider: 'claude', cwd: '/work', runtimeMode: 'supervised' }
    });

    const fakeDeps = (overrides: Partial<StartAgentDeps> = {}) => {
        const calls: string[] = [];
        const deps: StartAgentDeps = {
            placed: () => true,
            hasChat: () => false,
            createChat: async (payload) => {
                calls.push(`create chat ${JSON.stringify(payload)}`);
            },
            composerPreference: () => ({}),
            killChat: async (chatId) => {
                calls.push(`kill chat ${chatId}`);
            },
            hasSession: () => false,
            createSession: async (options) => {
                calls.push(`create session ${JSON.stringify(options)}`);
            },
            killSession: async (sessionId) => {
                calls.push(`kill session ${sessionId}`);
            },
            ...overrides
        };
        return { calls, deps };
    };

    test('nothing a chat starts with is wider than the node that opened it, the composer preference included', async () => {
        const { calls, deps } = fakeDeps({ composerPreference: () => ({ runtimeMode: 'full-access' }) });
        const opened = entry('chat');
        // Opened by a terminal agent in auto-accept-edits. The person's full access is narrowed to it.
        await startAgentHandler(deps)({ ...opened, payload: { node: 'chat', provider: 'claude', cwd: '/work', ceiling: 'auto-accept-edits' } });
        // With no preference at all the default, full access, is narrowed the same way.
        const bare = fakeDeps();
        await startAgentHandler(bare.deps)({ ...opened, payload: { node: 'chat', provider: 'claude', cwd: '/work', ceiling: 'supervised' } });
        // A terminal entry that somehow asks for more than its opener has is narrowed as well.
        await startAgentHandler(bare.deps)({
            ...entry('terminal'),
            payload: { node: 'terminal', provider: 'claude', cwd: '/work', runtimeMode: 'full-access', ceiling: 'auto' }
        });
        expect([...calls, ...bare.calls]).toEqual([
            'create chat {"chatId":"chat-1","provider":"claude","cwd":"/work","runtimeMode":"auto-accept-edits"}',
            'create chat {"chatId":"chat-1","provider":"claude","cwd":"/work","runtimeMode":"supervised"}',
            'create session {"sessionId":"terminal-1","cols":120,"rows":40,"cwd":"/work","agent":{"kind":"claude","runtimeMode":"auto"}}'
        ]);
    });

    test("the entry a tool owes carries the ceiling the tool decided as it is, and a chat its opener's mode", () => {
        const modes = {
            chatMode: (id: string) => (id === 'lead' ? ('auto' as const) : undefined),
            launch: (id: string) =>
                id === 'shell' || id === 'switched'
                    ? { kind: 'claude' as const, runtimeMode: 'auto-accept-edits' as const }
                    : id === 'plain'
                      ? null
                      : undefined,
            reportedMode: (id: string) => (id === 'switched' ? ('supervised' as const) : null),
            ceiling: () => null
        };
        const start = { projectId: 'p', nodeId: 'n', node: 'chat' as const, provider: 'claude' as const, cwd: null };
        // The ceiling is the lineage's, never worked out again from the opener, which may read otherwise by now.
        expect(startAgentWork({ ...start, openedBy: 'lead', ceiling: 'full-access' }, modes).payload).toEqual({
            node: 'chat',
            provider: 'claude',
            cwd: null,
            runtimeMode: 'auto',
            ceiling: 'full-access'
        });
        expect(startAgentWork({ ...start, openedBy: 'shell', ceiling: 'supervised' }, modes).payload).toEqual({
            node: 'chat',
            provider: 'claude',
            cwd: null,
            ceiling: 'supervised'
        });
        // A CLI typed into a plain shell, or a node the daemon runs nothing for, counts as the strictest.
        expect(nodeMode(modes)('plain')).toBe('supervised');
        expect(nodeMode(modes)('nobody')).toBe('supervised');
        const unreported = { chatMode: () => undefined, reportedMode: () => undefined, ceiling: () => null };
        expect(nodeMode({ ...unreported, launch: () => ({ kind: 'codex' }) })('x')).toBe('full-access');
        expect(nodeMode({ ...unreported, launch: () => ({ kind: 'codex', resume: 'abc' }) })('x')).toBe('supervised');
        // What the hooks reported outranks the launch, since a person can switch modes inside the CLI.
        expect(nodeMode(modes)('switched')).toBe('supervised');
        expect(nodeMode({ chatMode: () => undefined, launch: () => null, reportedMode: () => 'full-access', ceiling: () => null })('x')).toBe('full-access');
        // Nothing a node reports or keeps in its own file takes it above what its opener gave it.
        expect(nodeMode({ chatMode: () => 'full-access', launch: () => undefined, reportedMode: () => undefined, ceiling: () => 'auto' })('x')).toBe('auto');
        expect(nodeMode({ chatMode: () => undefined, launch: () => null, reportedMode: () => 'full-access', ceiling: () => 'auto' })('x')).toBe('auto');
    });

    test('a chat that left memory counts in the mode it stored, never above its ceiling, and an unknown node as the strictest', () => {
        const stored = (chatId: string, runtimeMode: RuntimeMode) => ({ chatId, runtimeMode }) as ChatInfo;
        const shells = new Set(['shell']);
        const chatInfo = chatInfoOf({
            chats: {
                get: (id: string) => (id === 'loaded' ? ({ info: stored('loaded', 'auto') } as ChatSession) : undefined),
                list: () => [stored('loaded', 'full-access'), stored('away', 'full-access'), stored('shell', 'full-access')]
            },
            sessions: { get: (id: string) => (shells.has(id) ? ({ launch: null } as Session) : undefined) }
        });
        const modes = (ceiling: RuntimeMode | null) => ({
            chatMode: (id: string) => chatInfo(id)?.runtimeMode,
            launch: () => null,
            reportedMode: () => undefined,
            ceiling: () => ceiling
        });
        expect(nodeMode(modes(null))('away')).toBe('full-access');
        expect(nodeMode(modes('supervised'))('away')).toBe('supervised');
        expect(nodeMode(modes(null))('nobody')).toBe('supervised');
        // A loaded chat answers for itself, and a node with a terminal session, a plain shell too, through that session.
        expect(nodeMode(modes(null))('loaded')).toBe('auto');
        expect(nodeMode(modes(null))('shell')).toBe('supervised');
    });

    test('the account of a chat that left memory is the one it ran on, and a node with a terminal session answers through it', () => {
        const stored = (chatId: string, provider: AgentKind, account: string) => ({ chatId, provider, account }) as ChatInfo;
        const unused = (): never => {
            throw new Error('not used for an account');
        };
        const host = agentStartHost({
            installed: async () => [],
            providers: { get: unused, kinds: () => [] },
            prompts: { put: unused },
            enqueue: unused,
            chats: {
                get: (id: string) => (id === 'loaded' ? ({ info: stored('loaded', 'codex', 'work') } as ChatSession) : undefined),
                list: () => [stored('loaded', 'claude', 'stale'), stored('away', 'claude', 'second'), stored('shell', 'claude', 'second')]
            } as unknown as Parameters<typeof agentStartHost>[0]['chats'],
            sessions: { get: (id: string) => (id === 'shell' ? ({ launch: null, agent: null } as Session) : undefined) },
            lineage: { ceilingOf: () => null },
            openedCount: () => 0
        });
        expect(host.accountOf!('away')).toEqual({ kind: 'claude', account: 'second' });
        expect(host.accountOf!('loaded')).toEqual({ kind: 'codex', account: 'work' });
        // A plain shell runs no CLI this machine knows, whatever a chat of the same id once kept.
        expect(host.accountOf!('shell')).toBeNull();
        expect(host.accountOf!('nobody')).toBeNull();
    });

    test('an opener that is no node is read as no chat and no session, whatever node carries its id', () => {
        const ids = ['external-cred-1', 'voice:session-1', 'routine:nightly', 'extension:pets', 'peer:mac-2:chat-1'];
        const info = (chatId: string) => ({ chatId, provider: 'claude', account: 'second', runtimeMode: 'full-access' }) as ChatInfo;
        const chats = {
            get: (id: string) => (id === 'external-cred-1' ? ({ info: info(id) } as ChatSession) : undefined),
            list: () => ids.map(info)
        };
        const sessions = {
            get: (id: string) =>
                id === 'voice:session-1'
                    ? ({ launch: { kind: 'claude', runtimeMode: 'full-access' }, reportedMode: 'full-access', agent: null } as Session)
                    : undefined
        };
        const unused = (): never => {
            throw new Error('not used for a mode or an account');
        };
        const host = agentStartHost({
            installed: async () => [],
            providers: { get: unused, kinds: () => [] },
            prompts: { put: unused },
            enqueue: unused,
            chats: chats as unknown as Parameters<typeof agentStartHost>[0]['chats'],
            sessions,
            lineage: { ceilingOf: () => null },
            openedCount: () => 0
        });
        const chatInfo = chatInfoOf({ chats, sessions });
        for (const id of ids) {
            expect(chatInfo(id)).toBeUndefined();
            expect(host.modeOf(id)).toBe('supervised');
            expect(host.accountOf!(id)).toBeNull();
        }
    });

    test('an explicit model survives the durable outbox and overrides the composer preference', async () => {
        const selection = { model: 'gpt-5.6-sol', options: { effort: 'low', serviceTier: false } };
        const work = startAgentWork(
            {
                projectId,
                nodeId: 'chat-1',
                openedBy: 'lead',
                node: 'chat',
                provider: 'codex',
                cwd: '/work',
                ceiling: 'supervised',
                selection
            },
            { chatMode: () => 'supervised' }
        );
        const outbox = new OutboxStore(home);
        await outbox.load();
        const saved = await outbox.put(projectId, 'chat-1', work, 1);
        const loaded = new OutboxStore(home);
        await loaded.load();
        const { calls, deps } = fakeDeps({ composerPreference: () => ({ selection: { model: 'gpt-6-astra', options: {} } }) });
        await startAgentHandler(deps)(loaded.list().find((entry) => entry.id === saved.id) as StartAgentEntry);
        expect(calls[0]).toContain(JSON.stringify(selection));
        expect(calls[0]).not.toContain('gpt-6-astra');
    });

    test('a chat takes the model and mode of the composer preference, and the mode of the chat that opened it beats it', async () => {
        const opus = { model: 'claude-opus-5', options: { effort: 'high' } };
        const { calls, deps } = fakeDeps({ composerPreference: () => ({ runtimeMode: 'auto', selection: opus }) });
        await startAgentHandler(deps)(entry('chat'));
        const unopened = entry('chat');
        await startAgentHandler(deps)({ ...unopened, payload: { node: 'chat', provider: 'claude', cwd: '/work' } });
        expect(calls).toEqual([
            `create chat {"chatId":"chat-1","provider":"claude","cwd":"/work","selection":${JSON.stringify(opus)},"runtimeMode":"supervised"}`,
            `create chat {"chatId":"chat-1","provider":"claude","cwd":"/work","selection":${JSON.stringify(opus)},"runtimeMode":"auto"}`
        ]);
    });

    test('what already runs is left alone, and so is a node that is gone', async () => {
        const { calls, deps } = fakeDeps({ hasChat: () => true, hasSession: () => true });
        await startAgentHandler(deps)(entry('chat'));
        await startAgentHandler(deps)(entry('terminal'));
        const gone = fakeDeps({ placed: () => false });
        await startAgentHandler(gone.deps)(entry('chat'));
        expect([...calls, ...gone.calls]).toEqual([]);
    });

    test('a node deleted while its session was being made has that session ended', async () => {
        let placed = true;
        const { calls, deps } = fakeDeps({
            placed: () => placed,
            createSession: async () => {
                // The delete lands while the create is still on its way.
                placed = false;
            }
        });
        await startAgentHandler(deps)(entry('terminal'));
        expect(calls).toEqual(['kill session terminal-1']);
    });

    test('a client that made the session first is no failure, and a real failure reaches the worker, which gives up at once', async () => {
        const exists = fakeDeps({
            createSession: async () => {
                throw Object.assign(new Error('Session terminal-1 already exists'), { code: 'session-exists' });
            }
        });
        await startAgentHandler(exists.deps)(entry('terminal'));
        expect(exists.calls).toEqual([]);

        const broken = fakeDeps({
            createChat: async () => {
                throw new Error('spawn failed');
            }
        });
        await expect(startAgentHandler(broken.deps)(entry('chat'))).rejects.toThrow('spawn failed');
        expect(broken.calls).toEqual([]);
    });
});
