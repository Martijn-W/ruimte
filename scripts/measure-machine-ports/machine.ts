import { Dispatcher } from '../../apps/server/src/dispatcher.ts';
import { portsArea } from '../../apps/server/src/handlers/ports.ts';
import { connectLoopback } from '../../apps/server/src/ports/port-connect.ts';
import { PortStreams } from '../../apps/server/src/ports/port-streams.ts';
import type { ClientConnection } from '../../apps/server/src/wire.ts';

/*
 * The machine side of the measurement: the real dispatcher and port streams behind a WebSocket on loopback, with half
 * of `--rtt` added in each direction. It stands in for the daemon and its link, not for a network.
 *
 *   bun scripts/measure-machine-ports/machine.ts --rtt 100
 */
const rtt = Number(process.argv[process.argv.indexOf('--rtt') + 1] ?? 0) || 0;

/*
 * `--map 5173:40123` stands the site on 40123 in for port 5173 of the other machine. The page names 5173, where this
 * computer has a decoy of its own, so a request that goes around the machine is counted.
 */
const [seen, site] = (process.argv[process.argv.indexOf('--map') + 1] ?? '0:0').split(':').map(Number) as [number, number];

const streams = new PortStreams({
    allowed: () => true,
    deniedPorts: () => [],
    connect: (host, port, handlers) => connectLoopback(host, port === seen ? site : port, handlers),
    timers: {
        after: (ms, fire) => {
            const timer = setTimeout(fire, ms);

            return () => clearTimeout(timer);
        }
    }
});
const dispatcher = new Dispatcher();

portsArea({ streams }).handlers?.(dispatcher);

function later(work: () => void): void {
    if (rtt === 0) {
        work();
    } else {
        setTimeout(work, rtt / 2);
    }
}

interface Held {
    client: ClientConnection;
    drains: Set<() => void>;
}

let nextClient = 1;
const server = Bun.serve<Held>({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request, bun) {
        return bun.upgrade(request, { data: { client: null as unknown as ClientConnection, drains: new Set() } })
            ? undefined
            : new Response('upgrade', { status: 426 });
    },
    websocket: {
        open(ws) {
            ws.data.client = {
                id: `client-${nextClient++}`,
                access: { reachability: 'loopback', sessionId: null },
                send: (frame) => later(() => ws.send(JSON.stringify(frame))),
                bufferedAmount: () => ws.getBufferedAmount(),
                onDrain: (listener) => {
                    ws.data.drains.add(listener);

                    return () => ws.data.drains.delete(listener);
                }
            } as ClientConnection;
        },
        message(ws, message) {
            later(() => void dispatcher.handle(ws.data.client, message));
        },
        drain(ws) {
            for (const listener of ws.data.drains) {
                listener();
            }
        },
        close(ws) {
            streams.channelClosed(ws.data.client.id);
        }
    }
});

console.log(`READY ${server.port}`);
