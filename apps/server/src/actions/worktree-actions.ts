import { ToolRefusal } from '@adecore/agents/context';
import { isWithin } from '@adecore/utils/path';
import { worktreeDiffOutput, type ActionHandlers, type ActionOutput } from '@ruimte/actions';
import { designNodeChats, isCanvasView, isChatNode, type MergeHook, type ProjectContent, type Worktree } from '@ruimte/contracts';
import { field, orNote, type AgentHost } from '../agent-calls/host.ts';
import { errorText } from '../error-text.ts';
import { GitError } from '../git/run.ts';
import type { RepoWorktree, WorktreeHost } from '../git/worktree-host.ts';
import { hostService, requireChatCaller, type ServerActionContext } from './context.ts';

function worktreeHostOf(context: ServerActionContext): WorktreeHost {
    return hostService(context, 'worktrees', 'not-a-repository', 'This machine has no git to read worktrees with');
}

/* The worktrees of every repository of the caller's project, refusing a project that holds none. */
async function worktreesOf(context: ServerActionContext): Promise<{ content: ProjectContent; worktrees: RepoWorktree[] }> {
    const { host, place } = context;
    const [content, worktrees] = await Promise.all([
        host.projects.read(place.projectId),
        worktreeHostOf(context)
            .list(place.folder)
            .catch((e: unknown) => {
                if (e instanceof GitError && e.code === 'not-a-repo') {
                    throw new ToolRefusal('not-a-repository', `${place.folder} is not in a git repository`);
                }
                throw e;
            })
    ]);
    return { content, worktrees };
}

/*
 * The nodes of the project working in a worktree: the one it was made for, and every terminal or chat
 * whose folder is inside it. A design node counts when any of its chats works there, a later one too.
 */
function nodesIn(content: ProjectContent, worktree: Worktree): string[] {
    const ids = new Set<string>(worktree.nodeId === undefined ? [] : [worktree.nodeId]);
    if (worktree.missing) {
        return [...ids];
    }
    for (const view of content.views) {
        if (!isCanvasView(view)) {
            continue;
        }
        for (const node of view.nodes) {
            if (node.kind !== 'terminal' && !isChatNode(node)) {
                continue;
            }
            const folders = [node.cwd, ...designNodeChats(node).map((chat) => chat.node.cwd)];
            if (folders.some((cwd) => cwd !== undefined && isWithin(worktree.path, cwd))) {
                ids.add(node.id);
            }
        }
    }
    return [...ids];
}

/* Whether the worktrees come from more than one repository, which is when a row names its repository. */
function severalRepos(worktrees: readonly RepoWorktree[]): boolean {
    return new Set(worktrees.map((worktree) => worktree.main)).size > 1;
}

function branchLines(worktrees: readonly RepoWorktree[]): string[] {
    const several = severalRepos(worktrees);

    return orNote(
        worktrees.map((worktree) => `worktree\t${field(worktree.branch)}${several ? `\t${field(worktree.repo)}` : ''}`),
        'This project has no worktrees'
    );
}

/*
 * The worktree of a branch, looked up in every repository unless `repo` names one. Without `repo` a branch that is a
 * worktree in several repositories answers all of them when they are the members of one worktree set.
 */
async function named(
    context: ServerActionContext,
    worktrees: readonly RepoWorktree[],
    branch: string,
    repo: string | null | undefined
): Promise<RepoWorktree[]> {
    const found = worktrees.filter((candidate) => candidate.branch === branch && (repo == null || candidate.repo === repo));

    if (found.length === 0) {
        throw new ToolRefusal(
            'unknown-worktree',
            `${branch} is not the branch of a worktree of ${repo == null ? 'this project' : `the repository ${repo}`}`,
            branchLines(worktrees)
        );
    }

    if (found.length === 1) {
        return found;
    }

    const set = await worktreeHostOf(context).setOf(found[0]!.path);
    const members = new Set(set?.members.map((member) => member.path) ?? []);

    if (found.every((worktree) => members.has(worktree.path))) {
        return found;
    }

    throw new ToolRefusal(
        'ambiguous-worktree',
        `${branch} is a worktree in ${found.length} repositories; name one with repo`,
        found.map((worktree) => `repo\t${field(worktree.repo)}`)
    );
}

function hookLines(hooks: readonly MergeHook[]): string[] {
    return hooks.map((hook) => ['hook', field(hook.name), hook.events.join(','), field(hook.command ?? '-')].join('\t'));
}

/*
 * An agent's merge of a worktree set. Every member is checked first: that its merge could start (a clean target that
 * has the branch out), that it runs no hook below Full access, and that its committed work merges without a conflict.
 * Any refusal merges nothing. Then the members merge one by one, and a merge that still fails stops the rest.
 */
async function mergeSet(
    context: ServerActionContext,
    caller: string,
    members: readonly RepoWorktree[],
    merge: { branch: string; strategy: 'merge' | 'squash' | 'rebase'; subject: string }
): Promise<ActionOutput<'worktree.merge'>> {
    const merges = worktreeHostOf(context);
    const fullAccess = context.host.starts.modeOf(caller) === 'full-access';
    const payloads = members.map((member) => ({ repo: member.main, path: member.path, strategy: merge.strategy, subject: merge.subject }));
    let into: string | null = null;

    for (const [index, member] of members.entries()) {
        const payload = payloads[index]!;
        const planned = await merges.hooks(payload).catch((e: unknown) => {
            throw new ToolRefusal(e instanceof GitError ? e.code : 'failed', `${member.repo}: ${errorText(e)}; nothing of the set was merged`);
        });
        into ??= planned.into;

        if (!fullAccess && planned.hooks.length > 0) {
            throw new ToolRefusal(
                'merge-runs-hooks',
                `Merging ${merge.branch} runs hooks of ${member.repo}, which a person confirms on a card; merge each repository with repo instead`,
                members.map((other) => `repo\t${field(other.repo)}`)
            );
        }

        const conflicts = await merges.predict(payload);

        if (conflicts.length > 0) {
            throw new ToolRefusal(
                'merge-conflict',
                `Merging ${merge.branch} would conflict in ${member.repo}; nothing of the set was merged`,
                conflicts.map((path) => `conflict\t${field(member.repo)}\t${field(path)}`)
            );
        }
    }

    const merged: string[] = [];

    for (const [index, member] of members.entries()) {
        try {
            await merges.merge(payloads[index]!);
            merged.push(member.repo);
        } catch (e) {
            throw new ToolRefusal(
                e instanceof GitError ? e.code : 'failed',
                `${member.repo}: ${errorText(e)}; merged before it: ${merged.length === 0 ? 'nothing' : merged.join(', ')}`,
                members.slice(index + 1).map((rest) => `not merged\t${field(rest.repo)}`)
            );
        }
    }

    return { branch: merge.branch, into, strategy: merge.strategy, summary: `Merged ${merge.branch} in ${merged.join(', ')}.` };
}

// Only the caller's own child: a grandchild's worktree is its own parent's to merge, as a grandchild is its parent's to read.
function openedBy(host: AgentHost, caller: string, nodeId: string): boolean {
    return host.lineage.madeBy(nodeId) === caller;
}

export const worktreeActions: ActionHandlers<ServerActionContext> = {
    'worktree.list': async (_input, { context }) => {
        const { content, worktrees } = await worktreesOf(context);
        const several = severalRepos(worktrees);
        return {
            output: {
                worktrees: worktrees.map((worktree) => ({
                    ...(several ? { repo: worktree.repo } : {}),
                    branch: worktree.branch,
                    path: worktree.missing ? null : worktree.path,
                    nodes: nodesIn(content, worktree),
                    from: worktree.from?.branch ?? null,
                    changed: worktree.work?.changed ?? 0,
                    untracked: worktree.work?.untracked ?? 0,
                    ahead: worktree.work?.ahead ?? 0
                }))
            }
        };
    },
    'worktree.diff': async ({ branch, repo }, { context }) => {
        const { worktrees } = await worktreesOf(context);
        const found = await named(context, worktrees, branch, repo);
        const missing = found.find((worktree) => worktree.missing);
        if (missing !== undefined) {
            throw new ToolRefusal('worktree-missing', `The folder of ${branch} in ${missing.repo} is gone, so there is nothing to diff`);
        }
        const several = found.length > 1;
        const files = [];
        for (const worktree of found) {
            const diff = await worktreeHostOf(context).diff(worktree.path, worktree.from?.branch ?? worktree.from?.commit);
            // A set is read whole, each file under its repository.
            files.push(...(diff.files ?? []).map((changed) => (several ? { ...changed, path: `${worktree.repo}/${changed.path}` } : changed)));
        }
        return { output: worktreeDiffOutput(branch, found[0]!, { files }) };
    },
    /*
     * An agent's merge only merges, under the limits the host holds it to: only the worktree of an agent
     * it opened, into a checkout without tracked changes, a conflict taken back and refused, the child
     * left running and the worktree and its branch left for a person to remove. Below Full access a merge that
     * would run hooks of the repository only raises a card in the caller's chat, and a person's confirm runs it.
     */
    'worktree.merge': async ({ branch, repo, strategy, message }, { actor, context }) => {
        // A person and Voice merge through the client, which asks them first; the daemon's rules are an agent's.
        if (actor.kind !== 'agent') {
            throw new ToolRefusal('forbidden-action', `The daemon merges a worktree only for an agent, not for the ${actor.kind} actor`);
        }
        const { host } = context;
        const { content, worktrees } = await worktreesOf(context);
        const found = await named(context, worktrees, branch, repo);
        const worktree = found[0]!;
        const owner = worktree.nodeId;
        if (owner === undefined || !openedBy(host, actor.id, owner)) {
            throw new ToolRefusal(
                'not-yours',
                `${branch} was made for ${owner ?? 'no agent'}, and worktree merge only merges the worktree of an agent you opened`,
                [`made for\t${owner ?? '-'}`, `you\t${actor.id}`, 'person\tA person merges any worktree from the git panel']
            );
        }
        const title = content.views.flatMap((view) => (isCanvasView(view) ? view.nodes : [])).find((node) => node.id === owner)?.title ?? branch;
        const merges = worktreeHostOf(context);
        const subject = message ?? `${title}: work of the agent`;

        if (found.length > 1) {
            return { output: await mergeSet(context, actor.id, found, { branch, strategy, subject }) };
        }

        const merge = { repo: worktree.main, path: worktree.path, strategy, subject };

        // A merge runs the repository's hooks, code an agent below Full access may not start on its own.
        if (host.starts.modeOf(actor.id) !== 'full-access') {
            const hooks = await merges.hooks(merge);

            if (hooks.hooks.length > 0) {
                await requireChatCaller(
                    context,
                    actor.id,
                    (you) =>
                        new ToolRefusal(
                            'merge-runs-hooks',
                            `Merging ${branch} runs hooks of the repository, which a person confirms on a card in a chat, and you are ${you}`,
                            [...hookLines(hooks.hooks), 'person\tA person merges any worktree from the git panel']
                        )
                );

                const answer = merges.propose(actor.id, merge, hooks);

                return {
                    output: {
                        branch,
                        into: hooks.into,
                        strategy,
                        summary: `Waiting for the person to let the merge run ${hooks.hooks.length === 1 ? 'a hook' : `${hooks.hooks.length} hooks`} of the repository.`,
                        waiting: {
                            proposalId: answer.proposalId,
                            hooks: hooks.hooks.map(({ name, events, command }) => ({ name, events, ...(command === undefined ? {} : { command }) }))
                        }
                    }
                };
            }
        }

        const result = await merges.merge(merge);
        return { output: { branch, into: result.into ?? null, strategy, summary: result.summary } };
    }
};
