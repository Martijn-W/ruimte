import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import type { WorktreeMergePayload } from '@ruimte/contracts';
import type { AgentHost } from '../agent-calls/host.ts';
import type { AgentMerge, RepoWorktree } from '../git/worktree-host.ts';
import { agentHostFixture, type CanvasFixture } from './agent-host-fixture-test-helpers.ts';

let fx: CanvasFixture;
let merges: AgentMerge[];
let diffed: string[];

/* A host whose worktrees are these, merging and diffing nothing but noting what it was asked. */
function hostWith(worktrees: RepoWorktree[]): AgentHost {
    return {
        ...fx.host(),
        worktrees: {
            list: async () => worktrees,
            diff: async (path) => {
                diffed.push(path);
                return { files: [] } as never;
            },
            hooks: async (payload) => ({ hooks: [], digest: 'none', branch: 'lexer', into: 'main', target: payload.repo }),
            merge: async (payload: Omit<WorktreeMergePayload, 'actionId'>) => {
                merges.push(payload);
                return { actionId: 'merge-1', summary: 'Merged.', output: '', into: 'main' };
            },
            propose: () => {
                throw new Error('no cards here');
            }
        }
    };
}

function worktreeOf(repo: string, branch: string, nodeId?: string): RepoWorktree {
    const main = join(fx.folder, repo);

    return { path: join(fx.worktree, repo, branch), branch, repo, main, ...(nodeId === undefined ? {} : { nodeId }) };
}

beforeEach(async () => {
    fx = await agentHostFixture();
    merges = [];
    diffed = [];
});

afterEach(async () => {
    await fx.dispose();
});

describe('worktree tools over several repositories', () => {
    test('the list names the repository of each row only when there are several', async () => {
        const two = await fx.invoke('worktree_list', {}, 'term', hostWith([worktreeOf('api', 'lexer'), worktreeOf('web', 'parser')]));
        const one = await fx.invoke('worktree_list', {}, 'term', hostWith([worktreeOf('api', 'lexer')]));

        expect(two.lines).toEqual([
            `lexer\t${join(fx.worktree, 'api', 'lexer')}\t-\t-\t0\t0\t0\tapi`,
            `parser\t${join(fx.worktree, 'web', 'parser')}\t-\t-\t0\t0\t0\tweb`
        ]);
        expect(one.lines).toEqual([`lexer\t${join(fx.worktree, 'api', 'lexer')}\t-\t-\t0\t0\t0`]);
    });

    test('a diff finds its branch in whichever repository has it, and repo picks one where two have it', async () => {
        const host = hostWith([worktreeOf('api', 'lexer'), worktreeOf('web', 'lexer'), worktreeOf('web', 'parser')]);

        await fx.invoke('worktree_diff', { branch: 'parser' }, 'term', host);
        const ambiguous = await fx.invoke('worktree_diff', { branch: 'lexer' }, 'term', host);
        await fx.invoke('worktree_diff', { branch: 'lexer', repo: 'api' }, 'term', host);

        expect(ambiguous.lines).toEqual([expect.stringMatching(/^refused\tambiguous-worktree\t/), 'repo\tapi', 'repo\tweb']);
        expect(diffed).toEqual([join(fx.worktree, 'web', 'parser'), join(fx.worktree, 'api', 'lexer')]);
    });

    test('a merge found without repo runs in the main checkout of its own repository', async () => {
        fx.knobs.modes = { 'term-1': 'full-access' };
        await fx.lineage.put({ projectId: fx.projectId, nodeId: 'chat-kid', openedBy: 'term-1', depth: 1, agent: true });

        const { lines } = await fx.invoke(
            'worktree_merge',
            { branch: 'lexer' },
            'term',
            hostWith([worktreeOf('api', 'parser'), worktreeOf('web', 'lexer', 'chat-kid')])
        );

        expect(lines[0]).toStartWith('merged\tlexer\t');
        expect(merges.map((merge) => [merge.repo, merge.path])).toEqual([[join(fx.folder, 'web'), join(fx.worktree, 'web', 'lexer')]]);
    });
});
