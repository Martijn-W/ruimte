import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { claudeProjectSlug } from '@adecore/agents/chat';
import { fakeClaude, inProcess } from '@adecore/agents/testing';
import { startCwdGuard } from '../agent-calls/project-paths.ts';
import { makeChatFixture, retire } from './chat-manager.fixture.test.ts';
import { ChatRecorder } from './chat-test-helpers.ts';

type ChatFixture = Awaited<ReturnType<typeof makeChatFixture>>;
let home: ChatFixture['home'];
let claude: ChatFixture['claude'];
let manager: ChatFixture['manager'];
let recorder: ChatFixture['recorder'];
let remake: ChatFixture['remake'];
let open: ChatFixture['open'];
beforeEach(async () => {
    ({ home, claude, manager, recorder, open, remake } = await makeChatFixture());
});
afterEach(async () => {
    await retire(manager);
    await rm(home, { recursive: true, force: true });
});

test('a permission request becomes an approval card, and allowing always sends the suggested rule', async () => {
    await open(manager, 'chat-2');
    await manager.core.send('chat-2', 'tool: date');
    await recorder.until(() => recorder.info?.status === 'needs-you');

    const approval = recorder.ofKind('approval')[0];
    expect(approval).toMatchObject({
        requestId: 'req-1',
        toolName: 'Bash',
        input: { command: 'date' },
        decision: 'pending',
        canAllowAlways: true,
        description: 'Run a command'
    });
    expect(recorder.ofKind('tool')[0]).toMatchObject({ toolUseId: 'toolu_1', name: 'Bash', state: 'running', output: null });

    expect(() => manager.core.approve('chat-2', 'nope', 'allow')).toThrow('Nothing waits');
    manager.core.approve('chat-2', 'req-1', 'allow-always');
    await recorder.untilIdle();
    expect(recorder.ofKind('approval')[0]?.decision).toBe('allow-always');
    expect(recorder.ofKind('tool')[0]).toMatchObject({ state: 'done', output: 'ran: date' });
    expect(recorder.ofKind('assistant').map((item) => item.text)).toEqual(['done, remembered']);
});

test('a client that never attached still hears what a chat is waiting on', async () => {
    // The window has another view up, so nothing here reads the thread; the node still has to say it waits.
    const bystander = new ChatRecorder();
    manager.core.subscribe('c2', bystander.sink());
    await open(manager, 'chat-2a');

    await manager.core.send('chat-2a', 'tool: date');
    await bystander.until(() => bystander.statuses.at(-1)?.status === 'needs-you');
    expect(bystander.events).toEqual([]);
    expect(bystander.statuses.at(-1)).toMatchObject({ chatId: 'chat-2a', status: 'needs-you' });

    manager.core.approve('chat-2a', 'req-1', 'allow');
    await bystander.until(() => bystander.statuses.at(-1)?.status === 'idle');
    // One per change and never one per info event, or a streamed reply would announce itself all the way down.
    expect(bystander.statuses.map((info) => info.status)).toEqual(['running', 'needs-you', 'running', 'idle']);
});

test('what a chat waits on rides on its status, again whenever a request opens or settles', async () => {
    const bystander = new ChatRecorder();
    manager.core.subscribe('c2', bystander.sink());
    await open(manager, 'chat-2w');
    const waitingOn = () => bystander.statuses.at(-1)?.requests?.map((request) => request.requestId) ?? [];

    await manager.core.send('chat-2w', 'background approval: ls');
    await recorder.until(() => recorder.ofKind('turn')[0]?.state === 'done');
    await bystander.until(() => waitingOn().join() === 'req-bg');
    expect(bystander.statuses.at(-1)?.requests?.[0]).toMatchObject({
        itemId: 'approval-req-bg',
        kind: 'approval',
        approval: { toolName: 'Bash', subject: 'ls', command: 'ls' }
    });

    // The chat already reads needs-you, so only the second request says anything changed.
    await manager.core.send('chat-2w', 'tool: date');
    await bystander.until(() => waitingOn().join() === 'req-bg,req-1');
    expect(
        manager.core
            .list()
            .find((info) => info.chatId === 'chat-2w')
            ?.requests?.map((request) => request.requestId)
    ).toEqual(['req-bg', 'req-1']);

    manager.core.approve('chat-2w', 'req-1', 'allow');
    await bystander.until(() => waitingOn().join() === 'req-bg');
    expect(bystander.statuses.at(-1)?.status).toBe('needs-you');

    manager.core.approve('chat-2w', 'req-bg', 'allow');
    await bystander.until(() => bystander.statuses.at(-1)?.status === 'idle');
    expect(bystander.statuses.at(-1)).not.toHaveProperty('requests');
});

test('a question to the person is answered by id and reaches the CLI by text', async () => {
    await open(manager, 'chat-q');
    await manager.core.send('chat-q', 'ask: Which color?');
    await recorder.until(() => recorder.info?.status === 'needs-you');
    const question = recorder.ofKind('question')[0];
    expect(question).toMatchObject({
        requestId: 'req-q',
        state: 'pending',
        questions: [{ id: '0', header: 'Choice', question: 'Which color?', multiSelect: false }]
    });
    expect(question?.questions[0]?.choices.map((choice) => choice.label)).toEqual(['Red', 'Blue']);

    expect(() => manager.core.answer('chat-q', 'nope', {})).toThrow('No question');
    manager.core.answer('chat-q', 'req-q', { '0': 'Blue' });
    await recorder.untilIdle();
    expect(recorder.ofKind('question')[0]).toMatchObject({ state: 'answered', answers: { '0': 'Blue' } });
    expect(recorder.ofKind('assistant').map((item) => item.text)).toEqual(['you chose Blue']);
});

test('cancel interrupts a running turn and marks it aborted', async () => {
    const received = Promise.withResolvers<void>();
    claude = inProcess((io) => {
        const program = fakeClaude(io);
        return {
            onLine: (line) => {
                program.onLine(line);
                if (JSON.parse(line).type === 'user') {
                    received.resolve();
                }
            }
        };
    });
    manager = await remake(manager, { spawn: claude.spawn });
    await open(manager, 'chat-4');
    await manager.core.send('chat-4', 'slow');
    await received.promise;
    manager.core.cancel('chat-4');
    await recorder.untilIdle();
    expect(recorder.ofKind('assistant').map((item) => item.text)).toEqual(['[interrupted]']);
    expect(recorder.ofKind('turn')[0]?.state).toBe('aborted');
});

test('the meter reads the window the pick asked for, not the maximum the CLI reports', async () => {
    await open(manager, 'chat-w', { selection: { model: 'opus', options: { contextWindow: '200k' } } });
    await manager.core.send('chat-w', 'hello');
    await recorder.untilIdle();
    // The CLI reports 1M whatever it was started on, and the turn it ends must not put that on the meter.
    expect(claude.started[0]!.argv).toContain('--model=claude-opus-5-5');
    expect(recorder.info?.usage.contextWindow).toBe(200_000);

    expect(manager.core.configure({ chatId: 'chat-w', selection: { model: 'opus', options: { contextWindow: '1m' } } })).toMatchObject({
        usage: { contextWindow: 1_000_000 }
    });
    const turns = recorder.info!.usage.turns;
    await manager.core.send('chat-w', 'after');
    await recorder.until(() => recorder.info?.usage.turns === turns + 1 && recorder.idle);
    expect(recorder.info?.model).toBe('claude-opus-5-5[1m]');
    expect(recorder.info?.usage.contextWindow).toBe(1_000_000);
});

test('a chat whose worktree is gone opens, and at its next start continues in the project folder with its transcript', async () => {
    const project = await realpath(home);
    const worktree = join(project, 'worktree');
    await mkdir(worktree);
    const facts = {
        checkCwd: startCwdGuard({ madeByAgent: () => true, folderOf: () => project, worktreePaths: async () => [worktree] }),
        projectFolder: () => project,
        // Windows finds Claude Code's folder through USERPROFILE, which the fixture leaves at the runner's own.
        env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, RUIMTE_HOOK_URL: 'x' }
    };
    manager = await remake(manager, facts);
    await open(manager, 'chat-wt', { cwd: worktree });
    await manager.core.send('chat-wt', 'hello');
    await recorder.untilIdle();
    const sessionId = manager.core.get('chat-wt')!.info.agentSessionId!;
    const projectsDir = join(home, '.claude', 'projects');
    await mkdir(join(projectsDir, claudeProjectSlug(worktree)), { recursive: true });
    await writeFile(join(projectsDir, claudeProjectSlug(worktree), `${sessionId}.jsonl`), '{}\n');
    await manager.core.save('chat-wt');

    await rm(worktree, { recursive: true });
    manager = await remake(manager, facts);
    expect((await open(manager, 'chat-wt')).cwd).toBe(worktree);

    await manager.core.send('chat-wt', 'again');
    await recorder.until(() => claude.started.length === 2);
    await recorder.untilIdle();

    expect(manager.core.get('chat-wt')!.info.cwd).toBe(project);
    expect(claude.started.at(-1)!.argv).toContain(`--resume=${sessionId}`);
    expect(await readFile(join(projectsDir, claudeProjectSlug(project), `${sessionId}.jsonl`), 'utf8')).toBe('{}\n');
});
