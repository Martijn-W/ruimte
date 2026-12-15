import { stripVTControlCharacters } from 'node:util';
import {
    HOST_LIMITS,
    type HostChange,
    type HostChangeSummary,
    type HostCheck,
    type HostIssue,
    type HostIssueSummary,
    type HostRepoStatus,
    type HostThread
} from '@ruimte/contracts';
import { ghError, type GhRunner } from '../../../git/github.ts';
import { GitError } from '../../../git/run.ts';
import {
    HostError,
    type HostChangeQuery,
    type HostCheckLog,
    type HostCheckout,
    type HostIssueQuery,
    type HostPage,
    type HostProvider,
    type ParsedRef
} from '../../provider.ts';
import { changeOf, changeOfBranch, GITHUB, issueOf, jobIdOf, parseJson, searchChanges, searchIssues, threadPageOf, type SearchPage } from './github-json.ts';

const DEFAULT_PAGE = 20;
// The search API answers no further than its first thousand results.
const SEARCH_WINDOW = 1000;
// A change with hundreds of open threads says what it needs in its first hundred.
const MAX_THREADS = 100;
const MAX_THREAD_PAGES = 5;
// The end of a job's log is kept while gh streams it; a timestamp before every line makes it about twice what is printed.
const LOG_READ_CHARS = HOST_LIMITS.checkLog * 2;
// Each of these widens a search past the project's repositories, since the repo: qualifiers are read as either of them.
const SCOPE_QUALIFIER = /(?:^|[\s(])-?(?:repo|org|user|owner)\s*:/i;

const REMOTE = /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?|[^@\s/]+@)github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;
const LINK = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)\/(?:issues|pull)\/(\d+)(?:[/?#].*)?$/i;
const SHORT = /^([\w.-]+\/[\w.-]+)#(\d+)$/;
const NUMBER = /^#?(\d+)$/;

const ISSUE_FIELDS = 'number,title,state,stateReason,author,body,labels,assignees,comments,createdAt,updatedAt,url';
const CHANGE_FIELDS =
    'number,title,state,isDraft,author,body,labels,assignees,comments,createdAt,updatedAt,url,headRefName,baseRefName,headRefOid,additions,deletions,changedFiles,mergeable,reviewDecision,statusCheckRollup';

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $endCursor) {
        nodes { isResolved isOutdated path line comments(first: 50) { nodes { author { login } body createdAt } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

// Actions writes a timestamp before every line and colors some of them, which only costs an agent's context.
const LOG_STAMP = /^﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?/;

/* `owner/name` as `gh` takes it: owner and name apart for GraphQL. */
function ownerAndName(locator: string): { owner: string; name: string } {
    const [owner = '', name = ''] = locator.split('/');

    return { owner, name };
}

function positive(number: string): number | null {
    const value = Number(number);

    return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/* GitHub through the person's own `gh`, which holds the login: Ruimte only runs `gh` and never reads its token. */
export class GitHubProvider implements HostProvider {
    readonly id = GITHUB;
    private readonly run: GhRunner;

    constructor(run: GhRunner) {
        this.run = run;
    }

    repoOf(remoteUrl: string): string | null {
        const match = REMOTE.exec(remoteUrl.trim());

        return match === null ? null : `${match[1]}/${match[2]}`;
    }

    parseRef(text: string): ParsedRef | null {
        const value = text.trim();
        const link = LINK.exec(value) ?? SHORT.exec(value);

        if (link !== null) {
            const number = positive(link[2]!);

            return number === null ? null : { locator: link[1]!, number };
        }

        const bare = NUMBER.exec(value);
        const number = bare === null ? null : positive(bare[1]!);

        return number === null ? null : { locator: null, number };
    }

    async status(repo: HostCheckout): Promise<HostRepoStatus> {
        const base = { provider: repo.provider, locator: repo.locator, label: repo.label };

        try {
            const account = (await this.gh(['api', 'user', '--jq', '.login'], repo.path)).trim();

            return { ...base, reachable: true, ...(account === '' ? {} : { account }) };
        } catch (e) {
            if (e instanceof HostError && (e.code === 'gh-missing' || e.code === 'gh-unauthenticated' || e.code === 'gh-failed')) {
                return { ...base, reachable: false, reason: e.code, message: e.message };
            }

            throw e;
        }
    }

    async issues(repos: readonly HostCheckout[], query: HostIssueQuery): Promise<HostPage<HostIssueSummary>> {
        const state = query.state ?? 'open';
        const qualifiers = ['is:issue', ...(state === 'all' ? [] : [`is:${state}`])];

        return this.search(repos, qualifiers, query, searchIssues);
    }

    async issue(repo: HostCheckout, number: number): Promise<HostIssue> {
        return issueOf(parseJson(await this.gh(['issue', 'view', String(number), '--repo', repo.locator, '--json', ISSUE_FIELDS], repo.path)), repo.locator);
    }

    async changes(repos: readonly HostCheckout[], query: HostChangeQuery): Promise<HostPage<HostChangeSummary>> {
        const state = query.state ?? 'open';
        const qualifiers = [
            'is:pr',
            ...(state === 'all' ? [] : state === 'closed' ? ['is:closed', 'is:unmerged'] : [`is:${state}`]),
            ...(query.mine === true ? ['author:@me'] : [])
        ];

        return this.search(repos, qualifiers, query, searchChanges);
    }

    async change(repo: HostCheckout, number: number): Promise<HostChange> {
        const [view, { threads, cut }] = await Promise.all([
            this.gh(['pr', 'view', String(number), '--repo', repo.locator, '--json', CHANGE_FIELDS], repo.path),
            this.threads(repo, number)
        ]);

        return changeOf(parseJson(view), repo.locator, threads, cut);
    }

    /* The unresolved review threads, a page at a time, until MAX_THREADS of them or MAX_THREAD_PAGES pages are read. */
    private async threads(repo: HostCheckout, number: number): Promise<{ threads: HostThread[]; cut: boolean }> {
        const { owner, name } = ownerAndName(repo.locator);
        const threads: HostThread[] = [];
        let next: string | null = null;

        for (let page = 0; page < MAX_THREAD_PAGES; page++) {
            const output = await this.gh(
                [
                    'api',
                    'graphql',
                    '-f',
                    `query=${THREADS_QUERY}`,
                    '-f',
                    `owner=${owner}`,
                    '-f',
                    `name=${name}`,
                    '-F',
                    `number=${number}`,
                    ...(next === null ? [] : ['-f', `endCursor=${next}`])
                ],
                repo.path
            );
            const read = threadPageOf(parseJson(output));
            threads.push(...read.threads);
            next = read.next;

            if (next === null || threads.length >= MAX_THREADS) {
                break;
            }
        }

        return { threads: threads.slice(0, MAX_THREADS), cut: next !== null || threads.length > MAX_THREADS };
    }

    async changeOfBranch(repo: HostCheckout, branch: string): Promise<number | null> {
        const output = await this.gh(
            ['pr', 'list', '--repo', repo.locator, '--head', branch, '--state', 'all', '--json', 'number,state', '--limit', '10'],
            repo.path
        );

        return changeOfBranch(parseJson(output));
    }

    async checkLog(repo: HostCheckout, check: HostCheck, tail?: number): Promise<HostCheckLog> {
        const job = check.url === undefined ? null : jobIdOf(check.url);

        if (job === null) {
            throw new HostError(
                'no-log',
                `${check.name} is not a GitHub Actions job, so its log is only on its own page`,
                check.url === undefined ? [] : [`url\t${check.url}`]
            );
        }

        const raw = await this.gh(['api', `repos/${repo.locator}/actions/jobs/${job}/logs`], repo.path, { keepTail: LOG_READ_CHARS });
        // A log that filled what was kept starts with a line cut in half, and had more before it.
        const read = raw.length >= LOG_READ_CHARS;
        const lines = stripVTControlCharacters(read ? raw.slice(raw.indexOf('\n') + 1) : raw)
            .split('\n')
            .map((line) => line.replace(/\r$/, '').replace(LOG_STAMP, ''));

        while (lines.at(-1) === '') {
            lines.pop();
        }

        const kept = tail === undefined ? lines : lines.slice(-tail);
        let log = kept.join('\n');
        let cut = read || kept.length < lines.length;

        if (log.length > HOST_LIMITS.checkLog) {
            log = log.slice(-HOST_LIMITS.checkLog);
            log = log.slice(log.indexOf('\n') + 1);
            cut = true;
        }

        return { log, cut };
    }

    private async search<Item>(
        repos: readonly HostCheckout[],
        qualifiers: readonly string[],
        query: Pick<HostIssueQuery, 'assigned' | 'query' | 'cursor' | 'limit'>,
        read: (value: unknown) => SearchPage<Item>
    ): Promise<HostPage<Item>> {
        const [first] = repos;

        if (first === undefined) {
            return { items: [] };
        }

        if (query.query !== undefined && SCOPE_QUALIFIER.test(query.query)) {
            throw new HostError('bad-query', 'query searches only the repositories of this project, so it takes no repo:, org: or user: qualifier');
        }

        const limit = Math.min(query.limit ?? DEFAULT_PAGE, HOST_LIMITS.page);
        const page = query.cursor === undefined ? 1 : (positive(query.cursor) ?? 1);
        // Several repo: qualifiers are read as either of them, so one search covers every repository of the project.
        const search = [...repos.map((repo) => `repo:${repo.locator}`), ...qualifiers, ...(query.assigned === true ? ['assignee:@me'] : []), query.query ?? '']
            .join(' ')
            .trim();
        const output = await this.gh(
            [
                'api',
                '-X',
                'GET',
                'search/issues',
                '-f',
                `q=${search}`,
                '-f',
                'sort=updated',
                '-f',
                'order=desc',
                '-f',
                `per_page=${limit}`,
                '-f',
                `page=${page}`
            ],
            first.path
        );
        const found = read(parseJson(output));
        const more = page * limit < Math.min(found.total, SEARCH_WINDOW);

        return { items: found.items, ...(more ? { cursor: String(page + 1) } : {}) };
    }

    private async gh(args: string[], cwd: string, options?: { keepTail?: number }): Promise<string> {
        let result;

        try {
            result = await (options === undefined ? this.run(args, cwd) : this.run(args, cwd, options));
        } catch (e) {
            if (e instanceof GitError && e.code === 'folder-missing') {
                throw new HostError('folder-missing', e.message);
            }

            throw e;
        }

        if (result.code === 0) {
            return result.stdout;
        }

        if (/could not resolve to (an issue|a pullrequest|a pull request)|no pull requests? found|HTTP 404/i.test(result.stderr)) {
            throw new HostError('not-found', `GitHub has no such issue or pull request: ${result.stderr.trim()}`);
        }

        const error = ghError(result);

        throw new HostError(error.code as 'gh-missing' | 'gh-unauthenticated' | 'gh-failed', error.message);
    }
}
