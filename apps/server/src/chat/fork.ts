import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ChatError as AgentChatError, type ForkKept } from '@adecore/agents/chat';
import type { AgentLineageStore } from '@adecore/agents/coordination';
import { narrowerMode, AccountError, storedAccount, codexServiceTier, codexThreadOptions, type ChatProvider } from '@adecore/agents/providers';
import {
    chatHostOf,
    clipText,
    idsInViews,
    isCanvasView,
    isDesignView,
    joinGroupUnder,
    nodeChats,
    withView,
    type AgentKind,
    type ChatForkInfoPayload,
    type ChatHandoffPayload,
    type ChatHandoffResult,
    type ChatForkInfoResult,
    type ChatForkPayload,
    type ChatForkResult,
    type ChatInfo,
    type ChatItem,
    type ChatTurnItem,
    type ModelSelection,
    type RuntimeMode,
    type ProjectCanvasView,
    type ProjectChatView,
    type ProjectContent,
    type ProjectEdge,
    type ProjectNode,
    type Worktree
} from '@ruimte/contracts';
import { withDesignChat } from '../agent-calls/design-chats.ts';
import type { AgentHost, MachineHost, ProjectHost } from '../agent-calls/host.ts';
import { branchSlug } from '../agent-calls/worktree.ts';
import { agentNode, grownGroup } from '../canvas/agent-nodes.ts';
import { MAX_CANVAS_NODES } from '../canvas/nodes.ts';
import { containersOf, groupMembers, placeFree, placeInGroup } from '../canvas/placement.ts';
import { errorText } from '../error-text.ts';
import type { Checkpoints } from '../git/checkpoints.ts';
import { git } from '../git/run.ts';
import type { WorktreeWant } from '../git/worktree-host.ts';
import { freeBranch, type Worktrees } from '../git/worktrees.ts';
import type { HiddenAgent, HiddenAgentStore } from '../projects/hidden-agents.ts';
import { newId } from '../projects/ids.ts';
import { standingWord, type IndexedPlace } from '../projects/project-index.ts';
import type { ProjectMutation } from '../projects/project-store.ts';
import type { ChatManager } from './chat-manager.ts';
import { forkClaudeTranscript, type TranscriptCutPoint } from './claude-fork.ts';
import { ChatError } from './errors.ts';
import { handoffBudget, handoffText } from './handoff.ts';

/*
 * The agent that forks a chat it opened itself. The fork becomes its child: one deeper than the agent,
 * no wider than its mode, and counted against it. `recount` runs under the lock of the write, since
 * a start at the same moment read the same count.
 */
export interface ForkOpener {
    id: string;
    depth: number;
    ceiling: RuntimeMode;
    recount(): void;
}

/* What an agent may ask of a fork: the person's choices of CLI, account, model, view and files stay theirs. */
export interface AgentForkInput {
    chatId: string;
    /* Null forks after the last turn that finished. */
    turnId: string | null;
    title?: string;
    branch?: string;
}

/* Forks a chat an agent opened into a child of that agent; absent on a host that forks none. */
export interface AgentForkHost {
    fork(input: AgentForkInput, opener: ForkOpener): Promise<ChatForkResult & { title: string }>;
}

/* Where a Codex fork goes on after (the turn Codex named, the n-th turn when it named none, or all of it). */
type ThreadCutPoint = { turnId: string } | { turns: number } | null;

export interface ChatForkDeps {
    /* The chat as it stands, loaded or on disk; null when this machine has no such chat. */
    source(chatId: string): Promise<{ info: ChatInfo; items: ChatItem[] } | null>;
    installed(): Promise<AgentKind[]>;
    provider(kind: AgentKind): ChatProvider;
    /* Whether the chat is on its way to another folder, which a copy of its conversation would race. */
    relocating?(chatId: string): boolean;
    /* The model and mode a chat of this CLI starts with (the one named, else the newest composer pick). */
    startingPoint(provider: AgentKind, selection?: ModelSelection): { selection: ModelSelection; runtimeMode?: RuntimeMode; contextWindow: number | null };
    locate(id: string): IndexedPlace | null;
    titleFor(id: string): string | null;
    read: ProjectHost['read'];
    mutate: ProjectHost['mutate'];
    depthOf(nodeId: string): number;
    nodeSize: MachineHost['nodeSize'];
    /* With a ceiling the fork is a child the agent `openedBy` opened; without one a sibling a person made beside the original `openedBy`. */
    recordFork(record: { projectId: string; nodeId: string; openedBy: string; depth: number; ceiling?: RuntimeMode }): Promise<void>;
    /* Keeps the fork of a hidden agent hidden as well, belonging to the agent that forked it. */
    hideFork?(agent: HiddenAgent): Promise<void>;
    forkClaude(input: { source: ChatInfo; at: TranscriptCutPoint; newSessionId: string; cwd: string }): Promise<{ undo(): Promise<void> }>;
    forkCodex(input: { source: ChatInfo; at: ThreadCutPoint; cwd: string }): Promise<string>;
    /* An ACP agent's own copy of the whole session of a chat, or null where the agent copies none. */
    forkSession(input: { source: ChatInfo; cwd: string }): Promise<string | null>;
    branchesOf(folder: string): Promise<string[] | null>;
    /* A worktree on a new branch for the fork, with the folder in it that matches the original's, and how to take it back. */
    addWorktree(input: {
        cwd: string;
        want: WorktreeWant;
        projectId: string;
        nodeId: string;
    }): Promise<{ worktree: Worktree; cwd: string; undo(): Promise<void> }>;
    treeExists(cwd: string, tree: string): Promise<boolean>;
    takeTree(cwd: string): Promise<string | null>;
    restoreTree(cwd: string, tree: string): Promise<void>;
    writeRecord(chatId: string, info: ChatInfo, items: ChatItem[], preambles: string[], options: { historyOwed: boolean }): Promise<void>;
    deleteRecord(chatId: string): Promise<void>;
    /* Gives the fork what the original keeps beside its record (plans, bookmarks, visuals, the images its agent attached); `deleteRecord` takes it back. */
    copySidecars(fromChatId: string, toChatId: string, kept: ForkKept): Promise<void>;
    newSessionId(): string;
    now(): number;
    /* The accounts a fork may go on under; without them only a CLI's default account. */
    accounts?: {
        require(kind: AgentKind, account: string | undefined): void;
        /* Where a start the chat makes goes, given the account it names: its project's choice, else the order of the accounts. Throws for one its project turned off. */
        opening?(chatId: string, kind: AgentKind, named: string | undefined): string | undefined;
        canContinue(kind: AgentKind, from: string | undefined, to: string | undefined): boolean;
        label(kind: AgentKind, account: string | undefined): string;
    };
}

const MAX_TITLE = 120;

/* The items up to and including a turn (its own and those of every turn before it), plus what belonged to no turn before its end. */
export function itemsThrough(items: readonly ChatItem[], turnId: string): ChatItem[] {
    const kept = new Set<string>();
    let end = -1;
    for (const [index, item] of items.entries()) {
        if (item.kind === 'turn' && !kept.has(turnId)) {
            kept.add(item.id);
        }
        if (item.turnId === turnId || item.id === turnId) {
            end = index;
        }
    }
    return items.filter((item, index) => (item.turnId === null ? index <= end : kept.has(item.turnId)));
}

/*
 * Whether a visual belongs to what a fork copied: one a copied turn published, or one published
 * between turns no later than the end of the turn the fork was cut at.
 */
function visualKept(copied: readonly ChatItem[], turn: ChatTurnItem): ForkKept['visual'] {
    const turnIds = new Set(copied.flatMap((item) => (item.kind === 'turn' ? [item.id] : [])));
    const end = turn.endedAt ?? copied.reduce((latest, item) => Math.max(latest, item.createdAt), turn.createdAt);
    return (visual) => (visual.turnId === undefined ? visual.at <= end : turnIds.has(visual.turnId));
}

interface Cut {
    turn: ChatTurnItem;
    number: number;
    total: number;
    last: boolean;
    /* Whether the CLI named where this turn ended; without that the cut counts turns. */
    exact: boolean;
}

/* Where the fork's files come from (the original's folder, or a worktree of its own that starts after the turn or from HEAD). */
type ForkFiles = { kind: 'shared'; repository: boolean } | { kind: 'worktree'; path: string; branch: string; afterTurn: boolean };

function cutPlace(cut: Cut): string {
    return cut.last ? `its last turn (turn ${cut.number})` : `turn ${cut.number} of ${cut.total}`;
}

/* Where the files of a fork stand, as the person reads it under the copied history. */
function filesLine(cut: Cut, files: ForkFiles): string {
    if (files.kind === 'worktree') {
        return files.afterTurn
            ? `The files start from the state after that turn, in worktree ${files.branch}.`
            : `The files start from HEAD, in worktree ${files.branch}.`;
    }
    return cut.last ? 'Both work in the same folder from here.' : 'The files stay as they are now, which may be newer than that turn.';
}

/* Where the agent of a fork works, as it hears it in front of its first prompt. */
function folderLine(cut: Cut, files: ForkFiles): string {
    if (files.kind === 'worktree') {
        return files.afterTurn
            ? `You work in a git worktree at ${files.path} on branch ${files.branch}, with the files as they were after that turn.`
            : `You work in a git worktree at ${files.path} on branch ${files.branch}, from the current HEAD, so work the original left uncommitted is not there; check before you assume.`;
    }
    return cut.last
        ? 'You work in the same folder as the original, which may go on working there, so check the files before you assume.'
        : 'You work in the same folder as the original; its files may be newer than that turn, so check before you assume.';
}

/*
 * What the person reads under the copied history, after "Forked", and what the agent is told in front of
 * its first prompt. The note leaves the original's name to the line or the chip it stands under.
 */
function forkNotes(cut: Cut, original: { id: string; title: string; where: 'node' | 'view' | 'agent' }, files: ForkFiles): { note: string; preamble: string } {
    const counted = cut.exact || cut.last ? '' : ' The cut was made by counting turns, since this turn is older than the names the CLI gives them.';
    const outside = files.kind === 'shared' && !files.repository ? ' The folder is in no git repository, so the fork has no worktree of its own.' : '';
    const note = `after ${cutPlace(cut)}. ${filesLine(cut, files)}${outside}${counted}`;
    const preamble = [
        `Ruimte: this conversation was forked from ${original.where} ${original.id} ("${original.title}") after ${cutPlace(cut)}; what follows that turn there did not happen here.`,
        folderLine(cut, files),
        ...(cut.exact || cut.last ? [] : ['The cut was made by counting turns; if the last message you remember does not match, say so.'])
    ].join(' ');
    return { note, preamble };
}

function nameOf(deps: Pick<ChatForkDeps, 'provider'>, kind: AgentKind): string {
    return deps.provider(kind).name;
}

function forkable(deps: Pick<ChatForkDeps, 'provider'>, kind: AgentKind): boolean {
    return deps.provider(kind).capabilities.fork === true;
}

/* What the person reads under the copied history of a fork that goes on with another CLI, after "Forked". */
function switchNote(cut: Cut, original: { title: string }, files: ForkFiles, handoff: { to: string; turns: number; all: boolean }): string {
    const read = handoff.all ? 'the whole conversation' : `the last ${handoff.turns === 1 ? 'turn' : `${handoff.turns} turns`}`;
    return `after ${cutPlace(cut)} and continued with ${handoff.to}. ${filesLine(cut, files)} The agent got ${read} as text and can read the rest of ${original.title} itself.`;
}

function cliRefusal(error: unknown): ChatError {
    return error instanceof AgentChatError ? new ChatError(error.code, error.message) : new ChatError('fork-failed', errorText(error));
}

/*
 * The tree of the files after a turn, the one taken when it settled, else the one the next turn
 * started from (the same folder, unless a person changed it in between). Null when neither was taken.
 */
function treeAfterTurn(turns: readonly ChatTurnItem[], index: number): string | null {
    return turns[index]?.checkpointAfter ?? turns[index + 1]?.checkpoint ?? null;
}

interface ForkSource {
    info: ChatInfo;
    items: ChatItem[];
    turns: ChatTurnItem[];
    index: number;
    turn: ChatTurnItem;
}

async function forkSource(deps: ChatForkDeps, chatId: string, turnId: string): Promise<ForkSource> {
    const source = await deps.source(chatId);
    if (source === null) {
        throw new ChatError('chat-not-found', `No chat ${chatId}`);
    }
    const turns = source.items.filter((item): item is ChatTurnItem => item.kind === 'turn');
    const index = turns.findIndex((turn) => turn.id === turnId);
    const turn = turns[index];
    if (turn === undefined) {
        throw new ChatError('turn-not-found', `${chatId} has no turn ${turnId}`);
    }
    return { ...source, turns, index, turn };
}

/* What the fork dialog needs to know before it offers a worktree and the files of a turn. */
export async function readForkInfo(deps: ChatForkDeps, payload: ChatForkInfoPayload): Promise<ChatForkInfoResult> {
    const { info, turns, index } = await forkSource(deps, payload.chatId, payload.turnId);
    const branches = await deps.branchesOf(info.cwd);
    if (branches === null) {
        return { repository: false, branches: [], branch: null, filesAfterTurn: false };
    }
    const tree = treeAfterTurn(turns, index);
    const filesAfterTurn = tree === null ? index === turns.length - 1 : await deps.treeExists(info.cwd, tree);
    const title = `${deps.titleFor(payload.chatId) ?? nameOf(deps, info.provider)} (fork)`;
    return { repository: true, branches, branch: freeBranch(branchSlug(title), new Set(branches)), filesAfterTurn };
}

/* What a chat on another machine reads first when it takes over this conversation up to a turn. */
export async function readHandoff(deps: ChatForkDeps, payload: ChatHandoffPayload): Promise<ChatHandoffResult> {
    const { info, items, turns, index, turn } = await forkSource(deps, payload.chatId, payload.turnId);
    return handoffText(itemsThrough(items, turn.id), {
        fromName: nameOf(deps, info.provider),
        originalId: payload.chatId,
        originalTitle: deps.titleFor(payload.chatId) ?? nameOf(deps, info.provider),
        where: standingWord(deps.locate(payload.chatId)),
        turnNumber: index + 1,
        totalTurns: turns.length,
        at: deps.now(),
        cwd: payload.remote.cwd,
        worktree: null,
        remote: { machine: payload.remote.machine }
    });
}

class UndoSteps {
    private readonly steps: Array<() => Promise<void>> = [];

    push(step: () => Promise<void>): void {
        this.steps.push(step);
    }

    async run(): Promise<void> {
        for (const step of this.steps.toReversed()) {
            await step().catch((e: unknown) => console.warn('Taking back a step of a fork failed:', errorText(e)));
        }
    }

    async guard<T>(work: () => Promise<T>, refusal: (error: unknown) => unknown = (error) => error): Promise<T> {
        try {
            return await work();
        } catch (error) {
            await this.run();
            throw refusal(error);
        }
    }
}

interface ForkFolder {
    files: ForkFiles;
    cwd: string;
    worktree?: Worktree;
}

/* The folder the fork works in: the original's, or a worktree of its own with the files of the turn put to it when asked. */
async function forkFolder(
    deps: ChatForkDeps,
    payload: ChatForkPayload,
    source: ForkSource,
    fork: { id: string; title: string; projectId: string },
    undo: UndoSteps
): Promise<ForkFolder> {
    const { cwd } = source.info;
    const branches = await deps.branchesOf(cwd);
    if (payload.worktree === undefined) {
        return { files: { kind: 'shared', repository: branches !== null }, cwd };
    }
    if (branches === null) {
        throw new ChatError('not-a-repository', `${cwd} is not in a git repository, so the fork cannot have a worktree`);
    }
    const tree = payload.filesAfterTurn === true ? await filesTree(deps, cwd, source.turns, source.index) : null;
    const named = payload.worktree.branch;
    if (named !== undefined && branches.includes(named)) {
        throw new ChatError('branch-exists', `The branch ${named} exists already; name another one`);
    }
    const want = named === undefined ? { fresh: branchSlug(fork.title) } : { branch: named };
    const made = await deps.addWorktree({ cwd, want, projectId: fork.projectId, nodeId: fork.id }).catch((error: unknown) => {
        throw new ChatError('worktree-failed', `The worktree for ${named ?? branchSlug(fork.title)} could not be made: ${errorText(error)}`);
    });
    undo.push(() => made.undo());
    if (tree !== null) {
        await undo.guard(() => deps.restoreTree(made.worktree.path, tree), cliRefusal);
    }
    return { files: { kind: 'worktree', path: made.cwd, branch: made.worktree.branch, afterTurn: tree !== null }, cwd: made.cwd, worktree: made.worktree };
}

/*
 * The CLI's own copy of the conversation up to the cut, and the session id the fork resumes it under. Null for an
 * agent that keeps the chat as a session it can only copy whole, when the cut is earlier, the chat has no session
 * yet or the agent copies none: the fork then reads the conversation as text.
 */
async function copyConversation(
    deps: ChatForkDeps,
    info: ChatInfo,
    cut: Cut,
    native: string | undefined,
    cwd: string,
    undo: UndoSteps
): Promise<string | null> {
    if (deps.provider(info.provider).sessions !== undefined) {
        return cut.last && info.agentSessionId !== null ? deps.forkSession({ source: info, cwd }) : null;
    }
    if (deps.provider(info.provider).threads !== undefined) {
        return deps.forkCodex({ source: info, at: native !== undefined ? { turnId: native } : cut.last ? null : { turns: cut.number }, cwd });
    }
    const agentSessionId = deps.newSessionId();
    const written = await deps.forkClaude({
        source: info,
        at: native !== undefined ? { lastUuid: native } : cut.last ? 'whole' : { turns: cut.number },
        newSessionId: agentSessionId,
        cwd
    });
    undo.push(() => written.undo());
    return agentSessionId;
}

/*
 * Snapshot the CLI conversation before creating its node or view, so mounting always finds a stable
 * thread. Failed setup rolls back everything except a Codex thread or an ACP session, which the fork has no request to delete.
 * `takesOver` makes a fork that goes on with the original's work (Continue on after a limit): it stands in
 * the original's group, growing it when it has no room, and gets the lines that point into the original.
 */
export async function forkChat(deps: ChatForkDeps, payload: ChatForkPayload, opener?: ForkOpener, takesOver = false): Promise<ChatForkResult> {
    if (deps.relocating?.(payload.chatId) === true) {
        throw new ChatError('chat-busy', 'The chat is being moved to a project; fork it once that is done');
    }
    const source = await forkSource(deps, payload.chatId, payload.turnId);
    const { info, turns, index, turn } = source;
    if (turn.state === 'running') {
        throw new ChatError('turn-running', 'That turn is still running; fork it once it ends');
    }
    const provider = payload.provider ?? info.provider;
    const switching = provider !== info.provider;
    const named = forkAccount(deps, payload.chatId, provider, payload.account, switching ? undefined : (info.account ?? info.provider));
    // Checked as named, before the default account becomes none: a turned-off default account is refused, also from a chat on it.
    requireAccount(deps, provider, payload.account === undefined ? undefined : named);
    const account = storedAccount(provider, named);
    const sameAccount = !switching && account === info.account;
    // Another CLI, or an account that cannot read the original's transcripts, reads the conversation as text instead.
    const asText = switching || (!sameAccount && deps.accounts?.canContinue(provider, info.account, account) !== true);
    // An ACP agent copies a whole session or none, which only the copy itself tells, so a chat without a session still forks.
    const copiesSessions = !asText && deps.provider(info.provider).sessions !== undefined;
    // A transcript that grows while it is copied is no copy of anything. Codex forks natively up to a named turn,
    // so a turn that ended before the running one is a stable cut.
    const nativeCut = !asText && deps.provider(info.provider).threads !== undefined && turns.slice(index + 1).some((later) => later.id === info.activeTurnId);
    if (info.activeTurnId !== null && !nativeCut) {
        throw new ChatError('chat-busy', 'The chat is working on a turn; fork it once that turn ends');
    }
    // A handoff copies only the thread, so a chat on a provider this machine lost can go on elsewhere.
    if (!forkable(deps, provider) || (!asText && !forkable(deps, info.provider))) {
        throw new ChatError('chat-unsupported', `${nameOf(deps, forkable(deps, provider) ? info.provider : provider)} has no chat that can be forked`);
    }
    if (!(await deps.installed()).includes(provider)) {
        throw new ChatError('provider-not-installed', `${nameOf(deps, provider)} is not installed on this machine`);
    }
    if (info.agentSessionId === null && !asText && !copiesSessions) {
        throw new ChatError('transcript-missing', `${nameOf(deps, info.provider)} never started a conversation in this chat, so there is nothing to fork`);
    }
    const place = deps.locate(payload.chatId);
    if (place === null) {
        throw new ChatError('chat-not-found', `${payload.chatId} is in no project this machine knows`);
    }

    const native = deps.provider(info.provider).threads !== undefined ? turn.native?.turnId : turn.native?.lastUuid;
    const cut: Cut = { turn, number: index + 1, total: turns.length, last: index === turns.length - 1, exact: native !== undefined };
    const originalTitle = deps.titleFor(payload.chatId) ?? nameOf(deps, info.provider);
    const title = clipText(payload.title ?? `${originalTitle} (fork)`, MAX_TITLE);
    const forkId = newId('chat', await deps.read(place.projectId));

    const undo = new UndoSteps();
    const folder = await forkFolder(deps, payload, source, { id: forkId, title, projectId: place.projectId }, undo);
    const { files, cwd } = folder;
    const agentSessionId = asText ? null : await undo.guard(() => copyConversation(deps, info, cut, native, cwd, undo), cliRefusal);
    // Without a copy of the CLI's own, the fork's agent reads the conversation as text in front of its first prompt.
    const handoff = agentSessionId === null;

    const now = deps.now();
    const original = { id: payload.chatId, title: originalTitle, where: standingWord(place) };
    const copied = itemsThrough(source.items, turn.id);
    const start = forkStart(deps, info, provider, switching, payload.selection, opener?.ceiling);
    let notes = forkNotes(cut, original, files);
    if (handoff) {
        const text = handoffText(
            copied,
            {
                fromName: nameOf(deps, info.provider),
                originalId: payload.chatId,
                originalTitle,
                where: original.where,
                turnNumber: cut.number,
                totalTurns: cut.total,
                at: now,
                cwd,
                worktree: files.kind === 'worktree' ? { branch: files.branch, afterTurn: files.afterTurn } : null
            },
            handoffBudget(start.contextWindow)
        );
        const to =
            switching || sameAccount
                ? nameOf(deps, provider)
                : `${nameOf(deps, provider)} under the account '${deps.accounts?.label(provider, account) ?? account}'`;
        notes = { note: switchNote(cut, original, files, { to, turns: text.turns, all: text.all }), preamble: text.text };
    }
    const forkInfo = forkInfoOf(info, {
        originalId: payload.chatId,
        forkId,
        provider,
        account,
        cwd,
        agentSessionId,
        switching,
        start,
        cut,
        now
    });
    // Said as a message from the original, so a client draws it under a chip that opens it.
    const note: ChatItem = {
        id: `note-fork-${now}`,
        kind: 'note',
        createdAt: now,
        turnId: null,
        level: 'info',
        text: `Forked from ${originalTitle} ${notes.note}`,
        message: { from: payload.chatId, title: originalTitle, text: `Forked ${notes.note}` }
    };
    const items: ChatItem[] = [...copied, note];
    undo.push(() => deps.deleteRecord(forkId));
    await undo.guard(async () => {
        // A handoff hands the new CLI the conversation as text, so the fork has nothing to compact until it went out.
        await deps.writeRecord(forkId, forkInfo, items, [notes.preamble], { historyOwed: handoff });
        const copiedIds = new Set(copied.map((item) => item.id));
        await deps.copySidecars(payload.chatId, forkId, { item: (itemId) => copiedIds.has(itemId), visual: visualKept(copied, turn) });
    });
    return undo.guard(() =>
        deps.mutate(place.projectId, (content) =>
            landFork(content, { deps, payload, place, forkId, forkInfo, title, provider, account, cwd, worktree: folder.worktree, opener, takesOver })
        )
    );
}

export async function forkForAgent(deps: ChatForkDeps, input: AgentForkInput, opener: ForkOpener): Promise<ChatForkResult & { title: string }> {
    const source = await deps.source(input.chatId);
    if (source === null) {
        throw new ChatError('not-a-chat', `${input.chatId} runs no chat on this machine, so there is no conversation to fork`);
    }
    const turnId = input.turnId ?? source.items.findLast((item) => item.kind === 'turn' && item.state !== 'running')?.id;
    if (turnId === undefined) {
        throw new ChatError('no-turn', `${input.chatId} has no finished turn to fork after yet`);
    }
    const result = await forkChat(
        deps,
        {
            chatId: input.chatId,
            turnId,
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.branch === undefined ? {} : { worktree: { branch: input.branch } })
        },
        opener
    );
    return { ...result, title: deps.titleFor(result.nodeId) ?? result.nodeId };
}

type ForkStart = { selection: ModelSelection; runtimeMode: RuntimeMode; contextWindow: number | null };

/* The model and mode the fork starts with: the original's, or the new CLI's starting point no wider than the original, and never wider than the agent that forks it. */
function forkStart(
    deps: ChatForkDeps,
    info: ChatInfo,
    provider: AgentKind,
    switching: boolean,
    selection: ModelSelection | undefined,
    ceiling: RuntimeMode | undefined
): ForkStart {
    const start = forkStartOf(deps, info, provider, switching, selection);
    return ceiling === undefined ? start : { ...start, runtimeMode: narrowerMode(start.runtimeMode, ceiling) };
}

function forkStartOf(deps: ChatForkDeps, info: ChatInfo, provider: AgentKind, switching: boolean, selection: ModelSelection | undefined): ForkStart {
    if (switching) {
        const point = deps.startingPoint(provider, selection);
        // Going on with another CLI is no way to be allowed more than the original was.
        return { ...point, runtimeMode: narrowerMode(point.runtimeMode ?? info.runtimeMode, info.runtimeMode) };
    }
    if (selection === undefined) {
        return { selection: info.selection, runtimeMode: info.runtimeMode, contextWindow: info.usage.contextWindow };
    }
    const point = deps.startingPoint(provider, selection);
    return { selection: point.selection, runtimeMode: info.runtimeMode, contextWindow: point.contextWindow ?? info.usage.contextWindow };
}

function forkInfoOf(
    info: ChatInfo,
    fork: {
        originalId: string;
        forkId: string;
        provider: AgentKind;
        account: string | undefined;
        cwd: string;
        agentSessionId: string | null;
        switching: boolean;
        start: ForkStart;
        cut: Cut;
        now: number;
    }
): ChatInfo {
    const {
        queue: _queue,
        suggestedTitle: _suggestedTitle,
        skills: _skills,
        resumeAt: _resumeAt,
        limit: _limit,
        account: _account,
        requests: _requests,
        ...kept
    } = info;
    return {
        ...kept,
        chatId: fork.forkId,
        provider: fork.provider,
        ...(fork.account === undefined ? {} : { account: fork.account }),
        cwd: fork.cwd,
        agentSessionId: fork.agentSessionId,
        ...(fork.switching ? { model: null, slashCommands: [] } : {}),
        selection: fork.start.selection,
        runtimeMode: fork.start.runtimeMode,
        status: 'idle',
        running: false,
        activeTurnId: null,
        // The turns before the cut are what fixes a chat to its CLI; what they cost stays the original's.
        usage: {
            ...info.usage,
            contextWindow: fork.start.contextWindow,
            contextTokens: 0,
            breakdown: undefined,
            costUsd: 0,
            turns: fork.cut.number,
            cacheTtlMs: undefined,
            cacheExpiresAt: undefined
        },
        forkOf: { chatId: fork.originalId, turnId: fork.cut.turn.id, at: fork.now },
        createdAt: fork.now
    };
}

/* The project as it is with the fork in it: a chat view after its origin, or a node beside the original on its canvas. */
async function landFork(
    content: ProjectContent,
    fork: {
        deps: ChatForkDeps;
        payload: ChatForkPayload;
        place: IndexedPlace;
        forkId: string;
        forkInfo: ChatInfo;
        title: string;
        provider: AgentKind;
        account: string | undefined;
        cwd: string;
        worktree: Worktree | undefined;
        opener: ForkOpener | undefined;
        takesOver: boolean;
    }
): Promise<ProjectMutation<ChatForkResult>> {
    const { deps, payload, place, forkId, forkInfo, title, provider, account, opener } = fork;
    if (idsInViews(content.views).has(forkId)) {
        throw new ChatError('fork-failed', 'Could not make the fork. Try again.');
    }
    opener?.recount();
    const nodeCwd = fork.cwd === place.folder ? undefined : fork.cwd;
    const answer = fork.worktree === undefined ? {} : { worktree: fork.worktree };
    const landed = () =>
        deps.recordFork(
            opener === undefined
                ? { projectId: place.projectId, nodeId: forkId, openedBy: payload.chatId, depth: deps.depthOf(payload.chatId) }
                : { projectId: place.projectId, nodeId: forkId, openedBy: opener.id, depth: opener.depth, ceiling: opener.ceiling }
        );
    // A hidden agent stands in no view, so its fork stands in none either and is the forking agent's, as hidden.
    if (opener !== undefined && deps.hideFork !== undefined && place.standing === 'hidden') {
        const node = agentNode({
            id: forkId,
            chat: true,
            kind: provider,
            kindName: nameOf(deps, provider),
            title,
            rect: { x: 0, y: 0, ...deps.nodeSize('chat') },
            cwd: nodeCwd,
            account
        });
        await deps.hideFork({ projectId: place.projectId, openedBy: opener.id, node: { ...node, kind: 'chat' } });
        await landed();
        return { content: null, result: { info: forkInfo, nodeId: forkId, viewId: forkId, edgeId: null, ...answer } };
    }
    // A view forks into a view unless a canvas is named; a node forks into a node unless a view is asked for.
    if (payload.asView === true || (place.canvasId === null && payload.viewId === undefined)) {
        const chat: ProjectChatView = {
            kind: 'chat',
            id: forkId,
            name: title,
            titleSource: 'user',
            node: { provider, providerFixed: true, ...(account === undefined ? {} : { account }), ...(nodeCwd === undefined ? {} : { cwd: nodeCwd }) }
        };
        // A chat of a design forks into a further chat of that design, which goes on with the files it knows.
        const design = place.canvasId === null ? chatHostOf(content.views, payload.chatId)?.view : undefined;
        if (design !== undefined && isDesignView(design)) {
            return {
                content: { ...content, views: withDesignChat(content.views, design.id, { id: forkId, name: title, node: chat.node }) },
                result: { info: forkInfo, nodeId: forkId, viewId: design.id, edgeId: null, ...answer },
                landed
            };
        }
        return {
            content: { ...content, views: withView(content.views, chat, originViewOf(content, place, payload.chatId)) },
            result: { info: forkInfo, nodeId: forkId, viewId: forkId, edgeId: null, ...answer },
            landed
        };
    }
    // A chat of a design node forks into a further chat of that node, the way one of a design view does.
    const designNode = place.canvasId !== null && payload.viewId === undefined ? designNodeOf(content, place.canvasId, payload.chatId) : null;
    if (designNode !== null) {
        const later = {
            id: forkId,
            name: title,
            node: { provider, providerFixed: true, ...(account === undefined ? {} : { account }), ...(nodeCwd === undefined ? {} : { cwd: nodeCwd }) }
        };
        return {
            content: { ...content, views: withDesignChat(content.views, designNode.id, later) },
            result: { info: forkInfo, nodeId: forkId, viewId: place.canvasId!, edgeId: null, ...answer },
            landed
        };
    }
    const canvas = forkCanvas(content, place, payload);
    if (canvas.nodes.length + 1 > MAX_CANVAS_NODES) {
        throw new ChatError('canvas-full', `${canvas.name} already holds the ${MAX_CANVAS_NODES} nodes a canvas may hold`);
    }
    const anchor = place.canvasId === null ? null : (canvas.nodes.find((node) => node.id === payload.chatId) ?? null);
    const size = deps.nodeSize('chat');
    const group = fork.takesOver && anchor !== null ? (containersOf(canvas.nodes).get(anchor.id) ?? null) : null;
    const inGroup = group === null ? null : placeInGroup(group, groupMembers(group, canvas.nodes), size);
    const rect = inGroup?.rect ?? placeFree(canvas.nodes, size, anchor);
    const node = agentNode({ id: forkId, chat: true, kind: provider, kindName: nameOf(deps, provider), title, rect, cwd: nodeCwd, account });
    const edges: ProjectEdge[] = [];
    if (anchor) {
        edges.push({ id: newId('edge', content, [forkId]), from: anchor.id, to: forkId, label: 'context' });
    }
    // The fork does what the original did, so whatever reached the original reaches the fork too.
    for (const into of fork.takesOver && anchor ? canvas.edges.filter((edge) => edge.to === anchor.id && edge.from !== forkId) : []) {
        edges.push({ ...into, id: newId('edge', content, [forkId, ...edges.map((edge) => edge.id)]), to: forkId });
    }
    const nodes = [...canvas.nodes.map((candidate) => (candidate.id === group?.id ? grownGroup(candidate, inGroup, forkId) : candidate)), node];
    return {
        content: {
            ...content,
            views: content.views.map((view) =>
                view.id === canvas.id
                    ? {
                          ...canvas,
                          nodes: joinGroupUnder({ nodes, texts: canvas.texts }, forkId),
                          edges: [...canvas.edges, ...edges]
                      }
                    : view
            )
        },
        result: { info: forkInfo, nodeId: forkId, viewId: canvas.id, edgeId: edges[0]?.id ?? null, ...answer },
        landed
    };
}

/*
 * The account a fork starts under. One a person named goes through the original's project, which
 * refuses one it turned off. Without one the fork keeps the original's account while it stays with its
 * CLI, unless the project turned that off; another CLI starts where the project and the order say.
 */
function forkAccount(deps: ChatForkDeps, chatId: string, kind: AgentKind, named: string | undefined, kept: string | undefined): string | undefined {
    const opening = deps.accounts?.opening;
    if (opening === undefined) {
        return named ?? kept;
    }
    if (named !== undefined || kept === undefined) {
        return opening(chatId, kind, named) ?? named;
    }
    try {
        return opening(chatId, kind, kept) ?? kept;
    } catch (e) {
        if (e instanceof AccountError && e.code === 'account-off-in-project') {
            return opening(chatId, kind, undefined);
        }
        throw e;
    }
}

function requireAccount(deps: ChatForkDeps, kind: AgentKind, account: string | undefined): void {
    if (account === undefined) {
        return;
    }
    if (deps.accounts) {
        deps.accounts.require(kind, account);
        return;
    }
    // Without accounts the default one still starts, named or not.
    if (storedAccount(kind, account) !== undefined) {
        throw new AccountError('account-unavailable', `The account '${account}' is not available on this machine: it keeps no accounts.`);
    }
}

/*
 * The tree a worktree fork puts its files to, checked before anything is made (the files after the
 * turn, or the folder as it is now for a last turn whose tree was never taken). A tree git collected
 * is refused, so the dialog can offer the fork from HEAD instead.
 */
async function filesTree(deps: ChatForkDeps, cwd: string, turns: readonly ChatTurnItem[], index: number): Promise<string | null> {
    const tree = treeAfterTurn(turns, index);
    if (tree === null) {
        if (index === turns.length - 1) {
            return await deps.takeTree(cwd);
        }
        throw new ChatError('checkpoint-missing', 'The files of this turn were not saved, so the fork starts from the latest commit');
    }
    if (!(await deps.treeExists(cwd, tree))) {
        throw new ChatError('checkpoint-missing', 'The files of this turn are no longer in the repository, so the fork starts from the latest commit');
    }
    return tree;
}

/* The view a fork that is a view is listed after (the original itself, or the canvas the original stands on). */
function originViewOf(content: ProjectContent, place: IndexedPlace, chatId: string): string {
    if (place.canvasId === null) {
        const host = chatHostOf(content.views, chatId);
        if (host === null) {
            throw new ChatError('chat-not-found', `${chatId} left the project while the fork was made`);
        }
        return host.view.id;
    }
    const view = content.views.find((candidate) => candidate.id === place.canvasId);
    if (view === undefined || !isCanvasView(view) || !view.nodes.some((node) => nodeChats(node).some((chat) => chat.id === chatId))) {
        throw new ChatError('chat-not-found', `${chatId} left the project while the fork was made`);
    }
    return place.canvasId;
}

/* The design node on this canvas that holds the chat, as its own or a later one; null for a chat that is a node of its own. */
function designNodeOf(content: ProjectContent, canvasId: string, chatId: string): ProjectNode | null {
    const view = content.views.find((candidate) => candidate.id === canvasId);
    if (view === undefined || !isCanvasView(view)) {
        return null;
    }
    return view.nodes.find((node) => node.kind === 'design' && nodeChats(node).some((chat) => chat.id === chatId)) ?? null;
}

/* The canvas the fork lands on (the one the original stands on, else the one the payload names for a chat that is a view). */
function forkCanvas(content: ProjectContent, place: IndexedPlace, payload: ChatForkPayload): ProjectCanvasView {
    const id = place.canvasId ?? payload.viewId;
    const canvas = content.views.find((view) => view.id === id);
    if (!canvas || !isCanvasView(canvas)) {
        throw new ChatError('not-on-a-canvas', `${id ?? 'That view'} is not a canvas of this project`);
    }
    if (place.canvasId !== null && !canvas.nodes.some((node) => node.id === payload.chatId)) {
        throw new ChatError('chat-not-found', `${payload.chatId} left its canvas while the fork was made`);
    }
    return canvas;
}

export function chatForkDeps(wiring: {
    chats: ChatManager;
    host: {
        starts: Pick<AgentHost['starts'], 'installedAgents' | 'provider'>;
        projects: Pick<ProjectHost, 'locate' | 'read' | 'mutate'>;
        machine: Pick<MachineHost, 'nodeSize'>;
    };
    titleFor(id: string): string | null;
    lineage: Pick<AgentLineageStore, 'depthOf' | 'put'>;
    hiddenAgents?: Pick<HiddenAgentStore, 'put'>;
    worktrees?: Pick<Worktrees, 'add' | 'addFresh' | 'remove' | 'branches' | 'sets'>;
    checkpoints?: Pick<Checkpoints, 'take' | 'exists' | 'restore'>;
}): ChatForkDeps {
    const { hiddenAgents } = wiring;
    return {
        source: (chatId) => wiring.chats.core.readChat(chatId),
        installed: () => wiring.host.starts.installedAgents(),
        provider: (kind) => wiring.host.starts.provider(kind),
        relocating: (chatId) => wiring.chats.core.isRelocating(chatId),
        startingPoint: (provider, selection) => wiring.chats.core.startingPoint(provider, selection),
        locate: (id) => wiring.host.projects.locate(id),
        titleFor: (id) => wiring.titleFor(id),
        read: (projectId) => wiring.host.projects.read(projectId),
        mutate: (projectId, apply) => wiring.host.projects.mutate(projectId, apply),
        depthOf: (nodeId) => wiring.lineage.depthOf(nodeId),
        nodeSize: (kind) => wiring.host.machine.nodeSize(kind),
        recordFork: (record) => wiring.lineage.put(record.ceiling === undefined ? { ...record, agent: true, relation: 'fork' } : { ...record, agent: true }),
        ...(hiddenAgents ? { hideFork: (agent: HiddenAgent) => hiddenAgents.put(agent) } : {}),
        forkClaude: ({ source, at, newSessionId, cwd }) =>
            forkClaudeTranscript({
                projectsDir: wiring.chats.core.claudeProjectsDirOf(source),
                cwd: source.cwd,
                sessionId: source.agentSessionId ?? '',
                at,
                forkCwd: cwd,
                newSessionId
            }),
        forkCodex: ({ source, at, cwd }) => {
            const tier = codexServiceTier(source.selection);
            const threads = wiring.host.starts.provider(source.provider).threads;
            if (threads === undefined) {
                throw new ChatError('chat-unsupported', `${source.provider} keeps no threads that can be forked`);
            }
            return threads.fork(wiring.chats.core.threadProcess(source), {
                threadId: source.agentSessionId ?? '',
                at,
                options: {
                    cwd,
                    model: source.selection.model,
                    ...(tier === null ? {} : { serviceTier: tier }),
                    ...codexThreadOptions(source.runtimeMode)
                }
            });
        },
        forkSession: async ({ source, cwd }) => {
            const sessions = wiring.host.starts.provider(source.provider).sessions;
            return sessions === undefined ? null : sessions.fork(wiring.chats.core.threadProcess(source), { sessionId: source.agentSessionId ?? '', cwd });
        },
        branchesOf: async (folder) => (wiring.worktrees ? wiring.worktrees.branches(folder).catch(() => null) : null),
        addWorktree: async ({ cwd, want, projectId, nodeId }) => {
            if (!wiring.worktrees) {
                throw new ChatError('not-a-repository', 'This machine makes no worktrees');
            }
            const worktrees = wiring.worktrees;
            if ((await worktrees.sets.holding(cwd)) !== null) {
                throw new ChatError(
                    'worktree-several-repos',
                    'The chat works in a worktree of every repository, and a fork into one is not made yet; fork without a worktree'
                );
            }
            // A chat in a subfolder of the repository goes on in the same subfolder of the worktree.
            const prefix = ((await git(['rev-parse', '--show-prefix'], cwd)) ?? '').trim();
            const origin = { madeBy: 'fork' as const, projectId, nodeId };
            const worktree = 'branch' in want ? (await worktrees.add(cwd, want.branch, origin)).worktree : await worktrees.addFresh(cwd, want.fresh, origin);
            return {
                worktree,
                cwd: prefix === '' ? worktree.path : join(worktree.path, prefix).replace(/\/$/, ''),
                // Made a moment ago by this fork, and only taken back because the fork itself was refused.
                undo: async () => {
                    await worktrees.remove(cwd, worktree.path, { force: true });
                }
            };
        },
        treeExists: async (cwd, tree) => (wiring.checkpoints ? wiring.checkpoints.exists(cwd, tree) : false),
        takeTree: async (cwd) => (wiring.checkpoints ? wiring.checkpoints.take(cwd) : null),
        restoreTree: async (cwd, tree) => {
            if (!wiring.checkpoints) {
                throw new ChatError('checkpoint-missing', 'The files of this turn were not saved, so the fork cannot start from it');
            }
            await wiring.checkpoints.restore(cwd, tree);
        },
        writeRecord: (chatId, info, items, preambles, options) => wiring.chats.core.writeRecord(chatId, info, items, preambles, options),
        deleteRecord: async (chatId) => {
            await wiring.chats.core.deleteRecord(chatId);
        },
        copySidecars: (fromChatId, toChatId, kept) => wiring.chats.core.copySidecars(fromChatId, toChatId, kept),
        newSessionId: () => randomUUID(),
        now: () => Date.now(),
        accounts: {
            require: (kind, account) => wiring.chats.core.requireAccount(kind, account),
            opening: (chatId, kind, named) => wiring.chats.core.openingAccount(chatId, kind, named),
            canContinue: (kind, from, to) => wiring.chats.core.canContinue(kind, from, to),
            label: (kind, account) => wiring.chats.core.accountLabel(kind, account)
        }
    };
}
