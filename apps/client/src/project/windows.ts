import { isApplePlatform } from '@adecore/ui';
import type { ProjectSummary } from '@ruimte/contracts';
import { closeListedProjectLocally } from '@/clients/project/list';
import { desktop, type DesktopBridge, type WindowPoint } from '@/desktop/bridge';
import { confirmLeavingConflict } from '@/project/leave-conflict';
import { closeProject, isOpenHere, openProject } from '@/project/open';
import { detachWindowTab, dropWindowTab, isOnlyTab, restoreWindowTabs, tabAfterClosing, useWindowTabs } from '@/project/window-tabs';
import { endpointKey, splitKey } from '@/state/keys';
import { useProject } from '@/state/project';
import { useSettings } from '@/state/settings';
import { transportFor } from '@/transport';
import { fireAndForget } from '@/transport-api/transport';
import { leaveWorkspace, showStart } from '@/workspace/connections';
import { windowWorkspace } from '@/workspace/window';

/* Whether this app opens windows of its own. The desktop shell does; a browser tab has its own ways. */
export function canOpenWindows(shell: Pick<DesktopBridge, 'openWindow'> | null = desktop()): boolean {
    return typeof shell?.openWindow === 'function';
}

export function canMoveToNewWindow(shell: Pick<DesktopBridge, 'moveToNewWindow'> | null = desktop()): boolean {
    return typeof shell?.moveToNewWindow === 'function';
}

export function openNewWindow(): void {
    desktop()?.openWindow?.(null);
}

export function openInNewWindow(endpointId: string, projectId: string, at?: WindowPoint): void {
    desktop()?.openWindow?.(endpointKey(endpointId, projectId), undefined, at);
}

// The last window stays open on the start screen when its last project closes.
async function closeShownProject(): Promise<void> {
    const closeWindow = desktop()?.closeWindowIfOthers;

    if (!closeWindow) {
        await closeProject();

        return;
    }

    const workspace = windowWorkspace();

    if (!workspace || !(await confirmLeavingConflict())) {
        return;
    }

    await workspace.connection.projects.closeProject();

    if (!(await closeWindow().catch(() => false))) {
        showStart();
    }
}

// The daemon can close a background project without switching the window to it.
export async function closeProjectOn(endpointId: string, summary: ProjectSummary): Promise<void> {
    if (isOpenHere(endpointId, summary.projectId)) {
        const key = endpointKey(endpointId, summary.projectId);
        const next = tabAfterClosing(key);

        if (next === null) {
            // The switcher gives each project the whole window.
            const tabs = useSettings.getState().projectNavigation === 'tabs';
            await (!tabs || isOnlyTab(key) ? closeShownProject() : closeProject());

            return;
        }

        // With tabs the window moves to the tab beside it first, and the project closes once it is off screen.
        const { endpointId: nextEndpointId, id: nextProjectId } = splitKey(next);

        if ((await openProject(nextEndpointId, nextProjectId)) !== 'done' || isOpenHere(endpointId, summary.projectId)) {
            return;
        }
    }

    const transport = transportFor(endpointId);

    if (transport?.status === 'open') {
        await fireAndForget('project.close', transport.request('project.close', { projectId: summary.projectId }));
    }

    // This client can close its copy even while the machine is offline.
    closeListedProjectLocally(endpointId, summary);
}

/* Cmd-click on macOS, Ctrl-click elsewhere: a project opens in a window of its own, the way a link opens in a new tab. */
export function wantsNewWindow(
    event: { metaKey: boolean; ctrlKey: boolean },
    apple = isApplePlatform(),
    shell: Pick<DesktopBridge, 'openWindow'> | null = desktop()
): boolean {
    return canOpenWindows(shell) && (apple ? event.metaKey : event.ctrlKey);
}

export interface MoveDeps {
    shell: Pick<DesktopBridge, 'moveToNewWindow'> | null;
    hasProject(): boolean;
    confirm(): Promise<boolean>;
    flush(): Promise<void>;
    leave(): Promise<void>;
    toStart(): void;
    shownKey(): string | null;
    showTab(key: string): Promise<void>;
}

async function flushWorkspace(): Promise<void> {
    const workspace = windowWorkspace();
    if (!workspace) {
        return;
    }
    const { drawings, diagrams, projects } = workspace.connection;
    await Promise.all([drawings.flush(), diagrams.flush()]);
    await projects.flush();
}

// Reached through a call each: the connections reach this module through the actions, so their exports are not in yet when it loads.
const REAL_MOVE: MoveDeps = {
    shell: null,
    hasProject: () => windowWorkspace() !== null,
    confirm: () => confirmLeavingConflict(),
    flush: () => flushWorkspace(),
    leave: () => leaveWorkspace(),
    toStart: () => showStart(),
    shownKey: () => {
        const { current, currentEndpointId } = useProject.getState();
        return current !== null && currentEndpointId !== null ? endpointKey(currentEndpointId, current.projectId) : null;
    },
    showTab: async (key) => {
        const { endpointId, id } = splitKey(key);
        await openProject(endpointId, id);
    }
};

/*
 * The project on screen, into a window of its own, whose corner goes to `at` when given. What is on
 * screen reaches its files first, so the new window reads what this one showed; the shell hands the
 * project over in one step, and only then does this window let go of it: for the tab beside it when
 * the window has tabs, or else for the start screen.
 */
export async function moveToNewWindow({ at, ...overrides }: Partial<MoveDeps> & { at?: WindowPoint } = {}): Promise<boolean> {
    const deps: MoveDeps = { ...REAL_MOVE, shell: desktop(), ...overrides };
    const move = deps.shell?.moveToNewWindow;
    if (!move || !deps.hasProject() || !(await deps.confirm())) {
        return false;
    }
    // A conflict the person chose to leave behind cannot be written, and the new window reads the file as it is.
    await fireAndForget('deps.flush', deps.flush());
    const key = deps.shownKey();
    const next = key === null ? null : tabAfterClosing(key);
    if (!(await (at === undefined ? move() : move(at)))) {
        return false;
    }
    if (key !== null) {
        dropWindowTab(key);
    }
    if (next !== null) {
        await fireAndForget('deps.showTab', deps.showTab(next));
        return true;
    }
    await fireAndForget('deps.leave', deps.leave());
    deps.toStart();
    return true;
}

/*
 * A tab dragged out of the window, into a window of its own at `at`, for a shell that cannot follow
 * the pointer. The tab on screen moves with what it shows; another tab opens there and leaves this
 * window, or raises the window that has it.
 */
export async function tearOffTab(key: string, at: WindowPoint): Promise<void> {
    if (REAL_MOVE.shownKey() === key) {
        await moveToNewWindow({ at });
        return;
    }
    // Let go of first: the shell raises a window that still keeps the project instead of opening one.
    dropWindowTab(key);
    const { endpointId, id } = splitKey(key);
    openInNewWindow(endpointId, id, at);
}

export function canDragTabs(shell: Pick<DesktopBridge, 'tabDrag'> | null = desktop()): boolean {
    return typeof shell?.tabDrag === 'function';
}

/* The start of the drag under way, which its end waits for: a quick release can come before the start is through. */
let dragStarting: Promise<unknown> = Promise.resolve();

/*
 * A pressed tab left the window: the shell opens it in a window of its own that follows the pointer.
 * What is on screen reaches its files first, so that window reads what this one showed, and this
 * window goes on to the tab beside it, or to the start screen. Another tab leaves the window as it is.
 */
export function tearOutTab(key: string, grab: WindowPoint, tabWidth: number, overrides: Partial<TearOutDeps> = {}): Promise<boolean> {
    const started = startTearOut(key, grab, tabWidth, { ...REAL_MOVE, shell: desktop(), ...overrides });
    dragStarting = started.catch(() => undefined);
    return started;
}

export type TearOutDeps = Omit<MoveDeps, 'shell'> & { shell: Pick<DesktopBridge, 'tabDrag'> | null };

async function startTearOut(key: string, grab: WindowPoint, tabWidth: number, deps: TearOutDeps): Promise<boolean> {
    const drag = deps.shell?.tabDrag;
    if (!drag) {
        return false;
    }
    const shown = deps.shownKey() === key;
    const next = shown ? tabAfterClosing(key) : null;
    // The tab leaves the strip at once, before anything waits, and comes back only if the shell says no.
    const before = useWindowTabs.getState().tabs;
    detachWindowTab(key);
    if (shown) {
        await fireAndForget('deps.flush', deps.flush());
    }
    if (!(await drag('start', key, grab, false, tabWidth).catch(() => false))) {
        restoreWindowTabs(before);
        return false;
    }
    if (next !== null) {
        await fireAndForget('deps.showTab', deps.showTab(next));
    } else if (shown) {
        await fireAndForget('deps.leave', deps.leave());
        deps.toStart();
    }
    return true;
}

export function startWindowDrag(key: string, grab: WindowPoint): Promise<boolean> {
    const started = desktop()?.tabDrag?.('start', key, grab, true) ?? Promise.resolve(false);
    dragStarting = started.catch(() => undefined);
    return started;
}

/* The press let go. Over another window the project goes there, so what is on screen reaches its files first. */
export async function endTabDrag(key: string, whole: boolean): Promise<void> {
    await dragStarting;
    if (whole) {
        await fireAndForget('flushWorkspace', flushWorkspace());
    }
    await fireAndForget('desktop', desktop()?.tabDrag?.('end', key, { x: 0, y: 0 }, whole));
}
