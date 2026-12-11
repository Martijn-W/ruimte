import type { ProjectClosingResult, ProjectSummary } from '@ruimte/contracts';
import i18next from 'i18next';
import { useStore } from 'zustand';
import { dropClientLocal } from '@/clients/project/client-local';
import { readLastProject, type LastProjectStorage } from '@/clients/project/last-project';
import { listProjects } from '@/clients/project/list';
import { closingCount } from '@/clients/project/project-sessions';
import { claimWindow } from '@/clients/project/window-claim';
import { desktop } from '@/desktop/bridge';
import { confirmLeavingConflict } from '@/project/leave-conflict';
import { ProjectSwitch, type SwitchOutcome, type SwitchRun, type SwitchState, type SwitchTarget } from '@/project/project-switch';
import { showViewOnceThere } from '@/project/show-view-once';
import { LOCAL_ENDPOINT_ID, useEndpoints } from '@/state/endpoints';
import { hasLocalMachine, isRealMachine } from '@/state/local-machine';
import { useProject } from '@/state/project';
import { useProjectList } from '@/state/project-list';
import { browserStorage } from '@/state/stored-json';
import { pageWindowTarget, type WindowTarget } from '@/state/window-target';
import { transportFor } from '@/transport';
import { fireAndForget, orNull } from '@/transport-api/transport';
import { enterWorkspace, leaveWorkspace, machineFor, showStart, type OpenRequest } from '@/workspace/connections';
import { ensureMachine } from '@/workspace/reach';
import { useWindow, windowWorkspace } from '@/workspace/window';

export type SwitchPlan =
    | { kind: 'project'; endpointId: string; projectId: string }
    | { kind: 'folder'; endpointId: string; folder: string; createFolder: boolean };

export interface Whereabouts {
    endpointId: string;
    projectId: string;
}

/* The pieces a test stands in for; every call site in the app passes none of them. */
export interface SwitchDeps {
    ensure(endpointId: string, signal: AbortSignal): Promise<string>;
    current(): Whereabouts | null;
    leave(): Promise<void>;
    enter(endpointId: string, request: OpenRequest): Promise<void>;
    toStart(): void;
    /* Asks the shell for this window to show a project (`claimWindow`); false while another window has it. */
    claim(project: Whereabouts | null): Promise<boolean>;
}

const REAL_DEPS: SwitchDeps = {
    ensure: ensureMachine,
    current: () => {
        const { current, currentEndpointId } = useProject.getState();
        return windowWorkspace() && current && currentEndpointId ? { endpointId: currentEndpointId, projectId: current.projectId } : null;
    },
    leave: leaveWorkspace,
    enter: enterWorkspace,
    toStart: showStart,
    claim: (project) => claimWindow(project)
};

function requestOf(plan: SwitchPlan): OpenRequest {
    switch (plan.kind) {
        case 'project':
            return { projectId: plan.projectId };
        case 'folder':
            return { folder: plan.folder, createFolder: plan.createFolder };
    }
}

/*
 * The steps of one switch. The machine is reached before anything moves; one that does not answer
 * leaves the window where it was. Then the shell is asked for the project, which is in one window
 * at a time: when another window has it, that one comes to the front. Then the open project is left
 * and the next one is built in a workspace of its own. A run remembers what it left and what it
 * entered, so going back undoes exactly that.
 */
export function switchRun(plan: SwitchPlan, deps: SwitchDeps = REAL_DEPS): SwitchRun {
    let left: Whereabouts | null = null;
    let entered = false;
    /* What the window showed when it asked the shell for the next project, which going back asks for again. */
    let claimedOver: { here: Whereabouts | null } | null = null;

    const back = async (): Promise<void> => {
        if (entered) {
            await deps.leave();
        }
        if (left === null) {
            if (entered) {
                deps.toStart();
            } else if (claimedOver !== null) {
                await deps.claim(claimedOver.here);
            }
            return;
        }
        try {
            // Another window may have taken the project up while this one was on its way elsewhere.
            if (!(await deps.claim(left))) {
                deps.toStart();
                return;
            }
            await deps.ensure(left.endpointId, new AbortController().signal);
            await deps.enter(left.endpointId, { projectId: left.projectId });
        } catch {
            // The project that was open cannot come back, and a window never shows a workspace without one.
            deps.toStart();
        }
    };

    return {
        async steps({ signal, opening }) {
            const id = await deps.ensure(plan.endpointId, signal);
            if (signal.aborted) {
                return;
            }
            opening();
            const here = deps.current();
            if (plan.kind === 'project' && here?.endpointId === id && here.projectId === plan.projectId) {
                return;
            }
            if (plan.kind === 'project') {
                if (!(await deps.claim({ endpointId: id, projectId: plan.projectId }))) {
                    return;
                }
                claimedOver = { here };
            }
            if (signal.aborted) {
                return;
            }
            if (here) {
                await deps.leave();
                left = here;
            }
            if (signal.aborted) {
                return;
            }
            await deps.enter(id, requestOf(plan));
            entered = true;
            // A folder names its project only once it is open, and that project may be another window's.
            const opened = plan.kind === 'folder' ? deps.current() : null;
            if (opened !== null && !(await deps.claim(opened))) {
                await back();
                entered = false;
                left = null;
            }
        },
        back
    };
}

export const projectSwitch = new ProjectSwitch();

export function useProjectSwitch<T>(selector: (state: SwitchState) => T): T {
    return useStore(projectSwitch.store, selector);
}

function targetOf(plan: SwitchPlan): SwitchTarget {
    return {
        endpointId: plan.endpointId,
        summary:
            plan.kind === 'project'
                ? (useProjectList.getState().projects.find((row) => row.endpointId === plan.endpointId && row.summary.projectId === plan.projectId)?.summary ??
                  null)
                : null,
        folder: plan.kind === 'folder' ? plan.folder : null,
        name: null
    };
}

async function begin(plan: SwitchPlan): Promise<SwitchOutcome> {
    const stays = plan.kind === 'project' && isOpenHere(plan.endpointId, plan.projectId);
    if (!stays && !(await confirmLeavingConflict())) {
        return 'cancelled';
    }
    return projectSwitch.start(targetOf(plan), () => switchRun(plan));
}

/*
 * Opens a project on the machine it belongs to. The only way in: a project id means nothing without
 * the daemon that minted it, so picking one out of the union is also picking a machine.
 */
export function openProject(endpointId: string, projectId: string): Promise<SwitchOutcome> {
    return begin({ kind: 'project', endpointId, projectId });
}

/*
 * The folder twin of `openProject`: a folder is a path on one machine, so opening one found while
 * browsing another daemon moves the window there. `createFolder` is browse mode's offer to make a
 * path that is not there, and the daemon makes the whole missing chain.
 */
export function openFolderOn(endpointId: string, folder: string, createFolder = false): Promise<SwitchOutcome> {
    return begin({ kind: 'folder', endpointId, folder, createFolder });
}

async function putAway(): Promise<void> {
    const workspace = windowWorkspace();
    if (!workspace) {
        return;
    }
    await workspace.connection.projects.closeProject();
    showStart();
}

/* Puts the open project away and goes back to the start screen. The machine ends its sessions only once no other client has it open. */
export async function closeProject(): Promise<void> {
    if (windowWorkspace() && (await confirmLeavingConflict())) {
        await putAway();
    }
}

export function isOpenHere(endpointId: string, projectId: string): boolean {
    const { current, currentEndpointId } = useProject.getState();
    return windowWorkspace() !== null && current?.projectId === projectId && currentEndpointId === endpointId;
}

/*
 * What closing would do, asked of the machine the project lives on. A machine that cannot be
 * reached answers nothing, and closing it there is this client letting go and no more.
 */
export async function closingProject(endpointId: string, summary: ProjectSummary, local: number | null): Promise<ProjectClosingResult | null> {
    const transport = transportFor(endpointId);
    if (transport?.status !== 'open') {
        return null;
    }
    const closing = await orNull('project.closing', transport.request('project.closing', { projectId: summary.projectId }));
    return closing === null ? null : closingCount(closing, local);
}

export async function deleteProject(endpointId: string, projectId: string, removeFiles: boolean): Promise<void> {
    // Deleting takes the unsaved edits of an open conflict with it, which the person already agreed to.
    if (isOpenHere(endpointId, projectId)) {
        await putAway();
    }
    const machine = machineFor(endpointId);
    if (!machine) {
        throw new Error(i18next.t('project:error.machineGone'));
    }
    await machine.transport.request('project.delete', { projectId, removeFiles });
    // After the close, which wrote this client's copy on its way out.
    dropClientLocal(browserStorage(), endpointId, projectId);
    await fireAndForget('listProjects', listProjects(endpointId));
}

function untilSeen(): Promise<void> {
    const seen = () => document.hasFocus() || document.visibilityState === 'visible';
    if (seen()) {
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        const wake = () => {
            if (!seen()) {
                return;
            }
            window.removeEventListener('focus', wake);
            document.removeEventListener('visibilitychange', wake);
            resolve();
        };
        window.addEventListener('focus', wake);
        document.addEventListener('visibilitychange', wake);
    });
}

/*
 * The first thing a window opens, through the same switch as any other, so a machine that takes a
 * while reads as waiting and one that does not answer says why. A window the shell opened on a
 * project opens that one, and one it opened on the start screen stays there. A bare address is the
 * cold start: the last project the window had open. Anything else (nothing remembered, a machine
 * this client no longer knows, the idle row of the web client) is the start screen straight away.
 * A window the last session had on a project of this computer, in an app that now runs no machine,
 * closes while another window stands, and else stays as a start screen.
 */
export async function bootWindow(
    storage: LastProjectStorage | null = browserStorage(),
    open: (endpointId: string, projectId: string) => Promise<SwitchOutcome> = openProject,
    local = hasLocalMachine(),
    target: WindowTarget = pageWindowTarget(),
    seen: () => Promise<void> = untilSeen,
    leave: () => Promise<boolean> = () => desktop()?.closeWindowIfOthers?.() ?? Promise.resolve(false)
): Promise<SwitchOutcome | null> {
    const wanted = target.kind === 'project' ? target : target.kind === 'last' ? readLastProject(storage) : null;
    const known =
        wanted !== null && isRealMachine(wanted.endpointId, local) && useEndpoints.getState().endpoints.some((endpoint) => endpoint.id === wanted.endpointId);
    try {
        if (target.kind === 'project' && target.endpointId === LOCAL_ENDPOINT_ID && !local) {
            await leave().catch(() => false);
            return null;
        }
        if (!known) {
            return null;
        }
        // Every window of the last session comes back, but only the ones on screen start their terminals and agents.
        if (target.kind === 'project' && target.dormant === true) {
            useWindow.getState().setDormant({ endpointId: wanted.endpointId, projectId: wanted.projectId });
            await seen();
            useWindow.getState().setDormant(null);
        }
        const outcome = await open(wanted.endpointId, wanted.projectId);
        if (outcome === 'done' && target.kind === 'project' && target.viewId !== undefined) {
            showViewOnceThere(target.viewId);
        }
        if (outcome === 'failed') {
            const state = projectSwitch.state;
            useWindow.getState().setBootFailure({
                endpointId: wanted.endpointId,
                projectId: wanted.projectId,
                reason: state.kind === 'failed' ? state.reason : i18next.t('project:error.openFailed')
            });
        }
        return outcome;
    } finally {
        useWindow.getState().setBooting(false);
    }
}
