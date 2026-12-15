import { PROJECT_DIR, type GitActionPhase, type WorktreeMergePayload, type WorktreeMergeResult } from '@ruimte/contracts';
import { errorText } from '../error-text.ts';
import { countUsage } from '../stats/usage-stats.ts';
import { Job, type ProgressSink } from './actions.ts';
import { abortOperation, conflictedFiles, dropSquashMessage, existingGitPaths, hasStaged, operationOf, squashWaits } from './conflict.ts';
import { mergeHookEvents, readMergeHooks, type MergeHooks } from './merge-hooks.ts';
import { GitError, git, readGit, runGit, streamGit, verifyRev } from './run.ts';
import { resolveBase } from './status.ts';
import { carrySubmoduleCommits, commitSubmodules } from './worktree-submodules.ts';
import type { WorktreeState, Worktrees } from './worktrees.ts';

export interface WorktreeAgent {
    nodeId: string;
    working: boolean;
    /* A CLI or shell is running for it, in a turn or not. */
    live: boolean;
}

export interface WorktreeAgents {
    /* The agents working in a folder: chats and terminals whose cwd is in it, and the node the worktree was made for. */
    in(path: string, nodeId: string | undefined): WorktreeAgent[];
    /* Stops a node the way stopping it by hand does, and resolves once its CLI or shell was told to end. */
    stop(nodeId: string): Promise<void>;
}

/*
 * Settings a person may have that would change what a merge does behind the dialog's back: stash
 * their work, resolve a conflict from memory without saying so, open an editor nobody can see, refuse
 * a merge commit or a squash, or fold and reorder commits in a rebase. Hooks and signing stay on: a
 * hook that refuses is git's answer in git's words. Below Full access an agent's merge runs hooks only
 * after a person confirmed the card that names them (`merge-proposals.ts`).
 */
function settingsFor(into: string): string[] {
    return [
        'merge.autoStash=false',
        'rebase.autoStash=false',
        'rerere.enabled=false',
        'core.editor=true',
        'merge.ff=true',
        `branch.${into}.mergeOptions=`,
        'rebase.updateRefs=false',
        'rebase.autoSquash=false',
        'rebase.rebaseMerges=false'
    ].flatMap((setting) => ['-c', setting]);
}

/* What `worktree_merge` holds a merge to on top of what a person's merge is held to. */
interface MergeLimits {
    /* Refuses a target checkout with uncommitted changes to tracked files. */
    cleanTarget?: boolean;
    /* Takes a conflicting merge back and refuses, instead of leaving it for a person. */
    abortOnConflict?: boolean;
    /* Refuses unless the hooks the merge would run still have this digest, the one a person confirmed. */
    hooks?: string;
}

/* What a merge of one worktree runs in and against, as far as it is known before anything is changed. */
interface MergePlan {
    state: WorktreeState;
    entry: NonNullable<WorktreeState['entry']>;
    branch: string;
    into: string;
    target: { path: string };
}

/* The hooks a merge would run, with what the card about them names. */
export interface PlannedHooks extends MergeHooks {
    branch: string;
    into: string;
    target: string;
}

// A step that runs this long says so, beside the cancel; nothing ends it without a person.
const WAIT_NOTICE_MS = 20_000;

/* How git words a merge it refuses over a changed file of the person's; the one place its text is read, so the client branches on a code. */
const WOULD_OVERWRITE = /would be overwritten by merge|commit your changes or stash them/i;

export const STILL_WAITING = 'Still waiting on git. A hook or a prompt may be holding it up; cancel to stop it.';

function plural(count: number, one: string, many: string): string {
    return `${count} ${count === 1 ? one : many}`;
}

/*
 * The message git writes for a merge of a branch by its bare name, which leaves out the target for
 * main and master. The merge itself names the full ref, so a tag of the same name never wins.
 */
function mergeMessageOf(branch: string, into: string): string {
    return into === 'main' || into === 'master' ? `Merge branch '${branch}'` : `Merge branch '${branch}' into ${into}`;
}

/*
 * Merge through the target checkout under the repository lock, never by moving its ref. Dirty work
 * must be committed explicitly, conflicts remain for the person, and nothing is stashed implicitly.
 */
export class WorktreeMerge {
    private readonly running = new Map<string, Job>();
    private readonly worktrees: Worktrees;
    private readonly agents: WorktreeAgents;
    private readonly waitNotice: number;

    /* `waitNotice` is the milliseconds a step runs before it says it is still waiting. */
    constructor(worktrees: Worktrees, agents: WorktreeAgents, options: { waitNotice?: number } = {}) {
        this.worktrees = worktrees;
        this.agents = agents;
        this.waitNotice = options.waitNotice ?? WAIT_NOTICE_MS;
    }

    /* Ends the git that runs now, and no step after it starts. */
    cancel(actionId: string): void {
        this.running.get(actionId)?.cancel();
    }

    async merge(payload: WorktreeMergePayload, sink: ProgressSink, limits: MergeLimits = {}): Promise<WorktreeMergeResult> {
        const job = new Job();
        this.running.set(payload.actionId, job);
        try {
            return await this.worktrees.exclusive(payload.repo, (main) => this.perform(main, payload, sink, job, limits));
        } catch (e) {
            sink('failed', errorText(e));
            throw e;
        } finally {
            this.running.delete(payload.actionId);
        }
    }

    /*
     * The hooks this merge would run, refused where the merge would refuse before it starts. A digest that differs
     * when the merge runs with `limits.hooks` refuses it there.
     */
    async hooks(payload: Pick<WorktreeMergePayload, 'repo' | 'path' | 'strategy' | 'into' | 'commitFirst'>, limits: MergeLimits = {}): Promise<PlannedHooks> {
        return await this.worktrees.exclusive(payload.repo, async (main) => {
            const plan = await this.plan(main, payload, limits);
            const hooks = await this.hooksOf(plan, payload, plan.state.work);

            return { ...hooks, branch: plan.branch, into: plan.into, target: plan.target.path };
        });
    }

    /*
     * The files a merge of the worktree's committed work would conflict in, without touching any checkout, refused
     * where the merge would refuse before it starts. A worktree set checks every member this way before merging one.
     */
    async predict(payload: Pick<WorktreeMergePayload, 'repo' | 'path' | 'into'>, limits: MergeLimits = {}): Promise<string[]> {
        return await this.worktrees.exclusive(payload.repo, async (main) => {
            const plan = await this.plan(main, payload, limits);
            const result = await runGit(
                ['merge-tree', '--write-tree', '--name-only', '--no-messages', `refs/heads/${plan.into}`, `refs/heads/${plan.branch}`],
                main
            );

            return result.code === 1
                ? result.stdout
                      .split('\n')
                      .slice(1)
                      .filter((line) => line !== '')
                : [];
        });
    }

    /*
     * Takes back a merge or squash that stopped on a conflict, the same way the conflict overlay
     * does, so a person can leave one halfway merge behind from either side of the app.
     */
    async abort(cwd: string): Promise<void> {
        await abortOperation(cwd);
    }

    private hooksOf(
        plan: MergePlan,
        payload: Pick<WorktreeMergePayload, 'strategy' | 'commitFirst'>,
        work: Pick<WorktreeState['work'], 'changed' | 'untracked'>
    ): Promise<MergeHooks> {
        const events = mergeHookEvents(payload.strategy, payload.commitFirst === true && work.changed + work.untracked > 0);

        return readMergeHooks([
            { cwd: plan.entry.path, events: events.worktree },
            { cwd: plan.target.path, events: events.target }
        ]);
    }

    /* What the merge of a worktree runs in and against, refused while it cannot start. */
    private async plan(main: string, payload: Pick<WorktreeMergePayload, 'path' | 'into'>, limits: MergeLimits): Promise<MergePlan> {
        const state = await this.worktrees.describe(main, payload.path);
        const { entry, record, label } = state;
        if (entry === null || state.missing) {
            throw new GitError('worktree-missing', `The folder of ${label} is gone, so there is nothing to merge from it. Remove it instead.`);
        }
        if (entry.branch === null) {
            throw new GitError('no-branch', `${entry.path} is on a detached HEAD; only a branch can be merged.`);
        }
        const branch = entry.branch;
        if (state.work.operation !== undefined) {
            throw new GitError('worktree-busy', `A ${state.work.operation} stopped halfway in ${branch}. Finish or abort it there first.`);
        }

        const into = payload.into ?? record?.from.branch ?? (await this.localBase(main));
        if (into === null) {
            throw new GitError('target-not-checked-out', `${branch} was not made from a branch, so name the branch to merge it into.`);
        }
        if (into === branch) {
            throw new GitError('target-not-checked-out', `${branch} cannot be merged into itself.`);
        }
        const target = await this.targetOf(main, entry.path, into, limits);
        return { state, entry, branch, into, target };
    }

    private async perform(main: string, payload: WorktreeMergePayload, sink: ProgressSink, job: Job, limits: MergeLimits): Promise<WorktreeMergeResult> {
        const output: string[] = [];
        let settings: string[] = [];
        const step = async (phase: GitActionPhase, args: string[], cwd: string): Promise<{ code: number; text: string }> => {
            if (job.canceled) {
                throw new GitError('git-failed', 'The merge was canceled.');
            }
            sink(phase, '');
            const notice = setTimeout(() => sink(phase, STILL_WAITING), this.waitNotice);
            const result = await streamGit([...settings, ...args], cwd, {
                onLine: (line) => sink(phase, line),
                onSpawn: (kill) => job.hold(kill),
                group: true
            }).finally(() => clearTimeout(notice));
            if (job.canceled) {
                const waiting = await operationOf(cwd);
                throw new GitError(
                    'git-failed',
                    waiting === null
                        ? 'The merge was canceled.'
                        : `The merge was canceled halfway, and a ${waiting} waits in ${cwd}. Finish or take it back there.`
                );
            }
            const text = `${result.stdout}${result.stderr}`.trim();
            output.push(text);
            return { code: result.code, text };
        };
        const must = async (phase: GitActionPhase, args: string[], cwd: string): Promise<string> => {
            const { code, text } = await step(phase, args, cwd);
            if (code !== 0) {
                throw new GitError('git-failed', text || `git ${args[0]} failed`);
            }
            return text;
        };

        const plan = await this.plan(main, payload, limits);
        const { state, entry, branch, into, target } = plan;
        const { record } = state;
        settings = settingsFor(into);

        const agents = this.agents.in(entry.path, record?.nodeId);
        const working = agents.filter((agent) => agent.working);
        const stopping = payload.stopAgent === true ? agents.filter((agent) => agent.live) : [];
        if (working.length > 0 && payload.stopAgent !== true) {
            throw new GitError(
                'agent-working',
                `${plural(working.length, 'agent is', 'agents are')} still working in ${branch}. Stop ${working.length === 1 ? 'it' : 'them'} first.`
            );
        }
        for (const agent of stopping) {
            sink('start', `Stopping ${agent.nodeId}`);
            await this.agents.stop(agent.nodeId);
        }

        // Counted again after the stop: an agent writes until its CLI is gone.
        const fresh = stopping.length > 0 ? (await this.worktrees.describe(main, entry.path)).work : state.work;
        // Read under the lock, so a hook changed while the merge waited for it runs nothing the person did not confirm.
        if (limits.hooks !== undefined && (await this.hooksOf(plan, payload, fresh)).digest !== limits.hooks) {
            throw new GitError('hooks-changed', `A hook of the repository changed since the person confirmed, so nothing was merged into ${into}.`);
        }
        if (fresh.changed + fresh.untracked > 0) {
            if (payload.commitFirst !== true) {
                throw new GitError(
                    'worktree-has-work',
                    `${branch} holds ${plural(fresh.changed, 'uncommitted file', 'uncommitted files')} and ${plural(fresh.untracked, 'new file', 'new files')}. Commit them first, or the merge would leave half of the work behind.`
                );
            }
            const subject = payload.subject?.trim() || `Work in ${branch}`;
            await commitSubmodules(entry.path, subject);
            // The other members of a worktree set inside this one would go in as submodule pointers.
            const nested = await this.worktrees.sets.nestedIn(entry.path);
            await must('stage', ['add', '--all', '--', '.', ...nested.map((path) => `:(exclude)${path}`)], entry.path);
            await must('commit', ['commit', '--message', subject, ...messageBody(payload.body)], entry.path);
        }

        // Stopping and committing the agents takes a while, and a person may switch the target's branch meanwhile.
        if ((await git(['symbolic-ref', '-q', 'HEAD'], target.path))?.trim() !== `refs/heads/${into}`) {
            throw new GitError('target-not-checked-out', `${target.path} is no longer on ${into}, so nothing was merged into it.`);
        }

        await carrySubmoduleCommits(main, entry.path, target.path, into, branch);
        const ahead = Number.parseInt((await git(['rev-list', '--count', `refs/heads/${into}..refs/heads/${branch}`], main))?.trim() ?? '0', 10) || 0;
        const base: WorktreeMergeResult = { actionId: payload.actionId, summary: '', output: '', cwd: target.path, into };
        let summary: string;
        let squashed = false;
        if (ahead === 0) {
            summary = `${into} already has everything in ${branch}.`;
        } else if (payload.strategy === 'rebase') {
            const rebased = await step('rebase', ['rebase', `refs/heads/${into}`], entry.path);
            if (rebased.code !== 0) {
                const conflicts = await conflictedFiles(entry.path);
                await runGit(['rebase', '--abort'], entry.path);
                throw new GitError(
                    'merge-conflict',
                    conflicts.length > 0
                        ? `Rebasing ${branch} onto ${into} conflicts in ${plural(conflicts.length, 'file', 'files')}: ${conflicts.join(', ')}. ${branch} is as it was; try a merge, or resolve it in the worktree.`
                        : rebased.text || `Rebasing ${branch} onto ${into} failed.`
                );
            }
            await must('merge', ['merge', '--ff-only', `refs/heads/${branch}`], target.path);
            countUsage('worktree.merges');
            summary = `Rebased ${branch} onto ${into} and fast-forwarded.`;
        } else {
            const squash = payload.strategy === 'squash';
            const head = (await git(['rev-parse', 'HEAD'], target.path))?.trim();
            const merged = await step(
                'merge',
                squash
                    ? ['merge', '--squash', `refs/heads/${branch}`]
                    : ['merge', '--no-ff', '--message', mergeMessageOf(branch, into), `refs/heads/${branch}`],
                target.path
            );
            if (merged.code !== 0) {
                // The exit code does not say whether git refused or ran into a conflict; what it left behind does.
                const conflicts = await conflictedFiles(target.path);
                const waiting = (await existingGitPaths(target.path, ['MERGE_HEAD', 'SQUASH_MSG'])).size > 0;
                const moved = (await git(['rev-parse', 'HEAD'], target.path))?.trim() !== head;
                if (conflicts.length === 0 && !waiting && !moved) {
                    // Refused before touching anything, such as over a changed file of the person's the merge would overwrite.
                    throw new GitError(
                        WOULD_OVERWRITE.test(merged.text) ? 'merge-would-overwrite' : 'git-failed',
                        merged.text || `Merging ${branch} into ${into} failed.`
                    );
                }
                if (limits.abortOnConflict === true) {
                    await this.abort(target.path).catch((e: unknown) => console.warn(`Taking back the merge in ${target.path} failed:`, errorText(e)));
                    throw new GitError(
                        'merge-conflict',
                        conflicts.length > 0
                            ? `Merging ${branch} into ${into} conflicts in ${plural(conflicts.length, 'file', 'files')}: ${conflicts.join(', ')}. The merge was taken back and ${target.path} is as it was.`
                            : `${merged.text || `Merging ${branch} into ${into} failed.`} The merge was taken back.`
                    );
                }
                // A conflict, or a hook that stopped the merge after it ran: either way it waits in the target for a person.
                const result: WorktreeMergeResult = {
                    ...base,
                    summary:
                        conflicts.length > 0
                            ? `${plural(conflicts.length, 'file conflicts', 'files conflict')} in ${target.path}.`
                            : `The merge waits in ${target.path}: ${merged.text.split('\n')[0] ?? 'git stopped it'}`,
                    output: output.join('\n').trim(),
                    conflicts
                };
                sink('failed', result.summary);
                this.worktrees.announce(main);
                return result;
            }
            if (squash) {
                // A branch whose content the target has already squashes into nothing, and a commit of nothing fails.
                const staged = await hasStaged(target.path);
                if (staged) {
                    const subject = payload.subject?.trim() || `Merge ${branch}`;
                    await must('commit', ['commit', '--message', subject, ...messageBody(payload.body)], target.path);
                    countUsage('worktree.merges');
                } else {
                    // Git prepares the message even for a squash of nothing.
                    await dropSquashMessage(target.path);
                }
                squashed = true;
                summary = staged ? `Squashed ${branch} into ${into}.` : `${into} already has everything in ${branch}.`;
            } else {
                countUsage('worktree.merges');
                summary = `Merged ${branch} into ${into}.`;
            }
        }

        let removal: Pick<WorktreeMergeResult, 'removed' | 'branchDeleted' | 'kept'> = {};
        if (payload.remove === true) {
            const still = this.agents.in(entry.path, record?.nodeId).filter((agent) => agent.live);
            if (still.length > 0) {
                removal = { removed: false, kept: `${plural(still.length, 'agent still runs', 'agents still run')} in it.` };
            } else {
                try {
                    const removed = await this.worktrees.removeHeld(main, entry.path, squashed || ahead === 0 ? { squashedInto: into } : {});
                    removal = { removed: true, branchDeleted: removed.branchDeleted };
                } catch (e) {
                    removal = { removed: false, kept: errorText(e) };
                }
            }
        }
        this.worktrees.announce(main);
        sink('done', summary);
        return { ...base, summary, output: output.join('\n').trim(), ...removal };
    }

    /* The checkout that has `into` out, refused while it waits on an operation or, for an agent, holds work of its own. */
    private async targetOf(main: string, source: string, into: string, limits: MergeLimits): Promise<{ path: string }> {
        const checkouts = await this.worktrees.checkouts(main);
        const target = checkouts.find((checkout) => checkout.branch === into && checkout.path !== source);
        if (target === undefined) {
            const project = checkouts[0];
            throw new GitError(
                'target-not-checked-out',
                `${into} is not checked out anywhere; ${project?.path ?? main} is on ${project?.branch ?? 'a detached HEAD'}.`
            );
        }
        const busy = (await this.worktrees.operationIn(target.path)) ?? ((await squashWaits(target.path)) ? 'squash' : null);
        if (busy !== null) {
            throw new GitError('target-busy', `A ${busy} waits halfway in ${target.path}. Finish or abort it there first.`);
        }
        /* Untracked files do not count: git refuses a merge that would overwrite one. Neither does
           `.ruimte`, tracked or not: a person moving a node dirties it all day. Nor do submodules: a merge moves
           only their pointers, and a submodule stays where it was after one, for a person to move. */
        if (
            limits.cleanTarget === true &&
            (
                await readGit(['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=all', '--', '.', `:(exclude)${PROJECT_DIR}`], target.path)
            )?.trim() !== ''
        ) {
            throw new GitError('target-dirty', `${target.path} has uncommitted changes of its own; a person merges into a checkout like that, not an agent.`);
        }
        return target;
    }

    /* The repository's base as a local branch, since only a local branch can be checked out to merge into. */
    private async localBase(main: string): Promise<string | null> {
        const base = await resolveBase(main);
        if (base === null) {
            return null;
        }
        const local = base.startsWith('origin/') ? base.slice('origin/'.length) : base;
        return (await verifyRev(`refs/heads/${local}`, main)) === null ? null : local;
    }
}

function messageBody(body: string | undefined): string[] {
    return body === undefined || body.trim() === '' ? [] : ['--message', body.trim()];
}
