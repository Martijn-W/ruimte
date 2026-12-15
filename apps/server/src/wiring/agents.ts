import { resolve } from 'node:path';
import { AttachmentStore, BookmarkStore, ChatCore, ChatStore, ClaudeTitleReader, VisualStore } from '@adecore/agents/chat';
import { AgentLineageStore, NoticeNotes, NoticeStore, TaskStore, restartBackgroundLimits, unshownNotes, type Clock } from '@adecore/agents/coordination';
import { homeFolder } from '@ruimte/service/home';
import { PendingPromptStore } from '../agent-calls/pending-prompts.ts';
import { AgentStore } from '../agents/agent-store.ts';
import { CodexTitleReader } from '../agents/codex-title.ts';
import type { Area } from '../area.ts';
import { artifactReport } from '../artifacts/artifact-report.ts';
import { bestEffort } from '../best-effort.ts';
import { ChatManager } from '../chat/chat-manager.ts';
import { MoveJournal } from '../chat/move-journal.ts';
import { ruimteUiSources } from '../chat/ui-sources.ts';
import type { ComputerUse } from '../computer/computer-use.ts';
import { ComputerUseStore } from '../computer/store.ts';
import { ContextStore } from '../context/context-store.ts';
import { withForkOrigin } from '../context/fork-origin.ts';
import { MESSAGE_WORDS, renderNotice } from '../context/notices.ts';
import { openedChildSource } from '../context/opened-child.ts';
import { hasDatabaseConnections } from '../database/connection-store.ts';
import type { MachineHome } from '../disk/machine-home.ts';
import type { EndpointIdentity } from '../endpoint-id.ts';
import { errorText } from '../error-text.ts';
import type { Checkpoints } from '../git/checkpoints.ts';
import { fileChange } from '../git/diff.ts';
import { readLog } from '../git/log.ts';
import { NodeLifecycle } from '../node-lifecycle.ts';
import { OutboxStore } from '../outbox/outbox.ts';
import { agentChatOpening } from '../outbox/start-agent.ts';
import { restartConnectPeers } from '../peer/giver/connect-peer.ts';
import { OneShotPlace } from '../peer/worker/one-shot-place.ts';
import { PlanStore } from '../plans/plan-store.ts';
import { grantedFolders } from '../projects/added-folders.ts';
import { projectAccountChooser } from '../projects/project-accounts.ts';
import { standsOffCanvas } from '../projects/project-index.ts';
import { ProjectProposals } from '../projects/project-proposals.ts';
import { referenced } from '../projects/references.ts';
import { UntrustedFolders } from '../projects/untrusted.ts';
import { personShell } from '../pty/pty.ts';
import { routineReport } from '../routines/routine-report.ts';
import { CommandApprovals } from '../sessions/command-approvals.ts';
import { SessionManager } from '../sessions/manager.ts';
import { ModeApprovals, personModeOf } from '../sessions/mode-approvals.ts';
import { prepareShellIntegration, type ShellEnvironment } from '../sessions/shell-integration.ts';
import { SnapshotStore, scheduleSnapshots, type SnapshotSchedule } from '../sessions/snapshot-store.ts';
import { ShortTextModels } from '../short-text/model.ts';
import { RUIMTE_SKILLS } from '../skills/catalog.ts';
import { RuimteSkills } from '../skills/ruimte-skills.ts';
import { withSkillTitlesRead } from '../skills/skill-note.ts';
import { wakefulClock } from '../timers.ts';
import { agentBounds } from './agent-bounds.ts';
import { wakeForWaitingMessages } from './agent-messages.ts';
import type { AgentWorkBundle } from './agent-work.ts';
import type { ArtifactsBundle } from './artifacts.ts';
import type { DatabasesBundle } from './databases.ts';
import type { DevicesBundle } from './devices.ts';
import type { ExtensionsBundle } from './extensions.ts';
import type { GitBundle } from './git.ts';
import type { LaunchesBundle } from './launches.ts';
import { OutboxLink } from './outbox.ts';
import type { ProjectsBundle } from './projects.ts';
import type { ProvidersBundle } from './providers.ts';
import type { RoutinesBundle } from './routines.ts';
import type { DaemonRuntime } from './runtime.ts';
import type { DaemonSeams } from './seams.ts';
import type { UsageBundle } from './usage.ts';

const CHAT_UNLOAD_AFTER_MS = 10 * 60_000;
// Longer than the unload: a chat on screen is one a person may type in again any moment.
const CHAT_PROCESS_IDLE_MS = 30 * 60_000;

/* What the daemon keeps for agents across a restart, loaded before anything can take from it. */
export interface AgentStores {
    /* What happens to a node, which every store that keeps something per node subscribes to where it is wired. */
    lifecycle: NodeLifecycle;
    shellEnvironment: ShellEnvironment;
    snapshots: SnapshotStore;
    prompts: PendingPromptStore;
    lineage: AgentLineageStore;
    notices: NoticeStore;
    outbox: OutboxStore;
    tasks: TaskStore;
    commandApprovals: CommandApprovals;
    modeApprovals: ModeApprovals;
    computerStore: ComputerUseStore;
    /* The chat moves under way, which the next start finishes. */
    chatMoves: MoveJournal;
}

export async function loadAgentStores(home: string, clock: Clock): Promise<AgentStores> {
    // Loaded before anything can take from them, so a restart keeps a node's first prompt, the count of
    // agents an agent opened, a waiting message, an owed start, a task's wake, an approval and a chat move.
    const snapshots = new SnapshotStore(home);
    const prompts = new PendingPromptStore(home);
    const lineage = new AgentLineageStore(home);
    const notices = new NoticeStore(home, () => clock.now());
    const outbox = new OutboxStore(home);
    const tasks = new TaskStore(home);
    const commandApprovals = new CommandApprovals(home);
    const modeApprovals = new ModeApprovals(home);
    const computerStore = new ComputerUseStore(home);
    const chatMoves = new MoveJournal(home);
    // Each store reads a file of its own, so they load side by side.
    const [shellEnvironment] = await Promise.all([
        prepareShellIntegration(home),
        prompts.load(),
        lineage.load(),
        notices.load(),
        outbox.load().then(async () => {
            await restartBackgroundLimits(outbox, clock.now());
            await restartConnectPeers(outbox, clock.now());
        }),
        tasks.load(),
        commandApprovals.load(),
        modeApprovals.load(),
        computerStore.load(),
        chatMoves.load()
    ]);
    return {
        lifecycle: new NodeLifecycle(),
        shellEnvironment,
        snapshots,
        prompts,
        lineage,
        notices,
        outbox,
        tasks,
        commandApprovals,
        modeApprovals,
        computerStore,
        chatMoves
    };
}

/* What the agents reach that is wired after them, asked only once a session or a chat runs. */
interface AgentsLater {
    projects(): ProjectsBundle;
    git(): GitBundle;
    devices(): DevicesBundle;
    databases(): DatabasesBundle;
    launches(): LaunchesBundle;
    usage(): UsageBundle;
    work(): AgentWorkBundle;
    artifacts(): ArtifactsBundle;
    routines(): RoutinesBundle;
    extensions(): ExtensionsBundle;
}

interface AgentsInput {
    runtime: DaemonRuntime;
    identity: EndpointIdentity;
    stores: AgentStores;
    providers: ProvidersBundle;
    computer: ComputerUse;
    machineHome: MachineHome;
    seams: Pick<DaemonSeams, 'clock' | 'env' | 'pty' | 'chatSpawn' | 'git' | 'nameChat' | 'observers' | 'skillDisk'>;
    later: AgentsLater;
}

/* The terminals and chats, and what an agent in one of them reads. */
export interface AgentsBundle {
    sessions: SessionManager;
    snapshotSchedule: SnapshotSchedule;
    // The generic chats, which most of the daemon reads and drives, and Ruimte's own part over them.
    chats: ChatCore;
    chatManager: ChatManager;
    context: ContextStore;
    outboxLink: OutboxLink;
    attachments: AttachmentStore;
    checkpoints: Checkpoints;
    plans: PlanStore;
    bookmarks: BookmarkStore;
    visuals: VisualStore;
    /* What came from another machine, which never runs on the configuration of the files it sent. */
    untrusted: UntrustedFolders;
    /* The suggestions of agents in Chats to become a project, which a person answers. */
    proposals: ProjectProposals;
    /* Where a one-shot CLI run works, so a folder from another machine never lends it its configuration. */
    oneShot: OneShotPlace;
    /* The model a person picked for the machine's short texts: chat titles, commit messages and conflict proposals. */
    textModels: ShortTextModels;
    /* The skills Ruimte ships, placed under the machine's home for the CLIs to read. */
    skills: RuimteSkills;
    /* Refuses a directory an agent node may not start in, at every start. */
    startCwd(nodeId: string, cwd: string): Promise<void>;
    /* A bearer token speaks for a terminal session or a chat, for reading context and for agent commands alike. */
    targetForToken(token: string): string | null;
    /* What a terminal's agent hears the moment it can: taken here, so whichever channel gets there first is the only one that delivers it. */
    messagesFor(targetId: string): string[];
}

export async function wireAgents({ runtime, identity, stores, providers, computer, machineHome, seams, later }: AgentsInput): Promise<AgentsBundle> {
    const { config } = runtime;
    const { clock } = seams;
    const { snapshots, prompts, lineage, notices, outbox, tasks, commandApprovals, modeApprovals } = stores;
    const index = () => later.projects().store.index;
    const folderOf = (nodeId: string): string | null => index().locate(nodeId)?.folder ?? null;
    const projectAccount = projectAccountChooser({
        projectOf: (id) => index().locate(id)?.projectId ?? null,
        accountsOf: (projectId) => index().accountsOf(projectId),
        providerAccounts: providers.accounts,
        limits: () => later.usage().limits.snapshot(),
        now: () => clock.now()
    });
    const bounds = agentBounds({
        commandApprovals,
        ceilingOf: (nodeId) => lineage.ceilingOf(nodeId),
        startedBy: (nodeId) => lineage.startedBy(nodeId),
        madeByAgent: (nodeId) => lineage.madeBy(nodeId) !== null,
        folderOf,
        worktreePaths: (folder) => later.git().checkouts.paths(folder)
    });
    const untrusted = new UntrustedFolders({
        lineage,
        folders: () => later.projects().store.peers.worktreeFolders(),
        cwdOf: (nodeId) => chats.get(nodeId)?.info.cwd ?? sessions.get(nodeId)?.cwd ?? null
    });
    const oneShot = new OneShotPlace(config.home, untrusted);
    const textModels = new ShortTextModels({
        choice: () => identity.textModel,
        registry: providers.providers,
        accounts: providers.accounts,
        cwdFor: (folder) => oneShot.cwdFor(folder)
    });
    const proposals = new ProjectProposals({
        chats: { hold: (chatId, key) => void chats.holdForPerson(chatId, key), release: (chatId, key) => chats.releaseHold(chatId, key) },
        answered: (chatId, wake) =>
            void outboxLink.oweAnswer(chatId, wake).catch((e: unknown) => console.error(`Owing the answer of a card failed: ${errorText(e)}`))
    });
    stores.lifecycle.on('closed', (chatId) => proposals.forget(chatId));
    const messagesFor = (targetId: string): string[] => notices.take(targetId).map(renderNotice);
    // A CLI names its session from the prompt it got, so a skill Ruimte ships reads as its title there too.
    const readTitle = (title: string | null): string | null => (title === null ? null : withSkillTitlesRead(title, RUIMTE_SKILLS));
    // One reader for chats and terminals, so a transcript both look at is only read on from where either stopped.
    const claudeReader = new ClaudeTitleReader();
    const codexReader = new CodexTitleReader();
    const claudeTitles = {
        forSession: async (agentSessionId: string, projectsDir: string, cwd: string) =>
            readTitle(await claudeReader.forSession(agentSessionId, projectsDir, cwd)),
        forTranscript: async (path: string) => readTitle(await claudeReader.forTranscript(path))
    };
    const sessions = new SessionManager({
        adapter: seams.pty,
        env: seams.env,
        personShell: () => personShell(identity.terminalShell),
        shellEnvironment: stores.shellEnvironment,
        snapshots,
        agents: new AgentStore(config.home),
        hookUrl: runtime.hookUrl,
        contextUrl: runtime.contextUrl,
        contextFor: (sessionId) => context.list(sessionId),
        // Only a chat starts with a brief, which a routine run gives; a terminal hears the prompt alone.
        firstPrompt: async (sessionId) => (await prompts.take(sessionId))?.prompt ?? null,
        firstNotices: messagesFor,
        depthOf: (sessionId) => lineage.depthOf(sessionId),
        standalone: (sessionId) => standsOffCanvas(index().locate(sessionId)),
        computerUse: () => computer.usable,
        reachOpenProjects: () => identity.reachOpenProjects,
        commands: bounds.commands,
        modeCeiling: bounds.modeCeiling,
        personMode: (sessionId) => {
            const folder = folderOf(sessionId);
            return personModeOf(folder === null ? null : modeApprovals.modeOf(folder, sessionId), chats.composerPreferences.terminalMode());
        },
        checkCwd: bounds.checkCwd,
        claudeTitles,
        codexTitles: { forThread: async (threadId, index) => readTitle(await codexReader.forThread(threadId, index)) },
        accounts: providers.accounts,
        openingAccount: (sessionId, kind, named) => projectAccount(sessionId, kind, named)?.account ?? named ?? providers.accounts.defaultFor(kind),
        providers: providers.providers
    });
    // Asked while the stores load; a CLI that needs it for a terminal line waits for the answer there.
    void Promise.all(providers.providers.kinds().map((kind) => providers.providers.get(kind).terminal?.prepare?.()));
    const snapshotSchedule = scheduleSnapshots(sessions, snapshots);
    const targetForToken = (token: string): string | null => sessions.sessionIdForToken(token) ?? chatManager.chatIdForToken(token);
    const context: ContextStore = new ContextStore({
        sources: (targetId) =>
            withForkOrigin(targetId, index().sourcesFor(targetId), {
                forkedFrom: (id) => lineage.forkedFrom(id),
                forksOf: (id) => lineage.forksOf(id),
                locate: (id) => index().locate(id),
                titleFor: (id) => index().titleFor(id),
                viewsOf: (projectId) => index().viewsOf(projectId)
            }),
        referenced: (targetId) => referenced(chats.get(targetId)?.thread.list() ?? [], (id) => index().referenceBeside(targetId, id)),
        opened: (targetId, sourceId) =>
            openedChildSource(targetId, sourceId, { startedBy: (id) => lineage.startedBy(id), agentSource: (id) => index().agentSource(id) }),
        terminalText: (sessionId) => sessions.get(sessionId)?.plainText() ?? Promise.resolve(null),
        // A chat no window read for a while is out of memory, so its record answers; reading it starts no CLI.
        chat: async (chatId) => {
            const held = chats.get(chatId);
            return held ? { items: held.thread.list(), info: held.info } : await chats.readChat(chatId);
        },
        now: () => clock.now(),
        extensionNode: (extension, type, data) => later.extensions().nodeText(extension, type, data),
        browserPage: (browserId) => later.devices().browserDriver.read(browserId),
        devices: () => later.devices().devices.list(),
        chatPlans: (chatId) => plans.read(chatId),
        subagentItems: (chatId, toolUseId) => chats.subagentItems(chatId, toolUseId),
        drawingElements: (viewId) => later.projects().drawings.elementsOf(viewId),
        diagramDocument: async (targetId, viewId, projectId) => {
            const project = projectId ?? index().locate(targetId)?.projectId;
            return project ? later.projects().diagrams.read(project, viewId) : null;
        },
        canvasOf: (targetId) => index().canvasOf(targetId),
        artifactReport: async (targetId, artifact, projectId) => {
            const project = projectId ?? index().locate(targetId)?.projectId;
            return project ? artifactReport(later.artifacts().artifacts, project, artifact) : null;
        },
        routineReport: async (targetId, routineId, projectId) => {
            const project = projectId ?? index().locate(targetId)?.projectId;
            return project ? routineReport(later.routines().routines, project, routineId) : null;
        }
    });
    const outboxLink = new OutboxLink({
        outbox,
        projectOf: (id) => index().locate(id)?.projectId ?? null,
        clock: wakefulClock(clock),
        observers: seams.observers
    });
    const attachments = new AttachmentStore(config.home);
    const checkpoints = seams.git.checkpoints(config.home, machineHome);
    const plans = new PlanStore(config.home, { now: () => clock.now() });
    const bookmarks = new BookmarkStore(config.home);
    const visuals = new VisualStore(config.home, attachments);
    const skills = new RuimteSkills(homeFolder(config.home, 'skills'), RUIMTE_SKILLS, seams.skillDisk);
    // Before any chat opens, so its first prompt already points at the files; a machine that cannot write them hands the text.
    await bestEffort('Placing the skills Ruimte ships', skills.place());
    // A microtask: a queue is taken in the middle of building a prompt, which a thread write must not cut into.
    notices.onSettled((chatId, settled, state) => queueMicrotask(() => chats.settleMessages(chatId, settled, state)));
    const chatManager: ChatManager = new ChatManager({
        providers: providers.providers,
        intelligentUi: ruimteUiSources({
            place: (chatId) => index().locate(chatId),
            node: (id) => {
                const place = index().locate(id);
                return !place || index().isHiddenChat(id)
                    ? null
                    : {
                          projectId: place.projectId,
                          canvasId: place.canvasId,
                          title: index().titleFor(id) ?? id,
                          hidden: later.projects().store.hiddenAgents.get(id) !== undefined
                      };
            },
            worktreePaths: (folder) => later.git().checkouts.paths(folder),
            gitStatus: (cwd) => later.git().statuses.status(cwd),
            gitLog: readLog,
            // A checkout may hold the home, so the file is judged where it really lies before git reads it.
            gitDiff: async (root, path, options) => {
                await machineHome.refuse(root);
                await machineHome.refuseHolding(resolve(root, path));

                return await fileChange(root, path, options);
            },
            launches: (projectId) => later.launches().agentHost.list(projectId),
            tasks: (chatId) => tasks.ofParent(chatId),
            databases: () => later.databases().agents
        }),
        store: new ChatStore(config.home, { attachments }),
        // A chat no window shows and that has nothing under way holds its whole thread, and an idle CLI, for nobody; its record has the thread.
        unloadAfterMs: CHAT_UNLOAD_AFTER_MS,
        // A chat on screen keeps its thread and lets go of an idle CLI, or a canvas of chats holds a process each for as long as it is open.
        releaseProcessAfterMs: CHAT_PROCESS_IDLE_MS,
        attachments,
        checkpoints,
        contextUrl: runtime.contextUrl,
        spawn: seams.chatSpawn,
        env: seams.env,
        // A turn reports what is left of its plan in passing; that belongs to the machine's numbers.
        onLimits: (update) => {
            seams.observers.limits(update);
            later.usage().limits.applyLive(update);
        },
        claudeTitles,
        // One one-shot call per chat of a CLI that names nothing itself (Codex, Grok, ...), on that CLI first.
        // The machine's text model, when a person picked one, names every new chat; else that CLI first.
        titlePolicy: () => textModels.titlePolicy(),
        nameChat: (provider, base) => {
            // A skill Ruimte ships reads as its title, so a chat started with `$ruimte-design` is not named after Ruimte.
            const input = { ...base, prompt: withSkillTitlesRead(base.prompt, RUIMTE_SKILLS), answer: withSkillTitlesRead(base.answer, RUIMTE_SKILLS) };
            return textModels.title(input, async () => seams.nameChat(providers.providers, provider, { ...input, cwd: await oneShot.cwdFor(input.cwd) }));
        },
        onInterruptedRun: outboxLink.onInterruptedRun,
        lostWork: (chatId, lost) => outboxLink.oweLostWork(chatId, lost, tasks.openFor(chatId) !== undefined),
        facts: {
            projectAccount,
            depthOf: (chatId) => lineage.depthOf(chatId),
            computer: () => computer.usable,
            reachOpenProjects: () => identity.reachOpenProjects,
            visualReplies: () => identity.visualReplies,
            promptSuggestions: () => identity.promptSuggestions,
            grantedFolders: (chatId, cwd) => {
                const place = index().locate(chatId);
                const git = later.git();

                if (place === null) {
                    return [];
                }

                const set = git.worktrees.sets.holdingKnown(cwd);

                return grantedFolders(
                    git.addedFolders.of(place.projectId),
                    place.folder,
                    cwd,
                    set === null ? null : { path: set.path, members: set.record.members }
                );
            },
            databases: (chatId) => {
                const folder = index().locate(chatId)?.folder;
                return folder !== undefined && hasDatabaseConnections(folder);
            },
            modeCeiling: bounds.modeCeiling,
            peerChat: (chatId) => untrusted.node(chatId),
            checkCwd: bounds.checkCwd,
            projectFolder: folderOf,
            holdsProject: async (chatId, clientId) => {
                const place = index().locate(chatId);
                return place !== null && later.projects().store.holdsFolder(clientId, place.folder);
            },
            contextSources: (chatId) => context.list(chatId),
            reference: (chatId, id) => index().referenceBeside(chatId, id) ?? (identity.reachOpenProjects ? index().referenceElsewhere(chatId, id) : null),
            standalone: (chatId) => standsOffCanvas(index().locate(chatId)),
            inlineChat: (chatId) => index().isHiddenChat(chatId),
            design: (chatId) => index().designOf(chatId),
            turnEnded: (chatId, state) => {
                void stores.lifecycle.emit('turnEnded', chatId, state);
                if (index().designOf(chatId) !== null) {
                    void later.projects().store.settleDesignsAfterTurn(chatId);
                }

                void wakeForWaitingMessages(notices, chatId, state, index().locate(chatId)?.projectId ?? null, (projectId, work) =>
                    outboxLink.enqueue(projectId, chatId, work)
                );
            },
            openingAgent: agentChatOpening(outbox, (provider) => chats.composerPreferences.for(provider)),
            messageNotes: (chatId) => new NoticeNotes(notices, chatId, MESSAGE_WORDS),
            // The other reader: what a chat has to show a person in its thread, which is never taken from the model.
            unshownMessages: (chatId) => unshownNotes(notices, chatId, MESSAGE_WORDS),
            firstPrompt: (chatId) => prompts.take(chatId),
            taskRows: (chatId) => tasks.ofParent(chatId),
            dropWakes: (chatId) => tasks.dropWake(chatId),
            endChildren: (chatId) => later.work().endChildren.stopNode(chatId, 'a person cleared this chat'),
            endedAt: (chatId) => lineage.endedAt(chatId),
            skills: () => skills.placed(),
            skillsFolder: () => skills.folder()
        },
        plans,
        bookmarks,
        visuals,
        limitResume: {
            allowed: () => identity.resumeAtReset,
            now: () => clock.now(),
            owe: (chatId, turnId, at) => outboxLink.oweLimitResume(chatId, turnId, at),
            lapse: (chatId) => outboxLink.lapseLimitResume(chatId),
            owed: (chatId) => outboxLink.owesLimitResume(chatId)
        },
        accounts: providers.accounts
    });
    const chats: ChatCore = chatManager.core;
    return {
        sessions,
        snapshotSchedule,
        chats,
        chatManager,
        context,
        outboxLink,
        attachments,
        checkpoints,
        plans,
        bookmarks,
        visuals,
        untrusted,
        oneShot,
        textModels,
        proposals,
        skills,
        startCwd: bounds.checkCwd,
        targetForToken,
        messagesFor
    };
}

/* The terminal snapshots are written before the chats are, and neither belongs to a request. */
export function agentsLifecycle({ snapshotSchedule }: AgentsBundle): Area {
    return {
        name: 'terminal snapshots',
        stop: [
            { phase: 'halt', label: 'Stopping the terminal snapshots', run: () => snapshotSchedule.stop() },
            { phase: 'drain', label: 'Writing terminal snapshots', run: () => snapshotSchedule.flush() }
        ]
    };
}
