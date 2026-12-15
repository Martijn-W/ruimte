import type { HostChange, HostChangeSummary, HostCheck, HostIssue, HostIssueSummary, HostRepoStatus } from '@ruimte/contracts';
import {
    HostError,
    type HostChangeQuery,
    type HostCheckLog,
    type HostCheckout,
    type HostIssueQuery,
    type HostPage,
    type HostProvider,
    type ParsedRef
} from './provider.ts';

/* A host in memory, on `fake.test/<owner>/<name>` remotes, with refs `fake:<owner>/<name>#<n>` and `#<n>`. */
export class FakeHostProvider implements HostProvider {
    readonly id = 'fake';
    readonly issueList: HostIssue[] = [];
    readonly changeList: HostChange[] = [];
    readonly logs = new Map<string, string>();
    readonly branches = new Map<string, number>();
    /* What every call fails with, such as a CLI that is not signed in; null answers. */
    failure: HostError | null = null;
    /* Every call, as the method and what it was asked. */
    readonly calls: string[] = [];

    repoOf(remoteUrl: string): string | null {
        return /^https:\/\/fake\.test\/([^/]+\/[^/]+)$/.exec(remoteUrl)?.[1] ?? null;
    }

    parseRef(text: string): ParsedRef | null {
        const full = /^([\w-]+\/[\w-]+)#(\d+)$/.exec(text);

        if (full !== null) {
            return { locator: full[1]!, number: Number(full[2]) };
        }

        const bare = /^#(\d+)$/.exec(text);

        return bare === null ? null : { locator: null, number: Number(bare[1]) };
    }

    async status(repo: HostCheckout): Promise<HostRepoStatus> {
        const base = { provider: repo.provider, locator: repo.locator, label: repo.label };

        if (this.failure !== null) {
            return { ...base, reachable: false, reason: 'gh-unauthenticated', message: this.failure.message };
        }

        return { ...base, reachable: true, account: 'person' };
    }

    async issues(repos: readonly HostCheckout[], query: HostIssueQuery): Promise<HostPage<HostIssueSummary>> {
        this.answer(`issues ${repos.map((repo) => repo.locator).join(',')} ${JSON.stringify(query)}`);

        return this.page(
            this.issueList.filter((issue) => query.state === 'all' || issue.state === (query.state ?? 'open')),
            query
        );
    }

    async issue(repo: HostCheckout, number: number): Promise<HostIssue> {
        this.answer(`issue ${repo.locator}#${number}`);

        return this.found(this.issueList, repo, number);
    }

    async changes(repos: readonly HostCheckout[], query: HostChangeQuery): Promise<HostPage<HostChangeSummary>> {
        this.answer(`changes ${repos.map((repo) => repo.locator).join(',')} ${JSON.stringify(query)}`);

        return this.page(
            this.changeList.filter((change) => query.state === 'all' || change.state === (query.state ?? 'open')),
            query
        );
    }

    async change(repo: HostCheckout, number: number): Promise<HostChange> {
        this.answer(`change ${repo.locator}#${number}`);

        return this.found(this.changeList, repo, number);
    }

    async changeOfBranch(repo: HostCheckout, branch: string): Promise<number | null> {
        this.answer(`branch ${repo.locator} ${branch}`);

        return this.branches.get(branch) ?? null;
    }

    async checkLog(repo: HostCheckout, check: HostCheck, tail?: number): Promise<HostCheckLog> {
        this.answer(`log ${repo.locator} ${check.name}`);

        if (!check.hasLog) {
            throw new HostError('no-log', `${check.name} has no log here`);
        }

        const lines = (this.logs.get(check.name) ?? '').split('\n');
        const kept = tail === undefined ? lines : lines.slice(-tail);

        return { log: kept.join('\n'), cut: kept.length < lines.length };
    }

    private answer(call: string): void {
        this.calls.push(call);

        if (this.failure !== null) {
            throw this.failure;
        }
    }

    private found<Item extends { ref: string }>(items: readonly Item[], repo: HostCheckout, number: number): Item {
        const item = items.find((candidate) => candidate.ref === `fake:${repo.locator}#${number}`);

        if (item === undefined) {
            throw new HostError('not-found', `fake:${repo.locator}#${number} does not exist`);
        }

        return item;
    }

    private page<Item>(items: readonly Item[], query: { cursor?: string; limit?: number }): HostPage<Item> {
        const limit = query.limit ?? 20;
        const start = query.cursor === undefined ? 0 : Number(query.cursor);
        const end = start + limit;

        return { items: items.slice(start, end), ...(end < items.length ? { cursor: String(end) } : {}) };
    }
}

/* An issue of the fake host with every field filled, and what a test names over it. */
export function fakeIssue(locator: string, number: number, fields: Partial<HostIssue> = {}): HostIssue {
    return {
        ref: `fake:${locator}#${number}`,
        number,
        title: `Issue ${number}`,
        state: 'open',
        providerState: 'open',
        author: 'someone',
        labels: [],
        assignees: [],
        comments: 0,
        updatedAt: '2026-12-01T10:00:00Z',
        url: `https://fake.test/${locator}/issues/${number}`,
        body: '',
        createdAt: '2026-12-01T09:00:00Z',
        thread: [],
        ...fields
    };
}

export function fakeChange(locator: string, number: number, fields: Partial<HostChange> = {}): HostChange {
    return {
        ...fakeIssue(locator, number),
        url: `https://fake.test/${locator}/pull/${number}`,
        draft: false,
        head: 'feature',
        base: 'main',
        headSha: 'abc1234',
        additions: 10,
        deletions: 2,
        files: 3,
        checks: [],
        threads: [],
        ...fields
    };
}
