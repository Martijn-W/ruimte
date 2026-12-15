import { mkdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { ToolRefusal } from '@adecore/agents/context';
import { isCanvasView, slugOf, type GitRepo } from '@ruimte/contracts';
import { realOrNull } from '../disk/real-path.ts';
import { errorText } from '../error-text.ts';
import type { WorktreeWant } from '../git/worktree-host.ts';
import { makesSet } from '../git/worktree-sets.ts';
import { field, type AgentCall } from './host.ts';

export function branchSlug(title: string): string {
    return slugOf(title, 'agent');
}

function repoLines(repos: readonly GitRepo[]): string[] {
    return repos.map((repo) => `repo\t${field(repo.label)}`);
}

/*
 * What a start's worktrees are made of: one repository, with the path inside it the agents start at ('' for its top),
 * or a set over every repository of the project folder.
 */
export type WorktreeSource = { kind: 'repo'; repo: string; inner: string } | { kind: 'set'; folder: string };

/*
 * Without `cwd` the repository of the project folder when that is the project's only one, else a set over all of them.
 * With `cwd`, the repository `cwd` is in, which must be one of the project's, and the agent starts at the same path
 * inside its worktree that `cwd` has inside the repository.
 */
export async function worktreeSource(call: AgentCall, folder: string, cwd: string | undefined): Promise<WorktreeSource> {
    const repos = await call.host.checkouts.repos(folder);

    if (cwd === undefined) {
        if (makesSet(repos)) {
            return { kind: 'set', folder };
        }

        if ((await call.host.checkouts.branches(folder)) === null) {
            throw new ToolRefusal('not-a-repository', `worktree needs a git repository, and ${folder} is not in one`, repoLines(repos));
        }

        return { kind: 'repo', repo: folder, inner: '' };
    }

    const [checkout, real] = await Promise.all([call.host.checkouts.checkoutOf(cwd), realOrNull(cwd)]);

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

    return { kind: 'repo', repo: checkout.root, inner: relative(root, real) };
}

/* A set holds every repository, so it is made here alone and each repository starts at its own HEAD. */
export function refuseSetFields(source: WorktreeSource, fields: { machine: boolean; base: boolean }): void {
    if (source.kind !== 'set') {
        return;
    }

    if (fields.machine) {
        throw new ToolRefusal('worktree-several-repos', 'machine takes one repository, and this project has several; give cwd to name one', [
            'note\ta worktree of every repository is made on this machine only'
        ]);
    }

    if (fields.base) {
        throw new ToolRefusal('worktree-several-repos', 'base names a commit of one repository, and this project has several; give cwd to name one');
    }
}

/*
 * The checkouts the caller works in, by the main checkout of their repository: a child's new branch starts from the one
 * of its repository (Bas, December 15, 2026). The members of the caller's worktree set, else the checkout its folder is
 * in. A repository the caller does not work in starts at HEAD of its own checkout.
 */
export async function callerCheckouts(call: AgentCall, place: { folder: string; projectId: string }): Promise<Record<string, string>> {
    const { host } = call;
    const content = await host.projects.read(place.projectId).catch(() => null);
    const node = content?.views.flatMap((view) => (isCanvasView(view) ? view.nodes : [])).find((candidate) => candidate.id === call.caller);
    const stored = node?.cwd ?? host.hiddenAgents?.get(call.caller)?.node.cwd;
    const cwd = stored === undefined ? place.folder : resolve(place.folder, stored);
    const set = await host.checkouts.setOf(cwd);

    if (set !== null) {
        return Object.fromEntries(set.members.map((member) => [member.main, member.path]));
    }

    const checkout = await host.checkouts.checkoutOf(cwd);

    return checkout === null ? {} : { [checkout.main]: checkout.root };
}

/* The caller's checkout of the repository `repo` is in, if it works in that repository. */
async function callerCheckoutOf(call: AgentCall, checkouts: Readonly<Record<string, string>>, repo: string): Promise<string | undefined> {
    const checkout = await call.host.checkouts.checkoutOf(repo);
    const main = checkout === null ? null : await realOrNull(checkout.main);

    for (const [candidate, path] of Object.entries(checkouts)) {
        if (main !== null && (await realOrNull(candidate)) === main) {
            return path;
        }
    }

    return undefined;
}

function nameOf(want: WorktreeWant): string {
    return 'branch' in want ? want.branch : want.fresh;
}

/* A worktree or set a start made: the folder its agent starts in, and what claims and takes it back. */
export interface StartWorktree {
    path: string;
    branch: string;
    cwd: string;
    claim(nodeId: string): Promise<void>;
}

/*
 * The worktrees of one call, made before the project is written so the nodes can start in them, each new branch from
 * the caller's checkout of its repository unless `base` names another start. `undo` takes back the ones made here when
 * the write is refused; one that already existed stays.
 */
export async function makeWorktrees(
    call: AgentCall,
    source: WorktreeSource,
    place: { folder: string; projectId: string },
    wants: readonly WorktreeWant[]
): Promise<{ worktrees: StartWorktree[]; undo(): Promise<void> }> {
    const undos: Array<() => Promise<unknown>> = [];
    const worktrees: StartWorktree[] = [];
    const parent = await callerCheckouts(call, place);
    const undo = async (): Promise<void> => {
        for (const step of undos) {
            await step().catch((e: unknown) => console.warn('Taking back a worktree failed:', errorText(e)));
        }
    };

    for (const want of wants) {
        try {
            worktrees.push(
                await (source.kind === 'set'
                    ? makeSet(call, source.folder, place.projectId, want, parent, undos)
                    : makeOne(call, source, place.projectId, want, parent, undos))
            );
        } catch (e) {
            await undo();
            throw new ToolRefusal('worktree-failed', `The worktree for ${nameOf(want)} could not be made: ${errorText(e)}`);
        }
    }

    return { worktrees, undo };
}

async function makeOne(
    call: AgentCall,
    source: Extract<WorktreeSource, { kind: 'repo' }>,
    projectId: string,
    want: WorktreeWant,
    parent: Readonly<Record<string, string>>,
    undos: Array<() => Promise<unknown>>
): Promise<StartWorktree> {
    const { checkouts } = call.host;
    const from = want.base === undefined ? await callerCheckoutOf(call, parent, source.repo) : undefined;
    const { worktree, created } = await checkouts.add(source.repo, from === undefined ? want : { ...want, from }, projectId);

    if (created) {
        undos.push(() => checkouts.remove(source.repo, worktree.path));
    }

    const cwd = source.inner === '' ? worktree.path : join(worktree.path, source.inner);

    // A folder git does not track, such as one only build output fills, is not in a new checkout.
    if (source.inner !== '') {
        await mkdir(cwd, { recursive: true });
    }

    return { path: worktree.path, branch: worktree.branch, cwd, claim: (nodeId) => checkouts.claim(source.repo, worktree.path, nodeId) };
}

async function makeSet(
    call: AgentCall,
    folder: string,
    projectId: string,
    want: WorktreeWant,
    parent: Readonly<Record<string, string>>,
    undos: Array<() => Promise<unknown>>
): Promise<StartWorktree> {
    const { checkouts } = call.host;
    const named = 'branch' in want ? { branch: want.branch } : { fresh: want.fresh };
    const set = await checkouts.addSet(folder, { ...named, from: parent }, projectId);
    undos.push(() => checkouts.removeSet(folder, set.path));

    return { path: set.path, branch: set.branch, cwd: set.path, claim: (nodeId) => checkouts.claimSet(folder, set.path, nodeId) };
}
