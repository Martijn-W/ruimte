import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { GitStatus, ProjectCanvasView, WorktreeSet } from '@ruimte/contracts';
import { act } from 'react';
import { useServers } from '@/state/server';
import { useUi } from '@/state/ui';
import { clickOn, mount, until, type Mounted } from '../../testing/dom';
import { menuItem } from '../../testing/dom-helpers';
import { FakeMachine } from '../../testing/fake-machine';
import { openFakeWorkspace, type FakeWorkspace } from '../../testing/fake-workspace';

const FOLDER = '/work/atlas';
const API = `${FOLDER}/api`;
const WEB = `${FOLDER}/web`;
const SHARED = '/work/shared';
const SET: WorktreeSet = {
    path: '/work/worktrees/atlas/feature/atlas',
    branch: 'feature',
    members: [
        { label: 'api', main: API, path: '/work/worktrees/atlas/feature/atlas/api', work: { changed: 2, untracked: 0, ahead: 0 } },
        { label: 'web', main: WEB, path: '/work/worktrees/atlas/feature/atlas/web', work: { changed: 0, untracked: 0, ahead: 0 } }
    ],
    skipped: []
};
const MAIN: ProjectCanvasView = { kind: 'canvas', id: 'main', name: 'Main', nodes: [], texts: [], edges: [], layouts: [] };

let machine: FakeMachine;
let workspace: FakeWorkspace;
let page: Mounted;

function status(branch: string): GitStatus {
    return {
        repo: true,
        root: null,
        branch,
        detached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        base: 'main',
        mergeBase: null,
        files: [{ path: 'README.md', state: 'unstaged', status: 'M', added: 1, deleted: 0, binary: false }],
        truncated: false,
        live: true
    };
}

function chip(startsWith: string): HTMLElement | null {
    return (
        [...document.body.querySelectorAll<HTMLElement>('button[aria-haspopup="menu"]')].find((candidate) => candidate.textContent?.startsWith(startsWith)) ??
        null
    );
}

/* What the rows of the tree say after their names, which the tree takes in through slots. */
function decorations(): string {
    return page.host.querySelector('.adecore-file-tree-host')?.textContent ?? '';
}

beforeEach(async () => {
    localStorage.clear();
    machine = new FakeMachine();
    machine.answer('git.repos', () => ({
        repos: [
            { path: API, label: 'api', kind: 'nested' as const },
            { path: WEB, label: 'web', kind: 'nested' as const },
            { path: SHARED, label: 'shared', kind: 'root' as const, outside: true }
        ],
        truncated: false
    }));
    machine.answer('git.status', ({ cwd }) => status(cwd.startsWith(SET.path) ? 'feature' : 'main'));
    // The project folder is no repository itself, so it has no worktrees of its own.
    machine.answer('git.worktree-list', () => ({ worktrees: [] }));
    machine.answer('git.worktreeSets', () => ({ sets: [SET] }));
    machine.answer('git.log', () => ({ commits: [], cursor: null }));
    workspace = await openFakeWorkspace(machine, { views: [MAIN] }, { activeViewId: MAIN.id, views: {} });
    page = mount();
    await page.renderApp();
    await act(async () => useUi.getState().setPanel({ open: true, kind: 'git' }));
    await until(() => chip('3 repos') !== null);
});

afterEach(async () => {
    await act(async () => useUi.getState().setPanel({ open: false, kind: 'git' }));
    await page.unmount();
    workspace.close();
    useServers.getState().forget('fake-machine');
});

describe('the git panel over a folder of repositories with a worktree set', () => {
    test('a repository outside the project folder shows its whole path', async () => {
        await until(() => decorations().includes(SHARED));

        expect(decorations()).not.toContain(API);
    });

    test('the picker shows the set as one row with a line per repository, and picking it shows those repositories', async () => {
        await clickOn(chip('3 repos'));
        await until(() => menuItem('feature') !== null);

        const row = menuItem('feature')!;

        expect(row.textContent).toContain('api');
        expect(row.textContent).toContain('web');

        await clickOn(row);
        await until(() => chip('2 repos') !== null);
        await until(() => machine.requests('git.status').some((payload) => payload.cwd === SET.members[0]!.path));

        expect(machine.requests('git.status').some((payload) => payload.cwd === SET.members[1]!.path)).toBe(true);
        await until(() => !decorations().includes(SHARED));
    });
});
