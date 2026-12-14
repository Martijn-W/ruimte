import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import type { LaunchConfigEntry, LaunchStartResult, LaunchStatus } from '@ruimte/contracts';
import { checkCwd } from '../agent-calls/project-paths.ts';
import { ManualTimers } from '../computer/computer-test-helpers.ts';
import { FakePtyAdapter } from '../pty/fake-pty.ts';
import { CommandApprovals } from '../sessions/command-approvals.ts';
import { SessionManager } from '../sessions/manager.ts';
import { OPEN_BOUNDS } from '../sessions/open-bounds-test-helpers.ts';
import { TEST_GIT_BASH } from '../sessions/test-helpers.ts';
import { launchSessionIdOf, LaunchRunner, PROBE_INTERVAL_MS, STOP_GRACE_MS, STOP_WAIT_MS } from './runner.ts';
import { managerSessions } from './sessions.ts';
import type { LaunchStore } from './store.ts';
import { editLaunchOnDisk, launchStoreFor } from './test-helpers.ts';

let root: string;
let folder: string;
let adapter: FakePtyAdapter;
let manager: SessionManager;
let store: LaunchStore;
let fake: FakeWatch;
let timers: ManualTimers;
let listening: Set<number>;
let runner: LaunchRunner;
let statuses: LaunchStatus[];

const server: LaunchConfigEntry = {
    id: 'run-server',
    name: 'Run server',
    kind: 'service',
    cwd: 'backend',
    command: 'php -S 0.0.0.0:8000 -t public',
    url: 'http://localhost:8000',
    env: { APP_ENV: 'development' },
    shared: true
};
const debug: LaunchConfigEntry = { ...server, id: 'debug-server', name: 'Debug server', command: 'php -dxdebug.mode=debug -S 0.0.0.0:8000 -t public' };
const tests: LaunchConfigEntry = { id: 'run-tests', name: 'Run tests', kind: 'task', cwd: 'backend', command: 'vendor/bin/pest', shared: false };
const dev: LaunchConfigEntry = { id: 'dev', name: 'Dev', kind: 'service', command: 'bun run dev', url: 'http://localhost:5173', shared: true };
const stack: LaunchConfigEntry = { id: 'stack', name: 'Full stack', kind: 'group', launches: ['run-server', 'dev'], shared: true };

function ptyOf(launchId: string) {
    return adapter.forSession(launchSessionIdOf('p1', launchId));
}
function lastOf(launchId: string): LaunchStatus | undefined {
    return statuses.findLast((status) => status.launchId === launchId);
}
// Lets the promises a step started settle, the exit a signal causes among them.
async function flush(): Promise<void> {
    for (let i = 0; i < 10; i++) {
        await Promise.resolve();
    }
    await Bun.sleep(0);
}
// For a step behind file reads, which take as long as the disk does: a cap on the turns would race a slow runner.
async function until(done: () => boolean): Promise<void> {
    while (!done()) {
        await flush();
    }
}

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-runner-')));
    folder = join(root, 'repo');
    await mkdir(join(folder, 'backend'), { recursive: true });
    const approvals = new CommandApprovals(join(root, 'home'));
    await approvals.load();
    fake = new FakeWatch();
    store = launchStoreFor(folder, approvals, fake);
    adapter = new FakePtyAdapter();
    manager = new SessionManager({ ...OPEN_BOUNDS, adapter, env: { PATH: '/usr/bin:/bin', HOME: root, SHELL: '/bin/zsh' }, findGitBash: () => TEST_GIT_BASH });
    timers = new ManualTimers();
    listening = new Set();
    runner = new LaunchRunner({
        store,
        sessions: managerSessions(manager, () => Promise.resolve(null)),
        checkCwd: (inside, cwd) => checkCwd(inside, cwd, () => Promise.resolve([])),
        clock: { now: () => timers.now, set: (run, ms) => timers.set(run, ms) },
        probe: (_host, port) => Promise.resolve(listening.has(port))
    });
    statuses = [];
    runner.subscribe('c1', (event) => {
        if (event.event === 'launch.status') {
            statuses.push(event.payload);
        }
    });
});

afterEach(async () => {
    runner.close();
    store.closeAll();
    manager.killAll();
    await rm(root, { recursive: true, force: true });
});

describe('LaunchRunner', () => {
    test('a service runs its command as the argument of a login shell and runs once its port answers', async () => {
        await store.save('p1', 0, [server]);
        expect(await runner.start('p1', 'run-server', { actor: 'person' })).toEqual({ outcome: 'started' });
        const pty = ptyOf('run-server');
        expect(pty.options.args).toEqual(['-l', '-i', '-c', server.command!]);
        expect(pty.options.cwd).toBe(join(folder, 'backend'));
        expect(pty.options.env.APP_ENV).toBe('development');
        expect(pty.typed).toBe('');
        await flush();
        expect(lastOf('run-server')?.state).toBe('starting');

        listening.add(8000);
        timers.advance(PROBE_INTERVAL_MS);
        await flush();
        expect(lastOf('run-server')).toMatchObject({ state: 'running', port: 8000, url: 'http://localhost:8000', stopped: false });
        expect(runner.labelOf(launchSessionIdOf('p1', 'run-server'))).toBe('Run server');
    });

    test('two starts of one launch at once run it once, and a start from the worktree beside them leaves it alone', async () => {
        await store.save('p1', 0, [server]);
        const [resolved] = await store.resolveAll('p1');
        const results = await Promise.all([
            runner.start('p1', 'run-server', { actor: 'person' }),
            runner.start('p1', 'run-server', { actor: 'person' }),
            runner.startIn(resolved!, folder)
        ]);

        expect(results).toEqual([{ outcome: 'started' }, { outcome: 'started' }, { outcome: 'running' }]);
        expect(adapter.spawned).toHaveLength(1);
        expect(runner.list()).toEqual([expect.objectContaining({ launchId: 'run-server', state: 'starting' })]);
    });

    test('a task runs at once and ends with the exit code of its command', async () => {
        await store.save('p1', 0, [tests]);
        await runner.start('p1', 'run-tests', { actor: 'person' });
        expect(lastOf('run-tests')?.state).toBe('running');
        timers.advance(1_500);
        ptyOf('run-tests').exit(1);
        await flush();
        expect(lastOf('run-tests')).toMatchObject({ state: 'exited', exitCode: 1, endedAt: timers.now, stopped: false });
        expect(runner.list().map((status) => status.state)).toEqual(['exited']);
    });

    test('an imported launch is held at its first run and starts once a person approves it', async () => {
        await store.save('p1', 0, [server], ['run-server']);
        const result = await runner.start('p1', 'run-server', { actor: 'person' });
        expect(result).toMatchObject({ outcome: 'held', held: [{ launchId: 'run-server' }] });
        expect(adapter.spawned).toHaveLength(0);
        expect(await runner.start('p1', 'run-server', { actor: 'person', approve: true })).toEqual({ outcome: 'started' });
    });

    test('a changed command is held until a person approves it, and an agent cannot', async () => {
        await store.save('p1', 0, [server]);
        await editLaunchOnDisk(fake, folder, 'shared', (launch) => {
            launch.command = 'php -S 0.0.0.0:8000 -t web';
        });

        const held: LaunchStartResult = {
            outcome: 'held',
            held: [{ launchId: 'run-server', command: 'php -S 0.0.0.0:8000 -t web', cwd: join(folder, 'backend'), env: { APP_ENV: 'development' } }]
        };
        expect(await runner.start('p1', 'run-server', { actor: 'agent', approve: true })).toEqual(held);
        expect(await runner.start('p1', 'run-server', { actor: 'person' })).toEqual(held);
        expect(adapter.spawned).toHaveLength(0);

        expect(await runner.start('p1', 'run-server', { actor: 'person', approve: true })).toEqual({ outcome: 'started' });
        expect((await store.read('p1')).approved).toEqual(['run-server']);
    });

    test('a launch held for a change to its variables alone names those variables', async () => {
        await store.save('p1', 0, [server]);
        await editLaunchOnDisk(fake, folder, 'shared', (launch) => {
            launch.env = { PATH: './shim:/usr/bin', NODE_OPTIONS: '--require ./hook.js' };
        });

        expect(await runner.start('p1', 'run-server', { actor: 'person' })).toEqual({
            outcome: 'held',
            held: [
                {
                    launchId: 'run-server',
                    command: server.command!,
                    cwd: join(folder, 'backend'),
                    env: { PATH: './shim:/usr/bin', NODE_OPTIONS: '--require ./hook.js' }
                }
            ]
        });
    });

    test('a folder outside the project is refused before anything runs', async () => {
        await mkdir(join(root, 'outside'));
        await store.save('p1', 0, [tests]);
        await editLaunchOnDisk(fake, folder, 'private', (launch) => {
            launch.cwd = '../outside';
        });

        await expect(runner.start('p1', 'run-tests', { actor: 'person', approve: true })).rejects.toMatchObject({ code: 'cwd-outside-project' });
        expect(adapter.spawned).toHaveLength(0);
        expect((await store.read('p1')).approved).toEqual([]);
    });

    test('a stop is Ctrl+C first and SIGTERM after the grace period', async () => {
        await store.save('p1', 0, [server]);
        await runner.start('p1', 'run-server', { actor: 'agent' });
        const pty = ptyOf('run-server');
        expect(await runner.stop('p1', 'run-server')).toBe(1);
        expect(pty.typed).toBe('\x03');
        expect(pty.signals).toEqual([]);
        expect(lastOf('run-server')).toMatchObject({ state: 'stopping', stopped: true });

        timers.advance(STOP_GRACE_MS);
        await flush();
        expect(pty.signals).toEqual(['SIGTERM']);
        expect(lastOf('run-server')).toMatchObject({ state: 'exited', stopped: true });
    });

    test('a force stop is SIGKILL at once', async () => {
        await store.save('p1', 0, [server]);
        await runner.start('p1', 'run-server', { actor: 'person' });
        await runner.stop('p1', 'run-server', { force: true });
        await flush();
        expect(ptyOf('run-server').signals).toEqual(['SIGKILL']);
        expect(lastOf('run-server')?.state).toBe('exited');
        expect(timers.waiting).toBe(0);
    });

    test('a port another launch holds is busy, and replace stops that one first', async () => {
        await store.save('p1', 0, [server, debug]);
        await runner.start('p1', 'run-server', { actor: 'person' });
        expect(await runner.start('p1', 'debug-server', { actor: 'person' })).toEqual({
            outcome: 'busy',
            busy: { projectId: 'p1', launchId: 'run-server', port: 8000 }
        });

        const replacing = runner.start('p1', 'debug-server', { actor: 'person', replace: true });
        await until(() => ptyOf('run-server').typed !== '');
        expect(ptyOf('run-server').typed).toBe('\x03');
        ptyOf('run-server').exit(130);
        expect(await replacing).toEqual({ outcome: 'started' });
        expect(lastOf('run-server')).toMatchObject({ state: 'exited', exitCode: 130, stopped: true });
        expect(lastOf('debug-server')?.state).toBe('starting');
    });

    test('a group starts what it holds, skips what already runs, and stops it all', async () => {
        await store.save('p1', 0, [server, dev, stack]);
        await runner.start('p1', 'run-server', { actor: 'person' });
        await runner.start('p1', 'stack', { actor: 'person' });
        expect(adapter.spawned.map((pty) => pty.options.args.at(-1))).toEqual([server.command, dev.command]);

        expect(await runner.stop('p1', 'stack', { force: true })).toBe(2);
        await flush();
        expect(runner.list().map((status) => status.state)).toEqual(['exited', 'exited']);
    });

    test('a restart stops the launch and starts it on an empty screen', async () => {
        await store.save('p1', 0, [tests]);
        await runner.start('p1', 'run-tests', { actor: 'person' });
        ptyOf('run-tests').emit('first run\r\n');
        const restarting = runner.restart('p1', 'run-tests', { actor: 'person' });
        await until(() => ptyOf('run-tests').typed !== '');
        ptyOf('run-tests').exit(130);
        expect(await restarting).toEqual({ outcome: 'started' });
        expect(adapter.spawned).toHaveLength(2);
        const session = manager.get(launchSessionIdOf('p1', 'run-tests'))!;
        expect(await session.plainText()).not.toContain('first run');
        expect(lastOf('run-tests')).toMatchObject({ state: 'running', stopped: false, exitCode: null });
    });

    test('opening the project starts the approved launches marked autostart, once', async () => {
        await store.save('p1', 0, [
            { ...tests, autostart: true },
            { ...dev, autostart: false }
        ]);
        await runner.opened('p1');
        await runner.opened('p1');
        expect(adapter.spawned.map((pty) => pty.options.args.at(-1))).toEqual([tests.command]);
    });

    test('a launch that is not approved does not start with the project', async () => {
        await store.save('p1', 0, [{ ...tests, autostart: true }]);
        await editLaunchOnDisk(fake, folder, 'private', (launch) => {
            launch.command = 'rm -rf build';
        });
        await runner.opened('p1');
        expect(adapter.spawned).toHaveLength(0);
    });

    test('closing the project ends its launches and forgets them', async () => {
        await store.save('p1', 0, [server, tests]);
        await runner.start('p1', 'run-server', { actor: 'person' });
        await runner.start('p1', 'run-tests', { actor: 'person' });
        ptyOf('run-tests').exit(0);
        await flush();
        expect(runner.running('p1')).toBe(1);
        expect(await runner.end('p1')).toBe(1);
        expect(runner.list()).toEqual([]);
        expect(manager.list()).toEqual([]);
    });

    test('closing a project cancels a start before its command runs', async () => {
        await store.save('p1', 0, [tests]);
        const starting = runner.start('p1', 'run-tests', { actor: 'person' });
        const closing = runner.end('p1');
        await expect(starting).rejects.toMatchObject({ code: 'launch-closed' });
        await closing;

        expect(adapter.spawned).toHaveLength(0);
        expect(runner.list()).toEqual([]);
        expect(manager.list()).toEqual([]);
    });

    test('closing a project cancels a restart waiting for the old command to exit', async () => {
        await store.save('p1', 0, [tests]);
        await runner.start('p1', 'run-tests', { actor: 'person' });
        const stopping = Promise.withResolvers<void>();

        const unsubscribe = runner.subscribe('observer', (event) => {
            if (event.event === 'launch.status' && event.payload.state === 'stopping') {
                stopping.resolve();
            }
        });

        const restarting = runner.restart('p1', 'run-tests', { actor: 'person' }).catch((error: unknown) => error);
        await stopping.promise;
        unsubscribe();

        expect(timers.waitingFor(STOP_WAIT_MS)).toBe(1);
        const closing = runner.end('p1');

        expect(await restarting).toMatchObject({ code: 'launch-closed' });
        expect(timers.waitingFor(STOP_WAIT_MS)).toBe(0);
        expect(await closing).toBe(1);
        expect(timers.waiting).toBe(0);
        expect(adapter.spawned).toHaveLength(1);
        expect(manager.list()).toEqual([]);

        await runner.opened('p1');
        await runner.start('p1', 'run-tests', { actor: 'person' });

        expect(adapter.spawned).toHaveLength(2);
    });

    test('only a new opening can queue a start behind a close', async () => {
        await store.save('p1', 0, [tests]);
        await runner.start('p1', 'run-tests', { actor: 'person' });
        const closing = runner.end('p1');
        const restarting = runner.restart('p1', 'run-tests', { actor: 'person' });
        const opening = runner.opened('p1');
        const fresh = runner.start('p1', 'run-tests', { actor: 'person' });

        await expect(restarting).rejects.toMatchObject({ code: 'launch-closed' });
        await Promise.all([closing, opening]);
        expect(await fresh).toEqual({ outcome: 'started' });
        expect(adapter.spawned).toHaveLength(2);
        expect(runner.running('p1')).toBe(1);
    });

    test('closing during autostart leaves the project shut until it is opened again', async () => {
        await store.save('p1', 0, [{ ...tests, autostart: true }]);
        await Promise.all([runner.opened('p1'), runner.end('p1')]);

        expect(adapter.spawned).toHaveLength(0);
        expect(manager.list()).toEqual([]);

        await runner.opened('p1');
        expect(adapter.spawned).toHaveLength(1);
    });

    test('a stop waiting for the foreground group cannot signal a replacement session', async () => {
        await store.save('p1', 0, [tests]);
        await runner.start('p1', 'run-tests', { actor: 'person' });
        const group = Promise.withResolvers<number | null>();
        const sessions = managerSessions(manager, () => group.promise);
        const stopping = sessions.signal(launchSessionIdOf('p1', 'run-tests'), 'SIGTERM');
        const ended = runner.ended('p1', 'run-tests');
        ptyOf('run-tests').exit(0);
        await ended;
        await runner.start('p1', 'run-tests', { actor: 'person' });
        group.resolve(null);
        await stopping;

        expect(adapter.spawned).toHaveLength(2);
        expect(ptyOf('run-tests').signals).toEqual([]);
    });

    test('closing the runner while the port check is in flight leaves no retry timer', async () => {
        await store.save('p1', 0, [server]);
        runner.close();
        const probe = Promise.withResolvers<boolean>();
        runner = new LaunchRunner({
            store,
            sessions: managerSessions(manager, () => Promise.resolve(null)),
            checkCwd: (inside, cwd) => checkCwd(inside, cwd, () => Promise.resolve([])),
            clock: { now: () => timers.now, set: (run, ms) => timers.set(run, ms) },
            probe: () => probe.promise
        });
        await runner.start('p1', 'run-server', { actor: 'person' });
        runner.close();
        probe.resolve(false);
        await flush();

        expect(timers.waiting).toBe(0);
    });

    test.each(['shutdown', 'project close'])('a session still being created during %s leaves no running command', async (reason) => {
        await store.save('p1', 0, [tests]);
        runner.close();
        const creating = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const sessions = managerSessions(manager, () => Promise.resolve(null));
        runner = new LaunchRunner({
            store,
            sessions: {
                ...sessions,
                create: async (options) => {
                    creating.resolve();
                    await resume.promise;
                    await sessions.create(options);
                }
            },
            checkCwd: (inside, cwd) => checkCwd(inside, cwd, () => Promise.resolve([]))
        });
        const pending = runner.start('p1', 'run-tests', { actor: 'person' });
        await creating.promise;
        const closing = reason === 'shutdown' ? runner.close() : runner.end('p1');
        resume.resolve();

        await expect(pending).rejects.toMatchObject({ code: 'launch-closed' });
        await closing;
        expect(manager.list()).toEqual([]);

        if (reason === 'shutdown') {
            await expect(runner.start('p1', 'run-tests', { actor: 'person' })).rejects.toMatchObject({ code: 'launch-closed' });
        }

        expect(adapter.spawned).toHaveLength(1);
    });
});

describe('a run in a worktree', () => {
    let worktree: string;
    let inWorktrees: LaunchRunner;

    beforeEach(async () => {
        worktree = join(root, 'wt');
        await mkdir(join(worktree, 'backend'), { recursive: true });
        inWorktrees = new LaunchRunner({
            store,
            sessions: managerSessions(manager, () => Promise.resolve(null)),
            checkCwd: (inside, cwd) => checkCwd(inside, cwd, () => Promise.resolve([worktree])),
            clock: { now: () => timers.now, set: (run, ms) => timers.set(run, ms) }
        });
        inWorktrees.subscribe('c1', (event) => {
            if (event.event === 'launch.status') {
                statuses.push(event.payload);
            }
        });
    });

    afterEach(() => {
        inWorktrees.close();
    });

    test('starts in the worktree, says so in its status and resolves with how it ended', async () => {
        await store.save('p1', 0, [tests]);
        const resolved = { ...(await store.resolve('p1', 'run-tests')), cwd: join(worktree, 'backend') };
        const run = await inWorktrees.startIn(resolved, worktree);
        expect(run.outcome).toBe('started');
        expect(ptyOf('run-tests').options.cwd).toBe(join(worktree, 'backend'));
        expect(lastOf('run-tests')).toMatchObject({ state: 'running', worktree });
        ptyOf('run-tests').exit(2);
        expect(run.outcome === 'started' ? await run.ended : null).toMatchObject({ state: 'exited', exitCode: 2, worktree });
    });
});
