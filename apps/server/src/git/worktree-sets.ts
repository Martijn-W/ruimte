import { mkdir, readdir, realpath, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { isWithin } from '@adecore/utils/path';
import type { GitRepo, WorktreeWork } from '@ruimte/contracts';
import { errorText } from '../error-text.ts';
import { folderKey } from './checkpoints.ts';
import { GitError, verifyRev } from './run.ts';
import type { WorktreeAgents } from './worktree-merge.ts';
import type { WorktreeSetMember, WorktreeSetRecord } from './worktree-set-register.ts';
import { freeBranch, hasWork, safeName, workSentence, type Worktrees } from './worktrees.ts';

/* A set as the daemon answers it: where its agent starts, and each member with the work it holds. */
export interface WorktreeSet {
    path: string;
    branch: string;
    nodeId?: string;
    projectId?: string;
    members: Array<WorktreeSetMember & { missing?: boolean; work?: WorktreeWork }>;
    skipped: string[];
}

/* What a set is asked for: a branch named after a title or the branch given, and per repository the checkout a new branch starts from. */
export type WorktreeSetWant = ({ fresh: string } | { branch: string }) & { from?: Readonly<Record<string, string>> };

interface SetOrigin {
    projectId?: string;
    nodeId?: string;
}

/* A repository that joins a set, with the main checkout its register is kept under. */
interface Joining {
    repo: GitRepo;
    main: string;
}

/*
 * Whether `worktree` in this folder makes a set: the folder holds a repository beside the one it is in, or is in none
 * and holds at least one. A submodule never counts, since the worktree of the repository holding it has it.
 */
export function makesSet(repos: readonly GitRepo[]): boolean {
    const own = repos.filter((repo) => repo.kind !== 'submodule');

    return own.length > 1 || own.some((repo) => repo.kind === 'nested');
}

/*
 * One worktree folder that branches every repository of a project folder on one branch:
 * `<worktree folder>/<project key>/<branch>/<name>/`, with the worktree of the folder's own repository there (or a plain
 * folder when it is in none) and the worktree of each repository below it at its path under the project folder. An agent
 * of the set starts in that folder. Each member is an ordinary worktree of its repository; the set register ties them.
 */
export class WorktreeSets {
    private readonly worktrees: Worktrees;
    private readonly agents: WorktreeAgents;

    constructor(worktrees: Worktrees, agents: WorktreeAgents) {
        this.worktrees = worktrees;
        this.agents = agents;
    }

    /* The repositories a set of this folder takes: each repository once, never a submodule, and only one with a commit. */
    private async joining(folder: string): Promise<{ joining: Joining[]; skipped: string[] }> {
        const joining: Joining[] = [];
        const skipped: string[] = [];
        const mains = new Set<string>();

        for (const repo of await this.worktrees.repos(folder)) {
            if (repo.kind === 'submodule') {
                continue;
            }

            const checkout = await this.worktrees.checkoutOf(repo.path).catch(() => null);

            // A worktree a person made inside the project folder belongs to a repository the set already has.
            if (checkout === null || mains.has(checkout.main)) {
                continue;
            }

            if ((await verifyRev('HEAD^{commit}', repo.path)) === null) {
                skipped.push(repo.label);
                continue;
            }

            mains.add(checkout.main);
            joining.push({ repo, main: checkout.main });
        }

        return { joining, skipped };
    }

    /*
     * Makes a set on a branch free in every member. A member that cannot be made takes back the ones made before it,
     * and the set's folder goes with them.
     */
    async add(folder: string, want: WorktreeSetWant, origin: SetOrigin): Promise<WorktreeSet> {
        const { joining, skipped } = await this.joining(folder);

        if (joining.length === 0) {
            throw new GitError(
                'git-failed',
                skipped.length > 0 ? `None of the repositories has a commit yet: ${skipped.join(', ')}.` : `${folder} holds no repository.`
            );
        }

        const branch = 'branch' in want ? want.branch : freeBranch(want.fresh, await this.takenBranches(folder, joining));
        await this.refuseCheckedOut(joining, branch);
        const container = join(this.worktrees.checkoutFolder(), folderKey(folder), safeName(branch));
        await mkdir(dirname(container), { recursive: true, mode: 0o700 });
        // Not recursive, so a folder already there (another set, or a worktree of the same repository) refuses before anything is made.
        await mkdir(container, { mode: 0o700 }).catch((e: unknown) => {
            if (e instanceof Error && 'code' in e && e.code === 'EEXIST') {
                throw new GitError('worktree-taken', `${container} already exists; name another branch.`);
            }

            throw e;
        });

        const real = await realpath(container);
        const root = joining.find((member) => member.repo.kind === 'root');
        const top = join(real, basename(root?.repo.path ?? folder));
        const path = root === undefined ? top : join(top, relative(root.repo.path, folder));
        // The folder's own repository first, since the others go inside its checkout.
        const ordered = root === undefined ? joining : [root, ...joining.filter((member) => member !== root)];
        const members: WorktreeSetMember[] = [];

        try {
            if (root === undefined) {
                await mkdir(top, { recursive: true });
            }

            for (const member of ordered) {
                const target = member === root ? top : targetOf(member.repo, folder, real, top, path);
                const made = await this.worktrees.add(want.from?.[member.main] ?? member.repo.path, branch, { madeBy: 'verb', ...origin }, { path: target });

                if (!made.created) {
                    throw new GitError('worktree-taken', `${branch} already has a worktree in ${member.repo.label}, at ${made.worktree.path}.`);
                }

                members.push({ main: member.main, label: member.repo.label, path: made.worktree.path });
            }
        } catch (e) {
            await this.takeBack(members, container);
            throw e;
        }

        const record: WorktreeSetRecord = { folder, branch, ...origin, members, skipped, madeAt: Date.now() };
        await this.worktrees.sets.put(path, record);
        this.worktrees.announce(folder);

        return { path, branch, ...origin, members, skipped };
    }

    /* Every local branch of every member and every set of the folder, so a fresh name is free in all of them. */
    private async takenBranches(folder: string, joining: readonly Joining[]): Promise<Set<string>> {
        const taken = new Set<string>();

        for (const member of joining) {
            (await this.worktrees.branches(member.main).catch(() => [])).forEach((name) => taken.add(name));
        }

        for (const record of (await this.worktrees.sets.read(folder)).values()) {
            taken.add(record.branch);
        }

        return taken;
    }

    /* Refuses a branch any checkout of a member has out, before the set makes anything. */
    private async refuseCheckedOut(joining: readonly Joining[], branch: string): Promise<void> {
        for (const member of joining) {
            const holding = (await this.worktrees.checkouts(member.main)).find((checkout) => checkout.branch === branch);

            if (holding !== undefined) {
                throw new GitError('worktree-taken', `${branch} already has a worktree in ${member.repo.label}, at ${holding.path}.`);
            }
        }
    }

    /* Takes back what this call made: its members, and the container, which it made itself since an existing one refuses. */
    private async takeBack(members: readonly WorktreeSetMember[], container: string): Promise<void> {
        for (const member of [...members].reverse()) {
            await this.worktrees
                .remove(member.main, member.path, { force: true })
                .catch((e: unknown) => console.warn(`Taking back the worktree ${member.path} failed:`, errorText(e)));
        }

        await rm(container, { recursive: true, force: true });
        await rmdir(dirname(container)).catch(() => undefined);
    }

    /* Writes down the node a set was made for, in the set and in the register of every member. */
    async claim(folder: string, path: string, nodeId: string): Promise<void> {
        const record = (await this.worktrees.sets.read(folder)).get(path);

        if (record === undefined) {
            return;
        }

        for (const member of record.members) {
            await this.worktrees.claim(member.main, member.path, nodeId);
        }

        await this.worktrees.sets.put(path, { ...record, nodeId });
    }

    /* The sets of a project folder, each member with the work it holds when `inspect` asks for it. */
    async list(folder: string, inspect = false): Promise<WorktreeSet[]> {
        const sets: WorktreeSet[] = [];

        for (const [path, record] of await this.worktrees.sets.read(folder)) {
            const members = await Promise.all(
                record.members.map(async (member) => {
                    if (!inspect) {
                        return member;
                    }

                    const state = await this.worktrees.describe(member.main, member.path).catch(() => null);

                    return state === null ? { ...member, missing: true } : { ...member, ...(state.missing ? { missing: true } : {}), work: state.work };
                })
            );

            sets.push({ path, branch: record.branch, ...pick(record), members, skipped: record.skipped });
        }

        return sets;
    }

    /* The set whose folder holds `path`, for a start or a fork from inside one. */
    async holding(path: string): Promise<WorktreeSet | null> {
        const found = await this.worktrees.sets.holding(path);

        return found === null
            ? null
            : { path: found.path, branch: found.record.branch, ...pick(found.record), members: found.record.members, skipped: found.record.skipped };
    }

    /*
     * Removes a set: refused while an agent is in a turn in it or, without force, while any member holds work, with one
     * sentence for all of them. The members go the deepest first, and then the set's folder.
     */
    async remove(folder: string, path: string, options: { force?: boolean; stopAgent?: boolean } = {}): Promise<void> {
        const record = (await this.worktrees.sets.read(folder)).get(path);

        if (record === undefined) {
            throw new GitError('worktree-not-found', `${path} is not a worktree set of ${folder}`);
        }

        const agents = this.agents.in(path, record.nodeId);
        const working = agents.filter((agent) => agent.working);

        if (working.length > 0 && options.stopAgent !== true) {
            throw new GitError(
                'agent-working',
                `${working.length === 1 ? 'An agent is' : `${working.length} agents are`} still working in ${record.branch}. Stop it first.`
            );
        }

        if (options.stopAgent === true) {
            for (const agent of agents.filter((candidate) => candidate.live)) {
                await this.agents.stop(agent.nodeId);
            }
        }

        if (options.force !== true) {
            const sentences: string[] = [];

            for (const member of record.members) {
                const state = await this.worktrees.describe(member.main, member.path).catch((e: unknown) => {
                    // A member git no longer knows holds nothing to lose; one that cannot be read may.
                    if (e instanceof GitError && e.code === 'worktree-not-found') {
                        return null;
                    }

                    sentences.push(`${member.label} on ${record.branch} could not be read (${errorText(e)})`);

                    return null;
                });

                if (state !== null && hasWork(state.work)) {
                    sentences.push(workSentence(`${member.label} on ${record.branch}`, state.work, state.target));
                }
            }

            const loose = await looseFiles(setTop(record, path), record.members);

            if (loose > 0) {
                sentences.push(`${loose === 1 ? '1 file' : `${loose} files`} in ${record.branch} outside every repository`);
            }

            if (sentences.length > 0) {
                throw new GitError('worktree-has-work', `${sentences.join('; ')}. Remove it with force to lose that.`);
            }
        }

        const deepestFirst = [...record.members].sort((left, right) => right.path.length - left.path.length);

        for (const member of deepestFirst) {
            await this.worktrees.remove(member.main, member.path, { force: options.force === true }).catch((e: unknown) => {
                if (!(e instanceof GitError && e.code === 'worktree-not-found')) {
                    throw e;
                }
            });
        }

        const top = setTop(record, path);
        const container = dirname(top);
        await rm(top, { recursive: true, force: true });
        await rmdir(join(container, '.outside')).catch(() => undefined);
        await removeEmptyUp(container, dirname(container));
        await this.worktrees.sets.delete(folder, path);
        this.worktrees.announce(folder);
    }
}

/*
 * Where a member goes: under the agent's folder at its path in the project folder, or for a repository a person added
 * outside it, beside the project's own folder when it sat beside the project folder, so `../name` still resolves, and
 * under `.outside` otherwise.
 */
function targetOf(repo: GitRepo, folder: string, container: string, top: string, path: string): string {
    if (repo.outside !== true) {
        return join(path, relative(folder, repo.path));
    }

    const beside = dirname(repo.path) === dirname(folder) && basename(repo.path) !== basename(top);

    return beside ? join(container, basename(repo.path)) : join(container, '.outside', safeName(repo.label));
}

/* The checkout of the folder's own repository holds the agent's folder; without one the agent's folder is the top. */
function setTop(record: WorktreeSetRecord, path: string): string {
    return record.members.find((member) => isWithin(member.path, path))?.path ?? path;
}

/*
 * The files under a top that no member checkout holds, which no repository counts as work. A top that is itself a
 * member's checkout has its files counted by that member.
 */
async function looseFiles(top: string, members: readonly WorktreeSetMember[]): Promise<number> {
    if (members.some((member) => member.path === top)) {
        return 0;
    }

    const count = async (folder: string): Promise<number> => {
        let found = 0;

        for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
            const entryPath = join(folder, entry.name);

            if (members.some((member) => member.path === entryPath)) {
                continue;
            }

            if (entry.isDirectory() && members.some((member) => isWithin(entryPath, member.path))) {
                found += await count(entryPath);
                continue;
            }

            found += entry.isDirectory() ? await filesIn(entryPath) : 1;
        }

        return found;
    };

    return await count(top);
}

async function filesIn(folder: string): Promise<number> {
    const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);

    return entries.filter((entry) => !entry.isDirectory()).length;
}

function pick(record: WorktreeSetRecord): Pick<WorktreeSet, 'nodeId' | 'projectId'> {
    return { ...(record.nodeId === undefined ? {} : { nodeId: record.nodeId }), ...(record.projectId === undefined ? {} : { projectId: record.projectId }) };
}

/* Removes `folder` and each folder above it that is left empty, up to and with `last`. */
async function removeEmptyUp(folder: string, last: string): Promise<void> {
    let current = folder;

    while (isWithin(last, current)) {
        if ((await readdir(current).catch(() => null))?.length !== 0) {
            return;
        }

        await rmdir(current).catch(() => undefined);

        if (current === last) {
            return;
        }

        current = dirname(current);
    }
}
