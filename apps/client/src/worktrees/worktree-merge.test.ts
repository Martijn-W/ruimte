import { describe, expect, test } from 'bun:test';
import { ActionRefusal } from '@ruimte/actions';
import type { Worktree, WorktreeMergeResult } from '@ruimte/contracts';
import { removeAllQuestion } from '../worktree-rules/worktree-rows.ts';
import { defaultSubject, mergeContents, mergedDescription, mergeTitle, notMergedAfter, runMerges, targetCheckout, type MergeRun } from './worktree-merge.ts';

function worktree(branch: string, extra: Partial<Worktree> = {}): Worktree {
    return {
        path: `/wt/${branch}`,
        branch,
        from: { branch: 'main', commit: 'abc' },
        ...extra
    };
}

function run(branch: string): MergeRun {
    return { worktree: worktree(branch), payload: { repo: '/project', path: `/wt/${branch}`, strategy: 'squash' } };
}

function result(extra: Partial<WorktreeMergeResult> = {}): WorktreeMergeResult {
    return { actionId: 'a', summary: 'ok', output: '', ...extra };
}

function mergeAnswering(answers: Record<string, () => WorktreeMergeResult>): { merge: (run: MergeRun) => Promise<WorktreeMergeResult>; asked: string[] } {
    const asked: string[] = [];
    const merge = async (run: MergeRun): Promise<WorktreeMergeResult> => {
        asked.push(run.payload.path);
        return answers[run.payload.path]!();
    };
    return { merge, asked };
}

describe('runMerges', () => {
    test('merges in order and stops at the first conflict, leaving the rest alone', async () => {
        const { merge, asked } = mergeAnswering({
            '/wt/a': () => result(),
            '/wt/b': () => result({ conflicts: ['x.ts'] }),
            '/wt/c': () => result()
        });
        const outcomes = await runMerges(
            merge,
            [run('a'), run('b'), run('c')],
            () => 'id',
            () => undefined,
            () => undefined
        );
        expect(outcomes.map((outcome) => outcome.kind)).toEqual(['merged', 'conflict']);
        expect(asked).toEqual(['/wt/a', '/wt/b']);
    });

    test('a refusal carries its code and stops the run as well', async () => {
        const { merge, asked } = mergeAnswering({
            '/wt/a': () => {
                throw new ActionRefusal('agent-working', '1 agent is still working in a.');
            },
            '/wt/b': () => result()
        });
        const outcomes = await runMerges(
            merge,
            [run('a'), run('b')],
            () => 'id',
            () => undefined,
            () => undefined
        );
        expect(outcomes).toEqual([{ kind: 'refused', worktree: worktree('a'), code: 'agent-working', message: '1 agent is still working in a.' }]);
        expect(asked).toEqual(['/wt/a']);
    });

    test('a set merges its repositories in list order and names the ones after a conflict as not merged', async () => {
        const member = (repo: string): MergeRun => ({
            worktree: worktree('feature', { path: `/wt/feature/${repo}` }),
            payload: { repo: `/project/${repo}`, path: `/wt/feature/${repo}`, strategy: 'merge' },
            repo
        });
        const runs = [member('api'), member('web'), member('docs')];
        const { merge, asked } = mergeAnswering({
            '/wt/feature/api': () => result(),
            '/wt/feature/web': () => result({ conflicts: ['index.ts'] }),
            '/wt/feature/docs': () => result()
        });

        const outcomes = await runMerges(
            merge,
            runs,
            () => 'id',
            () => undefined,
            () => undefined
        );
        const stopped = outcomes.at(-1)!;

        expect(asked).toEqual(['/wt/feature/api', '/wt/feature/web']);
        expect(stopped.kind).toBe('conflict');
        expect(notMergedAfter(runs, stopped.worktree.path)).toEqual(['docs']);
    });
});

describe('what the merge dialog says', () => {
    test('counts commits and loose files over every worktree', () => {
        expect(mergeContents([worktree('a', { work: { changed: 1, untracked: 2, ahead: 2 } })])).toBe('2 commits and 3 uncommitted files');
        expect(
            mergeContents([worktree('a', { work: { changed: 0, untracked: 0, ahead: 1 } }), worktree('b', { work: { changed: 0, untracked: 1, ahead: 0 } })])
        ).toBe('1 commit and 1 uncommitted file');
        expect(mergeContents([worktree('a', { work: { changed: 0, untracked: 0, ahead: 0 } })])).toBe('nothing yet');
    });

    test('names what goes where', () => {
        expect(mergeTitle([worktree('lexer')])).toBe('Merge lexer into main');
        expect(mergeTitle([worktree('a'), worktree('b'), worktree('c')])).toBe('Merge 3 worktrees into main');
        expect(mergeTitle([worktree('a'), worktree('b', { from: { branch: 'dev', commit: 'x' } })])).toBe('Merge 2 worktrees');
        expect(defaultSubject('Lexer', 'lexer')).toBe('Lexer: work of the agent');
        expect(defaultSubject('', 'lexer')).toBe('lexer: work of the agent');
    });

    test('finds the checkout of a target', () => {
        expect(targetCheckout('/repo', 'main', [], 'main')).toBe('/repo');
        expect(targetCheckout('/repo', 'feature', [worktree('main')], 'main')).toBe('/wt/main');
        expect(targetCheckout('/repo', 'feature', [], 'main')).toBeNull();
    });

    test('says whether the worktree went, and why it stayed', () => {
        expect(mergedDescription(result({ removed: true, branchDeleted: true }))).toBe('Removed the worktree and its branch.');
        expect(mergedDescription(result({ removed: false, kept: '1 agent still runs in it.' }))).toBe('The worktree stays: 1 agent still runs in it.');
        expect(mergedDescription(result())).toBeUndefined();
    });
});

describe('removeAllQuestion', () => {
    test('several clean worktrees are a plain confirm, and one with work names its numbers and asks for force', () => {
        const clean = { changed: 0, untracked: 0, ahead: 0 };
        expect(removeAllQuestion([worktree('a', { work: clean }), worktree('b', { work: clean })])).toMatchObject({
            title: 'Remove 2 worktrees?',
            force: false
        });
        const question = removeAllQuestion([worktree('a', { work: clean }), worktree('b', { work: { changed: 0, untracked: 2, ahead: 1 } })]);
        expect(question).toMatchObject({ confirmLabel: 'Remove anyway', force: true });
        expect(question.description).toBe('b holds 2 new files and 1 commit that main lacks. That is lost, and so are their branches.');
    });
});
