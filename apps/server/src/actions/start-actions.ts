import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ToolRefusal } from '@adecore/agents/context';
import { narrowerMode } from '@adecore/agents/providers';
import { KeyedSerializer } from '@adecore/utils/async';
import type { ActionActor, ActionHandlers, ActionName, ActionOutput } from '@ruimte/actions';
import {
    isCanvasView,
    isDesignView,
    joinGroupUnder,
    withMemberIds,
    withView,
    type AgentKind,
    type DesignChat,
    type ModelSelection,
    type ProjectChatView,
    type ProjectContent,
    type ProjectEdge,
    type ProjectNode,
    type RuntimeMode
} from '@ruimte/contracts';
import { namedAccount, requireInstalled, requireOfferedKind, startPrompt, terminalMode } from '../agent-calls/agents.ts';
import { depthForOpening } from '../agent-calls/depth.ts';
import { freeAgentDesignFolder, refuseDesignStart } from '../agent-calls/design-agent.ts';
import { designChatName, designNamed, reachesDesign, refuseDesignChatStart, withDesignChat, withoutDesignChat } from '../agent-calls/design-chats.ts';
import { field, referencedBy, type AgentStartHost, type ProjectHost, type AgentCall } from '../agent-calls/host.ts';
import { modeForOpening } from '../agent-calls/mode.ts';
import { EFFORT_REFUSALS, selectionForOpening } from '../agent-calls/model.ts';
import type { FirstPrompt } from '../agent-calls/pending-prompts.ts';
import { checkCwd } from '../agent-calls/project-paths.ts';
import { reachedPlace } from '../agent-calls/reach.ts';
import { refuseRemoteStart, resolveMachine, sourceCheckout } from '../agent-calls/remote-agent.ts';
import { startInputHash } from '../agent-calls/start-claims.ts';
import { MAX_TASK_PROMPT_LENGTH, requireChatParent, taskFirstPrompt } from '../agent-calls/tasks.ts';
import { branchSlug, callerCheckout, makeWorktrees, worktreeSource, type StartWorktree } from '../agent-calls/worktree.ts';
import { agentNode, groupLines, grownGroup, readsOf } from '../canvas/agent-nodes.ts';
import { OPENING_OFF_CANVAS, canvasFor, canvasLines } from '../canvas/canvases.ts';
import { MAX_CANVAS_NODES, NEW_NODE, canvasFull, newNode, nodeLines, nodesNamed } from '../canvas/nodes.ts';
import { groupMembers, placeBeside, placeFree, placeInGroup, placeTeam } from '../canvas/placement.ts';
import { designTaskNote } from '../context/context-note.ts';
import { errorText } from '../error-text.ts';
import type { WorktreeWant } from '../git/worktree-host.ts';
import { newId } from '../projects/ids.ts';
import type { IndexedPlace } from '../projects/project-index.ts';
import { untrustedStartProblem } from '../projects/untrusted.ts';
import { opensAsChat } from '../providers/table.ts';
import { refuseMissingNodes } from '../views/own-view.ts';
import { MAX_PROJECT_VIEWS } from '../views/views.ts';
import { agentCallOf, type ServerActionContext } from './context.ts';
import { operationIdOf } from './operation-actions.ts';

type TeamRole = { provider: AgentKind; terminal: boolean };

function kindOf(starts: Pick<AgentStartHost, 'provider'>, role: TeamRole): 'chat' | 'terminal' {
    return !role.terminal && opensAsChat(starts.provider(role.provider)) ? 'chat' : 'terminal';
}

/*
 * An agent that came from another machine, or that stands in a folder made from its work, opens nothing
 * that would load the configuration of those files: the same refusals `peer.taskStart` gives.
 */
function refuseUntrustedStart(
    host: ServerActionContext['host'],
    callerId: string,
    cwd: string | undefined,
    agents: Array<{ provider: AgentKind; chat: boolean }>,
    folder?: string
): void {
    const { untrusted } = host;
    // A bounded opener is no node and gives no cwd, so the folder it works in is what is judged for it.
    const inUntrusted = (cwd !== undefined && untrusted?.inFolder(cwd) === true) || (folder !== undefined && untrusted?.inFolder(folder) === true);
    if (untrusted === undefined || !(untrusted.node(callerId) || inUntrusted)) {
        return;
    }
    for (const agent of agents) {
        const problem = untrustedStartProblem(host.starts.provider(agent.provider), !agent.chat);
        if (problem !== null) {
            throw new ToolRefusal('untrusted-folder', problem);
        }
    }
}

/*
 * One start at a time per caller. Its count is checked again under the lock of the project it writes
 * in, and since `project` lets two starts write in two projects, that lock alone would let both pass.
 */
const callerStarts = new KeyedSerializer();

/*
 * What a start in another project `project` reached may not do: stand nowhere a person there sees it,
 * or go on to another machine. The caller is judged in its own project, before the other one's lock.
 */
async function refuseCrossingStart(
    context: ServerActionContext,
    caller: string,
    input: { viewId?: string | null; machine?: string | null; task: boolean }
): Promise<void> {
    const { host, place, origin } = context;
    if (origin === undefined) {
        return;
    }
    if (input.machine != null) {
        throw new ToolRefusal('cross-project-refused', 'machine works only from your own project; leave out project or machine');
    }
    if (input.viewId == null) {
        throw new ToolRefusal(
            'view-required',
            `An agent in ${place.projectId} opens on one of its canvases, where a person there sees it; name one with view`,
            canvasLines(await host.projects.read(place.projectId))
        );
    }
    if (input.task) {
        requireChatParent(await host.projects.read(origin.projectId), caller, host.hiddenAgents?.get(caller)?.node.kind);
    }
}

/* Checked again under the lock of the project the start writes in, since that project may have closed while the start got ready. */
async function requireStillReached(context: ServerActionContext, caller: string): Promise<void> {
    if (context.origin !== undefined) {
        await reachedPlace(context.host, caller, context.place.projectId);
    }
}

type StartHandler = NonNullable<ActionHandlers<ServerActionContext>['agent.start']>;
type TeamHandler = NonNullable<ActionHandlers<ServerActionContext>['team.start']>;
type StartInput = Parameters<StartHandler>[0];

/*
 * The widest mode a chat each bounded opener starts may run in. Voice stays at supervised until a person decides it may
 * give more. An extension is trusted code a person chose to run, so its chat starts in the mode it or the person asks
 * and the person changes it from there, by Bas's choice.
 */
const BOUNDED_CEILINGS: Record<BoundedOpener, RuntimeMode> = {
    voice: 'supervised',
    extension: 'full-access'
};

type BoundedOpener = 'voice' | 'extension';

const BOUNDED_NAMES: Record<BoundedOpener, { sentence: string; inline: string }> = {
    voice: { sentence: 'Voice', inline: 'Voice' },
    extension: { sentence: 'An extension', inline: 'an extension' }
};

/*
 * Voice and an extension are no node, so each starts only an AI Chat under the person's own CLI, no wider than its
 * ceiling, with a view of its own in the sidebar when it has no canvas to stand on. The catalog keeps every other
 * field an agent's.
 */
function boundedOpener(actor: ActionActor): BoundedOpener | null {
    return actor.kind === 'voice' || actor.kind === 'extension' ? actor.kind : null;
}

/*
 * The refusals left of what a bounded opener may start: an AI Chat, never a terminal, and no wider than its ceiling.
 * Worded for a voice or an extension, not for a command line.
 */
function refuseBoundedStart(starts: Pick<AgentStartHost, 'provider'>, opener: BoundedOpener, input: StartInput): void {
    const { sentence, inline } = BOUNDED_NAMES[opener];
    if (input.terminal) {
        throw new ToolRefusal('voice-chat-only', `${sentence} starts an AI Chat, never a terminal`);
    }
    const provider = starts.provider(input.provider);

    if (!opensAsChat(provider)) {
        throw new ToolRefusal('voice-chat-only', `${provider.name} has no AI Chat, and ${inline} starts only AI Chats`);
    }
    const ceiling = BOUNDED_CEILINGS[opener];

    if (input.mode != null && narrowerMode(input.mode, ceiling) !== input.mode) {
        throw new ToolRefusal('mode-above-voice', `A chat ${inline} starts runs ${ceiling} at most, never ${input.mode}`);
    }
}

/* A chat of its own in the sidebar, for an agent that has no canvas to stand on; the fields a node of it would carry ride on the view. */
function looseChatView(node: ProjectNode, createdBy: string): ProjectChatView {
    return {
        kind: 'chat',
        id: node.id,
        name: node.title,
        ...(node.titleSource === undefined ? {} : { titleSource: node.titleSource }),
        node: {
            ...(node.provider === undefined ? {} : { provider: node.provider }),
            providerFixed: true,
            ...(node.cwd === undefined ? {} : { cwd: node.cwd }),
            ...(node.account === undefined ? {} : { account: node.account })
        },
        createdBy
    };
}

/*
 * The project without an agent a start wrote: its node, the lines to it and its place in a group, or the chat view it
 * opened. Its lineage and held prompt go with the node, as for any node deleted before it ran (`outbox/wiring.ts`).
 */
function withoutStarted(content: ProjectContent, id: string): ProjectContent {
    const views = content.views
        .filter((view) => view.id !== id)
        .map((view) => {
            if (!isCanvasView(view)) {
                return view;
            }
            const nodes = view.nodes
                .filter((node) => node.id !== id)
                .map((node) =>
                    node.memberIds?.includes(id)
                        ? withMemberIds(
                              node,
                              node.memberIds.filter((member) => member !== id)
                          )
                        : node
                );
            return { ...view, nodes, edges: view.edges.filter((edge) => edge.from !== id && edge.to !== id) };
        });
    return { ...content, views };
}

/* A key set to undefined is not stored, so both sides drop it before they are compared. */
function asStored(value: unknown): unknown {
    return JSON.parse(JSON.stringify(value));
}

/* Whether the project still holds `written` with every field the start set, so a person's change since is never what goes. */
function stillWritten(content: ProjectContent, written: ProjectNode | ProjectChatView): boolean {
    const found = content.views.flatMap((view): readonly object[] =>
        view.id === written.id ? [view] : isCanvasView(view) ? view.nodes.filter((node) => node.id === written.id) : []
    );
    // The whole node as it is stored, so a field a person added since counts as a change too.
    return found.length === 1 && isDeepStrictEqual(asStored(found[0]), asStored(written));
}

/*
 * Takes away what a refused start wrote, under the project's lock and only while it is still exactly that. False when it
 * stays, in which case its lineage and held prompt go once the node does (`outbox/wiring.ts`).
 */
async function withdrawStarted(projects: ProjectHost, projectId: string, written: ProjectNode | ProjectChatView): Promise<boolean> {
    return projects
        .mutate(projectId, (content) =>
            stillWritten(content, written) ? { content: withoutStarted(content, written.id), result: true } : { content: null, result: false }
        )
        .catch((failure: unknown) => {
            console.warn(`The agent node ${written.id} stays without its agent: ${errorText(failure)}`);
            return false;
        });
}

/*
 * The worktrees a start asks for. One on another machine is made there from this checkout when its
 * task starts; one here is made now, before the lock, so a slow repository holds up no save.
 */
async function startWorktrees(
    caller: AgentCall,
    place: IndexedPlace,
    remote: boolean,
    dryRun: boolean,
    cwd: string | undefined,
    wants: () => WorktreeWant[]
): Promise<{ source: string | undefined; repo: string; made: StartWorktree[]; undo(): Promise<void> }> {
    const source = remote ? await sourceCheckout(caller.host, place, caller.caller) : undefined;
    const from = await worktreeSource(caller, place.folder, cwd);
    if (remote || dryRun) {
        return { source, repo: from.repo, made: [], undo: async () => undefined };
    }

    const parent = await callerCheckout(caller, place, from);
    const made = await makeWorktrees(
        caller,
        from,
        place.projectId,
        wants().map((want) => (want.base === undefined && parent !== undefined ? { ...want, from: parent } : want))
    );

    return { source, repo: from.repo, made: made.worktrees, undo: made.undo };
}

/* A worktree of a named repository is made here only: one on another machine is made there from the caller's checkout. */
function refuseRemoteWorktreeCwd(worktree: boolean, cwd: string | null | undefined, machine: string | null | undefined): void {
    if (worktree && cwd != null && machine != null) {
        throw new ToolRefusal('worktree-and-cwd', 'worktree with machine is made there from your checkout; give one of cwd and machine', [
            'note\ta worktree of the repository cwd names is made on this machine only'
        ]);
    }
}

function requireTaskPrompt(task: string | null, prompt: string | null): void {
    if (task !== null && prompt === null) {
        throw new ToolRefusal('task-needs-prompt', 'task gives a task and the prompt is what it asks; add prompt or promptFile');
    }
    if (task !== null && prompt !== null && prompt.length > MAX_TASK_PROMPT_LENGTH) {
        throw new ToolRefusal(
            'prompt-too-long',
            `The prompt is ${prompt.length} characters and a task takes at most ${MAX_TASK_PROMPT_LENGTH}, since the child is also told how to report back; put the rest in a file and tell the agent to read it`
        );
    }
}

/*
 * Takes away a further chat of a design a refused start wrote, under the project's lock and only while it is still
 * exactly that. False when it stays, in which case its lineage and held prompt go once the chat does.
 */
async function withdrawDesignChat(projects: ProjectHost, projectId: string, written: DesignChat): Promise<boolean> {
    return projects
        .mutate(projectId, (content) => {
            const still = laterChats(content).some((raw) => raw.id === written.id && isDeepStrictEqual(asStored(raw), asStored(written)));

            return still ? { content: { ...content, views: withoutDesignChat(content.views, written.id) }, result: true } : { content: null, result: false };
        })
        .catch((failure: unknown) => {
            console.warn(`The design chat ${written.id} stays without its agent: ${errorText(failure)}`);
            return false;
        });
}

/* Every further chat of every design, as stored. */
function laterChats(content: ProjectContent): readonly Record<string, unknown>[] {
    return content.views.flatMap((view) => {
        if (isCanvasView(view)) {
            return view.nodes.flatMap((node) => node.chats ?? []);
        }

        return isDesignView(view) ? (view.chats ?? []) : [];
    });
}

/*
 * A further chat of the design `designId`, started from a chat as a person's New chat there would: on the design's
 * folder, with no node, no line and no place of its own. Only a chat the design reaches it from starts one.
 */
async function startDesignChat(input: StartInput, call: Parameters<StartHandler>[1], designId: string): Promise<Awaited<ReturnType<StartHandler>>> {
    const { context, dryRun = false } = call;
    const { host, place } = context;
    const caller = agentCallOf(call);
    const kind = input.provider;
    const provider = host.starts.provider(kind);
    const readIds = readsOf(input.reads ?? null);
    refuseDesignChatStart({
        bounded: boundedOpener(call.actor) !== null,
        terminal: input.terminal,
        chat: opensAsChat(provider),
        elsewhere: context.origin !== undefined,
        placing: {
            beside: input.beside != null,
            group: input.group != null,
            reads: readIds.length > 0,
            cwd: input.cwd != null,
            worktree: input.worktree === true,
            branch: input.branch != null,
            base: input.base != null,
            machine: input.machine != null,
            design: input.design === true
        }
    });
    requireOfferedKind(host.starts, kind);
    const depth = depthForOpening(caller, 'agent_start', 1);
    const ceiling = modeForOpening(caller, input.mode ?? undefined);
    const selection = selectionForOpening(provider, true, input.model ?? undefined, input.effort ?? undefined, host.starts.preferredSelection(kind));
    requireInstalled(host.starts, await host.starts.installedAgents(), kind);
    const prompt = await startPrompt(input.prompt ?? null, input.promptFile ?? null, host, place.folder);
    requireTaskPrompt(input.task ?? null, prompt);
    refuseUntrustedStart(host, caller.caller, undefined, [{ provider: kind, chat: true }]);
    const runtimeMode = input.mode ?? undefined;
    const account = await namedAccount(caller, kind, place.projectId, input.account, null);
    context.stillAllowed?.();
    let withdrawn: DesignChat | null = null;

    return host.projects
        .mutate<Awaited<ReturnType<StartHandler>>>(place.projectId, async (content) => {
            depthForOpening(caller, 'agent_start', 1);
            context.stillAllowed?.();
            if (input.task != null) {
                requireChatParent(content, caller.caller, host.hiddenAgents?.get(caller.caller)?.node.kind);
            }
            const design = designNamed(content, designId);
            if (design === null) {
                throw new ToolRefusal('unknown-view', `${designId} left the project; view_list names the designs there are`);
            }
            if (!reachesDesign(content, design, caller.caller, (id) => referencedBy(host, caller.caller, id))) {
                throw new ToolRefusal(
                    'design-not-reached',
                    `You reach ${design.id} neither over a line nor through a # a person gave you, so you start no chat in it; ask the person to point you there with #`
                );
            }
            const viewId = design.canvasId ?? design.id;

            if (dryRun) {
                return {
                    content: null,
                    result: { output: { nodeId: NEW_NODE, kind: 'chat', viewId, provider: kind, edge: null, reads: [], taskId: null } }
                };
            }

            const id = newId(
                'chat',
                content,
                host.hiddenAgents?.inProject(place.projectId).map((agent) => agent.node.id)
            );
            const chat: DesignChat = {
                id,
                ...designChatName(design, provider.name, input.title ?? input.task ?? null, prompt),
                node: { provider: kind, providerFixed: true, ...(account === undefined ? {} : { account }) }
            };
            const output: ActionOutput<'agent.start'> = { nodeId: id, kind: 'chat', viewId, provider: kind, edge: null, reads: [], taskId: null };
            const stillAllowed = (): void => {
                try {
                    context.stillAllowed?.();
                } catch (e) {
                    withdrawn = chat;
                    throw e;
                }
            };
            const start = async (): Promise<void> => {
                stillAllowed();
                await host.lineage.put({ projectId: place.projectId, nodeId: id, openedBy: caller.caller, depth, agent: true, ceiling });
                stillAllowed();
                if (input.task != null && prompt !== null) {
                    const task = await host.tasks.open({ projectId: place.projectId, parentId: caller.caller, childId: id, title: input.task, prompt });
                    output.taskId = task.id;
                    stillAllowed();
                }
                if (prompt !== null) {
                    const first: FirstPrompt = input.task == null ? { prompt } : taskFirstPrompt(prompt, true);
                    await host.starts.holdPrompt(place.projectId, id, first.prompt, first.brief);
                    stillAllowed();
                }
                await host.starts.startAgent({
                    projectId: place.projectId,
                    nodeId: id,
                    openedBy: caller.caller,
                    node: 'chat',
                    provider: kind,
                    ...(selection ? { selection } : {}),
                    cwd: place.folder,
                    ...(runtimeMode === undefined ? {} : { runtimeMode }),
                    ceiling,
                    ...(account === undefined ? {} : { account })
                });
            };

            return {
                landed: start,
                content: { ...content, views: withDesignChat(content.views, design.id, chat) },
                result: { output, operation: { id: operationIdOf('agent.start', [id]), status: 'running' } }
            };
        })
        .catch(async (e: unknown) => {
            const written: DesignChat | null = withdrawn;
            if (written !== null && !(await withdrawDesignChat(host.projects, place.projectId, written))) {
                throw new ToolRefusal(
                    'failed',
                    `The start was refused after its chat ${written.id} was written, and ${written.id} stays in the design without its agent`
                );
            }
            throw e;
        });
}

const startAgent: StartHandler = (input, call) => callerStarts.run(call.actor.id, async () => await startAgentNow(input, call));

/* The start itself; a retried one never gets here, since its claim answers first. */
const startAgentNow: StartHandler = async (input, call) => {
    const { context, dryRun = false } = call;
    const { host, place } = context;
    // A design a view names takes a further chat of it, which stands on no canvas and keeps rules of its own.
    if (input.viewId != null && designNamed(await host.projects.read(place.projectId), input.viewId) !== null) {
        return await startDesignChat(input, call, input.viewId);
    }
    const caller = agentCallOf(call);
    const kind = input.provider;
    const boundedBy = boundedOpener(call.actor);
    const bounded = boundedBy !== null;
    // Voice and an extension hear their own words for a CLI without a chat first, as they did when the kind was checked by the tool's input.
    if (boundedBy !== null) {
        refuseBoundedStart(host.starts, boundedBy, input);
    }
    requireOfferedKind(host.starts, kind);
    await refuseCrossingStart(context, caller.caller, { viewId: input.viewId, machine: input.machine, task: input.task != null });
    const readIds = readsOf(input.reads ?? null);
    const offCanvas = input.viewId == null && place.canvasId === null;
    const design = input.design === true;
    const provider = host.starts.provider(kind);
    const chat = !input.terminal && opensAsChat(provider);
    // Judged before anything else reads `hidden`, so a design start hears what design accepts first.
    if (design) {
        refuseDesignStart({
            terminal: input.terminal,
            view: input.viewId != null,
            beside: input.beside != null,
            group: input.group != null,
            reads: readIds.length > 0,
            machine: input.machine != null,
            task: input.task != null,
            bounded,
            chat
        });
    }
    // A chat view keeps an agent it opens off every canvas; a bounded opener has no chat of its own, so its chat gets a view instead.
    const loose = bounded && offCanvas;
    /*
     * An agent a canvas node opens stands on that canvas, except a design agent: by Bas's choice it stays hidden from a
     * chat node on a canvas too, so its design opens from the card in the opener's thread, as from a chat view.
     */
    const hidden = !bounded && (offCanvas || design);
    // The machine is judged before the agent is: a name that is none, or a combination that means nothing there, makes nothing.
    const remote = input.machine == null ? null : resolveMachine(host, place.projectId, input.machine);
    if (remote !== null) {
        refuseRemoteWorktreeCwd(input.worktree === true, input.cwd, input.machine);
        refuseRemoteStart({
            cwd: input.cwd ?? null,
            task: input.task != null,
            model: input.model != null,
            effort: input.effort != null,
            base: input.base != null,
            reads: readIds.length,
            hidden
        });
    }
    const depth = depthForOpening(caller, 'agent_start', 1);
    // A bounded opener is no node, so the daemon knows no mode of its own; what it starts is held to the opener's ceiling, whatever the host says.
    const ceiling = boundedBy !== null ? BOUNDED_CEILINGS[boundedBy] : modeForOpening(caller, input.mode ?? undefined);
    const selection = selectionForOpening(provider, chat, input.model ?? undefined, input.effort ?? undefined, host.starts.preferredSelection(kind));
    if (input.branch != null && !input.worktree) {
        throw new ToolRefusal('branch-needs-worktree', 'branch names the branch of a worktree; add worktree');
    }
    if (input.base != null && !input.worktree) {
        throw new ToolRefusal('base-needs-worktree', 'base says where the branch of a worktree starts; add worktree');
    }
    if (input.beside != null && input.group != null) {
        throw new ToolRefusal('two-places', 'beside and group both say where the node goes; give one of them');
    }
    if (hidden && (input.beside != null || input.group != null || readIds.length > 0)) {
        throw new ToolRefusal('view-required', 'beside, group and reads place nodes or lines on a canvas; name one with view');
    }
    if (loose && input.beside != null) {
        throw new ToolRefusal('no-canvas', 'This project has no canvas, so the chat opens as a view of its own and stands beside nothing');
    }
    if (hidden && host.hiddenAgents === undefined) {
        throw new ToolRefusal('view-required', OPENING_OFF_CANVAS);
    }
    // An agent on another machine runs that machine's CLI, which it checks itself when the task starts.
    if (remote === null) {
        requireInstalled(host.starts, await host.starts.installedAgents(), kind);
    }

    // Everything that touches the disk or git runs before the lock, so a slow repository holds up no save.
    const prompt = await startPrompt(input.prompt ?? null, input.promptFile ?? null, host, place.folder);
    requireTaskPrompt(input.task ?? null, prompt);
    const checkedCwd = input.cwd == null ? undefined : await checkCwd(place.folder, input.cwd, (folder) => host.checkouts.paths(folder));
    // A bounded opener gives no cwd, and an agent of another project stands in none of this one's folders, so the project's own folder is judged for both.
    refuseUntrustedStart(host, caller.caller, checkedCwd, [{ provider: kind, chat }], bounded || context.origin !== undefined ? place.folder : undefined);
    const runtimeMode = chat ? (input.mode ?? undefined) : terminalMode(caller, input.mode ?? undefined, ceiling);
    const account = await namedAccount(caller, kind, place.projectId, input.account, input.machine);
    context.stillAllowed?.();
    const worktrees = input.worktree
        ? await startWorktrees(caller, place, remote !== null, dryRun, checkedCwd, () => {
              const want = input.branch == null ? { fresh: branchSlug(input.task ?? input.title ?? kind) } : { branch: input.branch };
              return [input.base == null ? want : { ...want, base: input.base }];
          })
        : null;
    const source = worktrees?.source;
    const made = worktrees?.made[0];
    const cwd = made?.cwd ?? checkedCwd;
    // What a refusal of `stillAllowed` found already on disk, which is taken away again before the refusal answers.
    let withdrawn: ProjectNode | ProjectChatView | null = null;

    return host.projects
        .mutate<{ output: ActionOutput<'agent.start'>; operation?: { id: string; status: 'running' } }>(place.projectId, async (content) => {
            // Counted again under the lock the last start wrote its node down in: a call at the same moment read the same count.
            depthForOpening(caller, 'agent_start', 1);
            await requireStillReached(context, caller.caller);
            // After the last await before the node is written, under the lock it is written in.
            context.stillAllowed?.();
            if (input.task != null && context.origin === undefined) {
                requireChatParent(content, caller.caller, host.hiddenAgents?.get(caller.caller)?.node.kind);
            }
            const canvas = hidden || loose ? null : canvasFor(content, place, input.viewId ?? undefined, OPENING_OFF_CANVAS);
            if (loose && content.views.length + 1 > MAX_PROJECT_VIEWS) {
                throw new ToolRefusal('too-many-views', `This project has ${content.views.length} views and a project holds at most ${MAX_PROJECT_VIEWS}`);
            }
            if (canvas && canvas.nodes.length + 1 > MAX_CANVAS_NODES) {
                throw canvasFull(canvas, 1);
            }
            const anchor = input.beside == null ? undefined : canvas?.nodes.find((node) => node.id === input.beside);
            if (canvas && input.beside != null && !anchor) {
                throw refuseMissingNodes(content, [input.beside], canvas.id, 'the agent this opens has nothing there to stand beside', nodeLines(canvas));
            }
            const group = input.group == null ? undefined : canvas?.nodes.find((node) => node.id === input.group && node.kind === 'group');
            if (canvas && input.group != null && !group) {
                throw new ToolRefusal('unknown-group', `${input.group} is not a group on ${canvas.id}`, groupLines(canvas));
            }
            const read = canvas ? nodesNamed(content, canvas, readIds, { cannot: 'no line can run from it into the agent this opens' }) : [];
            // Under the lock the hidden agents are written in, so two designs started at once never share a folder.
            const designFolder = design
                ? await freeAgentDesignFolder(
                      place.folder,
                      content.views,
                      (host.hiddenAgents?.designFolders(place.projectId) ?? []).map((agent) => agent.folder),
                      input.task ?? input.title ?? 'design'
                  )
                : undefined;

            const kindName = chat ? ('chat' as const) : ('terminal' as const);
            const size = host.machine.nodeSize(kindName);
            const self = canvas?.nodes.find((node) => node.id === caller.caller) ?? null;
            const inGroup = group && canvas ? placeInGroup(group, groupMembers(group, canvas.nodes), size) : null;
            const rect = inGroup?.rect ?? (anchor ? placeBeside(anchor, size) : canvas ? placeFree(canvas.nodes, size, self) : { x: 0, y: 0, ...size });

            if (dryRun) {
                return {
                    content: null,
                    result: {
                        output: {
                            nodeId: NEW_NODE,
                            kind: kindName,
                            viewId: canvas?.id ?? null,
                            provider: kind,
                            edge: self && remote === null ? { edgeId: null, from: self.id, to: NEW_NODE } : null,
                            reads: read.map((node) => ({ edgeId: null, from: node.id, to: NEW_NODE })),
                            taskId: null,
                            ...(designFolder === undefined ? {} : { design: designFolder })
                        }
                    }
                };
            }

            const id = newId(
                kindName,
                content,
                host.hiddenAgents?.inProject(place.projectId).map((agent) => agent.node.id)
            );
            const taken = [id];
            const mint = (): string => {
                const fresh = newId('edge', content, taken);
                taken.push(fresh);
                return fresh;
            };
            const node = agentNode({
                id,
                chat,
                kind,
                kindName: provider.name,
                title: input.title ?? input.task ?? undefined,
                rect,
                cwd,
                account,
                ...(runtimeMode === undefined ? {} : { runtimeMode })
            });
            // No line reaches an agent on another machine, so the opener keeps none to it.
            const edge: ProjectEdge | null = self && remote === null ? { id: mint(), from: self.id, to: id, label: 'context' } : null;
            const reading: ProjectEdge[] = [];
            const readLines = read.map((source) => {
                /* Your own line is the one drawn above: naming yourself in reads is that line
                   reported again, never a second one beside it. */
                const line = edge && edge.from === source.id ? edge : { id: mint(), from: source.id, to: id, label: 'context' };
                if (line !== edge) {
                    reading.push(line);
                }
                return { edgeId: line.id, from: source.id, to: id };
            });
            const placed = [
                ...(canvas?.nodes ?? []).map((candidate) => (group && candidate.id === group.id ? grownGroup(candidate, inGroup, id) : candidate)),
                node
            ];
            // Placed beside its opener it may stand in a frame, which it then joins the way a drop would.
            const nodes = group || !canvas ? placed : joinGroupUnder({ nodes: placed, texts: canvas.texts }, id);
            const output: ActionOutput<'agent.start'> = {
                nodeId: id,
                kind: kindName,
                viewId: canvas?.id ?? null,
                provider: kind,
                edge: edge ? { edgeId: edge.id, from: edge.from, to: edge.to } : null,
                reads: readLines,
                taskId: null,
                ...(designFolder === undefined ? {} : { design: designFolder })
            };

            const chatView = loose ? looseChatView(node, caller.caller) : null;
            // Off a canvas the start runs before the write, so a refusal there leaves nothing in the project to take away.
            const stillAllowed = (): void => {
                try {
                    context.stillAllowed?.();
                } catch (e) {
                    withdrawn = hidden ? null : (chatView ?? node);
                    throw e;
                }
            };
            const start = async (): Promise<void> => {
                stillAllowed();
                if (hidden) {
                    await host.hiddenAgents!.put({
                        projectId: place.projectId,
                        openedBy: caller.caller,
                        node: { ...node, kind: kindName },
                        ...(designFolder === undefined ? {} : { design: designFolder })
                    });
                    stillAllowed();
                }
                await host.lineage.put({ projectId: place.projectId, nodeId: id, openedBy: caller.caller, depth, agent: true, ceiling });
                stillAllowed();
                if (remote !== null && input.task != null && prompt !== null) {
                    // The task first, then the entry that asks the machine to start it; the task is what the machine's answer settles.
                    const task = await host.tasks.open({
                        projectId: place.projectId,
                        parentId: caller.caller,
                        childId: id,
                        title: input.task,
                        prompt,
                        machine: remote.machineId
                    });
                    output.taskId = task.id;
                    stillAllowed();
                    await host.remote!.give(place.projectId, id, {
                        machineId: remote.machineId,
                        remoteProjectId: remote.remoteProjectId,
                        taskId: task.id,
                        node: kindName,
                        provider: kind,
                        parentId: caller.caller,
                        ...(input.mode == null ? {} : { mode: input.mode }),
                        ceiling,
                        depth,
                        ...(source === undefined ? {} : { source, branch: input.branch ?? branchSlug(input.task) })
                    });
                    return;
                }
                if (worktrees !== null && made !== undefined) {
                    await host.checkouts.claim(worktrees.repo, made.worktree.path, id);
                    stillAllowed();
                }
                // Before the agent starts, so a child that is done at once finds its task open.
                if (input.task != null && prompt !== null) {
                    const task = await host.tasks.open({
                        projectId: place.projectId,
                        parentId: caller.caller,
                        childId: id,
                        title: input.task,
                        prompt
                    });
                    output.taskId = task.id;
                    stillAllowed();
                }
                if (prompt !== null) {
                    const task: FirstPrompt = input.task == null ? { prompt } : taskFirstPrompt(prompt, chat);
                    const first: FirstPrompt =
                        designFolder === undefined
                            ? task
                            : { ...task, brief: [task.brief, designTaskNote(designFolder)].filter((part) => part !== undefined).join(' ') };
                    await host.starts.holdPrompt(place.projectId, id, first.prompt, first.brief);
                    stillAllowed();
                }
                await host.starts.startAgent({
                    projectId: place.projectId,
                    nodeId: id,
                    openedBy: caller.caller,
                    node: kindName,
                    provider: kind,
                    ...(selection ? { selection } : {}),
                    cwd: cwd ?? place.folder,
                    ...(runtimeMode === undefined ? {} : { runtimeMode }),
                    ceiling,
                    ...(account === undefined ? {} : { account })
                });
            };
            if (hidden) {
                await start();
            }
            return {
                landed: hidden ? undefined : start,
                content: canvas
                    ? {
                          ...content,
                          views: content.views.map((view) =>
                              view.id === canvas.id ? { ...canvas, nodes, edges: [...canvas.edges, ...(edge ? [edge] : []), ...reading] } : view
                          )
                      }
                    : chatView
                      ? { ...content, views: withView(content.views, chatView) }
                      : null,
                ...(remote === null ? {} : { bindMachines: new Map([[id, remote.machineId]]) }),
                // Started is not done: the outbox starts the agent, and its task or its first turn says how it went.
                result: { output, operation: { id: operationIdOf('agent.start', [id]), status: 'running' } }
            };
        })
        .catch(async (e: unknown) => {
            // Outside the lock `landed` ran under, so a person's change may have landed in between.
            const written = withdrawn;
            const stays = written !== null && !(await withdrawStarted(host.projects, place.projectId, written)) ? written.id : null;
            await worktrees?.undo();
            if (stays !== null) {
                throw new ToolRefusal(
                    'failed',
                    `The start was refused after its node ${stays} was written, and ${stays} stays in the project without its agent`
                );
            }
            throw e;
        });
};

/* A start once per request id: a retry with the same id answers with what the first made. */
const claimedStart: StartHandler = (input, call) => {
    const claims = call.context.host.startClaims;
    if (input.requestId == null || call.dryRun || claims === undefined) {
        return startAgent(input, call);
    }
    const claim = { actor: call.actor, requestId: input.requestId, inputHash: startInputHash(call.context.place.projectId, input) };
    return claims.run(claim, async () => await startAgent(input, call));
};

/* The actions of this file that honor a dry run. */
export const startPreviews: readonly ActionName[] = ['agent.start', 'team.start'];

/*
 * Everything a start enforces lives here, whoever asks: the depth and the count of agents a caller
 * may open, a mode no wider than the caller's riding on every start, a directory inside the project
 * or its worktrees, and the task only a chat may give.
 */
export const startActions: ActionHandlers<ServerActionContext> = {
    'agent.start': async (input, call) => {
        // Voice follows what it starts from before the start, so the first turn of the chat is never missed.
        const ticket = call.dryRun === true ? undefined : call.context.voice?.follow?.expectStart();
        let result: Awaited<ReturnType<StartHandler>>;
        try {
            result = await claimedStart(input, call);
        } catch (e) {
            ticket?.drop();
            throw e;
        }
        if (ticket !== undefined && 'output' in result) {
            // The chat is made and its start owed: a name that cannot be read now must not turn that into a failure Voice would retry.
            const projectId = call.context.place.projectId;
            const name = await call.context.host.projects.read(projectId).then(
                (project) => project.name ?? null,
                () => null
            );
            ticket.bind(result.output.nodeId, { chat: input.title ?? call.context.host.starts.provider(input.provider).name, project: name ?? projectId });
        }
        return result;
    },
    'team.start': (input, call) => callerStarts.run(call.actor.id, () => startTeam(input, call))
};

/* A team of agents in a group of their own, under the same bounds as one agent, counted by how many it opens. */
async function startTeam(...[input, call]: Parameters<TeamHandler>): Promise<Awaited<ReturnType<TeamHandler>>> {
    const { context, dryRun = false } = call;
    const { host, place } = context;
    const caller = agentCallOf(call);
    const { roles } = input;
    roles.forEach((role, index) => requireOfferedKind(host.starts, role.provider, index));
    await refuseCrossingStart(context, caller.caller, { viewId: input.viewId, machine: input.machine, task: input.task });
    const selections = roles.map((role, index): ModelSelection | undefined => {
        try {
            return selectionForOpening(
                host.starts.provider(role.provider),
                kindOf(host.starts, role) === 'chat',
                role.model ?? undefined,
                role.effort ?? undefined,
                host.starts.preferredSelection(role.provider)
            );
        } catch (e) {
            if (e instanceof ToolRefusal) {
                throw new ToolRefusal(e.code, `role ${index} (${EFFORT_REFUSALS.has(e.code) ? 'effort' : 'model'}): ${e.message}`, e.lines);
            }
            throw e;
        }
    });
    const long = input.task ? roles.findIndex((role) => role.prompt.length > MAX_TASK_PROMPT_LENGTH) : -1;
    if (long !== -1) {
        throw new ToolRefusal(
            'prompt-too-long',
            `role ${long} (prompt): ${roles[long]!.prompt.length} characters, and a task takes at most ${MAX_TASK_PROMPT_LENGTH}, since the child is also told how to report back`
        );
    }
    const depth = depthForOpening(caller, 'agent_team', roles.length);
    const ceiling = modeForOpening(caller, input.mode ?? undefined);
    const readIds = readsOf(input.reads);
    const hidden = input.viewId === null && place.canvasId === null;
    if (hidden && readIds.length > 0) {
        throw new ToolRefusal('view-required', 'reads draws lines on a canvas; name one with view');
    }
    if (hidden && host.hiddenAgents === undefined) {
        throw new ToolRefusal('view-required', OPENING_OFF_CANVAS);
    }
    const remote = input.machine == null ? null : resolveMachine(host, place.projectId, input.machine);
    if (remote !== null) {
        refuseRemoteWorktreeCwd(input.worktree, input.cwd, input.machine);
        refuseRemoteStart({
            cwd: input.cwd,
            task: input.task,
            model: roles.some((role) => role.model != null),
            effort: roles.some((role) => role.effort != null),
            base: false,
            reads: readIds.length,
            hidden
        });
    }

    if (remote === null) {
        const installed = await host.starts.installedAgents();
        roles.forEach((role, index) => requireInstalled(host.starts, installed, role.provider, `role ${index} (${role.provider})`));
    }

    // Everything that touches the disk or git runs before the lock, so a slow repository holds up no save.
    const cwd = input.cwd === null ? undefined : await checkCwd(place.folder, input.cwd, (folder) => host.checkouts.paths(folder));
    refuseUntrustedStart(
        host,
        caller.caller,
        cwd,
        roles.map((role) => ({ provider: role.provider, chat: kindOf(host.starts, role) === 'chat' })),
        context.origin === undefined ? undefined : place.folder
    );
    const worktrees = input.worktree
        ? await startWorktrees(caller, place, remote !== null, dryRun, cwd, () => roles.map((role) => ({ fresh: branchSlug(role.title) })))
        : null;
    const source = worktrees?.source;
    const roleCwds = roles.map((_role, index) => worktrees?.made[index]?.cwd ?? cwd);
    const modes: Array<RuntimeMode | undefined> = roles.map((role) =>
        kindOf(host.starts, role) === 'chat' ? (input.mode ?? undefined) : terminalMode(caller, input.mode ?? undefined, ceiling)
    );
    const accounts = await Promise.all(roles.map((role) => namedAccount(caller, role.provider, place.projectId, role.account, input.machine)));

    return host.projects
        .mutate<{ output: ActionOutput<'team.start'>; operation?: { id: string; status: 'running' } }>(place.projectId, async (content) => {
            depthForOpening(caller, 'agent_team', roles.length);
            await requireStillReached(context, caller.caller);
            if (input.task && context.origin === undefined) {
                requireChatParent(content, caller.caller, host.hiddenAgents?.get(caller.caller)?.node.kind);
            }
            const canvas = hidden ? null : canvasFor(content, place, input.viewId ?? undefined, OPENING_OFF_CANVAS);
            // The group counts too, which is the one node a caller does not name in its roles.
            if (canvas && canvas.nodes.length + roles.length + 1 > MAX_CANVAS_NODES) {
                throw canvasFull(canvas, roles.length + 1);
            }

            const read = canvas ? nodesNamed(content, canvas, readIds, { cannot: 'no line can run from it into the agents this opens' }) : [];
            const layout = placeTeam(roles.map((role) => host.machine.nodeSize(kindOf(host.starts, role))));
            const self = canvas?.nodes.find((node) => node.id === caller.caller) ?? null;
            const origin = canvas ? placeFree(canvas.nodes, layout.frame, self) : { x: 0, y: 0, ...layout.frame };

            if (dryRun) {
                // The role rather than a placeholder every row would share: the plan is what to read before anything is made.
                const placeholders = roles.map((role) => newNode(field(role.title)));
                return {
                    content: null,
                    result: {
                        output: {
                            group: canvas ? { nodeId: NEW_NODE, title: input.label, viewId: canvas.id } : null,
                            agents: roles.map((role, index) => ({
                                nodeId: placeholders[index]!,
                                kind: kindOf(host.starts, role),
                                title: role.title,
                                provider: role.provider,
                                edge: self && remote === null ? { edgeId: null, from: self.id, to: placeholders[index]! } : null,
                                taskId: null
                            })),
                            reads: placeholders.flatMap((placeholder) => read.map((node) => ({ edgeId: null, from: node.id, to: placeholder })))
                        }
                    }
                };
            }

            const taken = host.hiddenAgents?.inProject(place.projectId).map((agent) => agent.node.id) ?? [];
            const mint = (prefix: string): string => {
                const id = newId(prefix, content, taken);
                taken.push(id);
                return id;
            };

            const groupId = mint('group');
            const group: ProjectNode = { id: groupId, kind: 'group', title: input.label, ...origin };
            const nodes: ProjectNode[] = canvas ? [group] : [];
            const edges: ProjectEdge[] = [];
            const output: ActionOutput<'team.start'> = {
                group: canvas ? { nodeId: groupId, title: input.label, viewId: canvas.id } : null,
                agents: [],
                reads: []
            };

            for (const [index, role] of roles.entries()) {
                const chat = kindOf(host.starts, role) === 'chat';
                const rect = layout.rects[index]!;
                const id = mint(chat ? 'chat' : 'terminal');
                nodes.push(
                    agentNode({
                        id,
                        chat,
                        kind: role.provider,
                        kindName: host.starts.provider(role.provider).name,
                        title: role.title,
                        rect: { ...rect, x: origin.x + rect.x, y: origin.y + rect.y },
                        cwd: roleCwds[index],
                        account: accounts[index],
                        ...(modes[index] === undefined ? {} : { runtimeMode: modes[index] })
                    })
                );
                let edge: ProjectEdge | null = null;
                // No line reaches an agent on another machine, so the opener keeps none to it.
                if (self && remote === null) {
                    edge = { id: mint('edge'), from: self.id, to: id, label: 'context' };
                    edges.push(edge);
                }
                for (const source of read) {
                    /* Your own line is the one every role already gets: naming yourself in reads
                           is that line reported again, never a second one beside it. */
                    if (edge && source.id === edge.from) {
                        output.reads.push({ edgeId: edge.id, from: source.id, to: id });
                        continue;
                    }
                    const readEdge = { id: mint('edge'), from: source.id, to: id, label: 'context' };
                    edges.push(readEdge);
                    output.reads.push({ edgeId: readEdge.id, from: source.id, to: id });
                }
                output.agents.push({
                    nodeId: id,
                    kind: chat ? 'chat' : 'terminal',
                    title: role.title,
                    provider: role.provider,
                    edge: edge ? { edgeId: edge.id, from: edge.from, to: edge.to } : null,
                    taskId: null
                });
            }

            const start = async (): Promise<void> => {
                const batchId = input.task ? `batch-${randomBytes(6).toString('hex')}` : undefined;
                // Every task before any agent starts, so a role that is done at once never finds its team complete without the others.
                for (const [index, made] of output.agents.entries()) {
                    if (hidden) {
                        const node = nodes.find((candidate) => candidate.id === made.nodeId)!;
                        await host.hiddenAgents!.put({ projectId: place.projectId, openedBy: caller.caller, node: { ...node, kind: made.kind } });
                    }
                    await host.lineage.put({ projectId: place.projectId, nodeId: made.nodeId, openedBy: caller.caller, depth, agent: true, ceiling });
                    if (remote !== null && batchId !== undefined) {
                        const role = roles[index]!;
                        const task = await host.tasks.open({
                            projectId: place.projectId,
                            parentId: caller.caller,
                            childId: made.nodeId,
                            title: made.title,
                            prompt: role.prompt,
                            batchId,
                            machine: remote.machineId
                        });
                        made.taskId = task.id;
                        continue;
                    }
                    const roleWorktree = worktrees?.made[index];
                    if (worktrees !== null && roleWorktree !== undefined) {
                        await host.checkouts.claim(worktrees.repo, roleWorktree.worktree.path, made.nodeId);
                    }
                    if (batchId !== undefined) {
                        const task = await host.tasks.open({
                            projectId: place.projectId,
                            parentId: caller.caller,
                            childId: made.nodeId,
                            title: made.title,
                            prompt: roles[index]!.prompt,
                            batchId
                        });
                        made.taskId = task.id;
                    }
                }
                for (const [index, made] of output.agents.entries()) {
                    if (remote !== null) {
                        // Every task is written before the first is owed, so a role that is done at once never finds its team complete without the others.
                        await host.remote!.give(place.projectId, made.nodeId, {
                            machineId: remote.machineId,
                            remoteProjectId: remote.remoteProjectId,
                            taskId: made.taskId!,
                            node: made.kind,
                            provider: made.provider,
                            parentId: caller.caller,
                            ...(input.mode == null ? {} : { mode: input.mode }),
                            ceiling,
                            depth,
                            ...(source === undefined ? {} : { source, branch: branchSlug(made.title) })
                        });
                        continue;
                    }
                    const chat = made.kind === 'chat';
                    const prompt = roles[index]!.prompt;
                    const first: FirstPrompt = input.task ? taskFirstPrompt(prompt, chat) : { prompt };
                    await host.starts.holdPrompt(place.projectId, made.nodeId, first.prompt, first.brief);
                    await host.starts.startAgent({
                        projectId: place.projectId,
                        nodeId: made.nodeId,
                        openedBy: caller.caller,
                        node: made.kind,
                        provider: made.provider,
                        ...(selections[index] ? { selection: selections[index] } : {}),
                        cwd: roleCwds[index] ?? place.folder,
                        ...(modes[index] === undefined ? {} : { runtimeMode: modes[index] }),
                        ceiling,
                        ...(accounts[index] === undefined ? {} : { account: accounts[index] })
                    });
                }
            };
            if (hidden) {
                await start();
            }
            // The team is written in as its group's members, so nothing that stood under the frame joins it, and the group joins the frame it stands in.
            const members = output.agents.map((made) => made.nodeId);
            const team = nodes.map((node) => (node.id === groupId ? withMemberIds(node, members) : node));
            return {
                landed: hidden ? undefined : start,
                content: canvas
                    ? {
                          ...content,
                          views: content.views.map((view) =>
                              view.id === canvas.id
                                  ? {
                                        ...canvas,
                                        nodes: joinGroupUnder({ nodes: [...canvas.nodes, ...team], texts: canvas.texts }, groupId),
                                        edges: [...canvas.edges, ...edges]
                                    }
                                  : view
                          )
                      }
                    : null,
                ...(remote === null ? {} : { bindMachines: new Map(output.agents.map((made) => [made.nodeId, remote.machineId])) }),
                result: {
                    output,
                    operation: {
                        id: operationIdOf(
                            'team.start',
                            output.agents.map((made) => made.nodeId)
                        ),
                        status: 'running'
                    }
                }
            };
        })
        .catch(async (e: unknown) => {
            await worktrees?.undo();
            throw e;
        });
}
