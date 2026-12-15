import { EmptySchema } from '@adecore/agent-contracts/protocol';
import { WorktreeSchema, WorktreeWorkSchema } from '@adecore/agent-contracts/worktree';
import { z } from 'zod';
import { AgentKindSchema } from './agent.ts';
import { BYTES_CHUNK_MAX } from './bytes.ts';

// Made under the app data dir when the branch has no worktree yet.
export const WorktreeAddPayloadSchema = z.object({
    repo: z.string().min(1),
    branch: z.string().min(1),
    projectId: z.string().optional(),
    // A new branch starts here: a branch, tag or commit. Without it, at HEAD.
    base: z.string().min(1).optional()
});

export const WorktreeAddResultSchema = z.object({
    worktree: WorktreeSchema,
    // False when the branch already had a worktree and that one was answered.
    created: z.boolean(),
    // The submodules left empty, relative to the worktree: ones the checkout it came from never initialized or could not hand over.
    skipped: z.array(z.string()).optional()
});

export const WorktreeListPayloadSchema = z.object({
    repo: z.string().min(1),
    // Counts the work in every worktree, which costs a few git calls each.
    inspect: z.boolean().optional()
});

export const WorktreeListResultSchema = z.object({
    worktrees: z.array(WorktreeSchema)
});

export const WorktreeRemovePayloadSchema = z.object({
    repo: z.string().min(1),
    path: z.string().min(1),
    // Removes a worktree that holds work, and deletes its branch with commits the target lacks.
    force: z.boolean().optional(),
    // True keeps the branch; false deletes a branch the register does not know as well.
    keepBranch: z.boolean().optional(),
    // Stops the agents working in the worktree first instead of refusing with `agent-working`.
    stopAgent: z.boolean().optional()
});

export const WorktreeRemoveResultSchema = z.object({
    branchDeleted: z.boolean().optional(),
    // Where the deleted branch pointed, so `git branch <name> <commit>` brings it back until git collects it.
    branchCommit: z.string().optional()
});
export type WorktreeRemoveResult = z.infer<typeof WorktreeRemoveResultSchema>;

export const GitWorktreesEventSchema = z.object({
    repo: z.string()
});

export const WorktreeSetsPayloadSchema = z.object({
    // The project folder whose sets are asked for.
    folder: z.string().min(1)
});

export const WorktreeSetMemberSchema = z.object({
    // The repository as the git panel labels it, and its main checkout.
    label: z.string(),
    main: z.string(),
    // The worktree of the repository inside the set.
    path: z.string(),
    missing: z.boolean().optional(),
    work: WorktreeWorkSchema.optional()
});
export type WorktreeSetMember = z.infer<typeof WorktreeSetMemberSchema>;

// One worktree folder that branches every repository of a project folder on one branch; an agent of it starts in `path`.
export const WorktreeSetSchema = z.object({
    path: z.string(),
    branch: z.string(),
    nodeId: z.string().optional(),
    projectId: z.string().optional(),
    members: z.array(WorktreeSetMemberSchema),
    // The repositories left out, by label, such as one without a commit.
    skipped: z.array(z.string())
});
export type WorktreeSet = z.infer<typeof WorktreeSetSchema>;

export const WorktreeSetsResultSchema = z.object({
    sets: z.array(WorktreeSetSchema)
});
export type WorktreeSetsResult = z.infer<typeof WorktreeSetsResultSchema>;

export const WorktreeSetRemovePayloadSchema = z.object({
    folder: z.string().min(1),
    // The folder of the set, as `git.worktreeSets` answers it.
    path: z.string().min(1),
    // Removes a set whose members hold work, and the branches the daemon made with them.
    force: z.boolean().optional(),
    // Stops the agents working in the set first instead of refusing with `agent-working`.
    stopAgent: z.boolean().optional()
});

// A file that is both staged and changed since is in two groups.
export const GitFileStateSchema = z.enum(['staged', 'unstaged', 'untracked', 'conflicted']);
export type GitFileState = z.infer<typeof GitFileStateSchema>;

export const GitFileSchema = z.object({
    // Relative to the repository root, POSIX separators, the form every git command takes back.
    path: z.string(),
    // Where a rename came from; only a staged rename has one.
    oldPath: z.string().optional(),
    state: GitFileStateSchema,
    // The porcelain letter for this side of the file: `M`, `A`, `D`, `R`, `C`, `T`, `?` for an
    // untracked file, and the two letters of the unmerged pair for a conflict (`UU`, `AA`, `DU`).
    status: z.string(),
    added: z.number().int().nonnegative(),
    deleted: z.number().int().nonnegative(),
    binary: z.boolean()
});
export type GitFile = z.infer<typeof GitFileSchema>;

// An operation that stopped halfway and waits in the checkout.
export const GitOperationSchema = z.enum(['merge', 'rebase', 'cherry-pick', 'revert']);
export type GitOperation = z.infer<typeof GitOperationSchema>;

// A list past this is one nobody reads, and a status that carries it is one nobody wants on the wire.
export const GIT_STATUS_MAX_FILES = 5000;

export const GitStatusSchema = z.object({
    // False when the folder is not inside a repository; everything below is then empty.
    repo: z.boolean(),
    // Set while the checkout is in the middle of one, conflicts or not.
    operation: GitOperationSchema.optional(),
    root: z.string().nullable(),
    // True when `root` is a linked worktree rather than the repository's main checkout. An older machine leaves it out.
    worktree: z.boolean().optional(),
    // Null on a detached HEAD, which `detached` says apart from a repository without commits.
    branch: z.string().nullable(),
    detached: z.boolean(),
    upstream: z.string().nullable(),
    ahead: z.number().int().nonnegative(),
    behind: z.number().int().nonnegative(),
    // The branch this work is measured against: the remote's default branch, else `main` or `master`.
    base: z.string().nullable(),
    // Where this branch left the base; null without a base or without shared history.
    mergeBase: z.string().nullable(),
    files: z.array(GitFileSchema).max(GIT_STATUS_MAX_FILES),
    // Set when more files changed than the list carries, so a missing name is not proof of absence.
    truncated: z.boolean(),
    // False once the daemon gave up watching this repository (too slow, or too many tracked files):
    // the client then refreshes on focus and after every change of its own.
    live: z.boolean()
});
export type GitStatus = z.infer<typeof GitStatusSchema>;

// The checkout to act on: the project folder, or the worktree a bound group carries.
export const GitCwdPayloadSchema = z.object({
    cwd: z.string().min(1)
});

export const GitWatchPayloadSchema = GitCwdPayloadSchema.extend({
    // Asks for the status read once the watch is up, which spares a first read its own round trip.
    status: z.boolean().optional()
});

export const GitWatchResultSchema = z.object({
    // Only when asked for; a daemon from before it answers none and the client reads the status itself.
    status: GitStatusSchema.optional()
});
export type GitWatchResult = z.infer<typeof GitWatchResultSchema>;

// `nested`: a repository that happens to sit under the project folder.
export const GitRepoKindSchema = z.enum(['root', 'submodule', 'nested']);
export type GitRepoKind = z.infer<typeof GitRepoKindSchema>;

export const GitRepoSchema = z.object({
    // Absolute on the daemon's machine; every git verb takes it as its cwd.
    path: z.string(),
    // What a hidden repository is remembered under: the path under the project folder, or the folder's
    // own name for the repository the folder itself is in.
    label: z.string(),
    // What the checkout calls itself (`.idea/.name`, or the name of a Ruimte project in it), for a
    // heading that reads better than its folder. Absent when it declares none; never an identity.
    name: z.string().optional(),
    kind: GitRepoKindSchema,
    // A repository outside the project folder a person added for its agents; its label is its folder's name.
    outside: z.boolean().optional()
});
export type GitRepo = z.infer<typeof GitRepoSchema>;

export const GitReposPayloadSchema = z.object({
    folder: z.string().min(1),
    // A person's refresh: list the folder again instead of answering from the daemon's short-lived cache.
    fresh: z.boolean().optional()
});

export const GitReposResultSchema = z.object({
    // The folder's own repository first, then the rest by label.
    repos: z.array(GitRepoSchema),
    // Set when more repositories sit under the folder than the list carries.
    truncated: z.boolean()
});
export type GitReposResult = z.infer<typeof GitReposResultSchema>;

export const GitStatusEventSchema = z.object({
    cwd: z.string(),
    status: GitStatusSchema
});
export type GitStatusEvent = z.infer<typeof GitStatusEventSchema>;

// Apart from `git.status`, which only goes out when the status reads differently: a second edit to a
// modified file leaves the status alone while its diff changed.
export const GitChangedEventSchema = z.object({
    cwd: z.string(),
    // Absolute working-tree paths; absent when metadata or an unnamed event can affect any file.
    changedPaths: z.array(z.string()).optional()
});
export type GitChangedEvent = z.infer<typeof GitChangedEventSchema>;

// Scopes compare the working tree, all work over a base branch, or one commit with its parent.
export const GitDiffScopeSchema = z.enum(['worktree', 'base', 'commit']);
export type GitDiffScope = z.infer<typeof GitDiffScopeSchema>;

export const GitDiffPayloadSchema = z.object({
    cwd: z.string().min(1),
    // Relative to the repository root, as `git.status` names it. Left out in the `commit` scope the
    // answer carries every file of the commit instead of one.
    path: z.string().min(1).optional(),
    scope: GitDiffScopeSchema,
    // The commit the `commit` scope reads, as any name git resolves.
    commit: z.string().min(1).optional(),
    // Worktree scope only: the index against HEAD instead of the working tree against the index.
    staged: z.boolean().optional(),
    // Leaves changes that are whitespace alone out of the diff, counts included.
    ignoreWhitespace: z.boolean().optional(),
    // Base scope starts at this ref's merge base with HEAD; omitting a path includes every file.
    base: z.string().min(1).optional(),
    // `newText` repeats `oldText` but for what `diff` already says, so a client that can rebuild it asks the
    // daemon to leave it out, and a large file's reply is about half the size.
    omitNewText: z.boolean().optional()
});

export const GitDiffFileSchema = z.object({
    path: z.string(),
    // The unified diff, empty when `omitted` says why there is none.
    diff: z.string(),
    added: z.number().int().nonnegative(),
    deleted: z.number().int().nonnegative(),
    binary: z.boolean(),
    omitted: z.enum(['binary', 'too-large']).optional(),
    // Set even when the patch is omitted.
    kind: z.enum(['add', 'update', 'delete']).optional()
});
export type GitDiffFile = z.infer<typeof GitDiffFileSchema>;

export const GitCommitSchema = z.object({
    hash: z.string(),
    shortHash: z.string(),
    subject: z.string(),
    author: z.string(),
    // Seconds since the epoch, the way git writes an author date.
    at: z.number().int(),
    // What `git log` sorts by; a rebase or an amend moves it and keeps the author date. A daemon from
    // before it leaves it out.
    committedAt: z.number().int().optional(),
    // Branch and tag names on this commit, without their `refs/` prefix.
    refs: z.array(z.string()),
    // A daemon from before these leaves them out.
    authorEmail: z.string().optional(),
    // The names in `refs` that are remote-tracking branches, such as `origin/main`.
    remoteRefs: z.array(z.string()).optional()
});
export type GitCommit = z.infer<typeof GitCommitSchema>;

export const GitDiffResultSchema = GitDiffFileSchema.extend({
    // A whole commit answers every file it touched here, with `path` left empty; one file answers
    // itself and leaves this out.
    files: z.array(GitDiffFileSchema).optional(),
    // Set when more files changed than `files` carries.
    truncated: z.boolean().optional(),
    // What the commit scope was read from, so the tab can name it without asking again.
    commit: GitCommitSchema.optional(),
    // One file in the worktree or base scope: its whole text on either side of `diff`, so a reader
    // can unfold the lines between hunks. Empty for a side the file does not exist on; both are left
    // out when a side is not text, is too large or no longer matches the patch.
    oldText: z.string().optional(),
    newText: z.string().optional(),
    // Tells a `newText` the daemon left out for `omitNewText` from one it could not hand over.
    newTextOmitted: z.boolean().optional(),
    // The client may run another release's patch reader than the daemon that checked the patch, so it
    // holds what it rebuilt against this (`textCheck`) and asks again for the whole reply when they differ.
    newTextCheck: z.string().optional()
});
export type GitDiffResult = z.infer<typeof GitDiffResultSchema>;

// For the editor's code vision. `path` is relative to the repository root and held to the checkout like a diff's.
export const GitBlamePayloadSchema = z.object({
    cwd: z.string().min(1),
    path: z.string().min(1)
});

export const GitBlameCommitSchema = z.object({
    hash: z.string(),
    shortHash: z.string(),
    author: z.string(),
    email: z.string(),
    // Seconds since the epoch, the author date.
    at: z.number().int(),
    summary: z.string()
});
export type GitBlameCommit = z.infer<typeof GitBlameCommitSchema>;

export const GitBlameResultSchema = z.object({
    commits: z.array(GitBlameCommitSchema),
    // One entry per line of the working tree's file: an index into `commits`, or -1 for a line no
    // commit holds yet: typed, or staged and not committed.
    lines: z.array(z.number().int()),
    // Why `lines` is empty: git has no history for the file, or it is too large to read.
    omitted: z.enum(['untracked', 'too-large']).optional()
});
export type GitBlameResult = z.infer<typeof GitBlameResultSchema>;

// Which repository a folder is a checkout of, so two machines can tell they hold the same one. A clone has the same root commits whatever its remote says.
export const GitIdentityPayloadSchema = z.object({
    paths: z.array(z.string().min(1)).max(50)
});

export const GitIdentitySchema = z.object({
    path: z.string(),
    // The commits of HEAD that have no parent.
    rootCommits: z.array(z.string()).max(50),
    // The URL of `origin` without any credentials in it; absent without that remote.
    remoteUrl: z.string().optional(),
    // Absent on a detached HEAD.
    branch: z.string().optional(),
    // HEAD first, then the tip of every local branch.
    heads: z.array(z.string()).max(50)
});
export type GitIdentity = z.infer<typeof GitIdentitySchema>;

export const GitIdentityMissSchema = z.object({
    path: z.string(),
    // `timed-out`: git did not answer for that folder in time, which is not the same as no repository there.
    error: z.enum(['not-a-repository', 'timed-out'])
});
export type GitIdentityMiss = z.infer<typeof GitIdentityMissSchema>;

export const GitIdentityResultSchema = z.object({
    // In the order of the paths asked.
    identities: z.array(z.union([GitIdentitySchema, GitIdentityMissSchema]))
});
export type GitIdentityResult = z.infer<typeof GitIdentityResultSchema>;

export const GitStagePayloadSchema = z.object({
    cwd: z.string().min(1),
    paths: z.array(z.string().min(1)).min(1),
    // True stages the paths, false takes them back out of the index.
    staged: z.boolean()
});

export const GitDiscardPayloadSchema = z.object({
    cwd: z.string().min(1),
    paths: z.array(z.string().min(1)).min(1)
});

export const GitDiscardResultSchema = z.object({
    // The stash the discarded work went into, so it can be taken back; null when git found
    // nothing to stash and the working tree was already what HEAD holds.
    stash: z.string().nullable()
});
export type GitDiscardResult = z.infer<typeof GitDiscardResultSchema>;

export const GitRefSchema = z.object({
    // `main` for a local branch, `origin/main` for a remote one, as git itself shortens them.
    name: z.string(),
    // `refs/heads/main`, which tells a remote `origin/main` from a local branch of that name. A daemon from before it leaves it out.
    fullName: z.string().optional(),
    kind: z.enum(['local', 'remote']),
    current: z.boolean(),
    isDefault: z.boolean(),
    // The checkout that has this branch out, when another worktree does; git refuses a second one.
    worktree: z.string().optional(),
    // The commit the tip points at.
    commit: z.string().optional(),
    // Seconds since the epoch, the commit date its tip carries; the list is newest first.
    at: z.number().int()
});
export type GitRef = z.infer<typeof GitRefSchema>;

export const GitRefCommitPayloadSchema = z.object({
    cwd: z.string().min(1),
    ref: z.string().min(1)
});

export const GitRefCommitResultSchema = z.object({
    commit: z.string(),
    subject: z.string()
});
export type GitRefCommitResult = z.infer<typeof GitRefCommitResultSchema>;

export const GitStashSchema = z.object({
    ref: z.string(),
    message: z.string()
});
export type GitStash = z.infer<typeof GitStashSchema>;

export const GitRefsResultSchema = z.object({
    refs: z.array(GitRefSchema),
    current: z.string().nullable(),
    // Newest first, the order `stash@{0}` counts in.
    stashes: z.array(GitStashSchema)
});
export type GitRefsResult = z.infer<typeof GitRefsResultSchema>;

export const GitLogPayloadSchema = z.object({
    cwd: z.string().min(1),
    limit: z.number().int().positive().max(200).optional(),
    // What a previous answer handed back; opaque to the client, it names where the next page starts.
    cursor: z.string().optional()
});

export const GitLogResultSchema = z.object({
    commits: z.array(GitCommitSchema),
    // Null when this page was the last one.
    cursor: z.string().nullable()
});
export type GitLogResult = z.infer<typeof GitLogResultSchema>;

/* `git.authors`: the GitHub accounts behind the addresses that wrote the repository's recent commits, as GitHub itself linked them. */
export const GitAuthorsResultSchema = z.object({
    // Empty when the repository is not on GitHub or gh cannot reach it.
    authors: z
        .array(
            z.object({
                // Lowercase, so a row matches it whatever case git wrote.
                email: z.string(),
                // The account's numeric id, which names its picture.
                id: z.number().int().positive()
            })
        )
        .max(100)
});
export type GitAuthorsResult = z.infer<typeof GitAuthorsResultSchema>;

// One request because they share a shape: progress lines while git runs, a summary line, failure output as the error.
export const GitActionKindSchema = z.enum([
    'fetch',
    'pull',
    'push',
    'publish',
    'force-push',
    'sync',
    'checkout',
    'create-branch',
    'rename-branch',
    'delete-branch',
    'merge',
    'rebase',
    'stash',
    'stash-pop',
    'commit',
    'commit-push'
]);
export type GitActionKind = z.infer<typeof GitActionKindSchema>;

export const GitActionPayloadSchema = z.object({
    cwd: z.string().min(1),
    // The client names its own action, so the progress of one it started is the progress it draws.
    actionId: z.string().min(1),
    kind: GitActionKindSchema,
    // The branch to check out, merge, rebase onto, delete, or branch from; the stash to pop.
    ref: z.string().min(1).optional(),
    // The name a branch is created or renamed with.
    name: z.string().min(1).optional(),
    // A commit's subject line or a stash's message.
    subject: z.string().optional(),
    // The rest of a commit message.
    body: z.string().optional(),
    // Commit: put every changed file in the index first.
    stageAll: z.boolean().optional(),
    // Checkout: park the dirty working tree in a stash first, so the switch is not refused.
    stash: z.boolean().optional(),
    // Delete a branch git has not merged yet, which it otherwise refuses.
    force: z.boolean().optional(),
    // Pull and sync: how a branch that has moved on both sides comes together. Without it the pull
    // only fast-forwards.
    strategy: z.enum(['merge', 'rebase']).optional(),
    // Commit: rewrite the last commit with this message and whatever is staged, which may be nothing.
    // A daemon from before it makes a new commit instead, so a client sends it only where
    // `git.capabilities` says `amend`.
    amend: z.boolean().optional()
});
export type GitActionPayload = z.infer<typeof GitActionPayloadSchema>;

export const GitActionResultSchema = z.object({
    actionId: z.string(),
    // One line for the toast: what happened, in the words a person would use.
    summary: z.string(),
    // Everything git wrote, so a failure can be copied whole.
    output: z.string(),
    commit: z.object({ hash: z.string(), subject: z.string() }).optional(),
    // Files git left unmerged. A pull or a merge that ends here did not fail: it waits for a person,
    // and the checkout holds the operation until it is finished or taken back.
    conflicts: z.array(z.string()).optional()
});
export type GitActionResult = z.infer<typeof GitActionResultSchema>;

export const GitActionPhaseSchema = z.enum(['start', 'fetch', 'stage', 'commit', 'push', 'pull', 'branch', 'stash', 'merge', 'rebase', 'done', 'failed']);
export type GitActionPhase = z.infer<typeof GitActionPhaseSchema>;

export const GitProgressEventSchema = z.object({
    cwd: z.string(),
    actionId: z.string(),
    phase: GitActionPhaseSchema,
    // One line git wrote, or the empty string for a phase that only says where the action is.
    line: z.string()
});

export const GitCancelPayloadSchema = z.object({
    actionId: z.string().min(1)
});

/*
 * `git.clone`: a repository from a remote into a new folder, with its progress over `git.progress` under
 * `actionId` (phase `fetch`, then `done` or `failed`) and `git.cancel` to stop it. Only a remote URL is
 * taken (HTTPS, SSH, git), never a local path; the folder must not exist yet or be empty, and its parent must.
 */
export const GitClonePayloadSchema = z.object({
    actionId: z.string().min(1),
    url: z.string().min(1).max(2048),
    path: z.string().min(1).max(4096)
});

export const GitCloneResultSchema = z.object({
    path: z.string(),
    // Everything git wrote.
    output: z.string()
});
export type GitCloneResult = z.infer<typeof GitCloneResultSchema>;

// The largest file the client copies from the ignored files of one checkout into a clone of it on another machine.
export const IGNORED_COPY_MAX_BYTES = 1024 * 1024;

export const GitIgnoredFilesPayloadSchema = z.object({ cwd: z.string().min(1) });

/*
 * `git.ignoredFiles`: the files git ignores in a checkout, a folder ignored whole (`node_modules/`) left
 * out. Paths are relative to `root`, the checkout's top level, and `prefix` is where `cwd` sits in it.
 */
export const GitIgnoredFilesResultSchema = z.object({
    root: z.string(),
    prefix: z.string(),
    files: z.array(
        z.object({
            path: z.string(),
            size: z.number(),
            // A symbolic link, which is never copied: where it points means nothing on another machine.
            link: z.boolean(),
            // The file's permission bits, which a copy keeps so a private file stays private.
            mode: z.number().int().optional()
        })
    ),
    // More files than one answer lists.
    truncated: z.boolean()
});
export type GitIgnoredFilesResult = z.infer<typeof GitIgnoredFilesResultSchema>;

export const GitCapabilitiesResultSchema = z.object({
    // Always false since pull requests left Ruimte; kept because a client from before validates it.
    gh: z.boolean(),
    // The CLI that writes a commit message here, or null on a machine without one installed.
    messageProvider: AgentKindSchema.nullable(),
    // Whether a commit takes `amend`. A daemon from before it leaves it out.
    amend: z.boolean().optional()
});
export type GitCapabilitiesResult = z.infer<typeof GitCapabilitiesResultSchema>;

export const GitSuggestMessagePayloadSchema = z.object({
    cwd: z.string().min(1),
    // Names the run, so `git.cancel` can stop it.
    actionId: z.string().min(1),
    // Which CLI to ask; without one the daemon takes the first installed provider that can chat.
    provider: AgentKindSchema.optional()
});

export const GitSuggestMessageResultSchema = z.object({
    subject: z.string(),
    body: z.string()
});
export type GitSuggestMessageResult = z.infer<typeof GitSuggestMessageResultSchema>;

// Only `text` is weighed line by line; the rest is a choice between whole files, or a file and its absence.
export const GitConflictKindSchema = z.enum(['text', 'binary', 'deleted-by-us', 'deleted-by-them', 'submodule']);
export type GitConflictKind = z.infer<typeof GitConflictKindSchema>;

export const GitConflictFileSchema = z.object({
    path: z.string(),
    kind: GitConflictKindSchema
});
export type GitConflictFile = z.infer<typeof GitConflictFileSchema>;

// In a rebase "ours" is the branch replayed onto and "theirs" the person's own commit, the reverse of a merge.
export const GitConflictsResultSchema = z.object({
    operation: GitOperationSchema.nullable(),
    // What a person reads above each side: a branch name, a commit subject, or a plain word.
    ours: z.string(),
    theirs: z.string(),
    files: z.array(GitConflictFileSchema)
});
export type GitConflictsResult = z.infer<typeof GitConflictsResultSchema>;

export const GitConflictPayloadSchema = z.object({
    cwd: z.string().min(1),
    // Relative to the repository root, as `git.status` names it.
    path: z.string().min(1)
});

export const GitConflictResultSchema = z.object({
    path: z.string(),
    kind: GitConflictKindSchema,
    // The three versions git holds in its index. A side that added the file has no base, and a side
    // that deleted it has nothing at all.
    base: z.string().nullable(),
    ours: z.string().nullable(),
    theirs: z.string().nullable(),
    // What stands on disk right now, conflict markers and all, and the digest a resolution is held
    // against so a write never lands on a file that moved since it was read.
    hash: z.string(),
    // Set when a side is too large or not text to read; the file is then a choice between whole sides.
    omitted: z.enum(['binary', 'too-large']).optional()
});
export type GitConflictResult = z.infer<typeof GitConflictResultSchema>;

export const GitResolvePayloadSchema = z.object({
    cwd: z.string().min(1),
    path: z.string().min(1),
    // The merged file, written as it stands and staged. Needs `hash` to say what it was written over.
    content: z.string().optional(),
    // One side whole, for the file nobody merges line by line. `delete` takes the file out.
    take: z.enum(['ours', 'theirs', 'delete']).optional(),
    hash: z.string().optional()
});
export type GitResolvePayload = z.infer<typeof GitResolvePayloadSchema>;

export const GitResolveResultSchema = z.object({
    // Files git still holds unmerged in this checkout, so a client knows what is left without asking.
    remaining: z.number().int().nonnegative()
});

// `continue` commits what was resolved and carries a rebase on; `abort` puts the checkout back as it was.
export const GitOperationPayloadSchema = z.object({
    cwd: z.string().min(1),
    actionId: z.string().min(1),
    action: z.enum(['continue', 'abort'])
});

/* One stretch of a conflicted file as a CLI would have it, by where it sits in the file's blocks. */
export const GitResolveBlockSchema = z.object({
    index: z.number().int().nonnegative(),
    // The digest of the two sides of that block, so a client whose split reads differently from the
    // daemon's drops the answer instead of writing it into the wrong stretch.
    fingerprint: z.string(),
    lines: z.array(z.string())
});
export type GitResolveBlock = z.infer<typeof GitResolveBlockSchema>;

export const GitResolveAiPayloadSchema = z.object({
    cwd: z.string().min(1),
    path: z.string().min(1),
    // Names the run, so `git.cancel` can stop it.
    actionId: z.string().min(1),
    // Which CLI to ask; without one the daemon takes the first installed provider that can chat.
    provider: AgentKindSchema.optional()
});

export const GitResolveAiResultSchema = z.object({
    blocks: z.array(GitResolveBlockSchema),
    // What the CLI could not answer for, in its own words, for the blocks it left alone.
    note: z.string().optional()
});
export type GitResolveAiResult = z.infer<typeof GitResolveAiResultSchema>;

export const WorktreeMergeStrategySchema = z.enum(['merge', 'squash', 'rebase']);
export type WorktreeMergeStrategy = z.infer<typeof WorktreeMergeStrategySchema>;

/*
 * Merges a worktree's branch into the branch it was made from, in the checkout that has that branch
 * out. Progress goes over `git.progress` under `actionId`, and `git.cancel` stops it until the merge
 * step itself starts.
 */
export const WorktreeMergePayloadSchema = z.object({
    repo: z.string().min(1),
    path: z.string().min(1),
    actionId: z.string().min(1),
    // `merge` writes a merge commit, `squash` one commit with `subject`, `rebase` puts the commits on top and fast-forwards.
    strategy: WorktreeMergeStrategySchema,
    // Commits the uncommitted and untracked files in the worktree first, under `subject`; without it such work is refused.
    commitFirst: z.boolean().optional(),
    // The message of that commit and of a squash commit.
    subject: z.string().optional(),
    body: z.string().optional(),
    // Removes the worktree and its branch once the merge went through.
    remove: z.boolean().optional(),
    // Stops the agents working in the worktree first instead of refusing while one is in a turn.
    stopAgent: z.boolean().optional(),
    // Merges into this branch instead of the one the worktree was made from.
    into: z.string().min(1).optional()
});
export type WorktreeMergePayload = z.infer<typeof WorktreeMergePayloadSchema>;

export const WorktreeMergeResultSchema = GitActionResultSchema.extend({
    // The checkout the merge ran in, where a conflict waits and `git.worktree-abort` acts.
    cwd: z.string().optional(),
    into: z.string().optional(),
    // Files that conflict; the merge waits in `cwd` for a person to resolve or abort it.
    conflicts: z.array(z.string()).optional(),
    removed: z.boolean().optional(),
    branchDeleted: z.boolean().optional(),
    // Why the worktree stayed although removing it was asked for.
    kept: z.string().optional()
});
export type WorktreeMergeResult = z.infer<typeof WorktreeMergeResultSchema>;

export { WorktreeSchema, WorktreeWorkSchema, type Worktree, type WorktreeWork } from '@adecore/agent-contracts/worktree';

// Its own list, apart from the payload's: a newer machine may name a strategy an older client then leaves the card out for.
export const MERGE_PROPOSAL_STRATEGIES = ['merge', 'squash', 'rebase'] as const;
export const MergeProposalStrategySchema = z.enum(MERGE_PROPOSAL_STRATEGIES);
export type MergeProposalStrategy = z.infer<typeof MergeProposalStrategySchema>;

/* A hook of the repository that a merge would run: a file in its hooks folder, or one git's configuration names. */
export const MergeHookSchema = z.object({
    // The file name, or the name of a configured hook (`hook.<name>.command`).
    name: z.string().min(1).max(256),
    // The events of the merge it runs on, such as `post-merge`.
    events: z.array(z.string().min(1).max(64)).min(1).max(32),
    // Absolute; only for a file.
    path: z.string().max(4096).optional(),
    // Only for a configured hook, as git's configuration gives it.
    command: z.string().max(4096).optional()
});
export type MergeHook = z.infer<typeof MergeHookSchema>;

/*
 * A merge an agent asked for that would run hooks of the repository, held until a person answers the card in its chat.
 * Below Full access an agent starts no code of the repository's on its own, and a merge runs its hooks.
 */
export const MergeProposalSchema = z.object({
    proposalId: z.string().min(1).max(64),
    // The chat that asked, by the id of its node or view.
    chatId: z.string().min(1),
    branch: z.string().min(1),
    into: z.string().min(1),
    // The checkout that has `into` out, where the merge runs.
    target: z.string().min(1),
    strategy: MergeProposalStrategySchema,
    hooks: z.array(MergeHookSchema).max(64),
    // A hook changed since the agent asked, so a confirm would run something the person never read; the card can only be declined.
    stale: z.boolean(),
    createdAt: z.number(),
    // When the card goes if nobody answers.
    expiresAt: z.number()
});
export type MergeProposal = z.infer<typeof MergeProposalSchema>;

// Every card of the machine at once, so a client that arrives late and one that missed a settle agree.
export const MergeProposalsSchema = z.object({ proposals: z.array(MergeProposalSchema).max(100) });

export const MergeProposalAnswerPayloadSchema = z.object({ proposalId: MergeProposalSchema.shape.proposalId });

// False when the card was gone already: another client was first, the chat stopped or it expired.
export const MergeProposalAnswerResultSchema = z.object({ accepted: z.boolean() });

/*
 * A checkout's state as a git bundle in this machine's bundle folder, for another machine to read with
 * `bytes.read`. `files` is the working tree as it is, uncommitted and untracked files included, as a
 * commit on HEAD; `head` is HEAD's tree the same way; `branch` is the branch as it stands. Nothing in
 * the checkout changes.
 */
export const GitBundlePayloadSchema = z.object({
    path: z.string().min(1),
    from: z.enum(['files', 'head', 'branch']),
    // Required for `branch`.
    branch: z.string().min(1).optional(),
    // Commits the receiving machine has; whatever they reach is left out of the bundle. Those this checkout lacks are ignored.
    haves: z.array(z.string().min(1).max(64)).max(200),
    // The subject of the handoff commit.
    name: z.string().min(1).max(120)
});
export type GitBundlePayload = z.infer<typeof GitBundlePayloadSchema>;

export const GitBundleResultSchema = z.object({
    bundleId: z.string().min(1).max(64),
    size: z.number().int().nonnegative(),
    sha256: z.string().length(64),
    // The tip of the bundle.
    commit: z.string().min(1),
    // The commit it builds on, null for the first commit of a repository.
    base: z.string().nullable(),
    // The checkout lies in a folder this machine never vouched for (work another machine sent), which the machine that takes it in keeps to.
    untrusted: z.boolean().optional()
});
export type GitBundleResult = z.infer<typeof GitBundleResultSchema>;

// A piece of a bundle on its way in; the pieces come in order and `offset` is where this one starts.
export const GitBundlePutPayloadSchema = z.object({
    bundleId: z.string().min(1).max(64),
    offset: z.number().int().nonnegative(),
    data: z.string().max(Math.ceil((BYTES_CHUNK_MAX * 4) / 3) + 4),
    // The size of the whole bundle, which is how this machine tells an upload that is done from one still open.
    total: z.number().int().positive().optional()
});

export const GitBundlePutResultSchema = z.object({ received: z.number().int().nonnegative() });

/*
 * Takes a bundle that came in with `git.bundlePut` into a project's repository. `worktree` makes a
 * worktree on a new branch `ruimte/<branch>`. `remote-ref` keeps the tip as `ruimte-<machine>/<branch>`
 * among the remote branches and makes a worktree on it, the way back from another machine.
 */
export const GitFetchBundlePayloadSchema = z.object({
    projectId: z.string().min(1),
    bundleId: z.string().min(1).max(64),
    sha256: z.string().length(64),
    branch: z.string().min(1).max(200),
    into: z.enum(['worktree', 'remote-ref']),
    // What the other machine is called, for the remote the branch is listed under.
    machine: z.string().min(1).max(120).optional(),
    // The machine it came from did not vouch for it (`untrusted` on its bundle), so neither does this one. It can only narrow.
    untrusted: z.boolean().optional()
});
export type GitFetchBundlePayload = z.infer<typeof GitFetchBundlePayloadSchema>;

export const GitFetchBundleResultSchema = z.object({
    path: z.string().optional(),
    branch: z.string(),
    commit: z.string()
});
export type GitFetchBundleResult = z.infer<typeof GitFetchBundleResultSchema>;

export const GitCompareModeSchema = z.enum(['merge-base', 'tips']);
export type GitCompareMode = z.infer<typeof GitCompareModeSchema>;

const CommitOidSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const CompareRefSchema = z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^\0]+$/);

/* One page of the commits that lie on a single side of a comparison. */
export const GitComparePageSchema = z.object({
    commits: z.array(GitCommitSchema).max(100),
    // Where the next page starts, as a count of the commits before it; null when this was the last page.
    next: z.number().int().nonnegative().nullable()
});
export type GitComparePage = z.infer<typeof GitComparePageSchema>;

/* `git.compare`: two refs of one checkout's repository, read from the repository alone. Nothing is checked out or fetched. */
export const GitComparePayloadSchema = z.object({
    cwd: z.string().min(1),
    from: CompareRefSchema,
    to: CompareRefSchema,
    // `merge-base` shows what `to` adds since the branches diverged, `tips` the plain difference of the two tips.
    mode: GitCompareModeSchema.default('merge-base')
});

export const GitCompareResultSchema = z.object({
    // The names as they were asked for; the commits below are what they resolved to.
    from: CompareRefSchema,
    to: CompareRefSchema,
    fromCommit: CommitOidSchema,
    toCommit: CommitOidSchema,
    // The old side of the diff: the common ancestor in `merge-base` mode, `fromCommit` in `tips` mode.
    baseCommit: CommitOidSchema,
    mode: GitCompareModeSchema,
    diff: GitDiffResultSchema,
    // Commits only `fromCommit` has, and commits only `toCommit` has; the first page of each.
    left: GitComparePageSchema,
    right: GitComparePageSchema
});
export type GitCompareResult = z.infer<typeof GitCompareResultSchema>;

/* `git.compareCommits`: a later page of one side, read against the commits `git.compare` pinned. */
export const GitCompareCommitsPayloadSchema = z.object({
    cwd: z.string().min(1),
    fromCommit: CommitOidSchema,
    toCommit: CommitOidSchema,
    side: z.enum(['left', 'right']),
    skip: z.number().int().min(0).max(1_000_000).default(0),
    limit: z.number().int().min(1).max(100).default(30)
});

// A file side past this is not handed over.
export const GIT_BLOB_MAX_BYTES = 512 * 1024;

/* `git.blob`: one file of a pinned commit, without the working tree and without following a symlink. */
export const GitBlobPayloadSchema = z.object({
    cwd: z.string().min(1),
    commit: CommitOidSchema,
    // Relative to the repository root, without `.`, `..` or empty segments.
    path: z.string().min(1).max(4096)
});

export const GitBlobResultSchema = z.object({
    commit: CommitOidSchema,
    path: z.string(),
    text: z.string().max(GIT_BLOB_MAX_BYTES).optional(),
    // Why there is no text: no such entry, not text, over the limit, a submodule, or a folder.
    omitted: z.enum(['missing', 'binary', 'too-large', 'gitlink', 'not-file']).optional(),
    // The text is the path the link points at.
    symlink: z.boolean().optional(),
    language: z.string().optional()
});
export type GitBlobResult = z.infer<typeof GitBlobResultSchema>;

export const GIT_REQUEST_SCHEMAS = {
    'git.worktree-add': { payload: WorktreeAddPayloadSchema, result: WorktreeAddResultSchema },
    'git.worktree-list': { payload: WorktreeListPayloadSchema, result: WorktreeListResultSchema },
    'git.worktree-remove': { payload: WorktreeRemovePayloadSchema, result: WorktreeRemoveResultSchema },
    'git.worktree-merge': { payload: WorktreeMergePayloadSchema, result: WorktreeMergeResultSchema },
    'git.worktree-abort': { payload: GitCwdPayloadSchema, result: EmptySchema },
    'git.worktreeSets': { payload: WorktreeSetsPayloadSchema, result: WorktreeSetsResultSchema },
    'git.worktreeSetRemove': { payload: WorktreeSetRemovePayloadSchema, result: EmptySchema },
    'git.status': { payload: GitCwdPayloadSchema, result: GitStatusSchema },
    'git.watch': { payload: GitWatchPayloadSchema, result: GitWatchResultSchema },
    'git.unwatch': { payload: GitCwdPayloadSchema, result: EmptySchema },
    'git.compare': { payload: GitComparePayloadSchema, result: GitCompareResultSchema },
    'git.compareCommits': { payload: GitCompareCommitsPayloadSchema, result: GitComparePageSchema },
    'git.blob': { payload: GitBlobPayloadSchema, result: GitBlobResultSchema },
    'git.diff': { payload: GitDiffPayloadSchema, result: GitDiffResultSchema },
    'git.blame': { payload: GitBlamePayloadSchema, result: GitBlameResultSchema },
    'git.identity': { payload: GitIdentityPayloadSchema, result: GitIdentityResultSchema },
    'git.stage': { payload: GitStagePayloadSchema, result: EmptySchema },
    'git.discard': { payload: GitDiscardPayloadSchema, result: GitDiscardResultSchema },
    'git.ref-commit': { payload: GitRefCommitPayloadSchema, result: GitRefCommitResultSchema },
    'git.refs': { payload: GitCwdPayloadSchema, result: GitRefsResultSchema },
    'git.repos': { payload: GitReposPayloadSchema, result: GitReposResultSchema },
    'git.log': { payload: GitLogPayloadSchema, result: GitLogResultSchema },
    'git.authors': { payload: GitCwdPayloadSchema, result: GitAuthorsResultSchema },
    'git.action': { payload: GitActionPayloadSchema, result: GitActionResultSchema },
    'git.cancel': { payload: GitCancelPayloadSchema, result: EmptySchema },
    'git.clone': { payload: GitClonePayloadSchema, result: GitCloneResultSchema },
    'git.ignoredFiles': { payload: GitIgnoredFilesPayloadSchema, result: GitIgnoredFilesResultSchema },
    'git.conflicts': { payload: GitCwdPayloadSchema, result: GitConflictsResultSchema },
    'git.conflict': { payload: GitConflictPayloadSchema, result: GitConflictResultSchema },
    'git.resolve': { payload: GitResolvePayloadSchema, result: GitResolveResultSchema },
    'git.resolveAi': { payload: GitResolveAiPayloadSchema, result: GitResolveAiResultSchema },
    'git.operation': { payload: GitOperationPayloadSchema, result: GitActionResultSchema },
    'git.capabilities': { payload: GitCwdPayloadSchema, result: GitCapabilitiesResultSchema },
    'git.suggestMessage': { payload: GitSuggestMessagePayloadSchema, result: GitSuggestMessageResultSchema },
    'git.bundle': { payload: GitBundlePayloadSchema, result: GitBundleResultSchema },
    'git.bundlePut': { payload: GitBundlePutPayloadSchema, result: GitBundlePutResultSchema },
    'git.fetchBundle': { payload: GitFetchBundlePayloadSchema, result: GitFetchBundleResultSchema },
    // The cards of merges that wait on a person. Any client the machine let in reads, confirms and declines one, as a chat's approval.
    'git.mergeProposals': { payload: EmptySchema, result: MergeProposalsSchema },
    // Resolves once the hooks were read again and the merge started; the chat hears how it ended.
    'git.mergeProposalConfirm': { payload: MergeProposalAnswerPayloadSchema, result: MergeProposalAnswerResultSchema },
    'git.mergeProposalDecline': { payload: MergeProposalAnswerPayloadSchema, result: MergeProposalAnswerResultSchema }
} as const;

export const GIT_EVENT_SCHEMAS = {
    'git.status': GitStatusEventSchema,
    'git.changed': GitChangedEventSchema,
    'git.progress': GitProgressEventSchema,
    'git.worktrees': GitWorktreesEventSchema,
    // Every card of a merge that waits on a person, to every client, whenever the list or a card's staleness changes.
    'git.mergeProposals': MergeProposalsSchema
} as const;
