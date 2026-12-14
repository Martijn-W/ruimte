import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { act } from 'react';
import { behaviorOf } from '@/commands/behavior';
import type { DesktopBridge } from '@/desktop/bridge';
import { workspaceDialogs } from '@/registry/dialogs';
import { nodeKindRegistry } from '@/registry/node-kinds';
import { panelRegistry } from '@/registry/panels';
import { useWindow } from '@/workspace/window';
import { mount, until, type Mounted } from '../../testing/dom';
import { removeDesktop } from '../../testing/dom-helpers';
import { machineBridge } from '../../testing/machine-bridge';

/* The shell of an app that runs no machine, so nothing opens a workspace on its own. */
const bridge: DesktopBridge = {
    platform: 'darwin',
    pickFolder: async () => null,
    openExternal: async () => undefined,
    openGuestDevTools: () => undefined,
    requestKeepAwake: () => undefined,
    machine: machineBridge('none')
};

const scope = globalThis as unknown as { window: { ruimteDesktop?: DesktopBridge } };

let page: Mounted;
let prefetch: IdleRequestCallback;

beforeEach(async () => {
    scope.window.ruimteDesktop = bridge;
    useWindow.getState().setBooting(false);
    page = mount();
    const idle = spyOn(globalThis, 'requestIdleCallback').mockImplementation((callback) => {
        prefetch = callback;
        return 1;
    });
    try {
        await page.renderApp();
    } finally {
        idle.mockRestore();
    }
});

afterEach(async () => {
    await page.unmount();
    removeDesktop();
});

test("a cold start screen has the window's commands and dialogs and nothing of a workspace before its chunk loads", async () => {
    expect(behaviorOf('settings')).toBeDefined();
    expect(behaviorOf('measure-scene')).toBeDefined();
    expect(behaviorOf('add-chat')).toBeUndefined();
    expect(workspaceDialogs.all()).toEqual([]);
    expect(panelRegistry.all()).toEqual([]);
    expect(nodeKindRegistry.all()).toEqual([]);

    await act(async () => {
        requestIdleCallback(prefetch);
    });
    await until(() => behaviorOf('add-chat') !== undefined);
});
