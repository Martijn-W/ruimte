import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChatStore, claudeProjectSlug } from '@adecore/agents/chat';
import { ManualClock } from '@adecore/agents/testing';
import type { ProjectContent, ProjectNode, RuntimeMode } from '@ruimte/contracts';
import { sayAndSettle } from '../chat/lead-chat-test-helpers.ts';
import type { WorktreeHost } from '../git/worktree-host.ts';
import { handleMcpRequest } from '../mcp/mcp-route.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { CHAT_TOKEN_VARIABLE } from '../ruimte-mcp.ts';
import { bootTestDaemon, invokeTool, releasedProject, turnsOf, type TestDaemon } from '../testing/test-daemon.ts';
import type { StartAgentEntry } from './outbox.ts';

/*
 * A chat nobody reads leaves memory after ten minutes (`CHAT_UNLOAD_AFTER_MS`), while its CLI keeps the
 * token it was loaded with. What that chat may open, fork, merge, execute or schedule is the mode it
 * was in, the same as while it was loaded, never wider than the ceiling its own opener gave it.
 */

function chatNode(id: string, title: string, x: number): ProjectNode {
    return { id, kind: 'chat', title, x, y: 0, w: 560, h: 640, provider: 'claude', providerFixed: true };
}

function content(): ProjectContent {
    return {
        name: 'repo',
        color: '#123456',
        views: [
            {
                kind: 'canvas',
                id: 'main',
                name: 'Canvas',
                nodes: [chatNode('chat-boss', 'Boss', -600), chatNode('chat-lead', 'Lead', 0), chatNode('chat-kid', 'Lexer', 600)],
                texts: [],
                edges: [],
                layouts: []
            }
        ]
    };
}

let root: string;
let home: string;
let folder: string;
let store: ProjectStore;
let projectId: string;
let clock: ManualClock;
let running: TestDaemon[];
let daemon: TestDaemon;

beforeEach(async () => {
    ({ root, home, folder, store, projectId } = await releasedProject('ruimte-start-agent-mode-', content()));
    clock = new ManualClock();
    running = [];
    daemon = await boot();
});

afterEach(async () => {
    for (const each of running) {
        await each.stop();
    }
    store.closeAll();
    await rm(root, { recursive: true, force: true });
});

async function boot(): Promise<TestDaemon> {
    const booted = await bootTestDaemon({ home, store, clock });
    running.push(booted);
    return booted;
}

/* A chat in `mode` that finished one turn, which no client reads. */
async function chatWithTurn(on: TestDaemon, chatId: string, mode: RuntimeMode): Promise<void> {
    await on.chats.create({ chatId, provider: 'claude', cwd: folder, runtimeMode: mode });
    await sayAndSettle(on, chatId, 'alpha');
}

/* The chat leaves memory as the ten minutes without a reader make it, without waiting them out. */
async function unload(on: TestDaemon, chatId: string): Promise<void> {
    expect(await on.chats.unloadIdle(chatId)).toBe(true);
    expect(on.chats.get(chatId)).toBeUndefined();
}

/* The token the CLI of this chat presents as its bearer; only compared, never printed. */
function tokenOf(on: TestDaemon, chatId: string): string {
    const token = on.chatEnvs
        .map((env) => env[CHAT_TOKEN_VARIABLE])
        .find((candidate) => candidate !== undefined && on.chatManager.chatIdForToken(candidate) === chatId);
    if (token === undefined) {
        throw new Error(`No CLI of ${chatId} was given a token`);
    }
    return token;
}

/* The ceiling an agent that opened `chat-lead` gave it, as the lineage keeps it. */
async function leadCeiling(ceiling: RuntimeMode, depth = 1): Promise<void> {
    await daemon.lineage.put({ projectId, nodeId: 'chat-lead', openedBy: 'chat-boss', depth, agent: true, ceiling });
}

function idOf(line: string | undefined): string {
    return line!.split('\t')[0]!;
}

function lastStart(on: TestDaemon): StartAgentEntry['payload'] | undefined {
    const work = on.enqueued.filter((entry) => entry.kind === 'start-agent').at(-1);
    return work?.payload as StartAgentEntry['payload'] | undefined;
}

/* A chat child of `chat-lead` with one turn and the transcript Claude Code would have written for it, so it can be forked. */
async function kidWithTranscript(): Promise<void> {
    await daemon.lineage.put({ projectId, nodeId: 'chat-kid', openedBy: 'chat-lead', depth: 1, agent: true, ceiling: 'full-access' });
    await chatWithTurn(daemon, 'chat-kid', 'full-access');
    const sessionId = daemon.chats.get('chat-kid')!.info.agentSessionId!;
    const [turn] = turnsOf(daemon, 'chat-kid');
    const lines = [
        { type: 'user', uuid: 'prompt-0', isSidechain: false, sessionId, message: { role: 'user', content: 'alpha' } },
        { type: 'assistant', uuid: turn!.native!.lastUuid, isSidechain: false, sessionId, message: { content: [{ type: 'text', text: 'echo' }] } }
    ];
    const dir = join(daemon.chats.claudeProjectsDir, claudeProjectSlug(folder));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${sessionId}.jsonl`), lines.map((entry) => JSON.stringify(entry)).join('\n'));
}

describe('a chat that left memory', () => {
    test('is gone from memory, still listed with its full-access mode, and its token still names it', async () => {
        await chatWithTurn(daemon, 'chat-lead', 'full-access');
        const token = tokenOf(daemon, 'chat-lead');

        await unload(daemon, 'chat-lead');

        expect(daemon.chats.list().find((info) => info.chatId === 'chat-lead')?.runtimeMode).toBe('full-access');
        expect(daemon.chatManager.chatIdForToken(token)).toBe('chat-lead');
        expect(daemon.bundles.agents.targetForToken(token)).toBe('chat-lead');
    });

    test('while loaded, a full-access chat starts a child in full access (the baseline the unloaded chat must match)', async () => {
        await chatWithTurn(daemon, 'chat-lead', 'full-access');

        const [line] = await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude', mode: 'full-access' });
        expect(line).not.toStartWith('refused');
        const child = idOf(line);
        await daemon.worker.settled();

        expect(lastStart(daemon)).toMatchObject({ runtimeMode: 'full-access', ceiling: 'full-access' });
        expect(daemon.lineage.ceilingOf(child)).toBe('full-access');
        expect(daemon.chats.get(child)?.info.runtimeMode).toBe('full-access');
    });

    test('a loaded chat in full access under a supervised ceiling opens only supervised children', async () => {
        await chatWithTurn(daemon, 'chat-lead', 'full-access');
        await leadCeiling('supervised');
        expect(daemon.chats.get('chat-lead')?.info.runtimeMode).toBe('full-access');

        const [refusal] = await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude', mode: 'full-access' });
        expect(refusal).toStartWith('refused\tmode-above-parent\t');

        const [line] = await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude' });
        expect(line).not.toStartWith('refused');
        const child = idOf(line);
        await daemon.worker.settled();
        expect(daemon.lineage.ceilingOf(child)).toBe('supervised');
        expect(daemon.chats.get(child)?.info.runtimeMode).toBe('supervised');
    });

    test('a child without an explicit mode runs in auto when its opener runs in auto, loaded or not', async () => {
        await chatWithTurn(daemon, 'chat-lead', 'auto');
        const checkChild = async () => {
            const [line] = await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude' });
            expect(line).not.toStartWith('refused');
            const child = idOf(line);
            await daemon.worker.settled();
            expect(lastStart(daemon)).toMatchObject({ runtimeMode: 'auto', ceiling: 'auto' });
            expect(daemon.lineage.ceilingOf(child)).toBe('auto');
            expect(daemon.chats.get(child)?.info.runtimeMode).toBe('auto');
        };

        await checkChild();
        await unload(daemon, 'chat-lead');
        await checkChild();
    });

    // RP-204: the mode it stored counts, so asking for it is no mode-above-parent.
    test('starts a child in full access when it asks for full access, and stays out of memory', async () => {
        await chatWithTurn(daemon, 'chat-lead', 'full-access');
        await unload(daemon, 'chat-lead');

        const [line] = await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude', mode: 'full-access' });
        expect(line).not.toStartWith('refused');
        const child = idOf(line);
        await daemon.worker.settled();

        expect(lastStart(daemon)).toMatchObject({ runtimeMode: 'full-access', ceiling: 'full-access' });
        expect(daemon.lineage.ceilingOf(child)).toBe('full-access');
        expect(daemon.chats.get(child)?.info.runtimeMode).toBe('full-access');
        // Reading its mode did not load the opener again.
        expect(daemon.chats.get('chat-lead')).toBeUndefined();
    });

    // RP-204: the child takes the stored mode, not the supervised fallback for a chat whose mode nothing reads.
    test('without mode, opens a child in the full-access mode it stored', async () => {
        await chatWithTurn(daemon, 'chat-lead', 'full-access');
        await unload(daemon, 'chat-lead');

        const [line] = await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude' });
        expect(line).not.toStartWith('refused');
        const child = idOf(line);
        await daemon.worker.settled();

        expect(lastStart(daemon)).toMatchObject({ runtimeMode: 'full-access', ceiling: 'full-access' });
        expect(daemon.chats.get(child)?.info.runtimeMode).toBe('full-access');
        expect(daemon.chats.get('chat-lead')).toBeUndefined();
    });

    // RP-204: every role starts within the stored mode, none refused with mode-above-parent.
    test('opens a team in full access from a parent at depth zero', async () => {
        await chatWithTurn(daemon, 'chat-lead', 'full-access');
        await unload(daemon, 'chat-lead');

        const roles = [
            { title: 'Lexer', prompt: 'lex', provider: 'claude' },
            { title: 'Parser', prompt: 'parse', provider: 'claude' }
        ];
        const lines = await invokeTool(daemon, 'chat-lead', 'agent_team', { label: 'Crew', mode: 'full-access', roles: JSON.stringify(roles) });
        expect(lines[0]).not.toStartWith('refused');
        const children = lines.slice(1).map(idOf);
        await daemon.worker.settled();

        expect(children).toHaveLength(2);
        for (const child of children) {
            expect(daemon.lineage.ceilingOf(child)).toBe('full-access');
            expect(daemon.chats.get(child)?.info.runtimeMode).toBe('full-access');
        }
    });

    describe('under a ceiling of supervised set after it left memory', () => {
        beforeEach(async () => {
            await chatWithTurn(daemon, 'chat-lead', 'full-access');
            await unload(daemon, 'chat-lead');
            // Only now, so the info kept for the unloaded chat is provably wider than its ceiling.
            await leadCeiling('supervised', 0);
        });

        test('a start wider than supervised is refused', async () => {
            const [refusal] = await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude', mode: 'auto-accept-edits' });
            expect(refusal).toStartWith('refused\tmode-above-parent\t');
            expect(daemon.enqueued.filter((entry) => entry.kind === 'start-agent')).toEqual([]);
        });

        test('a start without mode opens its child in supervised at most', async () => {
            const [line] = await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude' });
            expect(line).not.toStartWith('refused');
            const child = idOf(line);
            await daemon.worker.settled();

            expect(daemon.lineage.ceilingOf(child)).toBe('supervised');
            expect(daemon.chats.get(child)?.info.runtimeMode).toBe('supervised');
        });

        test('a team wider than supervised is refused, its parent at depth zero', async () => {
            const roles = [{ title: 'Lexer', prompt: 'lex', provider: 'claude' }];
            const [refusal] = await invokeTool(daemon, 'chat-lead', 'agent_team', { label: 'Crew', mode: 'full-access', roles: JSON.stringify(roles) });
            expect(refusal).toStartWith('refused\tmode-above-parent\t');
            expect(daemon.enqueued.filter((entry) => entry.kind === 'start-agent')).toEqual([]);
        });
    });

    // RP-204: the fork gets the opener's stored mode as ceiling and mode, never silently narrower.
    test('forks a chat it opened into a full-access child', async () => {
        await chatWithTurn(daemon, 'chat-lead', 'full-access');
        await kidWithTranscript();
        await unload(daemon, 'chat-lead');

        const [line] = await invokeTool(daemon, 'chat-lead', 'agent_fork', { id: 'chat-kid', title: 'Lexer B' });
        expect(line).toStartWith('fork\t');
        const forkId = line!.split('\t')[1]!;

        expect(daemon.lineage.ceilingOf(forkId)).toBe('full-access');
        expect((await new ChatStore(home).read(forkId))?.info.runtimeMode).toBe('full-access');
        expect(daemon.chats.get('chat-lead')).toBeUndefined();
    });

    test('loaded again and narrowed by a person, opens nothing wider than its current mode, also once it left memory again', async () => {
        await chatWithTurn(daemon, 'chat-lead', 'full-access');
        await unload(daemon, 'chat-lead');

        await daemon.chats.create({ chatId: 'chat-lead', provider: 'claude' });
        expect(await daemon.request('chat.configure', { chatId: 'chat-lead', runtimeMode: 'supervised' })).toMatchObject({ ok: true });
        expect(daemon.host.starts.modeOf('chat-lead')).toBe('supervised');
        expect((await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude', mode: 'full-access' }))[0]).toStartWith('refused\tmode-above-parent\t');

        await daemon.chats.persisted('chat-lead');
        await unload(daemon, 'chat-lead');
        expect(daemon.chats.list().find((info) => info.chatId === 'chat-lead')?.runtimeMode).toBe('supervised');
        expect(daemon.host.starts.modeOf('chat-lead')).toBe('supervised');
        expect((await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude', mode: 'full-access' }))[0]).toStartWith('refused\tmode-above-parent\t');
    });

    test('killing the reloaded chat forgets its old token, mode and account', async () => {
        await chatWithTurn(daemon, 'chat-lead', 'full-access');
        const token = tokenOf(daemon, 'chat-lead');
        await unload(daemon, 'chat-lead');
        await daemon.chats.create({ chatId: 'chat-lead' });
        await daemon.chats.kill('chat-lead');

        expect(daemon.bundles.agents.targetForToken(token)).toBeNull();
        expect(daemon.host.starts.modeOf('chat-lead')).toBe('supervised');
        expect(daemon.host.starts.accountOf!('chat-lead')).toBeNull();
    });

    test('whose record was deleted keeps a valid token but no info, and falls back to supervised', async () => {
        await chatWithTurn(daemon, 'chat-lead', 'full-access');
        const token = tokenOf(daemon, 'chat-lead');
        await unload(daemon, 'chat-lead');

        expect(await daemon.chats.deleteRecord('chat-lead')).toBe(true);

        expect(daemon.chats.list().find((info) => info.chatId === 'chat-lead')).toBeUndefined();
        expect(daemon.chatManager.chatIdForToken(token)).toBe('chat-lead');
        expect(daemon.host.starts.modeOf('chat-lead')).toBe('supervised');
        expect((await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude', mode: 'full-access' }))[0]).toStartWith('refused\tmode-above-parent\t');
    });
});

describe('after a restart of the machine', () => {
    test('an older start without a ceiling still obeys its lineage', async () => {
        await leadCeiling('supervised');
        daemon.worker.stop();
        await daemon.outbox.put(
            projectId,
            'chat-lead',
            { kind: 'start-agent', payload: { node: 'chat', provider: 'claude', cwd: folder, runtimeMode: 'full-access' } },
            clock.now()
        );
        await daemon.stop();
        running = running.filter((each) => each !== daemon);

        const after = await boot();
        await after.worker.settled();
        expect(after.chats.get('chat-lead')?.info.runtimeMode).toBe('supervised');
        expect(after.outbox.owed('start-agent', 'chat-lead')).toBeUndefined();
    });

    test('a finished chat is only on disk, and its old token names nobody and gets 401 from the MCP route', async () => {
        await chatWithTurn(daemon, 'chat-lead', 'full-access');
        const token = tokenOf(daemon, 'chat-lead');
        await daemon.chats.persisted('chat-lead');
        await daemon.stop();
        running = running.filter((each) => each !== daemon);

        const after = await boot();

        expect(after.chats.get('chat-lead')).toBeUndefined();
        expect(await after.chats.hasStored('chat-lead')).toBe(true);
        expect(after.bundles.agents.targetForToken(token)).toBeNull();
        const request = new Request('http://127.0.0.1:4210/mcp', {
            method: 'POST',
            headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
            })
        });
        const answer = await handleMcpRequest(request, {
            targetForToken: after.bundles.agents.targetForToken,
            host: after.host,
            actions: after.bundles.actions,
            tools: []
        });
        expect(answer.status).toBe(401);
        // Nothing can call as this chat now; a direct read of its mode stays the narrowest.
        expect(after.host.starts.modeOf('chat-lead')).toBe('supervised');
    });

    test('a start accepted before the restart runs exactly once after it, under its own ceiling', async () => {
        await chatWithTurn(daemon, 'chat-lead', 'full-access');
        daemon.worker.stop();
        const [line] = await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude', mode: 'full-access', prompt: 'go' });
        expect(line).not.toStartWith('refused');
        const child = idOf(line);
        expect(daemon.outbox.owed('start-agent', child)?.payload).toMatchObject({ runtimeMode: 'full-access', ceiling: 'full-access' });
        await daemon.stop();
        running = running.filter((each) => each !== daemon);

        const after = await boot();
        await after.worker.settled();
        await after.until(() => after.chats.get(child)?.info.activeTurnId === null && turnsOf(after, child).length === 1);
        await after.worker.settled();

        expect(after.chats.get(child)?.info.runtimeMode).toBe('full-access');
        expect(after.claude.started).toHaveLength(1);
        expect(after.outbox.owed('start-agent', child)).toBeUndefined();
        expect(after.chats.get('chat-lead')).toBeUndefined();
    });
});

test('a node with no chat, no session and no lineage runs in supervised', () => {
    expect(daemon.host.starts.modeOf('chat-nobody')).toBe('supervised');
});

describe('every reader of the mode reads a chat that left memory as the mode it stored', () => {
    describe('worktree merge with hooks', () => {
        let merged: number;
        let proposed: number;

        beforeEach(async () => {
            merged = 0;
            proposed = 0;
            const worktrees: WorktreeHost = {
                list: async () => [{ path: join(root, 'worktrees', 'lexer'), branch: 'lexer', nodeId: 'chat-kid', repo: 'project', main: root }],
                diff: () => Promise.reject(new Error('not used here')),
                predict: async () => [],
                setOf: async () => null,
                hooks: async () => ({
                    hooks: [{ name: 'post-merge', events: ['post-merge'] }],
                    digest: 'hooks-1',
                    branch: 'lexer',
                    into: 'main',
                    target: folder
                }),
                merge: async () => {
                    merged++;
                    return { actionId: `merge-${merged}`, summary: 'Merged lexer into main.', output: '', into: 'main' };
                },
                propose: () => {
                    proposed++;
                    return { proposalId: `proposal-${proposed}`, outcome: 'waiting' };
                }
            };
            daemon.host.worktrees = worktrees;
            await daemon.lineage.put({ projectId, nodeId: 'chat-kid', openedBy: 'chat-lead', depth: 1, agent: true, ceiling: 'full-access' });
            await chatWithTurn(daemon, 'chat-lead', 'full-access');
        });

        // RP-204: the unloaded chat merges as it would loaded, with no card as if it ran in supervised.
        test('a full-access opener merges without a card, loaded or not', async () => {
            expect((await invokeTool(daemon, 'chat-lead', 'worktree_merge', { branch: 'lexer' }))[0]).not.toStartWith('refused');
            expect([merged, proposed]).toEqual([1, 0]);

            await unload(daemon, 'chat-lead');
            expect((await invokeTool(daemon, 'chat-lead', 'worktree_merge', { branch: 'lexer' }))[0]).not.toStartWith('refused');
            expect([merged, proposed]).toEqual([2, 0]);
        });

        test('under a ceiling of supervised the unloaded opener gets a card and merges nothing', async () => {
            await unload(daemon, 'chat-lead');
            await leadCeiling('supervised');

            await invokeTool(daemon, 'chat-lead', 'worktree_merge', { branch: 'lexer' });
            expect([merged, proposed]).toEqual([0, 1]);
        });
    });

    describe('database execute', () => {
        const statement = { connection: 'main', sql: 'delete from orders' };

        beforeEach(async () => {
            await chatWithTurn(daemon, 'chat-lead', 'full-access');
        });

        // RP-204: the unloaded chat is not refused with database-write-mode, as it would not be loaded.
        test('a full-access opener is not refused for its mode, loaded or not, and gets the same answer both ways', async () => {
            const loaded = await invokeTool(daemon, 'chat-lead', 'database_execute', statement);
            expect(loaded[0]).not.toStartWith('refused\tdatabase-write-mode\t');

            await unload(daemon, 'chat-lead');
            const unloaded = await invokeTool(daemon, 'chat-lead', 'database_execute', statement);
            expect(unloaded[0]).not.toStartWith('refused\tdatabase-write-mode\t');
            expect(unloaded[0]).toBe(loaded[0]!);
        });

        test('under a ceiling of supervised the unloaded opener is refused with database-write-mode', async () => {
            await unload(daemon, 'chat-lead');
            await leadCeiling('supervised');

            expect((await invokeTool(daemon, 'chat-lead', 'database_execute', statement))[0]).toStartWith('refused\tdatabase-write-mode\t');
        });
    });

    describe('saving a routine that asks for full access, with its CLI named', () => {
        const routine = { title: 'Fixer', at: 'daily 08:00', prompt: 'Fix.', agent: 'claude', mode: 'full-access' };

        beforeEach(async () => {
            await chatWithTurn(daemon, 'chat-lead', 'full-access');
            await unload(daemon, 'chat-lead');
        });

        // RP-204: the routine keeps full access, not narrowed to supervised.
        test('under a ceiling of full access the unloaded opener keeps full access', async () => {
            await leadCeiling('full-access');

            const [line] = await invokeTool(daemon, 'chat-lead', 'routine_new', routine);
            expect(line).toBe('saved\tfixer\tFixer\tagent\tfull-access\tprivate');
        });

        test('under a ceiling of supervised the unloaded opener saves it narrowed to supervised', async () => {
            await leadCeiling('supervised');

            const [line] = await invokeTool(daemon, 'chat-lead', 'routine_new', routine);
            expect(line).toBe('saved\tfixer\tFixer\tagent\tsupervised\tprivate');
        });
    });
});

describe('every reader of the account reads a chat that left memory as the account it ran on', () => {
    beforeEach(async () => {
        await chatWithTurn(daemon, 'chat-lead', 'full-access');
    });

    test('its CLI and account are the ones it ran on while loaded', async () => {
        const loaded = daemon.host.starts.accountOf!('chat-lead');
        expect(loaded).toEqual({ kind: 'claude' });

        await unload(daemon, 'chat-lead');
        expect(daemon.host.starts.accountOf!('chat-lead')).toEqual(loaded);
        expect(daemon.chats.get('chat-lead')).toBeUndefined();
    });

    test('a child on its CLI inherits its account, loaded or not', async () => {
        await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude' });
        const loaded = lastStart(daemon)?.account;
        expect(loaded).toBe('claude');

        await unload(daemon, 'chat-lead');
        const [line] = await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude' });
        expect(line).not.toStartWith('refused');
        expect(lastStart(daemon)?.account).toBe(loaded);
    });

    test('provider_info limits reads the plan of its account, loaded or not', async () => {
        const loaded = await invokeTool(daemon, 'chat-lead', 'provider_info', { action: 'limits' });
        expect(loaded[0]).not.toStartWith('refused\tno-agent\t');

        await unload(daemon, 'chat-lead');
        expect(await invokeTool(daemon, 'chat-lead', 'provider_info', { action: 'limits' })).toEqual(loaded);
    });

    test('a routine that names no CLI takes the one it runs, loaded or not', async () => {
        expect((await invokeTool(daemon, 'chat-lead', 'routine_new', { title: 'Loaded', at: 'daily 08:00', prompt: 'Fix.' }))[0]).toStartWith('saved\t');
        await unload(daemon, 'chat-lead');

        const [line] = await invokeTool(daemon, 'chat-lead', 'routine_new', { title: 'Unloaded', at: 'daily 08:00', prompt: 'Fix.' });
        expect(line).toStartWith('saved\tunloaded\tUnloaded\tagent\t');
        const { routines } = await daemon.host.routines!.list(projectId);
        const providers = routines.map((entry) => [entry.routine.id, entry.routine.kind === 'agent' ? entry.routine.provider : null]);
        expect(providers).toEqual([
            ['loaded', 'claude'],
            ['unloaded', 'claude']
        ]);
    });
});
