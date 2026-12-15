import { randomBytes } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { ProxyConnection } from './proxy-connection';
import type { MachinePortRelay } from './relay';

/* The pages of one machine in one window open a few dozen connections; more than this is not a page. */
const MAX_CONNECTIONS = 64;

/* A connection that has not sent a whole request head with the secret by then is not a browser, however slowly it writes. */
const HEAD_TIMEOUT_MS = 10_000;

export interface ProxyListener {
    readonly port: number;

    /* The password of the proxy login, which only the shell's login handler for this session ever answers with. */
    readonly secret: string;
    stop(): void;
}

interface Held {
    readonly socket: Socket;
    readonly connection: ProxyConnection;
    used: number;
}

/*
 * The proxy of one machine's session, on 127.0.0.1 and a port the system chose. A listener is a capability of its
 * own, so a port nobody guesses is no protection: every request must carry the secret, and a process that connects
 * without it learns nothing and opens no stream.
 *
 * Chromium keeps connections it is done with open for a while, and each holds a stream of the machine's few. When
 * the machine has no room for another, the connection used longest ago between two requests lets its stream go;
 * Chromium sends a request again that a reused connection closed under before any answer came.
 */
export async function startProxyListener(relay: MachinePortRelay): Promise<ProxyListener> {
    const secret = randomBytes(24).toString('base64url');
    const held = new Set<Held>();
    let clock = 0;

    const makeRoom = (): void => {
        let oldest: Held | null = null;

        for (const entry of held) {
            if (entry.connection.idle && (oldest === null || entry.used < oldest.used)) {
                oldest = entry;
            }
        }

        if (oldest === null) {
            return;
        }

        // Its stream goes now, since the socket's own close event comes after the open that needs the room.
        oldest.connection.closed();
        oldest.socket.destroy();
    };

    const server: Server = createServer((socket) => {
        if (held.size >= MAX_CONNECTIONS) {
            socket.destroy();

            return;
        }

        socket.setNoDelay(true);

        const entry: Held = {
            socket,
            used: ++clock,
            connection: new ProxyConnection({
                socket: {
                    write: (bytes, flushed) => socket.write(bytes, flushed === undefined ? undefined : () => flushed()),
                    pause: () => {
                        socket.pause();
                    },
                    resume: () => {
                        socket.resume();
                    },
                    end: () => {
                        socket.end();
                    },
                    destroy: () => {
                        socket.destroy();
                    }
                },
                relay,
                secret,
                makeRoom,
                touched: () => {
                    entry.used = ++clock;
                },
                headTimeoutMs: HEAD_TIMEOUT_MS
            })
        };

        held.add(entry);
        socket.on('data', (chunk: Buffer) => entry.connection.receive(chunk));
        socket.on('error', () => socket.destroy());
        socket.on('close', () => {
            held.delete(entry);
            entry.connection.closed();
        });
    });

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: '127.0.0.1', port: 0 }, () => resolve());
    });

    const address = server.address();

    if (address === null || typeof address === 'string') {
        server.close();
        throw new Error('The proxy of a machine has no address');
    }

    return {
        port: address.port,
        secret,
        stop() {
            server.close();

            for (const entry of held) {
                entry.socket.destroy();
            }
        }
    };
}
