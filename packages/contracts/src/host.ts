import { z } from 'zod';

/*
 * Code hosts and issue trackers, in words of Ruimte's own rather than any host's: a second host maps its
 * states onto these and keeps its own word in `providerState` for display.
 */

/* The ways a provider is out of reach: its CLI is missing, it is not signed in, or it failed for a reason of its own. */
export const HOST_UNREACHABLE_REASONS = ['gh-missing', 'gh-unauthenticated', 'gh-failed'] as const;
export const HostUnreachableReasonSchema = z.enum(HOST_UNREACHABLE_REASONS);
export type HostUnreachableReason = z.infer<typeof HostUnreachableReasonSchema>;

export const HOST_STATES = ['open', 'closed', 'merged'] as const;
export const HostStateSchema = z.enum(HOST_STATES);
export type HostState = z.infer<typeof HostStateSchema>;

/* A check reduced to five words; a conclusion Ruimte does not know is a failure, never a pass. */
export const HOST_CHECK_STATES = ['pending', 'success', 'failure', 'neutral', 'skipped'] as const;
export const HostCheckStateSchema = z.enum(HOST_CHECK_STATES);
export type HostCheckState = z.infer<typeof HostCheckStateSchema>;

export const HOST_LIMITS = {
    ref: 512,
    title: 1024,
    body: 65_536,
    query: 256,
    page: 50,
    cursor: 128,
    checkLog: 262_144
} as const;

/* One name for an issue or a change on any host: `<provider>:<locator>`, such as `github:basmilius/ruimte#61`. */
export const HostRefSchema = z.string().min(3).max(HOST_LIMITS.ref);
export type HostRef = z.infer<typeof HostRefSchema>;

const LoginSchema = z.string().max(256);
const StampSchema = z.string().max(64);

/* A repository of the project on a host, from a checkout's remote. */
export const HostRepoSchema = z.object({
    provider: z.string().min(1).max(64),
    // The host's own name for it, such as `basmilius/ruimte`.
    locator: z.string().min(1).max(512),
    // The checkout as the git panel names it.
    label: z.string().max(512)
});
export type HostRepo = z.infer<typeof HostRepoSchema>;

export const HostRepoStatusSchema = HostRepoSchema.extend({
    reachable: z.boolean(),
    // The account the provider works as, when it is reachable.
    account: LoginSchema.optional(),
    reason: HostUnreachableReasonSchema.optional(),
    message: z.string().max(2048).optional()
});
export type HostRepoStatus = z.infer<typeof HostRepoStatusSchema>;

export const HostCommentSchema = z.object({
    author: LoginSchema,
    body: z.string().max(HOST_LIMITS.body),
    createdAt: StampSchema
});
export type HostComment = z.infer<typeof HostCommentSchema>;

export const HostIssueSummarySchema = z.object({
    ref: HostRefSchema,
    number: z.number().int().nonnegative(),
    title: z.string().max(HOST_LIMITS.title),
    state: HostStateSchema,
    providerState: z.string().max(64),
    author: LoginSchema,
    labels: z.array(z.string().max(256)).max(100),
    assignees: z.array(LoginSchema).max(100),
    comments: z.number().int().nonnegative(),
    updatedAt: StampSchema,
    url: z.string().max(2048)
});
export type HostIssueSummary = z.infer<typeof HostIssueSummarySchema>;

export const HostIssueSchema = HostIssueSummarySchema.extend({
    body: z.string().max(HOST_LIMITS.body),
    createdAt: StampSchema,
    thread: z.array(HostCommentSchema).max(1000)
});
export type HostIssue = z.infer<typeof HostIssueSchema>;

export const HostChangeSummarySchema = HostIssueSummarySchema.extend({
    draft: z.boolean()
});
export type HostChangeSummary = z.infer<typeof HostChangeSummarySchema>;

export const HostCheckSchema = z.object({
    name: z.string().max(512),
    state: HostCheckStateSchema,
    // The host's own word for the conclusion or status, for display.
    providerState: z.string().max(64),
    workflow: z.string().max(512).optional(),
    url: z.string().max(2048).optional(),
    // Whether `host.checkLog` can read this check's log.
    hasLog: z.boolean()
});
export type HostCheck = z.infer<typeof HostCheckSchema>;

/* An unresolved review thread: where it is and what was said in it. */
export const HostThreadSchema = z.object({
    path: z.string().max(4096),
    line: z.number().int().nullable(),
    outdated: z.boolean(),
    comments: z.array(HostCommentSchema).max(200)
});
export type HostThread = z.infer<typeof HostThreadSchema>;

export const HostChangeSchema = HostChangeSummarySchema.extend({
    body: z.string().max(HOST_LIMITS.body),
    createdAt: StampSchema,
    head: z.string().max(1024),
    base: z.string().max(1024),
    headSha: z.string().max(64),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    files: z.number().int().nonnegative(),
    // The host's words for whether it merges cleanly and what reviewers decided, for display.
    mergeable: z.string().max(64).optional(),
    review: z.string().max(64).optional(),
    checks: z.array(HostCheckSchema).max(500),
    threads: z.array(HostThreadSchema).max(500),
    // Set when the change has more unresolved threads than were read.
    threadsCut: z.boolean().optional()
});
export type HostChange = z.infer<typeof HostChangeSchema>;

export const HostStatusPayloadSchema = z.object({ projectId: z.string().min(1) });
export const HostStatusResultSchema = z.object({ repos: z.array(HostRepoStatusSchema).max(64) });
export type HostStatusResult = z.infer<typeof HostStatusResultSchema>;

/* A page of a list; `cursor` is what the last page handed back, absent for the first. */
const HostListPayloadSchema = z.object({
    projectId: z.string().min(1),
    // One repository by its locator; absent lists every repository of the project.
    repo: z.string().min(1).max(512).optional(),
    assigned: z.boolean().optional(),
    query: z.string().max(HOST_LIMITS.query).optional(),
    cursor: z.string().min(1).max(HOST_LIMITS.cursor).optional(),
    limit: z.number().int().min(1).max(HOST_LIMITS.page).optional()
});

export const HostIssuesPayloadSchema = HostListPayloadSchema.extend({
    state: z.enum(['open', 'closed', 'all']).optional()
});
export type HostIssuesPayload = z.infer<typeof HostIssuesPayloadSchema>;

export const HostIssuesResultSchema = z.object({
    issues: z.array(HostIssueSummarySchema).max(HOST_LIMITS.page),
    cursor: z.string().max(HOST_LIMITS.cursor).optional()
});
export type HostIssuesResult = z.infer<typeof HostIssuesResultSchema>;

export const HostChangesPayloadSchema = HostListPayloadSchema.extend({
    state: z.enum(['open', 'closed', 'merged', 'all']).optional(),
    // Only the changes the account opened.
    mine: z.boolean().optional()
});
export type HostChangesPayload = z.infer<typeof HostChangesPayloadSchema>;

export const HostChangesResultSchema = z.object({
    changes: z.array(HostChangeSummarySchema).max(HOST_LIMITS.page),
    cursor: z.string().max(HOST_LIMITS.cursor).optional()
});
export type HostChangesResult = z.infer<typeof HostChangesResultSchema>;

export const HostItemPayloadSchema = z.object({ projectId: z.string().min(1), ref: HostRefSchema });

export const HostCheckLogPayloadSchema = HostItemPayloadSchema.extend({
    check: z.string().min(1).max(512),
    // The last lines of the log; absent reads the whole log up to the limit.
    tail: z.number().int().min(1).max(5000).optional()
});

export const HostCheckLogResultSchema = z.object({
    check: HostCheckSchema,
    log: z.string().max(HOST_LIMITS.checkLog),
    // Whether lines were left out at the start.
    cut: z.boolean()
});
export type HostCheckLogResult = z.infer<typeof HostCheckLogResultSchema>;

export const HOST_REQUEST_SCHEMAS = {
    // Every read goes through the person's own CLI of the host, which holds the login; the machine never reads a token.
    'host.status': { payload: HostStatusPayloadSchema, result: HostStatusResultSchema },
    'host.issues': { payload: HostIssuesPayloadSchema, result: HostIssuesResultSchema },
    'host.issue': { payload: HostItemPayloadSchema, result: z.object({ issue: HostIssueSchema }) },
    'host.changes': { payload: HostChangesPayloadSchema, result: HostChangesResultSchema },
    'host.change': { payload: HostItemPayloadSchema, result: z.object({ change: HostChangeSchema }) },
    'host.checkLog': { payload: HostCheckLogPayloadSchema, result: HostCheckLogResultSchema }
} as const;
