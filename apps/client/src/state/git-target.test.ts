import { describe, expect, test } from 'bun:test';
import type { Worktree, WorktreeSet } from '@ruimte/contracts';
import type { CanvasNode } from './canvas.ts';
import { boundGroupsOf, gitPlace, gitTarget, gitTargets, type GitTarget } from './git-target.ts';

function node(id: string, over: Partial<CanvasNode> = {}): CanvasNode {
    return {
        id,
        kind: 'terminal',
        title: id,
        x: 0,
        y: 0,
        w: 100,
        h: 100,
        ...over
    };
}

const group = node('g1', { kind: 'group', x: -100, y: -100, w: 600, h: 600, worktree: { path: '/wt/feature', branch: 'feature/x' } });
const inside = node('n1', { x: 0, y: 0 });
const outside = node('n2', { x: 2000, y: 2000 });
const plain = node('g2', { kind: 'group', x: -100, y: -100, w: 600, h: 600 });

function nodes(...list: CanvasNode[]): Record<string, CanvasNode> {
    return Object.fromEntries(list.map((entry) => [entry.id, entry]));
}

describe('gitTarget', () => {
    test('without a selection the panel is on the project folder, and without a project on no checkout', () => {
        expect(gitTarget(nodes(group, inside), [], '/repo')).toEqual({ cwd: '/repo', label: 'repo', branch: null, kind: 'project' });
        expect(gitTarget({}, [], null)).toEqual({ cwd: null, label: '', branch: null, kind: 'project' });
    });

    test('a selected bound group, or a node inside one, points the panel at its worktree', () => {
        expect(gitTarget(nodes(group, inside), ['g1'], '/repo')).toEqual({
            cwd: '/wt/feature',
            label: 'feature/x',
            branch: 'feature/x',
            kind: 'worktree',
            via: 'g1'
        });
        expect(gitTarget(nodes(group, inside), ['n1'], '/repo').cwd).toBe('/wt/feature');
    });

    test('a terminal whose own folder is a worktree the repository lists points the panel there', () => {
        const agent = node('t1', { cwd: '/home/worktrees/repo-1/lexer/src' });
        const worktrees = [{ path: '/home/worktrees/repo-1/lexer', branch: 'lexer' }];
        expect(gitTarget(nodes(agent), ['t1'], '/repo', worktrees)).toEqual({
            cwd: '/home/worktrees/repo-1/lexer',
            label: 'lexer',
            branch: 'lexer',
            kind: 'worktree',
            via: 't1'
        });
        expect(gitTarget(nodes(agent), ['t1'], '/repo', [{ ...worktrees[0]!, missing: true }]).cwd).toBe('/repo');
    });

    test('a collapsed group carries the members it remembers', () => {
        const collapsed = { ...group, collapsed: true, memberIds: ['n2'] };
        expect(gitTarget(nodes(collapsed, outside), ['n2'], '/repo').cwd).toBe('/wt/feature');
    });

    test('a node outside every bound group, or in a group without a worktree, leaves the panel on the folder', () => {
        expect(gitTarget(nodes(group, outside), ['n2'], '/repo').kind).toBe('project');
        expect(gitTarget(nodes(plain, inside), ['g2', 'n1'], '/repo').kind).toBe('project');
    });

    test('the first selected node that is in a worktree decides', () => {
        expect(gitTarget(nodes(group, inside, outside), ['n2', 'n1'], '/repo').cwd).toBe('/wt/feature');
    });
});

describe('gitTargets', () => {
    test('the project folder comes first, then every worktree the daemon knows', () => {
        const worktrees = [
            { path: '/wt/feature', branch: 'feature/x' },
            { path: '/wt/fix', branch: 'fix/y' }
        ];
        expect(gitTargets(boundGroupsOf(nodes(group)), worktrees, '/repo')).toEqual([
            { cwd: '/repo', label: 'repo', branch: null, kind: 'project' },
            { cwd: '/wt/feature', label: 'feature/x', branch: 'feature/x', kind: 'worktree', group: 'g1' },
            { cwd: '/wt/fix', label: 'fix/y', branch: 'fix/y', kind: 'worktree' }
        ]);
    });

    test('the repositories of the folder take the place the folder itself had', () => {
        const repos = [
            { path: '/repo', label: 'repo', kind: 'root' as const },
            { path: '/repo/backend', label: 'backend', kind: 'submodule' as const }
        ];
        expect(gitTargets([], [], '/repo', repos)).toEqual([
            { cwd: '/repo', label: 'repo', branch: null, kind: 'repo' },
            { cwd: '/repo/backend', label: 'backend', branch: null, kind: 'repo' }
        ]);
    });

    test('a folder that is no repository itself offers only the ones inside it', () => {
        const repos = [{ path: '/apps/one', label: 'one', kind: 'nested' as const }];
        expect(gitTargets([], [], '/apps', repos)).toEqual([{ cwd: '/apps/one', label: 'one', branch: null, kind: 'repo' }]);
    });

    test('a folder that is the one repository it holds is not a repository to name', () => {
        const repos = [{ path: '/repo', label: 'repo', kind: 'root' as const }];
        expect(gitTargets([], [], '/repo', repos)).toEqual([{ cwd: '/repo', label: 'repo', branch: null, kind: 'project' }]);
    });

    test('without an open project only supplied worktrees are offered, and never one whose folder is gone', () => {
        expect(gitTargets([], [{ path: '/wt/feature', branch: 'feature/x' }], null).map((target) => target.cwd)).toEqual(['/wt/feature']);
        expect(gitTargets([], [{ path: '/wt/gone', branch: 'gone', missing: true }], '/repo').map((target) => target.cwd)).toEqual(['/repo']);
    });
});

describe('a worktree set', () => {
    const set: WorktreeSet = {
        path: '/wt/feature/repo',
        branch: 'feature',
        members: [
            { label: 'repo', main: '/repo', path: '/wt/feature/repo' },
            { label: 'api', main: '/repo/api', path: '/wt/feature/repo/api' }
        ],
        skipped: []
    };
    const member: Worktree = { path: '/wt/feature/repo', branch: 'feature' };
    const lexer: Worktree = { path: '/wt/lexer', branch: 'lexer' };

    test('is one place the panel goes, in place of its members', () => {
        const targets = gitTargets([], [member, lexer], '/repo', [], [set]);

        expect(targets.filter((target) => target.kind === 'worktree').map((target) => target.cwd)).toEqual([set.path, lexer.path]);
    });

    test('a node working in it points the panel at the whole set', () => {
        expect(gitTarget(nodes(node('t1', { cwd: '/wt/feature/repo' })), ['t1'], '/repo', [member], [set])).toEqual({
            cwd: set.path,
            label: 'feature',
            branch: 'feature',
            kind: 'worktree',
            via: 't1'
        });
    });
});

describe('gitPlace', () => {
    const folder: GitTarget = { cwd: '/repo', label: 'repo', branch: null, kind: 'project' };
    const feature: GitTarget = { cwd: '/wt/feature', label: 'feature/x', branch: 'feature/x', kind: 'worktree', via: 'n1' };
    const fix: GitTarget = { cwd: '/wt/fix', label: 'fix/y', branch: 'fix/y', kind: 'worktree' };
    const targets = [folder, feature, fix];

    test('without a pick the panel follows the selection into a worktree', () => {
        expect(gitPlace(feature, null, targets)).toEqual({ worktree: feature, following: true });
        expect(gitPlace(folder, null, targets)).toEqual({ worktree: null, following: false });
    });

    test('a worktree picked by hand is no following', () => {
        expect(gitPlace(folder, { target: fix, from: '/repo' }, targets)).toEqual({ worktree: fix, following: false });
    });

    test('the project folder pinned over a selection in a worktree outranks it', () => {
        expect(gitPlace(feature, { target: null, from: '/wt/feature' }, targets)).toEqual({ worktree: null, following: false });
    });

    test('a selection that moves elsewhere takes over again', () => {
        expect(gitPlace(fix, { target: null, from: '/wt/feature' }, targets)).toEqual({ worktree: fix, following: true });
        expect(gitPlace(feature, { target: fix, from: '/repo' }, targets)).toEqual({ worktree: feature, following: true });
    });

    test('a picked worktree that has gone hands the panel back to the selection', () => {
        expect(gitPlace(folder, { target: fix, from: '/repo' }, [folder, feature])).toEqual({ worktree: null, following: false });
    });
});
