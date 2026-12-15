import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileExists } from '@adecore/utils/fs';
import { checkCwd } from '../agent-calls/project-paths.ts';
import { listRepos } from './repos.ts';
import { gitIn, initRepo, NO_WORKTREE_AGENTS } from './test-repo.ts';
import { checkoutHost, type CheckoutHost } from './worktree-host.ts';
import { WorktreeSets } from './worktree-sets.ts';
import { Worktrees } from './worktrees.ts';

let root: string;
let plain: string;
let rooted: string;
let worktrees: Worktrees;
let sets: WorktreeSets;
let host: CheckoutHost;
let homes = 0;

beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-worktree-sets-')));
    plain = join(root, 'plain');
    await initRepo(join(plain, 'api'), { 'api.md': 'api\n' });
    await initRepo(join(plain, 'web'), { 'web.md': 'web\n' });
    rooted = join(root, 'rooted');
    await initRepo(rooted, { 'root.md': 'root\n' });
    await initRepo(join(rooted, 'lib'), { 'lib.md': 'lib\n' });
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

beforeEach(() => {
    worktrees = new Worktrees(
        join(root, `home-${++homes}`),
        NO_WORKTREE_AGENTS,
        () => 1,
        () => null,
        undefined,
        async (folder) => (await listRepos(folder)).repos
    );
    sets = new WorktreeSets(worktrees, NO_WORKTREE_AGENTS);
    host = checkoutHost(worktrees, sets);
});

test('a folder of two repositories gets one folder with a worktree of each, which an agent may stand in, removed whole', async () => {
    const set = await host.addSet(plain, { fresh: 'both' }, 'project-1');

    expect(set.path.endsWith(join('both', 'plain'))).toBe(true);
    expect(await readFile(join(set.path, 'api', 'api.md'), 'utf8')).toBe('api\n');
    expect(await readFile(join(set.path, 'web', 'web.md'), 'utf8')).toBe('web\n');
    expect((await gitIn(join(set.path, 'web'), ['branch', '--show-current'])).trim()).toBe('both');
    expect(await host.paths(plain)).toContain(set.path);
    expect(await checkCwd(plain, set.path, host.paths)).toBe(set.path);
    expect((await host.setOf(join(set.path, 'api')))?.path).toBe(set.path);

    await sets.remove(plain, set.path);

    expect(await fileExists(set.path)).toBe(false);
    expect(await host.paths(plain)).toEqual([]);
    expect((await gitIn(join(plain, 'api'), ['worktree', 'list'])).trim().split('\n')).toHaveLength(1);
});

test('a repository with one beside it in its folder holds the other worktree inside its own, which counts as no work of it', async () => {
    const set = await host.addSet(rooted, { fresh: 'nested' }, 'project-1');
    const [own] = (await worktrees.list(rooted, { inspect: true })).filter((worktree) => worktree.branch === 'nested');

    expect(own?.path).toBe(set.path);
    expect(await readFile(join(set.path, 'lib', 'lib.md'), 'utf8')).toBe('lib\n');
    expect(own?.work).toMatchObject({ changed: 0, untracked: 0 });

    await writeFile(join(set.path, 'lib', 'new.md'), 'new\n');
    await expect(sets.remove(rooted, set.path)).rejects.toMatchObject({ code: 'worktree-has-work', message: expect.stringContaining('lib on nested') });

    await sets.remove(rooted, set.path, { force: true });
    expect(await fileExists(set.path)).toBe(false);
});

test('a branch that is taken in one repository makes nothing, and what was made before it is taken back', async () => {
    await gitIn(join(plain, 'web'), ['worktree', 'add', '--quiet', '-b', 'taken', join(root, 'by-hand')]);

    await expect(host.addSet(plain, { branch: 'taken' }, 'project-1')).rejects.toThrow();

    expect((await gitIn(join(plain, 'api'), ['worktree', 'list'])).trim().split('\n')).toHaveLength(1);
    expect(await readdir(join(root, `home-${homes}`, 'worktrees')).catch(() => [])).not.toContain('sets');
    await gitIn(join(plain, 'web'), ['worktree', 'remove', join(root, 'by-hand')]);
});

test('a repository a person added beside the project folder gets a worktree beside the set folder, so ../name still reaches it', async () => {
    const shared = join(root, 'shared');
    await initRepo(shared, { 'shared.md': 'shared\n' });
    const outside = new Worktrees(
        join(root, `home-${++homes}`),
        NO_WORKTREE_AGENTS,
        () => 1,
        () => null,
        undefined,
        async (folder) => (await listRepos(folder, [shared])).repos
    );
    const outsideSets = new WorktreeSets(outside, NO_WORKTREE_AGENTS);

    expect((await listRepos(plain, [shared])).repos.at(-1)).toEqual({ path: shared, label: 'shared', kind: 'nested', outside: true });

    const set = await outsideSets.add(plain, { fresh: 'wide' }, {});

    expect(await readFile(join(set.path, '..', 'shared', 'shared.md'), 'utf8')).toBe('shared\n');
    expect(set.members.map((member) => member.label)).toEqual(['api', 'web', 'shared']);

    await outsideSets.remove(plain, set.path);
    expect(await fileExists(join(set.path, '..'))).toBe(false);
});
