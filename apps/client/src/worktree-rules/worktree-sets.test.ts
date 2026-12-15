import { describe, expect, test } from 'bun:test';
import type { Worktree, WorktreeSet } from '@ruimte/contracts';
import { setAsWorktree, setOfPath, setWorkSentence, withoutSetMembers } from './worktree-sets.ts';

const SET: WorktreeSet = {
    path: '/wt/app/feature/app',
    branch: 'feature',
    nodeId: 'c1',
    members: [
        { label: 'app', main: '/app', path: '/wt/app/feature/app', work: { changed: 1, untracked: 0, ahead: 2 } },
        { label: 'api', main: '/app/api', path: '/wt/app/feature/app/api', work: { changed: 0, untracked: 3, ahead: 0, behind: 1 } },
        { label: 'web', main: '/app/web', path: '/wt/app/feature/app/web', work: { changed: 0, untracked: 0, ahead: 0 } }
    ],
    skipped: []
};

const LOOSE: Worktree = { path: '/wt/app/lexer', branch: 'lexer' };
const ROOT_MEMBER: Worktree = { path: '/wt/app/feature/app', branch: 'feature' };

describe('a worktree set', () => {
    test('stands as one row: its members leave the plain worktrees', () => {
        expect(withoutSetMembers([ROOT_MEMBER, LOOSE], [SET])).toEqual([LOOSE]);
        expect(withoutSetMembers([ROOT_MEMBER, LOOSE], [])).toEqual([ROOT_MEMBER, LOOSE]);
    });

    test('adds up the work of its members', () => {
        expect(setAsWorktree(SET)).toEqual({
            path: SET.path,
            branch: 'feature',
            nodeId: 'c1',
            work: { changed: 1, untracked: 3, ahead: 2, behind: 1 }
        });
    });

    test('is missing only once every member is', () => {
        const gone = { ...SET, members: SET.members.map((member) => ({ ...member, missing: true })) };

        expect(setAsWorktree(gone).missing).toBe(true);
        expect(setAsWorktree({ ...SET, members: [gone.members[0]!, SET.members[1]!] }).missing).toBeUndefined();
    });

    test('holds a folder inside it', () => {
        expect(setOfPath([SET], '/wt/app/feature/app/api/src')).toBe(SET);
        expect(setOfPath([SET], '/wt/app/feature/app/')).toBe(SET);
        expect(setOfPath([SET], '/wt/app/lexer')).toBeNull();
    });

    test('says the work of each member that holds any in one sentence', () => {
        expect(setWorkSentence(SET)).toBe('app holds 1 uncommitted file and 2 commits that the base branch lacks; api holds 3 new files');
        expect(setWorkSentence({ ...SET, members: [SET.members[2]!] })).toBe('');
    });
});
