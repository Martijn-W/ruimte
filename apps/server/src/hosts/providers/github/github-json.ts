import {
    HOST_LIMITS,
    type HostChange,
    type HostChangeSummary,
    type HostCheck,
    type HostCheckState,
    type HostComment,
    type HostIssue,
    type HostIssueSummary,
    type HostState,
    type HostThread
} from '@ruimte/contracts';
import { HostError } from '../../provider.ts';

/*
 * GitHub's answers in Ruimte's words. Every reader takes what `gh` printed as unknown and keeps only what it
 * can read, so a field GitHub drops or renames reads as empty rather than failing the whole answer.
 */

type Json = Record<string, unknown>;

export const GITHUB = 'github';

export function githubRef(locator: string, number: number): string {
    return `${GITHUB}:${locator}#${number}`;
}

export function parseJson(output: string): unknown {
    try {
        return JSON.parse(output);
    } catch {
        throw new HostError('gh-failed', 'gh answered with something that is not JSON');
    }
}

function object(value: unknown): Json {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
}

function list(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function count(value: unknown): number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function login(value: unknown): string {
    return text(object(value).login) || 'ghost';
}

function capped(value: unknown, max: number): string {
    const whole = text(value);

    return whole.length > max ? whole.slice(0, max) : whole;
}

/* The repository an API URL or a web link points into, such as `owner/name`. */
function locatorIn(url: string): string {
    const match = /(?:api\.github\.com\/repos|github\.com)\/([^/]+\/[^/]+)/.exec(url);

    return match?.[1] ?? '';
}

function names(value: unknown, key: 'name' | 'login'): string[] {
    return list(value)
        .map((entry) => text(object(entry)[key]))
        .filter((name) => name !== '');
}

/* GitHub spells states in capitals in `gh` and in lower case in the REST API; a pull request may also be merged. */
function stateOf(state: string, merged: boolean): HostState {
    if (merged || state.toUpperCase() === 'MERGED') {
        return 'merged';
    }

    return state.toUpperCase() === 'OPEN' ? 'open' : 'closed';
}

function commentOf(value: unknown): HostComment {
    const comment = object(value);

    return { author: login(comment.author), body: capped(comment.body, HOST_LIMITS.body), createdAt: text(comment.createdAt) };
}

/* One item of `search/issues`, an issue or a pull request. */
function searchItem(value: unknown): HostChangeSummary {
    const item = object(value);
    const locator = locatorIn(text(item.repository_url) || text(item.html_url));
    const number = count(item.number);
    const pull = item.pull_request === undefined ? null : object(item.pull_request);
    const merged = pull !== null && typeof pull.merged_at === 'string';
    const providerState = merged ? 'merged' : text(item.state_reason) || text(item.state);

    return {
        ref: githubRef(locator, number),
        number,
        title: capped(item.title, HOST_LIMITS.title),
        state: stateOf(text(item.state), merged),
        providerState,
        author: login(item.user),
        labels: names(item.labels, 'name'),
        assignees: names(item.assignees, 'login'),
        comments: count(item.comments),
        updatedAt: text(item.updated_at),
        url: text(item.html_url),
        draft: item.draft === true
    };
}

export interface SearchPage<Item> {
    items: Item[];
    total: number;
}

export function searchIssues(value: unknown): SearchPage<HostIssueSummary> {
    const page = object(value);

    return {
        items: list(page.items).map((item) => {
            const { draft: _draft, ...issue } = searchItem(item);

            return issue;
        }),
        total: count(page.total_count)
    };
}

export function searchChanges(value: unknown): SearchPage<HostChangeSummary> {
    const page = object(value);

    return { items: list(page.items).map(searchItem), total: count(page.total_count) };
}

/* What `gh issue view --json` and `gh pr view --json` share. */
function viewed(value: Json, locator: string): HostIssue {
    const number = count(value.number);
    const thread = list(value.comments).map(commentOf);

    return {
        ref: githubRef(locator, number),
        number,
        title: capped(value.title, HOST_LIMITS.title),
        state: stateOf(text(value.state), false),
        providerState: text(value.stateReason) || text(value.state).toLowerCase(),
        author: login(value.author),
        labels: names(value.labels, 'name'),
        assignees: names(value.assignees, 'login'),
        comments: thread.length,
        updatedAt: text(value.updatedAt),
        url: text(value.url),
        body: capped(value.body, HOST_LIMITS.body),
        createdAt: text(value.createdAt),
        thread
    };
}

export function issueOf(value: unknown, locator: string): HostIssue {
    return viewed(object(value), locator);
}

const PENDING = new Set(['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED']);

/* A check run's conclusion, or a status's state, in five words; one Ruimte does not know is a failure. */
export function checkState(status: string, conclusion: string): HostCheckState {
    if (status !== '' && status !== 'COMPLETED') {
        return 'pending';
    }

    if (conclusion === 'SUCCESS') {
        return 'success';
    }

    if (conclusion === 'NEUTRAL') {
        return 'neutral';
    }

    if (conclusion === 'SKIPPED') {
        return 'skipped';
    }

    return PENDING.has(conclusion) ? 'pending' : 'failure';
}

/* The job of an Actions run a check's link points at, whose log `gh` can read. */
export function jobIdOf(url: string): string | null {
    return /\/actions\/runs\/\d+\/job\/(\d+)/.exec(url)?.[1] ?? null;
}

function checkOf(value: unknown): HostCheck {
    const check = object(value);

    // A commit status names itself `context` and has one `state`; a check run has a status and a conclusion.
    if (text(check.__typename) === 'StatusContext') {
        const state = text(check.state);
        const url = text(check.targetUrl);

        return { name: text(check.context), state: checkState('', state), providerState: state.toLowerCase(), ...(url === '' ? {} : { url }), hasLog: false };
    }

    const status = text(check.status);
    const conclusion = text(check.conclusion);
    const url = text(check.detailsUrl);
    const workflow = text(check.workflowName);

    return {
        name: text(check.name),
        state: checkState(status, conclusion),
        providerState: (status === 'COMPLETED' ? conclusion : status).toLowerCase(),
        ...(workflow === '' ? {} : { workflow }),
        ...(url === '' ? {} : { url }),
        hasLog: jobIdOf(url) !== null
    };
}

/* `gh pr view --json` with the unresolved threads the GraphQL pages hold. */
export function changeOf(value: unknown, locator: string, threads: HostThread[], threadsCut = false): HostChange {
    const view = object(value);
    const issue = viewed(view, locator);
    const mergeable = text(view.mergeable).toLowerCase();
    const review = text(view.reviewDecision).toLowerCase();

    return {
        ...issue,
        state: stateOf(text(view.state), false),
        providerState: text(view.state).toLowerCase(),
        draft: view.isDraft === true,
        head: text(view.headRefName),
        base: text(view.baseRefName),
        headSha: text(view.headRefOid),
        additions: count(view.additions),
        deletions: count(view.deletions),
        files: count(view.changedFiles),
        ...(mergeable === '' ? {} : { mergeable }),
        ...(review === '' ? {} : { review }),
        checks: list(view.statusCheckRollup).map(checkOf),
        threads,
        ...(threadsCut ? { threadsCut } : {})
    };
}

/* The unresolved review threads of one page of `reviewThreads`, and the cursor of the next page while there is one. */
export function threadPageOf(value: unknown): { threads: HostThread[]; next: string | null } {
    const threads = object(object(object(object(object(value).data).repository).pullRequest).reviewThreads);
    const info = object(threads.pageInfo);
    const next = info.hasNextPage === true ? text(info.endCursor) : '';

    return {
        threads: list(threads.nodes)
            .map(object)
            .filter((thread) => thread.isResolved !== true)
            .map((thread) => ({
                path: text(thread.path),
                line: typeof thread.line === 'number' ? thread.line : null,
                outdated: thread.isOutdated === true,
                comments: list(object(thread.comments).nodes).map(commentOf)
            })),
        next: next === '' ? null : next
    };
}

/* The change `gh pr list --head` found for a branch: the open one, else the first. */
export function changeOfBranch(value: unknown): number | null {
    const found = list(value).map(object);
    const open = found.find((change) => text(change.state) === 'OPEN') ?? found[0];

    return open === undefined ? null : count(open.number);
}
