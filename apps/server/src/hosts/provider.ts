import { CodedError } from '@adecore/agents';
import type {
    HostChange,
    HostChangesPayload,
    HostChangeSummary,
    HostCheck,
    HostIssue,
    HostIssuesPayload,
    HostIssueSummary,
    HostRepo,
    HostRepoStatus
} from '@ruimte/contracts';

export type HostErrorCode =
    | 'gh-missing'
    | 'gh-unauthenticated'
    | 'gh-failed'
    | 'folder-missing'
    | 'unknown-ref'
    | 'ambiguous-ref'
    | 'no-host'
    | 'not-found'
    | 'no-log'
    | 'bad-query';

export class HostError extends CodedError<HostErrorCode> {}

/* A repository of the project on a host, and the checkout it came from, in which the host's CLI runs. */
export interface HostCheckout extends HostRepo {
    path: string;
}

/* What a provider read off a ref: the repository it names, or null for the default one, and the number in it. */
export interface ParsedRef {
    locator: string | null;
    number: number;
}

/* The filters of a list, without the project: the registry hands a provider only its own repositories. */
export type HostIssueQuery = Omit<HostIssuesPayload, 'projectId' | 'repo'>;
export type HostChangeQuery = Omit<HostChangesPayload, 'projectId' | 'repo'>;

export interface HostPage<Item> {
    items: Item[];
    cursor?: string;
}

export interface HostCheckLog {
    log: string;
    /* Whether lines were left out at the start. */
    cut: boolean;
}

/*
 * One code host or tracker. It names the repositories of its remotes, parses the refs it owns and reads
 * through whatever the person already signed in to, never a token of its own. A failure is a `HostError`.
 */
export interface HostProvider {
    readonly id: string;
    /* The host's name for the repository a remote points at; null for a remote of another host. */
    repoOf(remoteUrl: string): string | null;
    /* A link or a short form this provider owns, without the `<provider>:` prefix; null for text it does not own. */
    parseRef(text: string): ParsedRef | null;
    status(repo: HostCheckout): Promise<HostRepoStatus>;
    issues(repos: readonly HostCheckout[], query: HostIssueQuery): Promise<HostPage<HostIssueSummary>>;
    issue(repo: HostCheckout, number: number): Promise<HostIssue>;
    changes(repos: readonly HostCheckout[], query: HostChangeQuery): Promise<HostPage<HostChangeSummary>>;
    change(repo: HostCheckout, number: number): Promise<HostChange>;
    /* The change whose head is this branch, an open one before a closed one; null when there is none. */
    changeOfBranch(repo: HostCheckout, branch: string): Promise<number | null>;
    /* The log of a check `change` read, its last `tail` lines when given; a `HostError` with `no-log` for a check without one. */
    checkLog(repo: HostCheckout, check: HostCheck, tail?: number): Promise<HostCheckLog>;
}
