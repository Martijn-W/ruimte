import { MachinePortHost } from '../../apps/client/src/clients/ports/machine-port-host.ts';
import { PortStreamHub, type PortTransport } from '../../apps/client/src/clients/ports/stream-client.ts';
import type { MachinePortsOpened, MachinePortsRequest, MachinePortsToPage, MachinePortsToShell } from '../../packages/desktop-bridge/src/index.ts';

/* What the preload of the measurement window gives the page, the same channels as the app's bridge. */
interface Harness {
    openMachinePorts(request: MachinePortsRequest): Promise<MachinePortsOpened | null>;
    closeMachinePorts(id: string): void;
    machinePortsSend(message: MachinePortsToShell): void;
    onMachinePorts(listener: (message: MachinePortsToPage) => void): () => void;
    machineUrl: string;
}

declare global {
    interface Window {
        harness: Harness;
        runScenario(scenario: { kind: 'baseline' | 'bridge'; sitePort: number; seenPort: number; run: number }): Promise<unknown>;
    }
}

interface Frame {
    id?: string;
    ok?: boolean;
    result?: unknown;
    error?: { message: string };
    type?: string;
    event?: string;
    payload?: unknown;
}

/* The page's link to the fake machine: JSON frames over a WebSocket, as a direct channel carries them. */
function socketTransport(socket: WebSocket): PortTransport {
    const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    const handlers = new Map<string, Set<(payload: unknown) => void>>();
    let next = 1;

    socket.addEventListener('message', (event) => {
        const frame = JSON.parse(String(event.data)) as Frame;

        if (frame.type === 'event' && frame.event !== undefined) {
            for (const handler of handlers.get(frame.event) ?? []) {
                handler(frame.payload);
            }

            return;
        }

        const waiting = frame.id === undefined ? undefined : pending.get(frame.id);

        if (waiting === undefined || frame.id === undefined) {
            return;
        }

        pending.delete(frame.id);

        if (frame.ok === true) {
            waiting.resolve(frame.result);
        } else {
            waiting.reject(new Error(frame.error?.message ?? 'The machine refused'));
        }
    });

    return {
        request: ((type: string, payload: unknown) => {
            const id = `r${next++}`;

            return new Promise<unknown>((resolve, reject) => {
                pending.set(id, { resolve, reject });
                socket.send(JSON.stringify({ id, type, payload }));
            });
        }) as PortTransport['request'],
        on: ((event: string, handler: (payload: unknown) => void) => {
            const set = handlers.get(event) ?? new Set();

            set.add(handler);
            handlers.set(event, set);

            return () => set.delete(handler);
        }) as PortTransport['on']
    };
}

let link: PortTransport | null = null;

async function machine(): Promise<PortTransport> {
    if (link === null) {
        const socket = new WebSocket(window.harness.machineUrl);

        await new Promise<void>((resolve, reject) => {
            socket.addEventListener('open', () => resolve());
            socket.addEventListener('error', () => reject(new Error('The machine did not answer')));
        });
        link = socketTransport(socket);
    }

    return link;
}

function awaitResult(view: HTMLElement): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('The page gave no result in 60 seconds')), 60_000);

        view.addEventListener('page-title-updated', (event) => {
            const title = (event as unknown as { title: string }).title;

            if (title.startsWith('RESULT:')) {
                clearTimeout(timer);
                resolve(JSON.parse(title.slice('RESULT:'.length)));
            }
        });
    });
}

window.runScenario = async ({ kind, sitePort, seenPort, run }) => {
    let partition = `baseline-${run}`;
    let url = `http://localhost:${sitePort}/`;
    let host: MachinePortHost | null = null;
    let sessionId: string | null = null;

    if (kind === 'bridge') {
        const opened = await window.harness.openMachinePorts({ endpointId: 'measurement' });

        if (opened === null) {
            throw new Error('The shell refused the session');
        }

        sessionId = opened.id;
        partition = opened.partition;
        // The port the other machine stands for; this computer's own is a decoy.
        url = `http://localhost:${seenPort}/`;
        host = new MachinePortHost({ id: opened.id, shell: window.harness, hub: new PortStreamHub(await machine()) });
        host.start();
    }

    const view = document.createElement('webview');

    view.setAttribute('partition', partition);
    view.setAttribute('src', url);
    view.style.width = '800px';
    view.style.height = '600px';

    const result = awaitResult(view);

    document.body.append(view);

    try {
        return await result;
    } finally {
        view.remove();
        host?.dispose('measurement over');

        if (sessionId !== null) {
            window.harness.closeMachinePorts(sessionId);
        }
    }
};
