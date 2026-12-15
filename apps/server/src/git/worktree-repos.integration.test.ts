import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileExists } from '@adecore/utils/fs';
import { listRepos } from './repos.ts';
import { gitIn, initRepo, NO_WORKTREE_AGENTS } from './test-repo.ts';
import { checkoutHost } from './worktree-host.ts';
import { WorktreeSets } from './worktree-sets.ts';
import { Worktrees } from './worktrees.ts';

let root: string;
let project: string;

beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-worktree-repos-')));
    project = join(root, 'project');
    await initRepo(join(project, 'api'), { 'api.md': 'api' });
    await initRepo(join(project, 'web'), { 'web.md': 'web' });
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

test('a worktree of one repository of a folder that is none is made under the worktree folder, counted for the folder and removed again', async () => {
    const worktrees = new Worktrees(
        join(root, 'home'),
        NO_WORKTREE_AGENTS,
        () => 1,
        () => null,
        undefined,
        async (folder) => (await listRepos(folder)).repos
    );
    const host = checkoutHost(worktrees, new WorktreeSets(worktrees, NO_WORKTREE_AGENTS));
    const { worktree } = await host.add(join(project, 'api'), { fresh: 'lexer' }, 'project-1');

    expect(worktree.path.startsWith(join(root, 'home', 'worktrees'))).toBe(true);
    expect(await host.paths(project)).toEqual([worktree.path]);
    expect(await host.checkoutOf(worktree.path)).toEqual({ root: worktree.path, main: join(project, 'api') });

    await host.remove(join(project, 'api'), worktree.path);

    expect(await host.paths(project)).toEqual([]);
});

test("a child's branch made from its parent's worktree starts at the parent's branch, which it is then merged into", async () => {
    const worktrees = new Worktrees(
        join(root, 'home'),
        NO_WORKTREE_AGENTS,
        () => 1,
        () => null,
        undefined,
        async (folder) => (await listRepos(folder)).repos
    );
    const host = checkoutHost(worktrees, new WorktreeSets(worktrees, NO_WORKTREE_AGENTS));
    const web = join(project, 'web');
    const parent = (await host.add(web, { fresh: 'parent' }, 'project-1')).worktree;
    await writeFile(join(parent.path, 'parent.md'), 'parent');
    await gitIn(parent.path, ['add', '.']);
    await gitIn(parent.path, ['commit', '--quiet', '--message', 'parent work']);

    const child = (await host.add(web, { fresh: 'child', from: parent.path }, 'project-1')).worktree;

    expect(child.from?.branch).toBe('parent');
    expect(await fileExists(join(child.path, 'parent.md'))).toBe(true);
});
