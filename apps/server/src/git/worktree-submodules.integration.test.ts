import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileExists } from '@adecore/utils/fs';
import { abortOperation, resolveConflict } from './conflict.ts';
import { gitIn, initRepo, NO_WORKTREE_AGENTS } from './test-repo.ts';
import { WorktreeMerge } from './worktree-merge.ts';
import { Worktrees } from './worktrees.ts';

// `git submodule` is a shell script, whose start alone can take a slow Windows runner past a unit test's five seconds.
let root: string;
let app: string;
let worktrees: Worktrees;
let made = 0;

const LOCAL = ['-c', 'protocol.file.allow=always'];

beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-worktree-submodules-')));
    app = join(root, 'app');
    await initRepo(join(root, 'lib'), { 'lib.txt': 'lib\n' });
    await initRepo(join(root, 'docs'), { 'docs.txt': 'docs\n' });
    await initRepo(app, { 'app.txt': 'app\n' });
    await gitIn(app, [...LOCAL, 'submodule', '--quiet', 'add', join(root, 'lib'), 'lib']);
    await gitIn(app, [...LOCAL, 'submodule', '--quiet', 'add', join(root, 'docs'), 'docs']);
    await gitIn(app, ['commit', '--quiet', '--message', 'submodules']);
    // A submodule the main checkout never initialized: the worktree leaves it empty too.
    await gitIn(app, ['submodule', '--quiet', 'deinit', '--force', 'docs']);
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

beforeEach(() => {
    worktrees = new Worktrees(
        join(root, `home-${++made}`),
        NO_WORKTREE_AGENTS,
        () => 1,
        () => null,
        undefined,
        async () => []
    );
});

test('a worktree gets the submodules the main checkout initialized, offline, pushing where the original pushes, on its branch', async () => {
    const { worktree, skipped } = await worktrees.add(app, 'feature', { madeBy: 'verb' });
    const lib = join(worktree.path, 'lib');

    expect(skipped).toEqual(['docs']);
    expect(await readFile(join(lib, 'lib.txt'), 'utf8')).toBe('lib\n');
    expect((await gitIn(lib, ['remote', 'get-url', 'origin'])).trim()).toBe(join(root, 'lib'));
    expect((await gitIn(lib, ['branch', '--show-current'])).trim()).toBe('feature');
    expect(await fileExists(join(worktree.path, 'docs', 'docs.txt'))).toBe(false);
});

test('a commit in a submodule is work, and a clean worktree with submodules is removed', async () => {
    const { worktree } = await worktrees.add(app, 'counted', { madeBy: 'verb' });
    const lib = join(worktree.path, 'lib');
    await writeFile(join(lib, 'more.txt'), 'more\n');
    await gitIn(lib, ['add', '.']);
    await gitIn(lib, ['commit', '--quiet', '--message', 'more']);

    await expect(worktrees.remove(app, worktree.path)).rejects.toMatchObject({ code: 'worktree-has-work' });

    const clean = (await worktrees.add(app, 'clean', { madeBy: 'verb' })).worktree;
    await worktrees.remove(app, clean.path);

    expect(await fileExists(clean.path)).toBe(false);
    expect((await gitIn(app, ['config', '--get', 'submodule.lib.url'])).trim()).toBe(join(root, 'lib'));
});

test("a merge commits a submodule's work, carries its commit into the main checkout's submodule and moves only the pointer", async () => {
    const { worktree } = await worktrees.add(app, 'pointer', { madeBy: 'verb', nodeId: 'chat-1' });
    await writeFile(join(worktree.path, 'lib', 'lib.txt'), 'changed\n');
    // The merge commits in the submodule with git as the daemon runs it, which reads the identity from the clone's own configuration on a runner.
    await gitIn(join(worktree.path, 'lib'), ['config', 'user.name', 'Ada']);
    await gitIn(join(worktree.path, 'lib'), ['config', 'user.email', 'a@a']);

    const result = await new WorktreeMerge(worktrees, NO_WORKTREE_AGENTS).merge(
        { repo: app, path: worktree.path, actionId: 'merge-1', strategy: 'merge', commitFirst: true, subject: 'Change lib' },
        () => undefined
    );
    const pointer = (await gitIn(app, ['rev-parse', 'HEAD:lib'])).trim();

    expect(result.conflicts).toBeUndefined();
    expect((await gitIn(join(app, 'lib'), ['rev-parse', 'refs/ruimte/worktrees/pointer'])).trim()).toBe(pointer);
    expect(await readFile(join(app, 'lib', 'lib.txt'), 'utf8')).toBe('lib\n');
});

test('two branches that moved one pointer apart conflict on it, and an agent gets the merge taken back', async () => {
    const { worktree } = await worktrees.add(app, 'apart', { madeBy: 'verb', nodeId: 'chat-2' });
    const commitIn = async (checkout: string, body: string): Promise<void> => {
        await writeFile(join(checkout, 'lib', 'lib.txt'), body);
        await gitIn(join(checkout, 'lib'), ['commit', '--quiet', '--all', '--message', body]);
        await gitIn(checkout, ['commit', '--quiet', '--all', '--message', `lib: ${body}`]);
    };
    await commitIn(worktree.path, 'theirs\n');
    await commitIn(app, 'ours\n');
    const before = (await gitIn(app, ['rev-parse', 'HEAD'])).trim();

    await expect(
        new WorktreeMerge(worktrees, NO_WORKTREE_AGENTS).merge({ repo: app, path: worktree.path, actionId: 'merge-2', strategy: 'merge' }, () => undefined, {
            cleanTarget: true,
            abortOnConflict: true
        })
    ).rejects.toMatchObject({ code: 'merge-conflict', message: expect.stringContaining('lib') });
    expect((await gitIn(app, ['rev-parse', 'HEAD'])).trim()).toBe(before);

    const waiting = await new WorktreeMerge(worktrees, NO_WORKTREE_AGENTS).merge(
        { repo: app, path: worktree.path, actionId: 'merge-3', strategy: 'merge' },
        () => undefined
    );
    const theirs = (await gitIn(worktree.path, ['rev-parse', 'HEAD:lib'])).trim();

    expect(waiting.conflicts).toEqual(['lib']);
    expect(await resolveConflict({ cwd: app, path: 'lib', take: 'theirs' })).toBe(0);
    expect((await gitIn(app, ['rev-parse', ':lib'])).trim()).toBe(theirs);
    await abortOperation(app);
});

test('a pointer to a commit the worktree cannot hand over fails the merge before it moves anything', async () => {
    const { worktree } = await worktrees.add(app, 'lost', { madeBy: 'verb', nodeId: 'chat-4' });
    await gitIn(worktree.path, ['update-index', '--cacheinfo', `160000,${'d'.repeat(40)},lib`]);
    await gitIn(worktree.path, ['commit', '--quiet', '--message', 'lost pointer']);
    // Otherwise the checkout of lib, which differs from the pointer, counts as uncommitted work before the carry is reached.
    await gitIn(app, ['config', 'submodule.lib.ignore', 'all']);
    const before = (await gitIn(app, ['rev-parse', 'HEAD'])).trim();

    await expect(
        new WorktreeMerge(worktrees, NO_WORKTREE_AGENTS).merge({ repo: app, path: worktree.path, actionId: 'merge-4', strategy: 'merge' }, () => undefined)
    ).rejects.toMatchObject({ code: 'git-failed', message: expect.stringContaining('The submodule lib on lost') });
    expect((await gitIn(app, ['rev-parse', 'HEAD'])).trim()).toBe(before);
    await gitIn(app, ['config', '--unset', 'submodule.lib.ignore']);
});

test('a merge carries the commit of a submodule inside a submodule too', async () => {
    const outer = join(root, 'outer');
    const shell = join(root, 'shell');
    await initRepo(join(root, 'inner'), { 'inner.txt': 'inner\n' });
    await initRepo(outer, { 'outer.txt': 'outer\n' });
    await gitIn(outer, [...LOCAL, 'submodule', '--quiet', 'add', join(root, 'inner'), 'inner']);
    await gitIn(outer, ['commit', '--quiet', '--message', 'inner']);
    await initRepo(shell, { 'shell.txt': 'shell\n' });
    await gitIn(shell, [...LOCAL, 'submodule', '--quiet', 'add', outer, 'outer']);
    await gitIn(shell, [...LOCAL, 'submodule', '--quiet', 'update', '--init', '--recursive']);
    await gitIn(shell, ['commit', '--quiet', '--message', 'outer']);
    const { worktree } = await worktrees.add(shell, 'deep', { madeBy: 'verb', nodeId: 'chat-5' });
    const inner = join(worktree.path, 'outer', 'inner');
    await writeFile(join(inner, 'inner.txt'), 'deeper\n');
    await gitIn(inner, ['commit', '--quiet', '--all', '--message', 'deeper']);
    await gitIn(join(worktree.path, 'outer'), ['commit', '--quiet', '--all', '--message', 'inner moved']);
    await gitIn(worktree.path, ['commit', '--quiet', '--all', '--message', 'outer moved']);
    const pointer = (await gitIn(join(worktree.path, 'outer'), ['rev-parse', 'HEAD:inner'])).trim();

    await new WorktreeMerge(worktrees, NO_WORKTREE_AGENTS).merge({ repo: shell, path: worktree.path, actionId: 'merge-5', strategy: 'merge' }, () => undefined);

    expect((await gitIn(join(shell, 'outer', 'inner'), ['rev-parse', 'refs/ruimte/worktrees/deep'])).trim()).toBe(pointer);
});
