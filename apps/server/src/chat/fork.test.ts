import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttachmentStore, ChatStore, claudeProjectSlug, type ForkKept } from '@adecore/agents/chat';
import { AgentLineageStore } from '@adecore/agents/coordination';
import { ManualClock, inProcess, fakeCodex, fakeCodexForks } from '@adecore/agents/testing';
import {
    NODE_SIZE,
    designNodeChats,
    type ChatInfo,
    type ChatItem,
    type ChatTurnItem,
    type ChatVisual,
    type ProjectCanvasView,
    type ProjectContent
} from '@ruimte/contracts';
import { CONTEXT_LEAD, toolsNote } from '../context/context-note.ts';
import { RUIMTE_UI_FENCE } from '../context/ui-fence.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { OPEN_BOUNDS } from '../sessions/open-bounds-test-helpers.ts';
import { bootTestDaemon, releasedProject, type TestDaemon } from '../testing/test-daemon.ts';
import { testChatManager } from './chat-manager-test-helpers.ts';
import { retire } from './chat-manager.fixture.test.ts';
import { ChatManager } from './chat-manager.ts';
import { assistantTexts, turnsOf } from './chat-test-helpers.ts';
import { chatForkDeps, forkChat, itemsThrough, type ChatForkDeps } from './fork.ts';
import { leadProject, removeNodes, sayAndSettle, writeLeadTranscript } from './lead-chat-test-helpers.ts';

const forkProviders = new ProviderRegistry();

/* A canvas kept in memory, read and rewritten through the two calls the project store gives a fork. */
function inMemoryCanvas(initial: ProjectContent) {
    let document = initial;
    const mutate: ChatForkDeps['mutate'] = async (_projectId, apply) => {
        const mutation = await apply(document, { shared: [] });
        document = mutation.content ?? document;
        await mutation.landed?.();
        return mutation.result;
    };
    return {
        get document() {
            return document;
        },
        read: async () => document,
        mutate
    };
}

describe('forking a Claude chat', () => {
    let root: string;
    let home: string;
    let folder: string;
    let store: ProjectStore;
    let projectId: string;
    let daemon: TestDaemon;

    beforeEach(async () => {
        ({ root, home, folder, store, projectId } = await releasedProject('ruimte-fork-', leadProject()));
        daemon = await bootTestDaemon({ home, store, clock: new ManualClock(), installed: ['claude', 'codex'] });
    });

    afterEach(async () => {
        await daemon.stop();
        store.closeAll();
        await rm(root, { recursive: true, force: true });
    });

    const say = (chatId: string, text: string): Promise<void> => sayAndSettle(daemon, chatId, text);

    /* Four turns, and the transcript Claude Code would have written for them, keyed on the uuids the turns ended on. */
    const fourTurns = async (): Promise<{ turns: ChatTurnItem[]; sessionId: string }> => {
        await daemon.chats.create({ chatId: 'chat-lead', provider: 'claude', cwd: folder });
        for (const word of ['alpha', 'bravo', 'charlie', 'delta']) {
            await say('chat-lead', word);
        }
        const turns = turnsOf(daemon.chats.get('chat-lead')!.thread.list());
        const sessionId = await writeLeadTranscript(daemon, folder, turns, { lastPrompt: true });
        return { turns, sessionId };
    };

    test('a fork at turn 2 of 4 is a node beside the original with the items through turn 2, its own transcript and a note for its agent', async () => {
        const { turns } = await fourTurns();
        expect(turns.every((turn) => turn.native?.lastUuid !== undefined)).toBe(true);
        const leadItems = daemon.chats.get('chat-lead')!.thread.list();

        const answer = await daemon.request('chat.fork', { chatId: 'chat-lead', turnId: turns[1]!.id });
        expect(answer).toMatchObject({ ok: true, result: { viewId: 'main', edgeId: expect.any(String) } });
        const { nodeId, info } = (answer as { result: { nodeId: string; info: ChatInfo } }).result;

        const record = (await new ChatStore(home).read(nodeId))!;
        expect(record.info).toMatchObject({ chatId: nodeId, provider: 'claude', forkOf: { chatId: 'chat-lead', turnId: turns[1]!.id }, activeTurnId: null });
        expect(record.info.agentSessionId).toBe(info.agentSessionId);
        expect(record.historyOwed).toBeUndefined();
        const expected = itemsThrough(leadItems, turns[1]!.id);
        expect(record.items.slice(0, -1).map((item) => item.id)).toEqual(expected.map((item) => item.id));
        expect(turnsOf(record.items).map((turn) => turn.id)).toEqual([turns[0]!.id, turns[1]!.id]);
        expect(record.items.at(-1)).toMatchObject({
            kind: 'note',
            text: 'Forked from Lexer after turn 2 of 4. The files stay as they are now, which may be newer than that turn. The folder is in no git repository, so the fork has no worktree of its own.',
            message: {
                from: 'chat-lead',
                title: 'Lexer',
                text: 'Forked after turn 2 of 4. The files stay as they are now, which may be newer than that turn. The folder is in no git repository, so the fork has no worktree of its own.'
            }
        });
        expect(record.preambles).toEqual([expect.stringContaining('forked from node chat-lead ("Lexer") after turn 2 of 4')]);

        const transcript = await readFile(join(daemon.chats.claudeProjectsDir, claudeProjectSlug(folder), `${info.agentSessionId}.jsonl`), 'utf8');
        const lines = transcript
            .trim()
            .split('\n')
            .map((raw) => JSON.parse(raw) as { uuid?: string; sessionId: string });
        expect(lines.map((entry) => entry.uuid ?? '-')).toEqual(['prompt-0', turns[0]!.native!.lastUuid!, '-', 'prompt-1', turns[1]!.native!.lastUuid!, '-']);
        expect(lines.every((entry) => entry.sessionId === info.agentSessionId)).toBe(true);

        const canvas = (await store.read(projectId)).views[0] as ProjectCanvasView;
        expect(canvas.nodes.find((node) => node.id === nodeId)).toMatchObject({
            kind: 'chat',
            provider: 'claude',
            providerFixed: true,
            title: 'Lexer (fork)',
            x: 600
        });
        expect(canvas.edges).toEqual([expect.objectContaining({ from: 'chat-lead', to: nodeId })]);
        expect([daemon.lineage.madeBy(nodeId), daemon.lineage.projectOf(nodeId)]).toEqual([null, projectId]);
    });

    test('the name of a fork of a chat with a long name is cut between two characters', async () => {
        const { turns } = await fourTurns();
        // The emoji takes the 120th and 121st unit, so a cut at 120 would keep its first half.
        const long = `${'a'.repeat(119)}😀b`;
        await store.mutate(projectId, (current) => ({
            content: {
                ...current,
                views: current.views.map((view) =>
                    view.kind === 'canvas' ? { ...view, nodes: view.nodes.map((node) => (node.id === 'chat-lead' ? { ...node, title: long } : node)) } : view
                )
            },
            result: null
        }));

        const answer = await daemon.request('chat.fork', { chatId: 'chat-lead', turnId: turns[1]!.id });
        const { nodeId } = (answer as { result: { nodeId: string } }).result;
        const canvas = (await store.read(projectId)).views[0] as ProjectCanvasView;
        expect(canvas.nodes.find((node) => node.id === nodeId)?.title).toBe('a'.repeat(119));
    });

    test('a chat view forks into a chat view listed right after it, with the items through the turn and its original to read', async () => {
        const { turns } = await fourTurns();
        const leadItems = daemon.chats.get('chat-lead')!.thread.list();
        await store.mutate(projectId, (current) => ({
            content: {
                ...current,
                views: [
                    { ...(current.views[0] as ProjectCanvasView), nodes: [] },
                    { kind: 'chat', id: 'chat-lead', name: 'Lexer', node: { provider: 'claude', providerFixed: true } },
                    { kind: 'drawing', id: 'sketch', name: 'Sketch' }
                ]
            },
            result: null
        }));

        const answer = await daemon.request('chat.fork', { chatId: 'chat-lead', turnId: turns[1]!.id });
        expect(answer).toMatchObject({ ok: true, result: { edgeId: null } });
        const { nodeId, viewId } = (answer as { result: { nodeId: string; viewId: string } }).result;
        expect(viewId).toBe(nodeId);

        const views = (await store.read(projectId)).views;
        expect(views.map((view) => view.id)).toEqual(['main', 'chat-lead', nodeId, 'sketch']);
        expect(views[2]).toMatchObject({ kind: 'chat', name: 'Lexer (fork)', node: { provider: 'claude', providerFixed: true } });
        expect((views[0] as ProjectCanvasView).nodes).toEqual([]);

        const record = (await new ChatStore(home).read(nodeId))!;
        expect(record.info.forkOf).toMatchObject({ chatId: 'chat-lead', turnId: turns[1]!.id });
        expect(record.items.slice(0, -1).map((item) => item.id)).toEqual(itemsThrough(leadItems, turns[1]!.id).map((item) => item.id));
        expect(record.preambles).toEqual([expect.stringContaining('forked from view chat-lead ("Lexer") after turn 2 of 4')]);
        expect(daemon.lineage.forkedFrom(nodeId)).toBe('chat-lead');
    });

    test('the first message in the fork carries its note and the next one does not', async () => {
        const { turns } = await fourTurns();
        const answer = await daemon.request('chat.fork', { chatId: 'chat-lead', turnId: turns[3]!.id });
        const { nodeId } = (answer as { result: { nodeId: string } }).result;
        await daemon.chats.create({ chatId: nodeId });
        await say(nodeId, 'go on');
        await say(nodeId, 'and then');
        const replies = assistantTexts(daemon.chats.get(nodeId)!.thread.list()).slice(-2);
        expect(replies[0]).toContain('forked from node chat-lead ("Lexer") after its last turn (turn 4)');
        expect(replies[0]).toEndWith('go on');
        expect(replies[1]).not.toContain('forked from');
        expect(daemon.chats.get(nodeId)!.preambles).toEqual([]);
        daemon.chats.persistAllSync();
        expect((await new ChatStore(home).read(nodeId))!.preambles).toEqual([]);
        // The fork resumed its own session, never the original's.
        expect(daemon.claude.started.at(-1)!.argv).toContain(`--resume=${daemon.chats.get(nodeId)!.info.agentSessionId!}`);
    });

    test('a fork deleted unused takes its record and transcript copy along, loaded or not, and one written in keeps its record', async () => {
        const { turns } = await fourTurns();
        const forkAt = async (turnId: string): Promise<{ nodeId: string; copy: string }> => {
            const answer = await daemon.request('chat.fork', { chatId: 'chat-lead', turnId });
            const { nodeId, info } = (answer as { result: { nodeId: string; info: ChatInfo } }).result;
            return { nodeId, copy: join(daemon.chats.claudeProjectsDir, claudeProjectSlug(folder), `${info.agentSessionId}.jsonl`) };
        };
        const unopened = await forkAt(turns[1]!.id);
        const loaded = await forkAt(turns[2]!.id);
        const spoken = await forkAt(turns[3]!.id);
        await daemon.chats.create({ chatId: loaded.nodeId });
        await daemon.chats.create({ chatId: spoken.nodeId });
        await say(spoken.nodeId, 'go on');

        await removeNodes(store, projectId, [unopened.nodeId, loaded.nodeId, spoken.nodeId]);
        // What a client does for a node that left, which only reaches a chat this daemon has loaded.
        await daemon.request('chat.kill', { chatId: loaded.nodeId });
        await daemon.pruned();
        const chats = new ChatStore(home);
        expect([await chats.read(unopened.nodeId), await chats.read(loaded.nodeId)]).toEqual([null, null]);
        expect([existsSync(unopened.copy), existsSync(loaded.copy)]).toEqual([false, false]);
        expect(await chats.read(spoken.nodeId)).not.toBeNull();
        expect(existsSync(spoken.copy)).toBe(true);
    });

    test('a Claude chat of six turns forked to Codex carries every turn, no session, a handoff in front of its first prompt and no wider mode', async () => {
        await daemon.chats.create({ chatId: 'chat-lead', provider: 'claude', cwd: folder, runtimeMode: 'supervised' });
        for (const word of ['one', 'two', 'three', 'four', 'five', 'six']) {
            await say('chat-lead', word);
        }
        const turns = turnsOf(daemon.chats.get('chat-lead')!.thread.list());
        daemon.chats.composerPreferences.set('client-1', { runtimeMode: 'full-access', selections: { codex: { model: 'gpt-5.5', options: {} } } });

        const answer = await daemon.request('chat.fork', { chatId: 'chat-lead', turnId: turns[5]!.id, provider: 'codex' });
        expect(answer).toMatchObject({ ok: true });
        const { nodeId } = (answer as { result: { nodeId: string } }).result;
        const record = (await new ChatStore(home).read(nodeId))!;
        expect(record.info).toMatchObject({
            provider: 'codex',
            agentSessionId: null,
            runtimeMode: 'supervised',
            forkOf: { chatId: 'chat-lead', turnId: turns[5]!.id }
        });
        expect(turnsOf(record.items).map((turn) => turn.id)).toEqual(turns.map((turn) => turn.id));
        expect(record.preambles).toHaveLength(1);
        expect(record.historyOwed).toBe(true);
        expect(record.preambles[0]).toStartWith('Ruimte: you take over a conversation that ran with Claude Code in node chat-lead ("Lexer")');
        expect(record.preambles[0]).toContain('What follows is all of it, as text.');
        expect(record.items.at(-1)).toMatchObject({
            kind: 'note',
            text: 'Forked from Lexer after its last turn (turn 6) and continued with Codex. Both work in the same folder from here. The agent got the whole conversation as text and can read the rest of Lexer itself.'
        });
        const canvas = (await store.read(projectId)).views[0] as ProjectCanvasView;
        expect(canvas.nodes.find((node) => node.id === nodeId)).toMatchObject({ provider: 'codex', providerFixed: true });
        // No copy of a transcript for a CLI that never had the conversation.
        expect(daemon.codex.started).toHaveLength(0);

        await daemon.chats.create({ chatId: nodeId });
        await say(nodeId, 'go on');
        const reply = assistantTexts(daemon.chats.get(nodeId)!.thread.list()).at(-1)!;
        // The note about the tools went in as developer instructions, so only the handoff stands before the text.
        expect(reply).toBe(`echo: ${record.preambles[0]}\n\ngo on (medium)`);
        await say(nodeId, 'note?');
        // The fork is linked to its original, which the real wiring reads as context.
        expect(assistantTexts(daemon.chats.get(nodeId)!.thread.list()).at(-1)).toBe(
            `${toolsNote({ depth: 0, visuals: true, uiFence: RUIMTE_UI_FENCE })} ${CONTEXT_LEAD}"Lexer" (chat). This is what the person means, so prefer it over anything your own tools or servers turn up.`
        );
        expect(daemon.chats.get(nodeId)!.info.agentSessionId).not.toBeNull();
    });

    test('a running turn is refused, and stopping or deleting the original leaves the fork alone', async () => {
        const { turns } = await fourTurns();
        const answer = await daemon.request('chat.fork', { chatId: 'chat-lead', turnId: turns[0]!.id });
        const { nodeId } = (answer as { result: { nodeId: string } }).result;

        await daemon.chats.send('chat-lead', 'slow');
        await daemon.until(() => daemon.chats.get('chat-lead')?.info.activeTurnId !== null);
        const running = daemon.chats.get('chat-lead')!.info.activeTurnId!;
        expect(await daemon.request('chat.fork', { chatId: 'chat-lead', turnId: running })).toMatchObject({ ok: false, error: { code: 'turn-running' } });
        expect(await daemon.request('chat.fork', { chatId: 'chat-lead', turnId: turns[3]!.id })).toMatchObject({ ok: false, error: { code: 'chat-busy' } });

        expect(await daemon.request('agent.children', { nodeId: 'chat-lead' })).toMatchObject({ result: { nodeIds: [] } });
        await store.mutate(projectId, (current) => ({
            content: {
                ...current,
                views: current.views.map((view) => (view.kind === 'canvas' ? { ...view, nodes: view.nodes.filter((node) => node.id !== 'chat-lead') } : view))
            },
            result: null
        }));
        expect(await daemon.request('chat.kill', { chatId: 'chat-lead' })).toMatchObject({ ok: true });
        await daemon.worker.settled();
        expect(daemon.lineage.endedAt(nodeId)).toBeNull();
        expect(daemon.outbox.list()).toEqual([]);
        expect(await new ChatStore(home).read(nodeId)).not.toBeNull();
    });
});

describe('forkChat', () => {
    const info = (provider: ChatInfo['provider']): ChatInfo => ({
        chatId: 'chat-lead',
        provider,
        cwd: '/work',
        agentSessionId: 'session-1',
        model: null,
        selection: { model: 'm', options: {} },
        runtimeMode: 'supervised',
        status: 'idle',
        running: false,
        activeTurnId: null,
        slashCommands: [],
        queue: [],
        usage: { contextTokens: 900, contextWindow: 1000, costUsd: 3, turns: 3 },
        suggestedTitle: 'Lexer',
        createdAt: 0
    });

    const turn = (id: string, native?: ChatTurnItem['native']): ChatItem => ({
        id,
        kind: 'turn',
        createdAt: 0,
        turnId: id,
        state: 'done',
        endedAt: 1,
        costUsd: 0,
        ...(native ? { native } : {})
    });

    const user = (id: string, turnId: string): ChatItem => ({ id, kind: 'user', createdAt: 0, turnId, text: id });

    /* Deps around an in-memory canvas, which record what the fork asked of each CLI. */
    const stub = (source: { info: ChatInfo; items: ChatItem[] }) => {
        const canvas = inMemoryCanvas(leadProject());
        const asked: {
            claude: unknown[];
            codex: unknown[];
            written: Array<{ info: ChatInfo; items: ChatItem[]; preambles: string[] }>;
            sidecars: Array<{ from: string; to: string; kept: ForkKept }>;
        } = {
            claude: [],
            codex: [],
            written: [],
            sidecars: []
        };
        const deps: ChatForkDeps = {
            source: async () => source,
            installed: async () => ['claude', 'codex'],
            provider: (kind) => forkProviders.get(kind),
            startingPoint: (_provider, selection) => ({
                selection: selection ?? { model: 'picked', options: {} },
                runtimeMode: 'full-access',
                contextWindow: 200
            }),
            locate: () => ({ projectId: 'p1', folder: '/work', standing: 'node', canvasId: 'main' }),
            titleFor: () => 'Lexer',
            read: canvas.read,
            mutate: canvas.mutate,
            depthOf: () => 0,
            nodeSize: (kind) => NODE_SIZE[kind],
            recordFork: async () => undefined,
            forkClaude: async (input) => {
                asked.claude.push(input.at);
                return { undo: async () => undefined };
            },
            forkCodex: async (input) => {
                asked.codex.push(input.at);
                return 'thread-2';
            },
            forkSession: async () => null,
            branchesOf: async () => null,
            addWorktree: async () => Promise.reject(new Error('no worktrees here')),
            treeExists: async () => false,
            takeTree: async () => null,
            restoreTree: async () => undefined,
            writeRecord: async (_chatId, written, items, preambles) => {
                asked.written.push({ info: written, items, preambles });
            },
            deleteRecord: async () => undefined,
            copySidecars: async (from, to, kept) => {
                asked.sidecars.push({ from, to, kept });
            },
            newSessionId: () => 'session-2',
            now: () => 5
        };
        return { deps, asked };
    };

    test('a turn older than the names the CLI gives is cut by counting, and both notes say so', async () => {
        const items = [turn('turn-1'), user('user-1', 'turn-1'), turn('turn-2'), user('user-2', 'turn-2'), turn('turn-3', { lastUuid: 'u-3' })];
        const { deps, asked } = stub({ info: info('claude'), items });
        const result = await forkChat(deps, { chatId: 'chat-lead', turnId: 'turn-2' });
        expect(asked.claude).toEqual([{ turns: 2 }]);
        const written = asked.written[0]!;
        expect(written.items.at(-1)).toMatchObject({ kind: 'note', text: expect.stringContaining('counting turns') });
        expect(written.preambles[0]).toContain('if the last message you remember does not match, say so');
        // A fork starts with no queue, no name of the CLI's and nothing spent, but keeps the mode and the turns it has.
        expect(result.info).toMatchObject({ agentSessionId: 'session-2', runtimeMode: 'supervised', usage: { contextTokens: 0, costUsd: 0, turns: 2 } });
        expect(result.info.queue).toBeUndefined();
        expect(result.info.suggestedTitle).toBeUndefined();
    });

    test('a chat on a provider that is gone goes on with another one as text, and only so', async () => {
        const items = [turn('turn-1'), user('user-1', 'turn-1')];
        const { deps, asked } = stub({ info: info('apple'), items });

        const fork = await forkChat(deps, { chatId: 'chat-lead', turnId: 'turn-1', provider: 'claude' });

        expect(fork.info).toMatchObject({ provider: 'claude', agentSessionId: null });
        expect(asked.claude).toEqual([]);
        expect(asked.written[0]?.preambles[0]).toContain('user-1');
        await expect(forkChat(deps, { chatId: 'chat-lead', turnId: 'turn-1' })).rejects.toMatchObject({ code: 'chat-unsupported' });
    });

    test('a chat on an agent that copies its session forks into that copy after its last turn', async () => {
        const items = [turn('turn-1'), user('user-1', 'turn-1'), turn('turn-2'), user('user-2', 'turn-2')];
        const { deps, asked } = stub({ info: info('grok'), items });
        const copied: string[] = [];
        const forking: ChatForkDeps = {
            ...deps,
            installed: async () => ['grok'],
            forkSession: async ({ source, cwd }) => {
                copied.push(`${source.agentSessionId} in ${cwd}`);
                return 'session-copy';
            }
        };

        const fork = await forkChat(forking, { chatId: 'chat-lead', turnId: 'turn-2' });

        expect(copied).toEqual(['session-1 in /work']);
        expect(fork.info).toMatchObject({ provider: 'grok', agentSessionId: 'session-copy' });
        // The agent has the conversation itself, so nothing of it goes along as text.
        expect(asked.written[0]?.preambles[0]).not.toContain('user-1');
    });

    test('a chat on such an agent forks as text from an earlier turn, and where the agent copies no session', async () => {
        const items = [turn('turn-1'), user('user-1', 'turn-1'), turn('turn-2'), user('user-2', 'turn-2')];
        const { deps, asked } = stub({ info: info('grok'), items });
        let copies = 0;
        const forking: ChatForkDeps = {
            ...deps,
            installed: async () => ['grok'],
            forkSession: async () => {
                copies++;
                return null;
            }
        };

        const earlier = await forkChat(forking, { chatId: 'chat-lead', turnId: 'turn-1' });

        // A session copies whole or not at all, so an earlier cut never asks for one.
        expect(copies).toBe(0);
        expect(earlier.info).toMatchObject({ provider: 'grok', agentSessionId: null });
        expect(asked.written[0]?.preambles[0]).toContain('user-1');
        expect(asked.written[0]?.items.at(-1)).toMatchObject({ kind: 'note', text: expect.stringContaining('continued with Grok. ') });

        const last = await forkChat(forking, { chatId: 'chat-lead', turnId: 'turn-2' });

        expect(copies).toBe(1);
        expect(last.info.agentSessionId).toBeNull();
        expect(asked.written[1]?.preambles[0]).toContain('user-2');
    });

    test('the sidecars are copied once, from the original to the fork, with the bookmarks up to the cut and no further', async () => {
        const items = [turn('turn-1', { lastUuid: 'u-1' }), user('user-1', 'turn-1'), turn('turn-2', { lastUuid: 'u-2' }), user('user-2', 'turn-2')];
        const { deps, asked } = stub({ info: info('claude'), items });
        const result = await forkChat(deps, { chatId: 'chat-lead', turnId: 'turn-1' });
        expect(asked.sidecars.map(({ from, to }) => [from, to])).toEqual([['chat-lead', result.info.chatId]]);
        const { kept } = asked.sidecars[0]!;
        expect(items.filter((item) => kept.item(item.id)).map((item) => item.id)).toEqual(['turn-1', 'user-1']);
    });

    test('a quote keeps its source in a fork, with the reply it names', async () => {
        const reply: ChatItem = { id: 'answer-1', kind: 'assistant', createdAt: 0, turnId: 'turn-1', streaming: false, text: 'An earlier reply' };
        const quoting: ChatItem = {
            id: 'user-2',
            kind: 'user',
            createdAt: 0,
            turnId: 'turn-2',
            text: '> An earlier\n\nWhy?',
            quoteSource: { itemId: 'answer-1' }
        };
        const items = [turn('turn-1', { lastUuid: 'u-1' }), user('user-1', 'turn-1'), reply, turn('turn-2', { lastUuid: 'u-2' }), quoting];
        const { deps, asked } = stub({ info: info('claude'), items });
        await forkChat(deps, { chatId: 'chat-lead', turnId: 'turn-2' });
        const written = asked.written[0]!.items;
        expect(written.find((item) => item.id === 'user-2')).toMatchObject({ quoteSource: { itemId: 'answer-1' } });
        expect(written.some((item) => item.id === 'answer-1')).toBe(true);
    });

    test('the visuals go along when a copied turn showed them, or between turns before the cut, and no further', async () => {
        const items = [turn('turn-1', { lastUuid: 'u-1' }), user('user-1', 'turn-1'), turn('turn-2', { lastUuid: 'u-2' }), user('user-2', 'turn-2')];
        const { deps, asked } = stub({ info: info('claude'), items });
        await forkChat(deps, { chatId: 'chat-lead', turnId: 'turn-1' });
        const visual = (id: string, at: number, turnId?: string): ChatVisual => ({
            id,
            title: id,
            at,
            maxHeight: 2000,
            size: 10,
            ...(turnId ? { turnId } : {})
        });
        const { kept } = asked.sidecars[0]!;
        // The turn the fork was cut at ended at 1.
        expect(
            [visual('in-turn', 5, 'turn-1'), visual('before', 1), visual('later-turn', 0, 'turn-2'), visual('after', 2)]
                .filter((candidate) => kept.visual(candidate))
                .map((candidate) => candidate.id)
        ).toEqual(['in-turn', 'before']);
    });

    test('a fork into another CLI reads as much of the conversation as the window of its model allows', async () => {
        const items = Array.from({ length: 6 }, (_, index): ChatItem[] => [
            turn(`turn-${index + 1}`, { lastUuid: `u-${index + 1}` }),
            { id: `user-${index + 1}`, kind: 'user', createdAt: 0, turnId: `turn-${index + 1}`, text: `question ${index + 1} ${'x'.repeat(4000)}` }
        ]).flat();
        const handedOver = async (contextWindow: number | null): Promise<string> => {
            const { deps, asked } = stub({ info: info('claude'), items });
            await forkChat(
                { ...deps, startingPoint: () => ({ selection: { model: 'gpt-5.5', options: {} }, contextWindow }) },
                { chatId: 'chat-lead', turnId: 'turn-6', provider: 'codex' }
            );
            return asked.written[0]!.preambles[0]!;
        };
        expect(await handedOver(null)).toContain('What follows is its last 3 turns, as text.');
        expect(await handedOver(1_000_000)).toContain('What follows is all of it, as text.');
    });

    test('Codex is asked for the turn it named, all of it for a last turn without a name, and a count otherwise', async () => {
        const items = [turn('turn-1'), turn('turn-2', { turnId: 'codex-2' }), turn('turn-3')];
        const { deps, asked } = stub({ info: info('codex'), items });
        for (const turnId of ['turn-2', 'turn-3', 'turn-1']) {
            await forkChat(deps, { chatId: 'chat-lead', turnId });
        }
        expect(asked.codex).toEqual([{ turnId: 'codex-2' }, null, { turns: 1 }]);
    });

    test('a fork that takes over stands in the full group of the original, grown for it, with the lines into the original and its opener', async () => {
        const { deps } = stub({ info: info('claude'), items: [turn('turn-1', { lastUuid: 'u-1' })] });
        const recorded: Parameters<ChatForkDeps['recordFork']>[0][] = [];
        const canvas = inMemoryCanvas({
            ...leadProject(),
            views: [
                {
                    kind: 'canvas',
                    id: 'main',
                    name: 'Canvas',
                    nodes: [
                        { id: 'group-team', kind: 'group', title: 'Team', x: 0, y: 0, w: 624, h: 744 },
                        { id: 'chat-lead', kind: 'chat', title: 'Lexer', x: 32, y: 72, w: 560, h: 640, provider: 'claude', providerFixed: true },
                        { id: 'chat-boss', kind: 'chat', title: 'Boss', x: 800, y: 0, w: 560, h: 640, provider: 'claude', providerFixed: true }
                    ],
                    texts: [],
                    edges: [{ id: 'edge-boss', from: 'chat-boss', to: 'chat-lead', label: 'context' }],
                    layouts: []
                }
            ]
        });
        const opener = { id: 'chat-boss', depth: 2, ceiling: 'supervised' as const, recount: () => {} };
        const fork = await forkChat(
            { ...deps, read: canvas.read, mutate: canvas.mutate, recordFork: async (record) => void recorded.push(record) },
            { chatId: 'chat-lead', turnId: 'turn-1' },
            opener,
            true
        );

        const main = canvas.document.views[0] as ProjectCanvasView;
        const group = main.nodes.find((node) => node.id === 'group-team')!;
        const node = main.nodes.find((candidate) => candidate.id === fork.nodeId)!;
        expect(group.h).toBeGreaterThan(744);
        expect(node.x >= group.x && node.y >= group.y && node.x + node.w <= group.x + group.w && node.y + node.h <= group.y + group.h).toBe(true);
        expect(main.edges.filter((edge) => edge.to === fork.nodeId).map((edge) => [edge.from, edge.label])).toEqual([
            ['chat-lead', 'context'],
            ['chat-boss', 'context']
        ]);
        expect(fork.edgeId).toBe(main.edges.find((edge) => edge.from === 'chat-lead')!.id);
        expect(recorded).toEqual([{ projectId: 'p1', nodeId: fork.nodeId, openedBy: 'chat-boss', depth: 2, ceiling: 'supervised' }]);
    });

    test('a node asked to fork into a view gets a view after its canvas, and a chat view still takes a named canvas', async () => {
        const { deps, asked } = stub({ info: info('claude'), items: [turn('turn-1', { lastUuid: 'u-1' })] });
        const canvas = inMemoryCanvas({ ...leadProject(), views: [...leadProject().views, { kind: 'drawing', id: 'sketch', name: 'Sketch' }] });
        const onDocument: ChatForkDeps = { ...deps, read: canvas.read, mutate: canvas.mutate };
        const asView = await forkChat(onDocument, { chatId: 'chat-lead', turnId: 'turn-1', asView: true });
        expect(asView).toMatchObject({ viewId: asView.nodeId, edgeId: null });
        expect(canvas.document.views.map((view) => view.id)).toEqual(['main', asView.nodeId, 'sketch']);
        expect((canvas.document.views[0] as ProjectCanvasView).nodes).toHaveLength(1);
        expect(asked.written[0]!.preambles[0]).toContain('forked from node chat-lead');

        const onCanvas = await forkChat(
            {
                ...onDocument,
                locate: (id) => ({
                    projectId: 'p1',
                    folder: '/work',
                    ...(id === 'chat-lead' ? { standing: 'view', canvasId: null } : { standing: 'node', canvasId: 'main' })
                })
            },
            { chatId: 'chat-lead', turnId: 'turn-1', viewId: 'main' }
        );
        expect(onCanvas).toMatchObject({ viewId: 'main', edgeId: null });
        expect((canvas.document.views[0] as ProjectCanvasView).nodes.map((node) => node.id)).toContain(onCanvas.nodeId);
    });

    describe('a chat of a design', () => {
        const inWorktree: Partial<ChatForkDeps> = {
            branchesOf: async () => ['main'],
            addWorktree: async ({ want }) => {
                const branch = 'branch' in want ? want.branch : want.fresh;
                return { worktree: { path: `/worktrees/${branch}`, branch }, cwd: `/worktrees/${branch}`, undo: async () => undefined };
            }
        };

        test('of a design view forks into a later chat of that view, working in its worktree', async () => {
            const { deps } = stub({ info: info('claude'), items: [turn('turn-1', { lastUuid: 'u-1' })] });
            const canvas = inMemoryCanvas({
                ...leadProject(),
                views: [
                    ...leadProject().views,
                    {
                        kind: 'design',
                        id: 'site',
                        name: 'Site',
                        path: 'site',
                        node: { provider: 'claude' },
                        chats: [{ id: 'chat-header', name: 'Header', node: {} }]
                    }
                ]
            });
            const fork = await forkChat(
                {
                    ...deps,
                    ...inWorktree,
                    read: canvas.read,
                    mutate: canvas.mutate,
                    locate: () => ({ projectId: 'p1', folder: '/work', standing: 'view', canvasId: null })
                },
                { chatId: 'chat-header', turnId: 'turn-1', worktree: {} }
            );
            expect(fork).toMatchObject({ viewId: 'site', edgeId: null });
            const design = canvas.document.views.find((view) => view.id === 'site');
            expect(designNodeChats(design as { chats?: Record<string, unknown>[] }).map((chat) => [chat.id, chat.node.cwd])).toEqual([
                ['chat-header', undefined],
                [fork.nodeId, fork.worktree?.path]
            ]);
            // No view of its own and no node: the fork stands only in the design.
            expect(canvas.document.views.map((view) => view.id)).toEqual(['main', 'site']);
        });

        test('of a design node forks into a later chat of that node, working in its worktree, unless it asks for a view', async () => {
            const { deps } = stub({ info: info('claude'), items: [turn('turn-1', { lastUuid: 'u-1' })] });
            const lead = leadProject();
            const main = lead.views[0] as ProjectCanvasView;
            const canvas = inMemoryCanvas({
                ...lead,
                views: [
                    {
                        ...main,
                        nodes: [
                            ...main.nodes,
                            {
                                id: 'board',
                                kind: 'design',
                                title: 'Board',
                                path: 'board',
                                x: 0,
                                y: 700,
                                w: 480,
                                h: 640,
                                provider: 'claude',
                                chats: [{ id: 'chat-nav', name: 'Nav', node: {} }]
                            }
                        ]
                    }
                ]
            });
            const onDocument: ChatForkDeps = { ...deps, ...inWorktree, read: canvas.read, mutate: canvas.mutate };
            const fork = await forkChat(onDocument, { chatId: 'chat-nav', turnId: 'turn-1', worktree: {} });
            expect(fork).toMatchObject({ viewId: 'main', edgeId: null });
            const nodesOf = () => (canvas.document.views[0] as ProjectCanvasView).nodes;
            const board = nodesOf().find((node) => node.id === 'board')!;
            expect(designNodeChats(board).map((chat) => [chat.id, chat.node.cwd])).toEqual([
                ['chat-nav', undefined],
                [fork.nodeId, fork.worktree?.path]
            ]);
            expect(nodesOf().map((node) => node.id)).toEqual(['chat-lead', 'board']);

            // Asked as a view, the fork of the node's own chat is a chat view after the canvas.
            const asView = await forkChat(onDocument, { chatId: 'board', turnId: 'turn-1', asView: true });
            expect(canvas.document.views.map((view) => [view.id, view.kind])).toEqual([
                ['main', 'canvas'],
                [asView.nodeId, 'chat']
            ]);
            expect(designNodeChats(nodesOf().find((node) => node.id === 'board')!)).toHaveLength(2);
        });
    });

    test('a record that cannot be written takes back the worktree and the transcript copy made for the fork', async () => {
        const { deps } = stub({ info: info('claude'), items: [turn('turn-1', { lastUuid: 'u-1' }), turn('turn-2', { lastUuid: 'u-2' })] });
        const undone: string[] = [];
        const refused = forkChat(
            {
                ...deps,
                branchesOf: async () => ['main'],
                addWorktree: async ({ want }) => {
                    const branch = 'branch' in want ? want.branch : want.fresh;
                    return {
                        worktree: { path: `/worktrees/${branch}`, branch },
                        cwd: `/worktrees/${branch}`,
                        undo: async () => {
                            undone.push('worktree');
                        }
                    };
                },
                forkClaude: async () => ({
                    undo: async () => {
                        undone.push('transcript');
                    }
                }),
                writeRecord: () => Promise.reject(new Error('disk full'))
            },
            { chatId: 'chat-lead', turnId: 'turn-1', worktree: {} }
        );
        await expect(refused).rejects.toThrow('disk full');
        expect(undone).toEqual(['transcript', 'worktree']);
    });

    test('a worktree is refused outside a repository and for a branch that exists, before anything is made', async () => {
        const { deps, asked } = stub({ info: info('claude'), items: [turn('turn-1', { lastUuid: 'u-1' })] });
        await expect(forkChat(deps, { chatId: 'chat-lead', turnId: 'turn-1', worktree: {} })).rejects.toMatchObject({ code: 'not-a-repository' });
        await expect(
            forkChat({ ...deps, branchesOf: async () => ['main', 'taken'] }, { chatId: 'chat-lead', turnId: 'turn-1', worktree: { branch: 'taken' } })
        ).rejects.toMatchObject({ code: 'branch-exists' });
        expect([asked.claude, asked.written]).toEqual([[], []]);
    });

    test('a refused CLI step writes nothing', async () => {
        const { deps, asked } = stub({ info: info('claude'), items: [turn('turn-1', { lastUuid: 'u-1' })] });
        await expect(
            forkChat({ ...deps, forkClaude: () => Promise.reject(new Error('disk full')) }, { chatId: 'chat-lead', turnId: 'turn-1' })
        ).rejects.toMatchObject({ code: 'fork-failed', message: 'disk full' });
        expect(asked.written).toHaveLength(0);
    });
});

describe('forking a Codex chat', () => {
    let home: string;
    let manager: ChatManager;

    beforeEach(async () => {
        home = await mkdtemp(join(tmpdir(), 'ruimte-fork-codex-'));
        const attachments = new AttachmentStore(home);
        manager = testChatManager({
            ...OPEN_BOUNDS,
            providers: new ProviderRegistry({ detect: async () => ({ installed: true, version: '0.0.0' }) }),
            store: new ChatStore(home, { attachments: attachments }),
            attachments,
            spawn: inProcess(fakeCodex).spawn,
            env: { PATH: process.env.PATH, HOME: home }
        });
    });

    afterEach(async () => {
        await retire(manager);
        await rm(home, { recursive: true, force: true });
    });

    /* Resolves once the lead chat reads as `ready` says, as the fake Codex answers in its own time. */
    const leadReads = (ready: (lead: NonNullable<ReturnType<ChatManager['core']['get']>>) => boolean): Promise<void> =>
        new Promise<void>((resolve) => {
            const stop = manager.core.observe(() => {
                if (ready(manager.core.get('chat-lead')!)) {
                    stop();
                    resolve();
                }
            });
        });

    /* A Codex chat of four finished turns, and fork deps on a canvas holding it. */
    const fourCodexTurns = async () => {
        await manager.core.create({ chatId: 'chat-lead', provider: 'codex', cwd: home });
        for (const word of ['alpha', 'bravo', 'charlie', 'delta']) {
            const before = turnsOf(manager.core.get('chat-lead')!.thread.list()).length;
            await manager.core.send('chat-lead', word);
            await leadReads((lead) => lead.info.activeTurnId === null && turnsOf(lead.thread.list()).length === before + 1);
        }
        const lead = manager.core.get('chat-lead')!;
        const leadView = leadProject().views[0] as ProjectCanvasView;
        const canvas = inMemoryCanvas({ ...leadProject(), views: [{ ...leadView, nodes: [{ ...leadView.nodes[0]!, provider: 'codex' as const }] }] });
        const host: Parameters<typeof chatForkDeps>[0]['host'] = {
            starts: { installedAgents: async () => ['claude', 'codex'], provider: (kind) => forkProviders.get(kind) },
            machine: { nodeSize: (kind) => NODE_SIZE[kind] },
            projects: {
                locate: () => ({ projectId: 'p1', folder: home, standing: 'node', canvasId: 'main' }),
                read: canvas.read,
                mutate: canvas.mutate
            }
        };
        const deps = chatForkDeps({ chats: manager, host, titleFor: () => 'Lexer', lineage: new AgentLineageStore(home) });
        return { lead, turns: turnsOf(lead.thread.list()), deps };
    };

    test('thread/fork is asked with the turn id Codex gave turn 2, beside the original that keeps its own process', async () => {
        const { lead, turns, deps } = await fourCodexTurns();

        const result = await forkChat(deps, { chatId: 'chat-lead', turnId: turns[1]!.id });
        expect(fakeCodexForks.at(-1)).toMatchObject({
            threadId: lead.info.agentSessionId,
            lastTurnId: turns[1]!.native!.turnId,
            cwd: home,
            excludeTurns: true
        });
        expect(result.info.agentSessionId).toStartWith('fork-');
        expect(lead.running).toBe(true);
        expect(turnsOf((await new ChatStore(home).read(result.nodeId))!.items)).toHaveLength(2);
    });

    test('a working chat forks natively from a turn that ended, and only to Codex', async () => {
        const { lead, turns, deps } = await fourCodexTurns();
        await manager.core.send('chat-lead', 'slow');
        await leadReads((current) => current.info.activeTurnId !== null && turnsOf(current.thread.list()).length === turns.length + 1);
        const running = lead.info.activeTurnId!;

        const result = await forkChat(deps, { chatId: 'chat-lead', turnId: turns[3]!.id });
        expect(fakeCodexForks.at(-1)).toMatchObject({ threadId: lead.info.agentSessionId, lastTurnId: turns[3]!.native!.turnId });
        const copied = turnsOf((await new ChatStore(home).read(result.nodeId))!.items);
        expect(copied.map((turn) => turn.id)).toEqual(turns.map((turn) => turn.id));

        await expect(forkChat(deps, { chatId: 'chat-lead', turnId: running })).rejects.toMatchObject({ code: 'turn-running' });
        await expect(forkChat(deps, { chatId: 'chat-lead', turnId: turns[3]!.id, provider: 'claude' })).rejects.toMatchObject({ code: 'chat-busy' });
    });
});
