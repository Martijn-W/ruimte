import { describe, expect, test } from 'bun:test';
import { HOST_LIMITS } from '@ruimte/contracts';
import type { GhRunner } from '../../../git/github.ts';
import type { HostCheckout } from '../../provider.ts';
import { checkState } from './github-json.ts';
import { GitHubProvider } from './github-provider.ts';

const REPO: HostCheckout = { provider: 'github', locator: 'owner/app', label: 'app', path: '/work/app' };

interface Answer {
    code?: number;
    stdout?: string;
    stderr?: string;
}

/* A `gh` that answers by the first words of its arguments, and keeps every call. */
function recorded(answers: Record<string, Answer>): { provider: GitHubProvider; calls: string[][] } {
    const calls: string[][] = [];
    const run: GhRunner = async (args) => {
        calls.push(args);

        const key = Object.keys(answers).find((prefix) => args.join(' ').startsWith(prefix));
        const answer = key === undefined ? { code: 1, stderr: `no answer for ${args.join(' ')}` } : answers[key]!;

        return { code: answer.code ?? 0, stdout: answer.stdout ?? '', stderr: answer.stderr ?? '' };
    };

    return { provider: new GitHubProvider(run), calls };
}

const PR_VIEW = {
    number: 7,
    title: 'Fix the lexer',
    state: 'OPEN',
    isDraft: false,
    author: { login: 'ada' },
    body: 'Fixes #3',
    labels: [{ name: 'bug' }],
    assignees: [],
    comments: [{ author: { login: 'grace' }, body: 'Looks good', createdAt: '2026-12-02T10:00:00Z' }],
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-02T10:00:00Z',
    url: 'https://github.com/owner/app/pull/7',
    headRefName: 'lexer',
    baseRefName: 'main',
    headRefOid: 'abc123',
    additions: 12,
    deletions: 3,
    changedFiles: 2,
    mergeable: 'MERGEABLE',
    reviewDecision: 'CHANGES_REQUESTED',
    statusCheckRollup: [
        {
            __typename: 'CheckRun',
            name: 'test',
            status: 'COMPLETED',
            conclusion: 'FAILURE',
            workflowName: 'CI',
            detailsUrl: 'https://github.com/owner/app/actions/runs/11/job/22'
        },
        { __typename: 'CheckRun', name: 'lint', status: 'IN_PROGRESS', conclusion: '', detailsUrl: 'https://github.com/owner/app/actions/runs/11/job/23' },
        { __typename: 'StatusContext', context: 'deploy/preview', state: 'SUCCESS', targetUrl: 'https://preview.example.com' }
    ]
};

const THREAD_PAGE = {
    data: {
        repository: {
            pullRequest: {
                reviewThreads: {
                    nodes: [
                        {
                            isResolved: false,
                            isOutdated: false,
                            path: 'src/lexer.ts',
                            line: 40,
                            comments: { nodes: [{ author: { login: 'grace' }, body: 'Off by one?', createdAt: '2026-12-02T09:00:00Z' }] }
                        },
                        { isResolved: true, isOutdated: false, path: 'src/old.ts', line: 1, comments: { nodes: [] } }
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null }
                }
            }
        }
    }
};

describe('refs and remotes', () => {
    const { provider } = recorded({});

    test('names the repository of a GitHub remote over https and ssh, and no other host', () => {
        expect(provider.repoOf('https://github.com/owner/app.git')).toBe('owner/app');
        expect(provider.repoOf('git@github.com:owner/app.git')).toBe('owner/app');
        expect(provider.repoOf('ssh://git@github.com/owner/app')).toBe('owner/app');
        expect(provider.repoOf('https://gitlab.com/owner/app.git')).toBeNull();
    });

    test('reads a link, owner/name#12 and #12, and leaves other text', () => {
        expect(provider.parseRef('https://github.com/owner/app/pull/7/files')).toEqual({ locator: 'owner/app', number: 7 });
        expect(provider.parseRef('https://github.com/owner/app/issues/3')).toEqual({ locator: 'owner/app', number: 3 });
        expect(provider.parseRef('owner/app#12')).toEqual({ locator: 'owner/app', number: 12 });
        expect(provider.parseRef('#12')).toEqual({ locator: null, number: 12 });
        expect(provider.parseRef('ENG-12')).toBeNull();
        expect(provider.parseRef('#0')).toBeNull();
    });
});

describe('status', () => {
    test('names the account gh works as', async () => {
        const { provider, calls } = recorded({ 'api user': { stdout: 'ada\n' } });

        expect(await provider.status(REPO)).toEqual({ provider: 'github', locator: 'owner/app', label: 'app', reachable: true, account: 'ada' });
        expect(calls).toEqual([['api', 'user', '--jq', '.login']]);
    });

    test('says plainly when gh is missing or not signed in', async () => {
        const missing = recorded({ 'api user': { code: 128, stderr: 'gh could not be started' } });
        const signedOut = recorded({ 'api user': { code: 4, stderr: 'To get started with GitHub CLI, please run:  gh auth login' } });

        expect(await missing.provider.status(REPO)).toMatchObject({ reachable: false, reason: 'gh-missing' });
        expect(await signedOut.provider.status(REPO)).toMatchObject({ reachable: false, reason: 'gh-unauthenticated' });
    });
});

describe('lists', () => {
    test('searches every repository at once, newest first, and hands a cursor while more pages are left', async () => {
        const { provider, calls } = recorded({
            'api -X GET search/issues': {
                stdout: JSON.stringify({
                    total_count: 45,
                    items: [
                        {
                            number: 3,
                            title: 'Crash on start',
                            state: 'open',
                            user: { login: 'ada' },
                            labels: [{ name: 'bug' }],
                            assignees: [{ login: 'grace' }],
                            comments: 2,
                            updated_at: '2026-12-02T10:00:00Z',
                            html_url: 'https://github.com/owner/app/issues/3',
                            repository_url: 'https://api.github.com/repos/owner/app'
                        }
                    ]
                })
            }
        });
        const page = await provider.issues([REPO, { ...REPO, locator: 'owner/lib' }], { assigned: true, query: 'crash', cursor: '2', limit: 20 });

        expect(page).toEqual({
            items: [
                {
                    ref: 'github:owner/app#3',
                    number: 3,
                    title: 'Crash on start',
                    state: 'open',
                    providerState: 'open',
                    author: 'ada',
                    labels: ['bug'],
                    assignees: ['grace'],
                    comments: 2,
                    updatedAt: '2026-12-02T10:00:00Z',
                    url: 'https://github.com/owner/app/issues/3'
                }
            ],
            cursor: '3'
        });
        expect(calls[0]).toContain('q=repo:owner/app repo:owner/lib is:issue is:open assignee:@me crash');
        expect(calls[0]).toContain('page=2');
    });

    test('refuses a query that would search past the repositories of the project', async () => {
        const { provider, calls } = recorded({});

        for (const query of ['repo:other/thing crash', 'crash org:other', 'crash (user:someone)']) {
            await expect(provider.issues([REPO], { query })).rejects.toMatchObject({ code: 'bad-query' });
        }

        expect(calls).toEqual([]);
    });

    test('tells a merged pull request from a closed one, and keeps its draft', async () => {
        const { provider, calls } = recorded({
            'api -X GET search/issues': {
                stdout: JSON.stringify({
                    total_count: 2,
                    items: [
                        {
                            number: 7,
                            state: 'closed',
                            draft: false,
                            pull_request: { merged_at: '2026-12-02T10:00:00Z' },
                            html_url: 'https://github.com/owner/app/pull/7'
                        },
                        { number: 8, state: 'open', draft: true, pull_request: { merged_at: null }, html_url: 'https://github.com/owner/app/pull/8' }
                    ]
                })
            }
        });
        const page = await provider.changes([REPO], { state: 'all', mine: true });

        expect(page.items.map((change) => [change.ref, change.state, change.draft])).toEqual([
            ['github:owner/app#7', 'merged', false],
            ['github:owner/app#8', 'open', true]
        ]);
        expect(page.cursor).toBeUndefined();
        expect(calls[0]).toContain('q=repo:owner/app is:pr author:@me');
    });
});

describe('change', () => {
    test('reads checks in five words and only the unresolved threads', async () => {
        const { provider } = recorded({ 'pr view 7': { stdout: JSON.stringify(PR_VIEW) }, 'api graphql': { stdout: JSON.stringify(THREAD_PAGE) } });
        const change = await provider.change(REPO, 7);

        expect(change).toMatchObject({
            ref: 'github:owner/app#7',
            state: 'open',
            head: 'lexer',
            base: 'main',
            headSha: 'abc123',
            additions: 12,
            files: 2,
            mergeable: 'mergeable',
            review: 'changes_requested',
            comments: 1
        });
        expect(change.checks).toEqual([
            {
                name: 'test',
                state: 'failure',
                providerState: 'failure',
                workflow: 'CI',
                url: 'https://github.com/owner/app/actions/runs/11/job/22',
                hasLog: true
            },
            { name: 'lint', state: 'pending', providerState: 'in_progress', url: 'https://github.com/owner/app/actions/runs/11/job/23', hasLog: true },
            { name: 'deploy/preview', state: 'success', providerState: 'success', url: 'https://preview.example.com', hasLog: false }
        ]);
        expect(change.threads).toEqual([
            { path: 'src/lexer.ts', line: 40, outdated: false, comments: [{ author: 'grace', body: 'Off by one?', createdAt: '2026-12-02T09:00:00Z' }] }
        ]);
    });

    test('reads threads a page at a time and stops at a hundred, saying more were left', async () => {
        const many = Array.from({ length: 60 }, (_, i) => ({ isResolved: false, isOutdated: false, path: `src/${i}.ts`, line: 1, comments: { nodes: [] } }));
        const page = { data: { repository: { pullRequest: { reviewThreads: { nodes: many, pageInfo: { hasNextPage: true, endCursor: 'next' } } } } } };
        const { provider, calls } = recorded({ 'pr view 7': { stdout: JSON.stringify(PR_VIEW) }, 'api graphql': { stdout: JSON.stringify(page) } });
        const change = await provider.change(REPO, 7);
        const graphql = calls.filter((args) => args[1] === 'graphql');

        expect(change.threads).toHaveLength(100);
        expect(change.threadsCut).toBe(true);
        expect(graphql).toHaveLength(2);
        expect(graphql[1]).toContain('endCursor=next');
    });

    test('counts a conclusion it does not know as a failure, never a pass', () => {
        expect(checkState('COMPLETED', 'SUCCESS')).toBe('success');
        expect(checkState('COMPLETED', 'STALE')).toBe('failure');
        expect(checkState('COMPLETED', 'SOMETHING_NEW')).toBe('failure');
        expect(checkState('QUEUED', '')).toBe('pending');
        expect(checkState('', 'EXPECTED')).toBe('pending');
    });

    test('says when there is no such pull request', async () => {
        const { provider } = recorded({ 'pr view 99': { code: 1, stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 99.' } });

        await expect(provider.change(REPO, 99)).rejects.toMatchObject({ code: 'not-found' });
    });

    test('finds the open pull request of a branch before a closed one', async () => {
        const { provider, calls } = recorded({
            'pr list': {
                stdout: JSON.stringify([
                    { number: 4, state: 'CLOSED' },
                    { number: 9, state: 'OPEN' }
                ])
            }
        });

        expect(await provider.changeOfBranch(REPO, 'lexer')).toBe(9);
        expect(calls[0]).toEqual(['pr', 'list', '--repo', 'owner/app', '--head', 'lexer', '--state', 'all', '--json', 'number,state', '--limit', '10']);
    });
});

describe('checkLog', () => {
    const check = {
        name: 'test',
        state: 'failure' as const,
        providerState: 'failure',
        url: 'https://github.com/owner/app/actions/runs/11/job/22',
        hasLog: true
    };

    test("reads the job's log without timestamps or colors, its last lines when asked", async () => {
        const log = ['2026-12-02T10:00:00.1234567Z one', '2026-12-02T10:00:01.0000000Z \u001b[31mtwo\u001b[0m', '2026-12-02T10:00:02.0000000Z three', ''].join(
            '\n'
        );
        const { provider, calls } = recorded({ 'api repos/owner/app/actions/jobs/22/logs': { stdout: log } });

        expect(await provider.checkLog(REPO, check, 2)).toEqual({ log: 'two\nthree', cut: true });
        expect(calls).toEqual([['api', 'repos/owner/app/actions/jobs/22/logs']]);
    });

    test('asks gh to keep only the end of a long log while it streams, and reads a full end as cut', async () => {
        let kept: number | undefined;
        const end = `${'x'.repeat(HOST_LIMITS.checkLog * 2 - 10)}\nlast line`;
        const provider = new GitHubProvider(async (_args, _cwd, options) => {
            kept = options?.keepTail;

            return { code: 0, stdout: end.slice(-HOST_LIMITS.checkLog * 2), stderr: '' };
        });
        const read = await provider.checkLog(REPO, check, 1);

        expect(kept).toBe(HOST_LIMITS.checkLog * 2);
        expect(read).toEqual({ log: 'last line', cut: true });
    });

    test('has no log for a check outside Actions', async () => {
        const { provider, calls } = recorded({});

        await expect(provider.checkLog(REPO, { ...check, url: 'https://preview.example.com', hasLog: false })).rejects.toMatchObject({ code: 'no-log' });
        expect(calls).toEqual([]);
    });
});
