import { mkdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { ToolRefusal } from '@adecore/agents/context';
import { slugOf, type GitRepo, type Worktree } from '@ruimte/contracts';
import { realOrNull } from '../disk/real-path.ts';
import { errorText } from '../error-text.ts';
import type { WorktreeWant } from '../git/worktree-host.ts';
import { field, type AgentCall } from './host.ts';

export function branchSlug(title: string): string {
    return slugOf(title, 'agent');
}

function repoLines(repos: readonly GitRepo[]): string[] {
    return repos.map((repo) => `repo\t${field(repo.label)}`);
}

export async function requireRepository(call: AgentCall, folder: string): Promise<void> {
    if ((await call.host.checkouts.branches(folder)) === null) {
        throw new ToolRefusal(
            'not-a-repository',
            `worktree needs a git repository, and ${folder} is not in one`,
            repoLines(await call.host.checkouts.repos(folder))
        );
    }
}

/* The repository a start's worktrees are made of, and the path inside it the agents start at ('' for its top). */
export interface WorktreeSource {
    repo: string;
    inner: string;
}

/*
 * Without `cwd` the repository of the project folder. With one, the repository `cwd` is in, which must be one of
 * the project's, and the agent starts at the same path inside its worktree that `cwd` has inside the repository.
 */
export async function worktreeSource(call: AgentCall, folder: string, cwd: string | undefined): Promise<WorktreeSource> {
    if (cwd === undefined) {
        await requireRepository(call, folder);

        return { repo: folder, inner: '' };
    }

    const [checkout, repos, real] = await Promise.all([call.host.checkouts.checkoutOf(cwd), call.host.checkouts.repos(folder), realOrNull(cwd)]);

    if (checkout === null || real === null) {
        throw new ToolRefusal(
            'not-a-repository',
            `worktree needs a git repository, and cwd ${cwd} is not in one; give a folder in one of these`,
            repoLines(repos)
        );
    }

    if ((await realOrNull(checkout.root)) !== (await realOrNull(checkout.main))) {
        throw new ToolRefusal('worktree-in-worktree', `cwd ${cwd} is in a worktree; give a folder in the main checkout ${checkout.main} instead`, [
            `main\t${checkout.main}`
        ]);
    }

    const root = await realOrNull(checkout.root);
    const roots = await Promise.all(repos.map((repo) => realOrNull(repo.path)));

    if (root === null || !roots.includes(root)) {
        throw new ToolRefusal('not-a-repository', `cwd ${cwd} is in ${checkout.root}, which is none of the project's repositories`, repoLines(repos));
    }

    return { repo: checkout.root, inner: relative(root, real) };
}

function nameOf(want: WorktreeWant): string {
    return 'branch' in want ? want.branch : want.fresh;
}

/* A worktree a start made, and where its agent starts in it. */
export interface StartWorktree {
    worktree: Worktree;
    cwd: string;
}

/*
 * The worktrees of one call, made before the project is written so the nodes can start in them.
 * `undo` takes back the ones made here when the write is refused; one that already existed stays.
 */
export async function makeWorktrees(
    call: AgentCall,
    source: WorktreeSource,
    projectId: string,
    wants: readonly WorktreeWant[]
): Promise<{ worktrees: StartWorktree[]; undo(): Promise<void> }> {
    const made: Worktree[] = [];
    const worktrees: StartWorktree[] = [];
    const undo = async (): Promise<void> => {
        for (const worktree of made) {
            await call.host.checkouts
                .remove(source.repo, worktree.path)
                .catch((e: unknown) => console.warn(`Taking back the worktree ${worktree.path} failed:`, errorText(e)));
        }
    };

    for (const want of wants) {
        try {
            const { worktree, created } = await call.host.checkouts.add(source.repo, want, projectId);

            if (created) {
                made.push(worktree);
            }

            const cwd = source.inner === '' ? worktree.path : join(worktree.path, source.inner);

            // A folder git does not track, such as one only build output fills, is not in a new checkout.
            if (source.inner !== '') {
                await mkdir(cwd, { recursive: true });
            }

            worktrees.push({ worktree, cwd });
        } catch (e) {
            await undo();
            throw new ToolRefusal('worktree-failed', `The worktree for ${nameOf(want)} could not be made: ${errorText(e)}`);
        }
    }

    return { worktrees, undo };
}
