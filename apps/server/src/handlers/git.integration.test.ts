import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import { hydrateGitDiff, type GitDiffResult, type ServerFrame } from '@ruimte/contracts';
import { MachineHome } from '../disk/machine-home.ts';
import { Dispatcher } from '../dispatcher.ts';
import { GitStatusWatcher } from '../git/status-watcher.ts';
import { initRepo } from '../git/test-repo.ts';
import { gitArea } from './git.ts';
import { gitDepsWith } from './test-helpers.ts';

let root: string;

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-git-handlers-')));
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

test('a client that closed while its git.watch was set up leaves no watcher behind', async () => {
    const repo = join(root, 'repo');
    await initRepo(repo, { 'a.txt': 'a\n' });
    const fake = new FakeWatch();
    const statuses = new GitStatusWatcher('darwin', fake);
    const dispatcher = new Dispatcher();
    gitArea(gitDepsWith({ statuses })).handlers?.(dispatcher);
    const client = { id: 'phone', closed: false, send: (_frame: ServerFrame) => undefined };

    const handled = dispatcher.handle(client, JSON.stringify({ id: 'watch', type: 'git.watch', payload: { cwd: repo } }));
    // The socket goes before git answered, and its cleanup ran with nothing to clean yet.
    client.closed = true;
    statuses.detachAll('phone');
    await handled;

    expect(fake.openOn(repo)).toHaveLength(0);
});

test('git.unwatch cancels a watch still checking its folder on an open connection', async () => {
    const repo = join(root, 'repo');
    await initRepo(repo, { 'a.txt': 'a\n' });
    const fake = new FakeWatch();
    const statuses = new GitStatusWatcher('darwin', fake);
    const dispatcher = new Dispatcher();
    gitArea(gitDepsWith({ statuses })).handlers?.(dispatcher);
    const replies: ServerFrame[] = [];
    const client = { id: 'phone', send: (frame: ServerFrame) => replies.push(frame) };
    const watch = dispatcher.handle(client, JSON.stringify({ id: 'start', type: 'git.watch', payload: { cwd: repo } }));

    await dispatcher.handle(client, JSON.stringify({ id: 'stop', type: 'git.unwatch', payload: { cwd: repo } }));
    await watch;

    expect(replies.filter((reply) => 'ok' in reply && reply.ok)).toHaveLength(2);
    expect(fake.openOn(repo)).toHaveLength(0);
});

test('a git.watch that asks for the status answers it once the watch is up', async () => {
    const repo = join(root, 'repo');
    await initRepo(repo, { 'a.txt': 'a\n' });
    const fake = new FakeWatch();
    const statuses = new GitStatusWatcher('darwin', fake);
    const dispatcher = new Dispatcher();
    gitArea(gitDepsWith({ statuses })).handlers?.(dispatcher);
    const replies: ServerFrame[] = [];
    const client = { id: 'phone', closed: false, send: (frame: ServerFrame) => replies.push(frame) };

    await dispatcher.handle(client, JSON.stringify({ id: 'plain', type: 'git.watch', payload: { cwd: repo } }));
    await dispatcher.handle(client, JSON.stringify({ id: 'asked', type: 'git.watch', payload: { cwd: join(repo, '.'), status: true } }));

    const answers = replies.filter((frame) => 'ok' in frame);
    expect(answers[0]).toMatchObject({ ok: true, result: {} });
    expect(answers[1]).toMatchObject({ ok: true, result: { status: { root: repo } } });
    statuses.detachAll('phone');
});

test("git.identity answers for a repository and never for the machine's own state", async () => {
    const repo = join(root, 'repo');
    await initRepo(repo, { 'a.txt': 'a\n' });
    const home = join(root, 'home');
    const dispatcher = new Dispatcher();
    gitArea(gitDepsWith({ machineHome: new MachineHome(home) })).handlers?.(dispatcher);
    const ask = async (paths: string[]): Promise<ServerFrame> => {
        const frames: ServerFrame[] = [];
        await dispatcher.handle(
            { id: 'phone', send: (frame) => frames.push(frame) },
            JSON.stringify({ id: 'identity', type: 'git.identity', payload: { paths } })
        );
        return frames[0]!;
    };

    expect(await ask([repo])).toMatchObject({ ok: true, result: { identities: [{ path: repo, branch: 'main' }] } });
    expect(await ask([repo, join(home, 'auth')])).toMatchObject({ ok: false, error: { code: 'machine-state' } });
});

test('git.diff forwards omitNewText and omits newText only when asked', async () => {
    const repo = join(root, 'repo');
    await initRepo(repo, { 'a.txt': 'one\ntwo\nthree\n' });
    await writeFile(join(repo, 'a.txt'), 'one\nTWO\nthree\n');
    const dispatcher = new Dispatcher();
    gitArea(gitDepsWith({})).handlers?.(dispatcher);
    const ask = async (payload: Record<string, unknown>): Promise<ServerFrame> => {
        const frames: ServerFrame[] = [];
        await dispatcher.handle({ id: 'diff', send: (frame) => frames.push(frame) }, JSON.stringify({ id: 'diff', type: 'git.diff', payload }));
        return frames[0]!;
    };

    const full = await ask({ cwd: repo, path: 'a.txt', scope: 'worktree' });
    const compact = await ask({ cwd: repo, path: 'a.txt', scope: 'worktree', omitNewText: true });

    expect(full).toMatchObject({ ok: true, result: { oldText: 'one\ntwo\nthree\n', newText: 'one\nTWO\nthree\n' } });
    expect('newTextOmitted' in ((full as { ok: true; result: GitDiffResult }).result ?? {})).toBe(false);

    const compactResult = (compact as { ok: true; result: GitDiffResult }).result;
    expect(compactResult.oldText).toBe('one\ntwo\nthree\n');
    expect(compactResult.newText).toBeUndefined();
    expect(compactResult.newTextOmitted).toBe(true);
    expect(hydrateGitDiff(compactResult)?.newText).toBe('one\nTWO\nthree\n');
});
