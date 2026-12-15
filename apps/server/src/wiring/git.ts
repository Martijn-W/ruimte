import type { MachineHome } from '../disk/machine-home.ts';
import { SharedWatch } from '../disk/shared-watch.ts';
import type { EndpointIdentity } from '../endpoint-id.ts';
import { errorText } from '../error-text.ts';
import { forgetSearchCache } from '../fs/search.ts';
import { FolderWatcher } from '../fs/watch.ts';
import { BundleStore } from '../git/bundles.ts';
import { Checkpoints } from '../git/checkpoints.ts';
import { MergeProposals } from '../git/merge-proposals.ts';
import { forgetRepos, provideAddedFolders } from '../git/repo-cache.ts';
import { readGit } from '../git/run.ts';
import { GitStatusWatcher } from '../git/status-watcher.ts';
import { readStatusAt } from '../git/status.ts';
import { worktreeAgents } from '../git/worktree-agents.ts';
import { checkoutHost, type CheckoutHost } from '../git/worktree-host.ts';
import { WorktreeMerge } from '../git/worktree-merge.ts';
import { WorktreeSets } from '../git/worktree-sets.ts';
import type { Worktrees } from '../git/worktrees.ts';
import { GitHubProvider } from '../hosts/providers/github/github-provider.ts';
import { HostRegistry } from '../hosts/registry.ts';
import { AddedFolders } from '../projects/added-folders.ts';
import type { PeerLinks } from '../projects/peer-links.ts';
import type { AgentWorkBundle } from './agent-work.ts';
import type { AgentsBundle } from './agents.ts';
import type { DaemonSeams } from './seams.ts';

/* The folders of projects as files and as checkouts. */
export interface GitBundle {
    /* One platform watcher per folder for the file tree, git status and the language servers together. */
    watches: SharedWatch;
    folders: FolderWatcher;
    statuses: GitStatusWatcher;
    worktrees: Worktrees;
    /* The worktree sets that branch every repository of a project folder at once. */
    sets: WorktreeSets;
    /* The checkouts outside each project a person handed its agents. */
    addedFolders: AddedFolders;
    merges: WorktreeMerge;
    /* The cards in which an agent below Full access asks a person to let its merge run the repository's hooks. */
    mergeProposals: MergeProposals;
    checkouts: CheckoutHost;
    /* The bundles written for and received from other machines. */
    bundles: BundleStore;
    checkpoints: Checkpoints;
    /* The code hosts the checkouts' remotes are on, read through the person's own CLIs. */
    hosts: HostRegistry;
}

export function wireGit(
    home: string,
    identity: EndpointIdentity,
    machineHome: MachineHome,
    agents: AgentsBundle,
    work: AgentWorkBundle,
    peers: PeerLinks,
    seams: Pick<DaemonSeams, 'clock' | 'git'>
): GitBundle {
    const watches = new SharedWatch();
    watches.onBurst(forgetSearchCache);
    watches.onBurst(forgetRepos);
    const folders = new FolderWatcher(process.platform, watches);
    const statuses = new GitStatusWatcher(
        process.platform,
        watches,
        () => seams.clock.now(),
        (root) => readStatusAt(root, (top) => machineHome.stateWithin(top))
    );
    const agentsInWorktrees = worktreeAgents({
        chats: () => agents.chats.list(),
        sessions: () => agents.sessions.list(),
        stopNode: (nodeId, reason) => work.endChildren.stopNode(nodeId, reason)
    });
    const worktrees = seams.git.worktrees({
        home,
        agents: agentsInWorktrees,
        now: () => seams.clock.now(),
        checkoutRoot: () => identity.worktreeRoot,
        foreign: {
            branches: () => peers.peerBranches(),
            untrust: (path, branch) => peers.untrustFolder(path, branch)
        }
    });
    const merges = new WorktreeMerge(worktrees, agentsInWorktrees);
    const sets = new WorktreeSets(worktrees, agentsInWorktrees);
    const addedFolders = new AddedFolders({ home, worktreeFolder: () => worktrees.checkoutFolder() });
    provideAddedFolders((folder) => addedFolders.ofFolder(folder));
    // A chat's CLI asks for its folders as it starts, which cannot wait on the disk.
    addedFolders.load().catch((e: unknown) => console.warn('Reading the added folders failed:', errorText(e)));
    worktrees.sets.load().catch((e: unknown) => console.warn('Reading the worktree sets failed:', errorText(e)));
    const mergeProposals = new MergeProposals({
        chats: { hold: (chatId, key) => void agents.chats.holdForPerson(chatId, key), release: (chatId, key) => agents.chats.releaseHold(chatId, key) },
        answered: (chatId, wake) =>
            void agents.outboxLink.oweAnswer(chatId, wake).catch((e: unknown) => console.error(`Owing the answer of a card failed: ${errorText(e)}`))
    });
    const hosts = new HostRegistry({
        providers: [new GitHubProvider(seams.git.gh)],
        repos: (folder) => worktrees.repos(folder),
        remoteOf: async (path) => (await readGit(['remote', 'get-url', 'origin'], path))?.trim() || null,
        branchOf: async (path) => (await readGit(['branch', '--show-current'], path))?.trim() || null,
        now: () => seams.clock.now()
    });
    const bundles = new BundleStore(home);
    // Nothing is in flight at start, so what an earlier run left is of no one.
    bundles.sweep().catch((e: unknown) => console.warn('Clearing the bundles failed:', errorText(e)));
    return {
        watches,
        folders,
        statuses,
        worktrees,
        sets,
        addedFolders,
        merges,
        mergeProposals,
        checkouts: checkoutHost(worktrees, sets),
        bundles,
        checkpoints: agents.checkpoints,
        hosts
    };
}
