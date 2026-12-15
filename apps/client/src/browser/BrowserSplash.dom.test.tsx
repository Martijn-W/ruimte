import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ProjectCanvasView, TunnelRow, TunnelState } from '@ruimte/contracts';
import { act } from 'react';
import { startPortShareWatch } from '@/port-share/watch';
import { mount, until, type Mounted } from '../../testing/dom';
import { installDesktop, removeDesktop } from '../../testing/dom-helpers';
import { FakeMachine } from '../../testing/fake-machine';
import { openFakeWorkspace, type FakeWorkspace } from '../../testing/fake-workspace';

// The project `openFakeWorkspace` opens.
const PROJECT_ID = 'project-atlas';

const VIEW: ProjectCanvasView = {
    kind: 'canvas',
    id: 'main',
    name: 'Main',
    nodes: [{ id: 'page', kind: 'browser', title: 'Docs', x: 0, y: 0, w: 640, h: 420 }],
    texts: [],
    edges: [],
    layouts: []
};

function tunnelState(rows: TunnelRow[]): TunnelState {
    return {
        stage: 'running',
        message: null,
        hasToken: true,
        accounts: [],
        account: null,
        zones: [],
        tunnel: { name: 'ruimte-studio-4f2a', created: true, runner: 'ruimte', others: [] },
        rows,
        mcp: { enabled: false, port: null },
        clients: 0,
        suggestedMcpLabel: null
    };
}

let machine: FakeMachine;
let workspace: FakeWorkspace;
let page: Mounted;
let stopShares: () => void = () => undefined;

async function open(): Promise<void> {
    workspace = await openFakeWorkspace(machine, { views: [VIEW] }, { activeViewId: VIEW.id, views: {} }, {}, { thisMachine: true });
    stopShares = startPortShareWatch();
    page = mount();
    await page.renderApp();
    await until(() => (document.body.textContent ?? '').includes('localhost:5173'));
}

function buttonWith(text: string): HTMLButtonElement | null {
    return (
        [...document.querySelectorAll<HTMLButtonElement>('button')].find(
            (button) => button.textContent?.trim() === text || button.getAttribute('aria-label') === text
        ) ?? null
    );
}

beforeEach(() => {
    localStorage.clear();
    machine = new FakeMachine();
    machine.answer('browser.devServers', () => ({ servers: [{ port: 5173, title: 'Vite App' }] }));
    machine.answer('tunnel.state', () => tunnelState([]));
});

afterEach(async () => {
    stopShares();
    await page.unmount();
    workspace.close();
    removeDesktop();
});

describe('a running dev port on the start page of a browser node', () => {
    test('offers the way onto a tunnel hostname, and the public address once the port has a running one', async () => {
        installDesktop();
        await open();

        expect(buttonWith('Put this port on a tunnel')).not.toBeNull();

        machine.answer('tunnel.state', () =>
            tunnelState([{ id: 'row-1', kind: 'dev', hostname: 'docs.example.com', port: 5173, enabled: true, comeBack: false }])
        );
        await act(async () => machine.emit('tunnel.changed', {}));
        await until(() => buttonWith('Copy https://docs.example.com') !== null);
    });

    test('shares the port with the phone and stops sharing it again', async () => {
        installDesktop();
        machine.answer('port.list', () => ({ grants: [], asks: [] }));
        await open();
        await until(() => buttonWith('Share with your phone') !== null);

        await act(async () => buttonWith('Share with your phone')?.click());
        await until(() => machine.sent.some((request) => request.type === 'port.share'));

        expect(machine.sent.find((request) => request.type === 'port.share')?.payload).toEqual({ projectId: PROJECT_ID, port: 5173 });

        machine.answer('port.list', () => ({
            grants: [{ id: 'grant-1', projectId: PROJECT_ID, host: '127.0.0.1' as const, port: 5173, createdAt: 1 }],
            asks: []
        }));
        await act(async () => machine.emit('port.changed', {}));
        await until(() => (document.body.textContent ?? '').includes('Shared with your phone'));

        expect(buttonWith('Share with your phone')).toBeNull();

        await act(async () => buttonWith('Stop sharing')?.click());
        await until(() => machine.sent.some((request) => request.type === 'port.revoke'));

        expect(machine.sent.find((request) => request.type === 'port.revoke')?.payload).toEqual({ id: 'grant-1' });
    });

    test('a phone that asks for a port waits for a person here, who shares it or not', async () => {
        installDesktop();
        machine.answer('port.list', () => ({ grants: [], asks: [{ id: 'ask-1', projectId: PROJECT_ID, port: 5173, from: 'iPhone of Bas', askedAt: 1 }] }));
        await open();
        await until(() => (document.body.textContent ?? '').includes('Share localhost:5173 with iPhone of Bas?'));

        await act(async () => buttonWith('Share')?.click());
        await until(() => machine.sent.some((request) => request.type === 'port.share'));

        expect(machine.sent.find((request) => request.type === 'port.share')?.payload).toEqual({ projectId: PROJECT_ID, port: 5173 });
        expect(machine.sent.some((request) => request.type === 'port.decline')).toBe(false);
    });
});
