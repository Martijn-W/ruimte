import { ToolRefusal } from '@adecore/agents/context';
import { isWithin } from '@adecore/utils/path';
import { worktreeDiffOutput, type ActionHandlers } from '@ruimte/actions';
import { designNodeChats, isCanvasView, isChatNode, type MergeHook, type ProjectContent, type Worktree } from '@ruimte/contracts';
import { field, orNote, type AgentHost } from '../agent-calls/host.ts';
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

/* The worktree of a branch, looked up in every repository unless `repo` names one. */
function named(worktrees: readonly RepoWorktree[], branch: string, repo: string | null | undefined): RepoWorktree {
    const found = worktrees.filter((candidate) => candidate.branch === branch && (repo == null || candidate.repo === repo));

    if (found.length === 0) {
        throw new ToolRefusal(
            'unknown-worktree',
            `${branch} is not the branch of a worktree of ${repo == null ? 'this project' : `the repository ${repo}`}`,
            branchLines(worktrees)
        );
    }

    if (found.length > 1) {
        throw new ToolRefusal(
            'ambiguous-worktree',
            `${branch} is a worktree in ${found.length} repositories; name one with repo`,
            found.map((worktree) => `repo\t${field(worktree.repo)}`)
        );
    }

    return found[0]!;
}

function hookLines(hooks: readonly MergeHook[]): string[] {
    return hooks.map((hook) => ['hook', field(hook.name), hook.events.join(','), field(hook.command ?? '-')].join('\t'));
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
        const worktree = named(worktrees, branch, repo);
        if (worktree.missing) {
            throw new ToolRefusal('worktree-missing', `The folder of ${branch} is gone, so there is nothing to diff`);
        }
        const diff = await worktreeHostOf(context).diff(worktree.path, worktree.from?.branch ?? worktree.from?.commit);
        return { output: worktreeDiffOutput(branch, worktree, diff) };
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
        const worktree = named(worktrees, branch, repo);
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
        const merge = { repo: worktree.main, path: worktree.path, strategy, subject: message ?? `${title}: work of the agent` };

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
