import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { EndpointInfo } from '@ruimte/contracts';
import { act } from 'react';
import { LOCAL_ENDPOINT_ID } from '@/state/endpoints';
import { useUi } from '@/state/ui';
import { adoptEndpointInfo } from '@/workspace/server-info';
import { useWindow } from '@/workspace/window';
import { clickOn, mount, until, type Mounted } from '../../testing/dom';
import { installDesktop, removeDesktop } from '../../testing/dom-helpers';
import { connectFakeMachine, FakeMachine } from '../../testing/fake-machine';

const LABEL = 'Let your devices open sites on This machine';

let page: Mounted;
let release: () => void;
let machine: FakeMachine;
let open: boolean | undefined;

function infoOf(): EndpointInfo {
    return {
        id: 'machine-1',
        label: 'Studio',
        platform: 'darwin',
        version: '1.0.0',
        reachability: 'loopback',
        authenticated: false,
        features: ['endpoint.info', 'endpoint.setIdentity'],
        ...(open === undefined ? {} : { devicesOpenLocalServers: open })
    };
}

function localServersSwitch(): HTMLElement | null {
    return document.querySelector(`[role="switch"][aria-label="${LABEL}"]`);
}

async function openRow(): Promise<void> {
    machine = new FakeMachine();
    machine.answer('endpoint.info', () => infoOf());
    machine.answer('endpoint.setIdentity', (payload) => {
        open = payload.devicesOpenLocalServers ?? open;

        return infoOf();
    });
    release = connectFakeMachine(machine);
    installDesktop();
    page = mount();
    await page.renderApp();
    await act(async () => adoptEndpointInfo(LOCAL_ENDPOINT_ID, infoOf()));
    await act(async () => useUi.getState().setSettings({ open: true, section: 'machines', target: 'machines.machine.localServers' }));
}

beforeEach(() => {
    useWindow.getState().setBooting(false);
});

afterEach(async () => {
    await act(async () => useUi.getState().setSettings({ open: false, target: null }));
    await page.unmount();
    release();
    removeDesktop();
});

describe('Settings > Account > this machine > Let your devices open sites here', () => {
    test('is on by default, and a person turns it off and on again', async () => {
        open = true;
        await openRow();
        await until(() => localServersSwitch() !== null);

        expect(document.body.textContent).toContain('Your phone or another computer opens a site that runs on this machine, such as one you are building.');
        expect(localServersSwitch()!.getAttribute('aria-checked')).toBe('true');

        await clickOn(localServersSwitch());
        await until(() => localServersSwitch()!.getAttribute('aria-checked') === 'false');
        await clickOn(localServersSwitch());
        await until(() => localServersSwitch()!.getAttribute('aria-checked') === 'true');

        expect(machine.requests('endpoint.setIdentity').map((payload) => payload.devicesOpenLocalServers)).toEqual([false, true]);
    });

    test('is not drawn for a machine from before the switch', async () => {
        open = undefined;
        await openRow();
        await until(() => (document.body.textContent ?? '').includes('Browser and device streaming'));

        expect(localServersSwitch()).toBeNull();
    });
});
