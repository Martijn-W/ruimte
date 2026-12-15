import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from 'bun:test';
import type { MachinePortsRequest } from '@ruimte/desktop-bridge';
import { endpointKey } from '@/state/keys';
import { useServers } from '@/state/server';
import { pool, type ConnectionState, type TransportStatus } from '@/transport';
import { isMachinePageUrl, useMachinePartitions } from './machine-pages';
import { localBrowserRouteAvailable } from './owner-route';
import { browserRegistry } from './registry';

const MACHINE = 'machine-b';
const PARTITION = 'ruimte-machine-feed';
const originalGlobals = new Map(['window', 'document'].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const originalServers = useServers.getState().byEndpoint;

class FakeWebview {
    style = { opacity: '', width: '', height: '', backgroundColor: '' };
    attributes = new Map<string, string>();
    removed = false;

    setAttribute(name: string, value: string): void {
        this.attributes.set(name, value);
    }

    addEventListener(): void {}

    getWebContentsId(): number {
        return 100 + elements.indexOf(this);
    }

    remove(): void {
        this.removed = true;
    }
}

let elements: FakeWebview[];
let opens: MachinePortsRequest[];
let closes: string[];
let statusListeners: Array<(status: TransportStatus) => void>;
let spies: Array<Mock<(...args: never[]) => unknown>>;

function answering(features: string[]): ConnectionState {
    return { status: 'open', attempts: 0, retryAt: null, features } as ConnectionState;
}

beforeEach(() => {
    elements = [];
    opens = [];
    closes = [];
    statusListeners = [];
    Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
            ruimteDesktop: {
                bindBrowserRoute: async () => true,
                onBrowserRouteBlocked: () => () => {},
                openMachinePorts: async (request: MachinePortsRequest) => {
                    opens.push(request);

                    return { id: 'session-1', partition: PARTITION };
                },
                closeMachinePorts: (id: string) => closes.push(id),
                machinePortsSend: () => {},
                onMachinePorts: () => () => {}
            }
        }
    });
    Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
            createElement: () => {
                const element = new FakeWebview();

                elements.push(element);

                return element;
            }
        }
    });
    spies = [
        spyOn(pool, 'statusOf').mockImplementation((endpointId) => (endpointId === MACHINE ? answering(['port.open']) : answering([]))) as never,
        spyOn(pool, 'subscribeStatus').mockImplementation((_endpointId, listener) => {
            statusListeners.push(listener);

            return () => {};
        }) as never
    ];
});

afterEach(() => {
    browserRegistry.destroy(endpointKey(MACHINE, 'page'));
    useMachinePartitions.setState({ byEndpoint: {} });
    useServers.setState({ byEndpoint: originalServers });
    spies.forEach((spy) => spy.mockRestore());

    for (const [name, descriptor] of originalGlobals) {
        if (descriptor) {
            Object.defineProperty(globalThis, name, descriptor);
        } else {
            Reflect.deleteProperty(globalThis, name);
        }
    }
});

async function settle(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
    }
}

/* What `usePage` does: ask, and ask again once the shell made the machine's session. */
async function openPage(url: string): Promise<FakeWebview | undefined> {
    const key = endpointKey(MACHINE, 'page');

    browserRegistry.ensure(key, url);
    await settle();
    browserRegistry.ensure(key, url);

    return elements.at(-1);
}

describe('a local server of another machine', () => {
    test('is localhost, a name under it, 127.0.0.1 or [::1] over http, and nothing else', () => {
        for (const url of ['http://localhost:5173/', 'http://app.localhost/', 'http://127.0.0.1:8000/x', 'http://[::1]:3000']) {
            expect(isMachinePageUrl(url)).toBe(true);
        }

        for (const url of ['https://localhost:5173/', 'http://127.0.0.2/', 'http://0.0.0.0:8000/', 'http://localhost.example.com/', 'https://example.com/']) {
            expect(isMachinePageUrl(url)).toBe(false);
        }
    });

    test("opens in the shell's session of that machine, straight at its address", async () => {
        const element = await openPage('http://localhost:5173/');

        expect(opens).toEqual([{ endpointId: MACHINE }]);
        expect(element?.attributes.get('partition')).toBe(PARTITION);
        expect(element?.attributes.get('src')).toBe('http://localhost:5173/');
    });

    test('has no route while the machine does not let devices open its sites, or cannot answer for it', () => {
        useServers.setState({
            byEndpoint: { ...originalServers, [MACHINE]: { ...useServers.getState().byEndpoint[MACHINE], devicesOpenLocalServers: false } as never }
        });

        expect(localBrowserRouteAvailable(MACHINE, 'http://localhost:5173/')).toBe(false);

        useServers.setState({ byEndpoint: originalServers });

        expect(localBrowserRouteAvailable(MACHINE, 'http://localhost:5173/')).toBe(true);
        expect(localBrowserRouteAvailable('machine-old', 'http://localhost:5173/')).toBe(false);
    });

    test('goes on in the shared session when the page goes to a site, and the machine session goes with its last page', async () => {
        const first = await openPage('http://localhost:5173/');

        browserRegistry.navigate(endpointKey(MACHINE, 'page'), 'https://example.com/docs');

        const second = elements.at(-1)!;

        expect(first?.removed).toBe(true);
        expect(closes).toEqual(['session-1']);
        expect(second.attributes.get('partition')).toBe('persist:ruimte');
    });

    test('goes when the link closes and comes back with the next session', async () => {
        const first = await openPage('http://localhost:5173/');

        statusListeners.forEach((listener) => listener('closed'));

        expect(closes).toEqual(['session-1']);
        expect(first?.removed).toBe(true);
        expect(useMachinePartitions.getState().byEndpoint[MACHINE]).toBeUndefined();

        const again = await openPage('http://localhost:5173/');

        expect(again).not.toBe(first);
        expect(again?.attributes.get('partition')).toBe(PARTITION);
    });
});
