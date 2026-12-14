import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { WAITING_GRACE_MS } from '@adecore/agents/coordination';
import { claudeStoppingOnResume, fakeClaude, fakeCodexWith, ManualClock } from '@adecore/agents/testing';
import type { FakeCli } from '@adecore/agents/testing';
import type { ChatItem, ChatSubagentItem, ChatTurnItem, ProjectContent } from '@ruimte/contracts';
import { taskFirstPrompt } from '../agent-calls/tasks.ts';
import { BRIEF_TITLE } from '../chat/chat-manager.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { START_LINE_ENV } from '../sessions/session.ts';
import { bootTestDaemon, invokeTool, releasedProject, turnsOf, type TestDaemon } from '../testing/test-daemon.ts';
import { nextLine } from '../tools/task-tools.ts';

type Daemon = TestDaemon;

function content(): ProjectContent {
    return {
        name: 'repo',
        color: '#123456',
        views: [
            {
                kind: 'canvas',
                id: 'main',
                name: 'Canvas',
                nodes: [
                    { id: 'chat-lead', kind: 'chat', title: 'Lead', x: 0, y: 0, w: 560, h: 640, provider: 'claude' },
                    { id: 'term-lead', kind: 'terminal', title: 'Shell', x: 0, y: 700, w: 560, h: 360 }
                ],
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
let running: Daemon[];

beforeEach(async () => {
    ({ root, home, folder, store, projectId } = await releasedProject('ruimte-tasks-', content()));
    clock = new ManualClock();
    running = [];
});

afterEach(async () => {
    for (const daemon of running) {
        await daemon.stop();
    }
    store.closeAll();
    await rm(root, { recursive: true, force: true });
});

async function boot(claudeCli: FakeCli = fakeClaude): Promise<Daemon> {
    const daemon = await bootTestDaemon({ home, store, clock, claudeCli: briefBehind(claudeCli) });
    running.push(daemon);
    return daemon;
}

async function bootStarted(claudeCli?: FakeCli): Promise<Daemon> {
    const daemon = await boot(claudeCli);
    return daemon;
}

/* The fake reads its scenario from the start of a message, where a chat child hears its task's brief, so the brief goes behind it. */
function briefBehind(cli: FakeCli): FakeCli {
    return (io) => {
        const program = cli(io);
        return {
            onLine: (line) => {
                const frame = JSON.parse(line) as { type?: string; message?: { content?: Array<{ text?: unknown }> } };
                const first = frame.type === 'user' ? frame.message?.content?.[0] : undefined;
                if (typeof first?.text !== 'string' || !first.text.startsWith(`${BRIEF_TITLE}\n`)) {
                    program.onLine(line);
                    return;
                }
                const end = first.text.indexOf('\n\n');
                first.text = `${first.text.slice(end + 2)}\n\n${first.text.slice(0, end)}`;
                program.onLine(JSON.stringify(frame));
            }
        };
    };
}

async function delegate(daemon: Daemon, title: string, prompt: string, chat = true): Promise<{ childId: string; taskId: string }> {
    const [line] = await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'claude', terminal: !chat, task: title, prompt });
    const fields = line!.split('\t');
    expect(fields).toHaveLength(6);
    return { childId: fields[0]!, taskId: fields[5]! };
}

/* Opens a team of terminal roles with task, each settling only once it calls done. */
async function delegateTeam(daemon: Daemon, titles: readonly string[]): Promise<Array<{ childId: string; taskId: string }>> {
    const roles = titles.map((title) => ({ title, prompt: `work on ${title}`, provider: 'claude', terminal: true }));
    const lines = await invokeTool(daemon, 'chat-lead', 'agent_team', { label: 'Crew', task: true, roles: JSON.stringify(roles) });
    expect(lines).toHaveLength(titles.length + 2);
    expect(lines.at(-1)).toBe(nextLine(true));
    return lines.slice(1, -1).map((line) => {
        const fields = line.split('\t');
        return { childId: fields[0]!, taskId: fields[6]! };
    });
}

/* A terminal child reporting back, and the outbox done with whatever that owed. */
async function report(daemon: Daemon, child: { childId: string; taskId: string }, result: string): Promise<void> {
    expect(await invokeTool(daemon, child.childId, 'task_done', { result })).toEqual([`done\t${child.taskId}\tchat-lead`]);
    await daemon.until(() => daemon.enqueued.some((work) => work.kind === 'wake-parent' && work.payload.taskId === child.taskId));
    await daemon.worker.settled();
}

/* The lead with a finished turn behind it, idle and stored, so a wake finds it after a restart too. */
async function leadIdle(daemon: Daemon): Promise<void> {
    await daemon.chats.create({ chatId: 'chat-lead', provider: 'claude', cwd: folder });
    await daemon.chats.send('chat-lead', 'plan the work');
    await daemon.until(() => turnsOf(daemon, 'chat-lead').some((turn) => turn.state === 'done'));
}

function wakeTurns(daemon: Daemon): ChatTurnItem[] {
    return turnsOf(daemon, 'chat-lead').filter((turn) => turn.taskIds !== undefined);
}

function untilWoken(daemon: Daemon): Promise<void> {
    return daemon.until(() => wakeTurns(daemon).some((turn) => turn.state === 'done'));
}

function leadItems(daemon: Daemon): ChatItem[] {
    return daemon.chats.get('chat-lead')?.thread.list() ?? [];
}

/* The lead in the middle of a turn, as it is while it calls the tools. */
async function leadWorking(daemon: Daemon): Promise<void> {
    await daemon.chats.create({ chatId: 'chat-lead', provider: 'claude', cwd: folder });
    await daemon.chats.send('chat-lead', 'slow');
    await daemon.until(() => daemon.chats.get('chat-lead')?.info.agentSessionId !== null);
}

/* Settled and owed: the wake entries are in the outbox, which is where a restart finds them. */
function settledTasks(daemon: Daemon, count: number) {
    return (): boolean =>
        daemon.tasks.ofParent('chat-lead').filter((task) => task.status !== 'open').length === count &&
        daemon.outbox.list().filter((entry) => entry.kind === 'wake-parent').length === count;
}

describe('a task wakes the chat that gave it', () => {
    test('three children that settle while the lead works give it exactly one new turn with three results, without polling', async () => {
        const daemon = await bootStarted();
        await leadWorking(daemon);

        const children = [
            await delegate(daemon, 'Lexer', 'fix the tokenizer'),
            await delegate(daemon, 'Parser', 'fix the parser'),
            await delegate(daemon, 'Docs', 'write the docs')
        ];
        await daemon.until(settledTasks(daemon, 3));
        await daemon.worker.settled();

        // Settled, owed, and waiting for the lead's turn rather than being tried on a clock.
        expect(daemon.tasks.ofParent('chat-lead').map((task) => [task.status, task.wake, task.result?.source])).toEqual([
            ['done', 'pending', 'turn'],
            ['done', 'pending', 'turn'],
            ['done', 'pending', 'turn']
        ]);
        expect(daemon.outbox.list().map((entry) => entry.kind)).toEqual(['wake-parent', 'wake-parent', 'wake-parent']);
        expect(wakeTurns(daemon)).toEqual([]);

        daemon.chats.cancel('chat-lead');
        await untilWoken(daemon);
        await daemon.worker.settled();

        const [wake] = wakeTurns(daemon);
        expect(wakeTurns(daemon)).toHaveLength(1);
        expect(wake).toMatchObject({ origin: 'agent', label: 'Lexer, Parser, Docs', taskIds: children.map((child) => child.taskId) });
        const items = leadItems(daemon);
        // No message of a person was made up: a note says what woke it, and the CLI alone got the results.
        expect(items.filter((item) => item.kind === 'user')).toHaveLength(1);
        expect(items.find((item) => item.kind === 'note' && item.turnId === wake!.id)).toMatchObject({ text: 'Woken by 3 finished tasks' });
        const answer = items.find((item) => item.kind === 'assistant' && item.turnId === wake!.id);
        expect(answer?.kind === 'assistant' ? answer.text : '').toStartWith('echo: 3 tasks you gave have settled. Their results:');
        for (const child of children) {
            expect(answer?.kind === 'assistant' ? answer.text : '').toContain(`(node ${child.childId}, task ${child.taskId}): done`);
            expect(answer?.kind === 'assistant' ? answer.text : '').toContain('echo: fix the');
        }
        expect(daemon.tasks.ofParent('chat-lead').map((task) => task.wake)).toEqual(['sent', 'sent', 'sent']);
        expect(daemon.outbox.list()).toEqual([]);

        // Every child stands in the lead's thread as a sub-agent row a panel can open.
        const rows = items.filter((item): item is ChatSubagentItem => item.kind === 'subagent');
        expect(rows.map((row) => [row.origin, row.childId, row.status, row.description])).toEqual(
            children.map((child, index) => ['ruimte', child.childId, 'done', ['Lexer', 'Parser', 'Docs'][index]])
        );
        const page = await daemon.chats.subagent('client-1', { chatId: 'chat-lead', toolUseId: rows[0]!.toolUseId });
        expect(page.items.some((item) => item.kind === 'assistant' && item.text.startsWith('echo: fix the tokenizer'))).toBe(true);
        expect(page.live).toBe(false);
        expect(page.context).toEqual({ provider: 'claude', cwd: folder, chatId: children[0]!.childId });

        // What `tasks` shows the lead: nothing current once the wake went, and the history under all.
        expect((await invokeTool(daemon, 'chat-lead', 'task_list', {})).map((line) => line.split('\t')[0])).toEqual(['note']);
        expect((await invokeTool(daemon, 'chat-lead', 'task_list', { all: true })).map((line) => line.split('\t').slice(0, 4).join('\t'))).toEqual(
            children.map((child) => `task\t${child.taskId}\tgave\tdone`)
        );
    });

    test("a chat child's first message is the lead's prompt alone, and the brief is a note it hears on that turn", async () => {
        const daemon = await bootTestDaemon({ home, store, clock });
        running.push(daemon);
        await leadIdle(daemon);
        const child = await delegate(daemon, 'Lexer', 'fix the tokenizer');
        await daemon.until(() => daemon.tasks.get(child.taskId)?.status === 'done');

        const brief = taskFirstPrompt('fix the tokenizer', true).brief!;
        const items = daemon.chats.get(child.childId)!.thread.list();
        expect(items.filter((item) => item.kind === 'user').map((item) => item.kind === 'user' && item.text)).toEqual(['fix the tokenizer']);
        expect(items.filter((item) => item.kind === 'note').map((item) => item.kind === 'note' && item.text)).toEqual([`${BRIEF_TITLE}\n${brief}`]);
        expect(daemon.tasks.get(child.taskId)).toMatchObject({
            prompt: 'fix the tokenizer',
            result: { text: `echo: ${BRIEF_TITLE}\n${brief}\n\nfix the tokenizer` }
        });
    });

    test('a terminal child hears its brief at the end of the prompt on its launch line', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const child = await delegate(daemon, 'Lexer', 'fix the tokenizer', false);
        await daemon.until(() => daemon.adapter.spawned.some((pty) => pty.options.env.RUIMTE_SESSION_ID === child.childId && pty.input.length > 0));
        const pty = daemon.adapter.forSession(child.childId);
        expect(`${pty.input.join('')}${pty.options.env[START_LINE_ENV] ?? ''}`).toContain(
            taskFirstPrompt('fix the tokenizer', false).prompt.replaceAll("'", "'\\''")
        );
    });

    test('five children without a team that settle over three wakes give the lead every result exactly once', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const one = await delegate(daemon, 'One', 'work on one', false);
        const two = await delegate(daemon, 'Two', 'work on two', false);
        const three = await delegate(daemon, 'Three', 'work on three', false);
        const four = await delegate(daemon, 'Four', 'work on four', false);
        const five = await delegate(daemon, 'Five', 'work on five', false);
        await daemon.worker.settled();
        const settledWakes = (count: number) => (): boolean =>
            wakeTurns(daemon).length === count && wakeTurns(daemon).every((turn) => turn.state !== 'running');

        // A result of `slow` keeps the wake it opens running, so the next two settle during a wake.
        await report(daemon, one, 'slow');
        await daemon.until(() => wakeTurns(daemon).some((turn) => turn.state === 'running'));
        await report(daemon, two, 'two is done');
        await report(daemon, three, 'three is done');
        expect(wakeTurns(daemon)).toHaveLength(1);
        daemon.chats.cancel('chat-lead');
        await daemon.until(settledWakes(2));
        await daemon.worker.settled();

        // The last two settle while the lead works on something of the person's.
        await daemon.chats.send('chat-lead', 'slow');
        await report(daemon, four, 'four is done');
        await report(daemon, five, 'five is done');
        expect(wakeTurns(daemon)).toHaveLength(2);
        daemon.chats.cancel('chat-lead');
        await daemon.until(settledWakes(3));
        await daemon.worker.settled();

        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([[one.taskId], [two.taskId, three.taskId], [four.taskId, five.taskId]]);
        expect(daemon.tasks.ofParent('chat-lead').map((task) => [task.status, task.wake])).toEqual([one, two, three, four, five].map(() => ['done', 'sent']));
        expect(daemon.outbox.list()).toEqual([]);
        // What the CLI was told in the two wakes that ran to the end names each of their results once.
        const wakeIds = new Set(wakeTurns(daemon).map((turn) => turn.id));
        const told = leadItems(daemon)
            .flatMap((item) => (item.kind === 'assistant' && item.turnId !== null && wakeIds.has(item.turnId) ? [item.text] : []))
            .join('\n');
        for (const child of [two, three, four, five]) {
            expect(told.split(`task ${child.taskId}): done`)).toHaveLength(2);
        }
    });

    test('clearing a lead with a settled task discards its pending wake', async () => {
        const daemon = await bootStarted();
        await leadWorking(daemon);
        const child = await delegate(daemon, 'Lexer', 'fix the tokenizer');
        await daemon.until(() => daemon.tasks.get(child.taskId)?.status === 'done');
        await daemon.worker.settled();
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'done', wake: 'pending' });
        await daemon.chats.clear('chat-lead', true);
        await daemon.worker.settled();
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'done', wake: 'none' });
        expect(wakeTurns(daemon)).toEqual([]);
    });

    test('Clear owes the end of running children before resetting and cancels their tasks without a wake', async () => {
        const daemon = await bootStarted();
        await leadWorking(daemon);
        const child = await delegate(daemon, 'Lexer', 'slow');
        await daemon.until(() => Boolean(daemon.chats.get(child.childId)?.info.agentSessionId));
        await expect(daemon.chats.clear('chat-lead')).rejects.toMatchObject({ code: 'chat-busy' });
        expect(daemon.enqueued.filter((work) => work.kind === 'end-children')).toEqual([]);
        await daemon.chats.clear('chat-lead', true);
        await daemon.worker.settled();
        expect(daemon.enqueued.some((work) => work.kind === 'end-children' && work.payload.nodeIds.includes(child.childId))).toBe(true);
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'cancelled', wake: 'none' });
        expect(daemon.chats.get(child.childId)?.running).toBe(false);
        expect(daemon.chats.get(child.childId)?.info.activeTurnId).toBeNull();
        expect(daemon.chats.get('chat-lead')?.thread.list()).toEqual([]);
        expect(wakeTurns(daemon)).toEqual([]);
    });

    test('Clear of a tasked child cancels the assignment instead of leaving its parent waiting for a lost turn', async () => {
        const daemon = await bootStarted();
        await leadWorking(daemon);
        const child = await delegate(daemon, 'Lexer', 'slow');
        await daemon.until(() => Boolean(daemon.chats.get(child.childId)?.info.agentSessionId));
        await daemon.chats.clear(child.childId, true);
        await daemon.worker.settled();
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'cancelled', wake: 'none', result: { text: 'a person cleared this chat' } });
        expect(daemon.chats.get(child.childId)?.thread.list()).toEqual([]);
        expect(wakeTurns(daemon)).toEqual([]);
    });

    test('a terminal child that exits without done fails its task, and the lead is woken with that', async () => {
        const daemon = await bootStarted();
        await daemon.chats.create({ chatId: 'chat-lead', provider: 'claude', cwd: folder });
        const child = await delegate(daemon, 'Lexer', 'fix the tokenizer', false);
        await daemon.worker.settled();
        daemon.adapter.forSession(child.childId).exit(0);
        await untilWoken(daemon);
        await daemon.worker.settled();

        expect(daemon.tasks.get(child.taskId)).toMatchObject({
            status: 'failed',
            wake: 'sent',
            result: { source: 'exit', text: 'It ended without a result: a terminal reports back with task_done.' }
        });
        expect(daemon.alerts).toEqual([`${child.childId}\tTask failed: Lexer\tIt ended without a result: a terminal reports back with task_done.`]);
        const row = leadItems(daemon).find((item): item is ChatSubagentItem => item.kind === 'subagent');
        expect(row?.status).toBe('failed');
    });

    test('a terminal child that calls done settles its task with that result, and its exit afterwards changes nothing', async () => {
        const daemon = await bootStarted();
        await daemon.chats.create({ chatId: 'chat-lead', provider: 'claude', cwd: folder });
        const child = await delegate(daemon, 'Lexer', 'fix the tokenizer', false);
        await daemon.worker.settled();

        expect(await invokeTool(daemon, child.childId, 'task_done', { result: 'Both bugs fixed' })).toEqual([`done\t${child.taskId}\tchat-lead`]);
        daemon.adapter.forSession(child.childId).exit(0);
        await untilWoken(daemon);
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'done', result: { source: 'done', text: 'Both bugs fixed' } });
        expect(daemon.alerts).toEqual([]);
    });

    test('a restart between a child settling and the lead waking still wakes the lead exactly once', async () => {
        const first = await bootStarted();
        await leadWorking(first);
        const child = await delegate(first, 'Lexer', 'fix the tokenizer');
        await first.until(settledTasks(first, 1));
        await first.worker.settled();
        expect(first.outbox.list().map((entry) => entry.kind)).toEqual(['wake-parent']);
        running.splice(running.indexOf(first), 1);
        await first.stop();

        const second = await bootStarted();
        // The lead's own turn is taken up again first; the wake waits for it and then goes out once.
        await second.chats.recoverInterrupted();
        await second.until(() => wakeTurns(second).some((turn) => turn.state === 'done'));
        await second.worker.settled();

        expect(wakeTurns(second).map((turn) => turn.taskIds)).toEqual([[child.taskId]]);
        const resumed = turnsOf(second, 'chat-lead').find((turn) => turn.origin !== 'agent');
        expect(resumed).toMatchObject({ state: 'done', attempt: 2 });
        expect(second.tasks.get(child.taskId)?.wake).toBe('sent');
        expect(second.outbox.list()).toEqual([]);
    });

    test('a child whose session is gone on its resume after a restart finishes its turn in a fresh session, settles its task and wakes the lead once', async () => {
        const first = await bootStarted();
        await leadIdle(first);
        const child = await delegate(first, 'Lexer', 'slow');
        await first.until(() => first.chats.get(child.childId)?.info.agentSessionId != null);
        const turnId = first.chats.get(child.childId)!.info.activeTurnId!;
        const sessionId = first.chats.get(child.childId)!.info.agentSessionId!;
        running.splice(running.indexOf(first), 1);
        await first.stop();

        const second = await bootStarted(claudeStoppingOnResume(new Set([sessionId]), 'missing'));
        await second.chats.recoverInterrupted();
        await second.until(() => wakeTurns(second).some((turn) => turn.state === 'done'));
        await second.worker.settled();

        expect(turnsOf(second, child.childId).map((turn) => [turn.id, turn.state])).toEqual([[turnId, 'done']]);
        expect(second.tasks.get(child.taskId)).toMatchObject({ status: 'done', wake: 'sent' });
        expect(wakeTurns(second).map((turn) => turn.taskIds)).toEqual([[child.taskId]]);
        expect(second.claude.started.filter((cli) => cli.argv.includes(`--resume=${sessionId}`))).toHaveLength(1);
        expect(second.outbox.list()).toEqual([]);
    });

    test.each(['exit'] as const)(
        'a child whose CLI exits at once on its resume after a restart (%s) ends its turn in an error, fails its task and wakes the lead once',
        async (how) => {
            const first = await bootStarted();
            await leadIdle(first);
            // `slow` keeps the child's first turn open, so the restart catches it in the middle.
            const child = await delegate(first, 'Lexer', 'slow');
            await first.until(() => first.chats.get(child.childId)?.info.agentSessionId != null);
            const turnId = first.chats.get(child.childId)!.info.activeTurnId!;
            const sessionId = first.chats.get(child.childId)!.info.agentSessionId!;
            running.splice(running.indexOf(first), 1);
            await first.stop();

            const second = await bootStarted(claudeStoppingOnResume(new Set([sessionId]), how));
            await second.chats.recoverInterrupted();
            await second.until(() => wakeTurns(second).some((turn) => turn.state === 'done'));
            await second.worker.settled();

            // Whether the turn took its second attempt before the CLI went depends on which the daemon hears first.
            expect(turnsOf(second, child.childId).map((turn) => [turn.id, turn.state])).toEqual([[turnId, 'error']]);
            expect(second.tasks.get(child.taskId)).toMatchObject({ status: 'failed', wake: 'sent', result: { source: 'turn' } });
            expect(wakeTurns(second).map((turn) => turn.taskIds)).toEqual([[child.taskId]]);
            expect(second.chats.get(child.childId)?.info).toMatchObject({ running: false, activeTurnId: null });
            const notes = second.chats
                .get(child.childId)!
                .thread.list()
                .flatMap((item) => (item.kind === 'note' && item.turnId === turnId && item.level === 'error' ? [item.text] : []));
            expect(notes.join('\n')).toContain('Claude Code exited with code 1');
            // Tried once: the CLI started and answered, so there is nothing to retry.
            expect(second.claude.started.filter((cli) => cli.argv.includes(`--resume=${sessionId}`))).toHaveLength(1);
            expect(second.outbox.list()).toEqual([]);
        }
    );

    test('a child a person removes cancels its task, fails its row with a note and wakes nobody', async () => {
        const daemon = await bootStarted();
        await daemon.chats.create({ chatId: 'chat-lead', provider: 'claude', cwd: folder });
        // A question keeps the child's first turn open, so the task is still open when the node goes.
        const child = await delegate(daemon, 'Lexer', 'ask: which color');
        await daemon.until(() => daemon.chats.get(child.childId)?.info.activeTurnId !== null);
        // The start-agent handler checks the node is still placed after its create; removing it before that check lands would let the handler end the chat first.
        await daemon.worker.settled();

        await store.mutate(projectId, (current) => ({
            content: {
                ...current,
                views: current.views.map((view) =>
                    view.kind === 'canvas' ? { ...view, nodes: view.nodes.filter((node) => node.id !== child.childId), edges: [] } : view
                )
            },
            result: null
        }));
        await daemon.until(() => daemon.tasks.get(child.taskId)?.status === 'cancelled');
        await daemon.chats.kill(child.childId);
        // The note its question owed is due after the node went, and says nothing about a request that no longer waits.
        clock.advance(WAITING_GRACE_MS);
        await daemon.worker.settled();
        await daemon.until(() => leadItems(daemon).some((item) => item.kind === 'note' && item.level === 'warning'));
        expect(leadItems(daemon).filter((item) => item.id.startsWith('waiting-'))).toEqual([]);

        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'cancelled', wake: 'none' });
        expect(leadItems(daemon).find((item) => item.kind === 'subagent')).toMatchObject({ status: 'failed', childId: child.childId });
        expect(wakeTurns(daemon)).toEqual([]);
        expect(daemon.outbox.list()).toEqual([]);
    });
});

describe('the tasks of one team call wake the lead together', () => {
    test('three roles that settle at different moments while the lead is idle give exactly one wake with three results', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const roles = await delegateTeam(daemon, ['Lexer', 'Parser', 'Docs']);
        await daemon.worker.settled();
        const batchIds = new Set(roles.map((role) => daemon.tasks.get(role.taskId)?.batchId));
        expect(batchIds.size).toBe(1);
        expect([...batchIds][0]).toStartWith('batch-');

        await report(daemon, roles[0]!, 'Lexer fixed');
        await report(daemon, roles[1]!, 'Parser fixed');
        // Two results are in and the lead is idle, but the team is not complete, so nobody is woken.
        expect(wakeTurns(daemon)).toEqual([]);
        expect(daemon.tasks.ofParent('chat-lead').map((task) => task.wake)).toEqual(['pending', 'pending', 'pending']);

        await report(daemon, roles[2]!, 'Docs written');
        await untilWoken(daemon);
        await daemon.worker.settled();

        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([roles.map((role) => role.taskId)]);
        const wake = wakeTurns(daemon)[0]!;
        const answer = leadItems(daemon).find((item) => item.kind === 'assistant' && item.turnId === wake.id);
        const text = answer?.kind === 'assistant' ? answer.text : '';
        expect(text).toStartWith('echo: 3 tasks you gave have settled. Their results:');
        expect(text).toContain('The tasks of one team call come in together, once every one of them has settled.');
        expect(text).not.toContain('still out');
        expect(daemon.tasks.ofParent('chat-lead').map((task) => task.wake)).toEqual(['sent', 'sent', 'sent']);
        expect(daemon.outbox.list()).toEqual([]);
        const batchId = [...batchIds][0]!;
        expect((await invokeTool(daemon, 'chat-lead', 'task_list', { all: true })).map((line) => line.split('\t').at(-1))).toEqual([batchId, batchId, batchId]);
    });

    test('a role that fails and a role a person removes still complete the team', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const [done, failed, removed] = await delegateTeam(daemon, ['Lexer', 'Parser', 'Docs']);
        await daemon.worker.settled();

        await report(daemon, done!, 'Lexer fixed');
        daemon.adapter.forSession(failed!.childId).exit(0);
        await daemon.until(() => daemon.tasks.get(failed!.taskId)?.status === 'failed');
        await daemon.worker.settled();
        expect(wakeTurns(daemon)).toEqual([]);

        // The last role goes last, cancelled, which owes no wake of its own: the held results go out anyway.
        await store.mutate(projectId, (current) => ({
            content: {
                ...current,
                views: current.views.map((view) =>
                    view.kind === 'canvas'
                        ? {
                              ...view,
                              nodes: view.nodes.filter((node) => node.id !== removed!.childId),
                              edges: view.edges.filter((edge) => edge.to !== removed!.childId)
                          }
                        : view
                )
            },
            result: null
        }));
        await untilWoken(daemon);
        await daemon.worker.settled();

        expect(daemon.tasks.get(removed!.taskId)).toMatchObject({ status: 'cancelled', wake: 'none' });
        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([[done!.taskId, failed!.taskId]]);
        expect(daemon.tasks.get(failed!.taskId)?.wake).toBe('sent');
    });

    test('a single agent task wakes the lead on its own beside an open team, and the team comes later in one wake', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const [first, second] = await delegateTeam(daemon, ['Lexer', 'Parser']);
        await daemon.worker.settled();
        await report(daemon, first!, 'Lexer fixed');

        const single = await delegate(daemon, 'Review', 'review the plan', false);
        await daemon.worker.settled();
        await report(daemon, single, 'Looks fine');
        await untilWoken(daemon);
        await daemon.worker.settled();

        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([[single.taskId]]);
        const wake = wakeTurns(daemon)[0]!;
        const answer = leadItems(daemon).find((item) => item.kind === 'assistant' && item.turnId === wake.id);
        const text = answer?.kind === 'assistant' ? answer.text : '';
        expect(text).toContain("A team you gave is still out: you are woken with all of a team's results once its last task settles.");
        expect(text).not.toContain('Lexer fixed');
        expect(daemon.tasks.get(first!.taskId)?.wake).toBe('pending');

        await report(daemon, second!, 'Parser fixed');
        await daemon.until(() => wakeTurns(daemon).filter((turn) => turn.state === 'done').length === 2);
        await daemon.worker.settled();

        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([[single.taskId], [first!.taskId, second!.taskId]]);
        expect(daemon.outbox.list()).toEqual([]);
    });

    test('a restart in the middle of a team keeps its results together', async () => {
        const first = await bootStarted();
        await leadIdle(first);
        const roles = await delegateTeam(first, ['Lexer', 'Parser']);
        await first.worker.settled();
        await report(first, roles[0]!, 'Lexer fixed');
        expect(wakeTurns(first)).toEqual([]);
        running.splice(running.indexOf(first), 1);
        await first.stop();

        const second = await bootStarted();
        await second.worker.settled();
        expect(second.tasks.get(roles[0]!.taskId)).toMatchObject({ status: 'done', wake: 'pending' });
        expect(wakeTurns(second)).toEqual([]);

        await report(second, roles[1]!, 'Parser fixed');
        await second.until(() => wakeTurns(second).some((turn) => turn.state === 'done'));
        await second.worker.settled();

        // Read back from disk, two tasks made at one moment on the manual clock have no order between them.
        expect(wakeTurns(second).map((turn) => [...(turn.taskIds ?? [])].sort())).toEqual([roles.map((role) => role.taskId).sort()]);
        expect(second.outbox.list()).toEqual([]);
    });
});

describe('a child on a limit', () => {
    test('stops on the usage limit with its task open, paused until the reset, and wakes the lead once it finishes after it', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);

        const child = await delegate(daemon, 'Lexer', 'fix the tokenizer\nlimit:1789000000');
        await daemon.until(() => daemon.tasks.get(child.taskId)?.paused !== undefined);
        await daemon.worker.settled();

        expect(turnsOf(daemon, child.childId)).toEqual([expect.objectContaining({ state: 'error', limit: { kind: 'usage', resetsAt: 1_789_000_000_000 } })]);
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'open', result: null, paused: { kind: 'usage', until: 1_789_000_000_000 } });
        expect(daemon.outbox.list()).toEqual([]);
        expect(wakeTurns(daemon)).toEqual([]);

        // A person takes it up after the reset: the task goes on, and settles on that turn's answer.
        await daemon.chats.send(child.childId, 'go on');
        await untilWoken(daemon);
        const task = daemon.tasks.get(child.taskId);
        expect(task).toMatchObject({ status: 'done', result: { text: 'echo: go on' } });
        expect(task?.paused).toBeUndefined();
        expect(wakeTurns(daemon)).toHaveLength(1);
    });

    test('fails its task on an overload nobody tries again, as on any other error', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);

        const child = await delegate(daemon, 'Lexer', 'fix the tokenizer\noverloaded');
        await daemon.until(() => daemon.tasks.get(child.taskId)?.status === 'failed');
        expect(daemon.tasks.get(child.taskId)?.paused).toBeUndefined();
        expect(turnsOf(daemon, child.childId)[0]).toMatchObject({ state: 'error', limit: { kind: 'overload' } });
    });
});

describe('resume at reset', () => {
    const bootOn = async (installed: Array<'claude' | 'codex'> = ['claude']): Promise<Daemon> => {
        const daemon = await bootTestDaemon({ home, store, clock, installed, machine: { resumeAtReset: true } });
        running.push(daemon);
        return daemon;
    };

    const owedResumes = (daemon: Daemon) => daemon.outbox.list().filter((entry) => entry.kind === 'resume-limit');

    // The manual clock starts at 1 000 000 ms, so the fakes are told a reset ten minutes on, in seconds.
    const RESET_AT = 1_600_000;

    test('a Claude child on its limit continues by itself at the reset, and its task settles on that turn', async () => {
        const daemon = await bootOn();
        await leadIdle(daemon);

        const child = await delegate(daemon, 'Lexer', `fix the tokenizer\nlimit:${RESET_AT / 1000}`);
        await daemon.until(() => owedResumes(daemon).length === 1 && daemon.tasks.get(child.taskId)?.paused !== undefined);
        await daemon.worker.settled();
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'open', paused: { kind: 'usage', until: RESET_AT } });
        expect(owedResumes(daemon)[0]).toMatchObject({ target: child.childId, notBefore: RESET_AT });
        expect(daemon.chats.get(child.childId)?.info.resumeAt).toBe(RESET_AT);

        // Nothing moves before the reset.
        clock.advance(RESET_AT - clock.now() - 1);
        await daemon.worker.settled();
        expect(turnsOf(daemon, child.childId)).toHaveLength(1);

        clock.advance(1);
        await untilWoken(daemon);
        const [limited, resumed] = turnsOf(daemon, child.childId);
        expect(limited).toMatchObject({ state: 'error', limit: { kind: 'usage' } });
        expect(resumed).toMatchObject({ state: 'done', origin: 'agent', label: 'Usage limit reset' });
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'done', result: { text: expect.stringContaining('usage limit, which has reset now') } });
        expect(daemon.tasks.get(child.taskId)?.paused).toBeUndefined();
        expect(daemon.chats.get(child.childId)?.info.resumeAt).toBeUndefined();
        expect(owedResumes(daemon)).toEqual([]);
    });

    test('the resume survives a restart between owing it and the reset, and runs once', async () => {
        const first = await bootOn();
        await leadIdle(first);
        const child = await delegate(first, 'Lexer', `fix the tokenizer\nlimit:${RESET_AT / 1000}`);
        await first.until(() => owedResumes(first).length === 1);
        await first.worker.settled();
        const limitedId = turnsOf(first, child.childId)[0]!.id;
        await first.stop();

        const second = await bootOn();
        await second.worker.settled();
        expect(owedResumes(second)).toHaveLength(1);
        clock.advance(RESET_AT - clock.now());
        await second.until(() => wakeTurns(second).some((turn) => turn.state === 'done'));
        expect(turnsOf(second, child.childId).map((turn) => turn.label ?? turn.state)).toEqual(['error', 'Usage limit reset']);
        expect(second.tasks.get(child.taskId)?.status).toBe('done');

        // Run again, as after a restart between the turn it opened and the removal of its file: nothing new.
        await second.chats.takeUpAfterLimit(child.childId, limitedId);
        expect(turnsOf(second, child.childId)).toHaveLength(2);
        expect(wakeTurns(second)).toHaveLength(1);
    });

    /* A child limited with its resume owed, and the daemon gone after the chat showed the time but before the entry was written. */
    const shownButNotOwed = async (next: () => Promise<Daemon>): Promise<{ daemon: Daemon; childId: string; taskId: string }> => {
        const first = await bootOn();
        await leadIdle(first);
        const child = await delegate(first, 'Lexer', `fix the tokenizer\nlimit:${RESET_AT / 1000}`);
        await first.until(() => owedResumes(first).length === 1);
        await first.worker.settled();
        await first.stop();
        const daemon = await next();
        for (const entry of owedResumes(daemon)) {
            await daemon.outbox.remove(entry.id);
        }
        return { daemon, ...child };
    };

    test('a restart between showing the resume time and owing it owes it again at that time', async () => {
        const { daemon, childId, taskId } = await shownButNotOwed(bootOn);
        await daemon.chats.recoverInterrupted();
        await daemon.until(() => owedResumes(daemon).length === 1);
        expect(owedResumes(daemon)[0]).toMatchObject({ target: childId, notBefore: RESET_AT });
        expect(daemon.chats.get(childId)?.info.resumeAt).toBe(RESET_AT);

        clock.advance(RESET_AT - clock.now());
        await daemon.until(() => daemon.tasks.get(taskId)?.wake === 'sent');
        await daemon.worker.settled();
        expect(daemon.tasks.get(taskId)?.status).toBe('done');
        expect(turnsOf(daemon, childId).map((turn) => turn.label ?? turn.state)).toEqual(['error', 'Usage limit reset']);
    });

    test('a resume time left without its entry is taken off when the machine has the switch off by then', async () => {
        const { daemon, childId } = await shownButNotOwed(boot);
        await daemon.chats.recoverInterrupted();
        // The recovery the boot started may still be loading the chat, and then the call above passes it by.
        await daemon.until(() => daemon.chats.get(childId) !== undefined && daemon.chats.get(childId)?.info.resumeAt === undefined);
        const chat = daemon.chats.get(childId);
        expect(chat?.info.limit).toMatchObject({ kind: 'usage' });
        expect(chat?.info.resumeAt).toBeUndefined();
        expect(owedResumes(daemon)).toEqual([]);
    });

    test('a task that settles while the lead waits for its reset wakes it after the resume turn, which spends no try', async () => {
        const daemon = await bootOn();
        await daemon.chats.create({ chatId: 'chat-lead', provider: 'claude', cwd: folder });
        await daemon.chats.send('chat-lead', `limit:${RESET_AT / 1000}`);
        await daemon.until(() => owedResumes(daemon).length === 1);

        const child = await delegate(daemon, 'Lexer', 'fix the tokenizer', false);
        await report(daemon, child, 'lexer is done');
        expect(turnsOf(daemon, 'chat-lead')).toHaveLength(1);
        expect(daemon.tasks.get(child.taskId)?.wake).toBe('pending');
        expect(owedResumes(daemon)[0]?.notBefore).toBe(RESET_AT);

        clock.advance(RESET_AT - clock.now());
        await daemon.until(() => wakeTurns(daemon).some((turn) => turn.state === 'done' && turn.taskIds?.includes(child.taskId)));
        await daemon.worker.settled();
        expect(turnsOf(daemon, 'chat-lead').map((turn) => [turn.state, turn.label ?? null, turn.taskIds ?? null])).toEqual([
            ['error', null, null],
            ['done', 'Usage limit reset', null],
            ['done', 'Lexer', [child.taskId]]
        ]);
        expect(daemon.tasks.get(child.taskId)?.wake).toBe('sent');
    });

    test('a Codex turn on an overloaded server is tried again after a minute by itself', async () => {
        const daemon = await bootOn(['claude', 'codex']);
        await leadIdle(daemon);

        const [line] = await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'codex', task: 'Parser', prompt: 'fix the parser\noverloaded' });
        const fields = line!.split('\t');
        const childId = fields[0]!;
        const taskId = fields[5]!;
        await daemon.until(() => owedResumes(daemon).length === 1);
        await daemon.worker.settled();
        const owedAt = clock.now() + 60_000;
        expect(turnsOf(daemon, childId)[0]).toMatchObject({ state: 'error', limit: { kind: 'overload' } });
        expect(daemon.tasks.get(taskId)).toMatchObject({ status: 'open', paused: { kind: 'overload', until: owedAt } });
        expect(owedResumes(daemon)[0]?.notBefore).toBe(owedAt);

        clock.advance(60_000);
        await daemon.until(() => daemon.tasks.get(taskId)?.status === 'done');
        expect(turnsOf(daemon, childId)[1]).toMatchObject({ state: 'done', label: 'Overloaded model' });
    });

    test('the resume lapses when a person writes first, stops the chat or turns its switch off', async () => {
        const daemon = await bootOn();
        await daemon.chats.create({ chatId: 'chat-lead', provider: 'claude', cwd: folder });
        const limit = async (): Promise<void> => {
            await daemon.chats.send('chat-lead', `limit:${RESET_AT / 1000}`);
            await daemon.until(() => owedResumes(daemon).length === 1);
        };
        const lapsed = (): boolean => owedResumes(daemon).length === 0 && daemon.chats.get('chat-lead')?.info.resumeAt === undefined;

        await limit();
        await daemon.chats.send('chat-lead', 'never mind');
        await daemon.until(lapsed);

        await limit();
        daemon.chats.cancel('chat-lead');
        await daemon.until(lapsed);

        // Turning it on again owes the reset that is still ahead; off drops it.
        daemon.chats.configure({ chatId: 'chat-lead', resumeAtReset: false });
        await daemon.until(lapsed);
        daemon.chats.configure({ chatId: 'chat-lead', resumeAtReset: true });
        await daemon.until(() => owedResumes(daemon).length === 1);
        daemon.chats.configure({ chatId: 'chat-lead', resumeAtReset: false });
        await daemon.until(lapsed);

        clock.advance(RESET_AT);
        await daemon.worker.settled();
        expect(turnsOf(daemon, 'chat-lead').map((turn) => turn.origin ?? 'user')).toEqual(['user', 'user', 'user']);
    });

    test('nothing is owed while the machine has it off, whatever the chat says', async () => {
        const daemon = await bootStarted();
        await daemon.chats.create({ chatId: 'chat-lead', provider: 'claude', cwd: folder });
        daemon.chats.configure({ chatId: 'chat-lead', resumeAtReset: true });
        await daemon.chats.send('chat-lead', `limit:${RESET_AT / 1000}`);
        await daemon.until(() => turnsOf(daemon, 'chat-lead')[0]?.state === 'error');
        await daemon.worker.settled();
        expect(owedResumes(daemon)).toEqual([]);
        expect(daemon.chats.get('chat-lead')?.info.resumeAt).toBeUndefined();
    });
});

describe('a child that waits on input', () => {
    const waitingNotes = (daemon: Daemon): ChatItem[] => leadItems(daemon).filter((item) => item.kind === 'note' && item.id.startsWith('waiting-'));

    const owesNote = (daemon: Daemon, childId: string) => (): boolean =>
        daemon.enqueued.some((work) => work.kind === 'deliver-waiting' && work.payload.childId === childId);

    /* A child with a task that asks, and the lead's note about it in place once the request waited out the grace. */
    const asking = async (daemon: Daemon, prompt: string, title = 'Lexer'): Promise<{ childId: string; taskId: string }> => {
        const notes = waitingNotes(daemon).length;
        const child = await delegate(daemon, title, prompt);
        await daemon.until(owesNote(daemon, child.childId));
        clock.advance(WAITING_GRACE_MS);
        await daemon.until(() => waitingNotes(daemon).length === notes + 1);
        await daemon.worker.settled();
        return child;
    };

    test('an approval that waits for a person leaves the lead one note, and only once the grace is over', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const child = await delegate(daemon, 'Lexer', 'tool: date');
        await daemon.until(owesNote(daemon, child.childId));

        clock.advance(WAITING_GRACE_MS - 1);
        await daemon.worker.settled();
        expect(waitingNotes(daemon)).toEqual([]);

        clock.advance(1);
        await daemon.until(() => waitingNotes(daemon).length === 1);
        await daemon.worker.settled();
        clock.advance(WAITING_GRACE_MS);
        await daemon.worker.settled();
        expect(waitingNotes(daemon).map((item) => item.id)).toEqual([`waiting-${child.childId}-req-1`]);
        expect(wakeTurns(daemon)).toEqual([]);
    });

    test('an approval allowed before the grace is over leaves no note, and the child finishing still wakes the lead once', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const child = await delegate(daemon, 'Lexer', 'tool: date');
        await daemon.until(owesNote(daemon, child.childId));

        // Whatever settles it (the mode, a rule, a person at the child), the request no longer waits when the entry is due.
        daemon.chats.approve(child.childId, 'req-1', 'allow');
        await untilWoken(daemon);
        clock.advance(WAITING_GRACE_MS);
        await daemon.worker.settled();

        expect(waitingNotes(daemon)).toEqual([]);
        expect(daemon.chats.get('chat-lead')?.preambles.join('\n') ?? '').not.toContain('waits for a person');
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'done', wake: 'sent' });
        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([[child.taskId]]);
        expect(daemon.outbox.list()).toEqual([]);
    });

    test('an approval leaves the lead one note that a restart does not bring back, and the child finishing wakes it once', async () => {
        const first = await bootStarted();
        await leadIdle(first);
        const child = await asking(first, 'tool: date');

        const [note] = waitingNotes(first);
        expect(note).toMatchObject({ id: `waiting-${child.childId}-req-1`, level: 'info', turnId: null });
        expect(note?.kind === 'note' ? note.text : '').toBe(`Lexer (node ${child.childId}) waits for a person to approve Bash: Run a command`);
        // A note and no turn: two things wake a chat, and a waiting child is not one of them.
        expect(wakeTurns(first)).toEqual([]);
        expect(turnsOf(first, 'chat-lead')).toHaveLength(1);
        expect(first.tasks.get(child.taskId)?.status).toBe('open');
        // The lead's CLI hears it in front of its next turn while the approval still waits; ADE CORE's waiting-child test holds the words.
        expect(first.chats.get('chat-lead')?.holdsPreamble).toBe(true);
        running.splice(running.indexOf(first), 1);
        await first.stop();

        const second = await bootStarted();
        await second.chats.create({ chatId: 'chat-lead' });
        // The child's turn is taken up again, its approval gone with the process that asked it, and it finishes.
        await second.chats.recoverInterrupted();
        await second.until(() => wakeTurns(second).some((turn) => turn.state === 'done'));
        await second.worker.settled();

        expect(waitingNotes(second).map((item) => item.id)).toEqual([`waiting-${child.childId}-req-1`]);
        expect(wakeTurns(second).map((turn) => turn.taskIds)).toEqual([[child.taskId]]);
        expect(second.tasks.get(child.taskId)).toMatchObject({ status: 'done', wake: 'sent' });
        expect(second.outbox.list()).toEqual([]);
    });

    test('the lead answers its own child, the child goes on with that answer, and a person answering after it is refused', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const child = await asking(daemon, 'ask: which color');
        const [note] = waitingNotes(daemon);
        // The fake asks its whole prompt, the task's brief included.
        expect(note?.kind === 'note' ? note.text : '').toStartWith(`Lexer (node ${child.childId}) waits for an answer to "which color`);
        expect(note?.kind === 'note' ? note.text : '').toContain(`- question 0: "which color`);
        expect(note?.kind === 'note' ? note.text : '').toContain(`(choices: Red (Warm) | Blue (Cool); pick one, or answer in your own words)`);
        expect(note?.kind === 'note' ? note.text : '').toContain(
            `agent_answer with id "${child.childId}", request "req-q" and answer "<a choice label as written, or your own words>"`
        );

        expect(await invokeTool(daemon, 'chat-lead', 'agent_answer', { id: child.childId, request: 'req-q', answer: 'Red' })).toEqual([
            `answered\t${child.childId}\treq-q`
        ]);
        const person = await daemon.request('chat.answer', { chatId: child.childId, requestId: 'req-q', answers: { '0': 'Blue' } });
        expect(person).toMatchObject({ ok: false, error: { code: 'request-not-found' } });

        await untilWoken(daemon);
        await daemon.worker.settled();
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'done', result: { text: 'you chose Red' } });
        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([[child.taskId]]);
        expect(waitingNotes(daemon)).toHaveLength(1);
    });

    test('an agent answers no question of a child it did not open, no approval, and no question that was answered', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const asker = await asking(daemon, 'ask: which color');

        const [foreign] = await invokeTool(daemon, 'term-lead', 'agent_answer', { id: asker.childId, request: 'req-q', answer: 'Red' });
        expect(foreign).toBe(`refused\tnot-yours\t${asker.childId} is not a node you opened; you only answer the questions of an agent you opened yourself`);

        const [several] = await invokeTool(daemon, 'chat-lead', 'agent_answer', { id: asker.childId, request: 'req-q', answers: '{"0":"Red","1":"Blue"}' });
        expect(several).toBe('refused\tunknown-question\t1 is not a question of this request; its ids are 0');
        expect(await invokeTool(daemon, 'chat-lead', 'agent_answer', { id: asker.childId, request: 'req-q', answer: 'Red' })).toEqual([
            `answered\t${asker.childId}\treq-q`
        ]);
        const [again] = await invokeTool(daemon, 'chat-lead', 'agent_answer', { id: asker.childId, request: 'req-q', answer: 'Blue' });
        expect(again).toBe('refused\tnot-pending\treq-q no longer waits: it was answered');
        await daemon.until(() => daemon.tasks.get(asker.taskId)?.status === 'done');

        const approver = await asking(daemon, 'tool: date', 'Runner');
        const approval = await invokeTool(daemon, 'chat-lead', 'agent_answer', { id: approver.childId, request: 'req-1', answer: 'allow' });
        expect(approval[0]).toStartWith('refused\tnot-a-question\treq-1 asks a person to approve Bash;');
        expect(approval.slice(1)).toEqual([`approval\t${approver.childId}\treq-1\tBash\ta person's alone`]);
        expect(daemon.chats.get(approver.childId)?.thread.get('approval-req-1')).toMatchObject({ decision: 'pending' });
    });

    test("a background agent's approval outlives the child's turn with one note and its task open, and a person allowing it lets the child finish", async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const child = await asking(daemon, 'background approval: ls');
        await daemon.until(() => turnsOf(daemon, child.childId).some((turn) => turn.state === 'done'));
        await daemon.worker.settled();

        expect(daemon.chats.get(child.childId)?.thread.get('approval-req-bg')).toMatchObject({ decision: 'pending' });
        expect(daemon.chats.get(child.childId)?.info.status).toBe('needs-you');
        expect(daemon.tasks.get(child.taskId)?.status).toBe('open');
        expect(wakeTurns(daemon)).toEqual([]);

        const session = daemon.chats.get(child.childId)!;
        for (let i = 0; i < 70; i++) {
            session.thread.upsert({ id: `later-${i}`, kind: 'note', createdAt: i + 1, turnId: null, level: 'info', text: 'Later background work' });
        }
        const page = await daemon.chats.subagent('client-1', { chatId: 'chat-lead', toolUseId: `task-${child.taskId}`, limit: 1 });
        expect(page.items.some((item) => item.kind === 'approval')).toBe(false);
        expect(page.pending?.map((item) => item.id)).toEqual(['approval-req-bg']);
        expect(page.context?.chatId).toBe(child.childId);

        daemon.chats.approve(child.childId, 'req-bg', 'allow');
        await untilWoken(daemon);
        await daemon.worker.settled();

        expect(waitingNotes(daemon).map((item) => item.id)).toEqual([`waiting-${child.childId}-req-bg`]);
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'done', wake: 'sent', result: { text: 'the agent ran ls', source: 'turn' } });
        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([[child.taskId]]);
    });
});

describe('a child with work running in the background', () => {
    /* Lets every fake CLI do what it put off, as the real ones do once their background work moves on. */
    const later = (daemon: Daemon): void => {
        for (const fake of [...daemon.claude.started, ...daemon.codex.started]) {
            fake.runLater();
        }
    };

    const backgroundRow = (daemon: Daemon, childId: string): ChatSubagentItem | undefined =>
        daemon.chats.get(childId)?.thread.find('subagent', (item) => item.background);

    /* A Claude child whose first turn ended while the subagent it launched in the background works on. */
    const launched = async (daemon: Daemon, title = 'Survey'): Promise<{ childId: string; taskId: string }> => {
        const child = await delegate(daemon, title, 'background: read the docs');
        await daemon.until(() => turnsOf(daemon, child.childId).some((turn) => turn.state === 'done'));
        await daemon.worker.settled();
        return child;
    };

    test('does not settle when its turn ends, and settles on the turn its CLI opens once the work is done, waking the lead once', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const child = await launched(daemon);

        expect(backgroundRow(daemon, child.childId)?.status).toBe('running');
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'open', result: null });
        expect(wakeTurns(daemon)).toEqual([]);

        // The subagent works and reports; the CLI opens its own turn about it, which is the result.
        later(daemon);
        await daemon.worker.settled();
        expect(daemon.tasks.get(child.taskId)?.status).toBe('open');
        later(daemon);
        await untilWoken(daemon);
        await daemon.worker.settled();

        expect(backgroundRow(daemon, child.childId)?.status).toBe('done');
        expect(turnsOf(daemon, child.childId).map((turn) => [turn.origin, turn.state])).toEqual([
            ['user', 'done'],
            ['agent', 'done']
        ]);
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'done', wake: 'sent', result: { source: 'turn' } });
        expect(daemon.tasks.get(child.taskId)?.result?.text).toStartWith('the subagent says: read the docs');
        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([[child.taskId]]);
    });

    test('takes done while the work still runs, and its CLI reporting afterwards wakes nobody again', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const child = await launched(daemon);

        expect(await invokeTool(daemon, child.childId, 'task_done', { result: 'the survey is under way' })).toEqual([`done\t${child.taskId}\tchat-lead`]);
        await untilWoken(daemon);
        later(daemon);
        later(daemon);
        await daemon.until(() => turnsOf(daemon, child.childId).length === 2 && turnsOf(daemon, child.childId).every((turn) => turn.state === 'done'));
        await daemon.worker.settled();

        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'done', result: { text: 'the survey is under way', source: 'done' } });
        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([[child.taskId]]);
        expect(daemon.outbox.list()).toEqual([]);
    });

    test('in a team keeps the lead asleep until it is done too, then wakes it once for both', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const roles = [
            { title: 'Survey', prompt: 'background: read the docs', provider: 'claude' },
            { title: 'Lexer', prompt: 'fix the tokenizer', provider: 'claude' }
        ];
        const lines = await invokeTool(daemon, 'chat-lead', 'agent_team', { label: 'Crew', task: true, roles: JSON.stringify(roles) });
        const [survey, lexer] = lines.slice(1, -1).map((line) => {
            const fields = line.split('\t');
            return { childId: fields[0]!, taskId: fields[6]! };
        });
        await daemon.until(() => daemon.tasks.get(lexer!.taskId)?.status === 'done');
        await daemon.until(() => turnsOf(daemon, survey!.childId).some((turn) => turn.state === 'done'));
        await daemon.worker.settled();

        expect(daemon.tasks.get(survey!.taskId)?.status).toBe('open');
        expect(wakeTurns(daemon)).toEqual([]);

        later(daemon);
        later(daemon);
        await untilWoken(daemon);
        await daemon.worker.settled();

        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([[survey!.taskId, lexer!.taskId]]);
        expect(daemon.tasks.get(survey!.taskId)?.result?.text).toStartWith('the subagent says: read the docs');
    });

    test('fails a native task lost at restart and wakes its lead once', async () => {
        const first = await bootStarted();
        await leadIdle(first);
        const child = await launched(first);
        running.splice(running.indexOf(first), 1);
        await first.stop();

        const second = await bootStarted();
        await second.worker.settled();
        expect(second.tasks.get(child.taskId)).toMatchObject({ status: 'failed', wake: 'sent', result: { source: 'exit' } });
        expect(second.outbox.list()).toEqual([]);
        expect(wakeTurns(second)).toHaveLength(1);
        expect(second.chats.get(child.childId)?.preambles.join(' ')).toContain('will not send a result');
    });

    test('settles on its last turn when its CLI opens none once the agent it spawned completed', async () => {
        // The fake reads its scenario from the start of a message, so it is told where the task's brief in front of it ends.
        const daemon = await bootTestDaemon({ home, store, clock, installed: ['claude', 'codex'], codexCli: fakeCodexWith({ resumeLead: BRIEF_TITLE }) });
        running.push(daemon);
        await leadIdle(daemon);
        const [line] = await invokeTool(daemon, 'chat-lead', 'agent_start', { cli: 'codex', task: 'Survey', prompt: 'spawn agent: survey the docs' });
        const fields = line!.split('\t');
        const childId = fields[0]!;
        const taskId = fields[5]!;
        await daemon.until(() => turnsOf(daemon, childId).some((turn) => turn.state === 'done'));
        await daemon.worker.settled();

        expect(backgroundRow(daemon, childId)?.status).toBe('running');
        expect(daemon.tasks.get(taskId)?.status).toBe('open');

        later(daemon);
        await untilWoken(daemon);
        expect(turnsOf(daemon, childId)).toHaveLength(1);
        expect(daemon.tasks.get(taskId)).toMatchObject({ status: 'done', result: { text: 'spawned' } });
        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([[taskId]]);
    });
});

describe('a child with a command running in the background', () => {
    const LIMIT_MS = 30 * 60_000;

    const later = (daemon: Daemon): void => {
        for (const fake of daemon.claude.started) {
            fake.runLater();
        }
    };

    const owedLimits = (daemon: Daemon) => daemon.outbox.list().filter((entry) => entry.kind === 'background-limit');

    /*
     * A Claude child whose background subagent sent `command` to the background and answered at once, as
     * in Claude Code 2.1.282: the turn its CLI opened on that answer ended while the command runs on.
     */
    const commandRunning = async (daemon: Daemon, command: string): Promise<{ childId: string; taskId: string }> => {
        const child = await delegate(daemon, 'Sleeper', `background command: ${command}`);
        await daemon.until(() => turnsOf(daemon, child.childId).some((turn) => turn.state === 'done'));
        await daemon.worker.settled();
        later(daemon);
        await daemon.until(() => turnsOf(daemon, child.childId).length === 2 && turnsOf(daemon, child.childId).every((turn) => turn.state === 'done'));
        await daemon.until(() => owedLimits(daemon).length === 1);
        await daemon.worker.settled();
        return child;
    };

    test('whose subagent started it holds the task until it ended, and settles on the turn with what it came to, waking the lead once', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const child = await commandRunning(daemon, 'sleep 30');

        expect(daemon.chats.get(child.childId)?.info.background?.map((task) => task.command)).toEqual(['sleep 30']);
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'open', result: null });
        expect(owedLimits(daemon)).toMatchObject([
            { target: child.childId, notBefore: clock.now() + LIMIT_MS, payload: { taskId: child.taskId, commands: ['sleep 30'] } }
        ]);
        expect(wakeTurns(daemon)).toEqual([]);

        // The command ends, the subagent reads what it printed, and the CLI opens a turn on that.
        later(daemon);
        await untilWoken(daemon);
        await daemon.worker.settled();

        expect(turnsOf(daemon, child.childId)).toHaveLength(3);
        expect(daemon.tasks.get(child.taskId)).toMatchObject({ status: 'done', wake: 'sent', result: { text: 'the subagent reports: DONE', source: 'turn' } });
        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([[child.taskId]]);
        expect(daemon.outbox.list()).toEqual([]);
    });

    test('that runs past the limit settles the task then, with the last result and what still ran, and nothing wakes the lead again', async () => {
        const daemon = await bootStarted();
        await leadIdle(daemon);
        const child = await commandRunning(daemon, 'sleep 3000');

        clock.advance(LIMIT_MS - 1);
        await daemon.worker.settled();
        expect(daemon.tasks.get(child.taskId)?.status).toBe('open');

        clock.advance(1);
        await untilWoken(daemon);
        await daemon.worker.settled();
        expect(daemon.tasks.get(child.taskId)).toMatchObject({
            status: 'done',
            wake: 'sent',
            result: {
                text: 'the subagent says: Command started in the background.\n\nThe task settled after 30 minutes while this still ran in the background: `sleep 3000`.',
                source: 'turn'
            }
        });
        expect(daemon.outbox.list()).toEqual([]);

        // The command ends after all; the turn the CLI opens on it answers nobody.
        later(daemon);
        await daemon.until(() => turnsOf(daemon, child.childId).length === 3 && turnsOf(daemon, child.childId).every((turn) => turn.state === 'done'));
        await daemon.worker.settled();
        expect(wakeTurns(daemon).map((turn) => turn.taskIds)).toEqual([[child.taskId]]);
    });

    test('fails its task at once after a restart, with the last result and what went down, and wakes the lead once', async () => {
        const first = await bootStarted();
        await leadIdle(first);
        const child = await commandRunning(first, 'sleep 40');
        const [entry] = owedLimits(first);
        running.splice(running.indexOf(first), 1);
        await first.stop();

        const second = await bootStarted();
        await second.until(() => wakeTurns(second).some((turn) => turn.state === 'done'));
        await second.worker.settled();
        expect(second.tasks.get(child.taskId)).toMatchObject({
            status: 'failed',
            wake: 'sent',
            result: {
                text: 'the subagent says: Command started in the background.\n\nThe machine restarted while this still ran in the background: `sleep 40`.',
                source: 'exit'
            }
        });
        expect(second.outbox.list()).toEqual([]);

        // The time the limit was owed for passes, and so does a run of the entry again: nothing new.
        clock.advance(entry!.notBefore - clock.now());
        await second.wiring.backgroundLimit({ ...entry!, payload: { ...entry!.payload, restarted: true } });
        await second.worker.settled();
        expect(wakeTurns(second).map((turn) => turn.taskIds)).toEqual([[child.taskId]]);
    });
});
