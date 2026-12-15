import type { Worktree, WorktreeSet, WorktreeSetMember, WorktreeWork } from '@ruimte/contracts';
import i18next from 'i18next';
import { isUnderFolder } from '@/paths/file-path';
import { hasWork, workSentence } from '@/worktree-rules/worktree-rows';

/* One repository of a set as a worktree of its own, so what reads a worktree reads a member too. */
export function memberWorktree(set: WorktreeSet, member: WorktreeSetMember): Worktree {
    return {
        path: member.path,
        branch: set.branch,
        ...(member.missing === true ? { missing: true } : {}),
        ...(member.work === undefined ? {} : { work: member.work })
    };
}

function summedWork(works: readonly WorktreeWork[]): WorktreeWork | undefined {
    if (works.length === 0) {
        return undefined;
    }

    const behind = works.reduce((sum, work) => sum + (work.behind ?? 0), 0);
    const operation = works.find((work) => work.operation !== undefined)?.operation;

    return {
        changed: works.reduce((sum, work) => sum + work.changed, 0),
        untracked: works.reduce((sum, work) => sum + work.untracked, 0),
        ahead: works.reduce((sum, work) => sum + work.ahead, 0),
        ...(behind > 0 ? { behind } : {}),
        ...(operation === undefined ? {} : { operation })
    };
}

/* A set as one worktree: its folder, its branch, the node it was made for and the work of every member together. */
export function setAsWorktree(set: WorktreeSet): Worktree {
    const work = summedWork(set.members.flatMap((member) => (member.work === undefined ? [] : [member.work])));

    return {
        path: set.path,
        branch: set.branch,
        ...(set.nodeId === undefined ? {} : { nodeId: set.nodeId }),
        ...(set.projectId === undefined ? {} : { projectId: set.projectId }),
        ...(set.members.length > 0 && set.members.every((member) => member.missing === true) ? { missing: true } : {}),
        ...(work === undefined ? {} : { work })
    };
}

/* The worktrees that belong to no set: a member already shows under its set's row. */
export function withoutSetMembers(worktrees: readonly Worktree[], sets: readonly WorktreeSet[]): readonly Worktree[] {
    if (sets.length === 0) {
        return worktrees;
    }

    const members = new Set(sets.flatMap((set) => set.members.map((member) => member.path)));

    return worktrees.filter((worktree) => !members.has(worktree.path));
}

/* The set whose folder holds `path`, the folder itself included. */
export function setOfPath(sets: readonly WorktreeSet[], path: string | null | undefined): WorktreeSet | null {
    if (!path) {
        return null;
    }

    const trimmed = path.replace(/[/\\]+$/, '');

    return sets.find((set) => trimmed === set.path || isUnderFolder(trimmed, set.path)) ?? null;
}

/* "api: 2 uncommitted files; web: 1 commit that main lacks", for the members that hold work; empty when none does. */
export function setWorkSentence(set: WorktreeSet): string {
    return set.members
        .filter((member) => hasWork(member.work))
        .map((member) => i18next.t('panels:worktree.set.memberWork', { repo: member.label, work: workSentence(memberWorktree(set, member), member.work!) }))
        .join('; ');
}
