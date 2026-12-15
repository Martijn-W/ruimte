import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createServer as createHttp, request as httpRequest, Agent, type Server as HttpServer } from 'node:http';
import { connect, type Socket } from 'node:net';
import { MACHINE_PORTS_MESSAGE_BYTES, type MachinePortsToPage } from '@ruimte/desktop-bridge';
import { IpcRelay } from './ipc-relay';
import { PROXY_USER } from './proxy-connection';
import { startProxyListener, type ProxyListener } from './proxy-listener';

/*
 * The real proxy of a machine's session on loopback, with a fake link behind its relay: where the page would send a
 * stream over the machine connection, this opens a socket to a service on this computer. What is real is everything
 * the shell does with a browser's connection; the machine and its link are the part the fake stands in for.
 */
const servers: HttpServer[] = [];
const listeners: ProxyListener[] = [];

afterEach(() => {
    servers.splice(0).forEach((server) => server.close());
    listeners.splice(0).forEach((listener) => listener.stop());
});

function fakeLink(relay: () => IpcRelay): (message: MachinePortsToPage) => void {
    const sockets = new Map<number, { socket: Socket; flushed: number }>();
    const later = (work: () => void): void => void setImmediate(work);

    return (message) => {
        const id = message.id;

        switch (message.kind) {
            case 'open': {
                const socket = connect({ host: message.host, port: message.port });
                let opened = false;

                sockets.set(message.stream, { socket, flushed: 0 });
                socket.on('connect', () => {
                    opened = true;
                    later(() => relay().receive({ kind: 'opened', id, stream: message.stream, error: null }));
                });
                socket.on('data', (chunk: Buffer) => {
                    for (let at = 0; at < chunk.length; at += MACHINE_PORTS_MESSAGE_BYTES) {
                        const data = new Uint8Array(chunk.subarray(at, at + MACHINE_PORTS_MESSAGE_BYTES));

                        later(() => relay().receive({ kind: 'data', id, stream: message.stream, data }));
                    }
                });
                socket.on('end', () => later(() => relay().receive({ kind: 'end', id, stream: message.stream, reason: null })));
                socket.on('error', (e) => {
                    const error = `Nothing answers on port ${message.port}: ${e.message}`;

                    later(() =>
                        relay().receive(
                            opened ? { kind: 'end', id, stream: message.stream, reason: error } : { kind: 'opened', id, stream: message.stream, error }
                        )
                    );
                });

                return;
            }
            case 'write': {
                const held = sockets.get(message.stream);

                held?.socket.write(message.data, () => {
                    held.flushed += message.data.byteLength;

                    const total = held.flushed;

                    later(() => relay().receive({ kind: 'flushed', id, stream: message.stream, bytes: total }));
                });

                return;
            }
            case 'closeWrite':
                sockets.get(message.stream)?.socket.end();

                return;
            case 'close':
                sockets.get(message.stream)?.socket.destroy();
                sockets.delete(message.stream);

                return;
            case 'consumed':
                return;
        }
    };
}

async function site(answer: string): Promise<number> {
    const server = createHttp((request, response) => {
        response.writeHead(200, {
            'content-type': 'text/plain',
            'x-host': String(request.headers.host),
            'x-proxy-headers': String(Object.keys(request.headers).filter((name) => name.startsWith('proxy-')).length)
        });
        response.end(`${answer} ${request.url}`);
    });

    server.on('upgrade', (request, socket) => {
        const accept = createHash('sha1')
            .update(`${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
            .digest('base64');

        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        socket.write(Buffer.from([0x81, 0x05, ...Buffer.from('hello')]));
        socket.on('error', () => undefined);
    });
    servers.push(server);

    await new Promise<void>((resolve) => server.listen({ host: '127.0.0.1', port: 0 }, () => resolve()));

    return (server.address() as { port: number }).port;
}

async function proxy(): Promise<ProxyListener> {
    let relay: IpcRelay | null = null;

    relay = new IpcRelay(
        'machine-1',
        fakeLink(() => relay!)
    );

    const listener = await startProxyListener(relay);

    listeners.push(listener);

    return listener;
}

function login(listener: ProxyListener): string {
    return `Basic ${Buffer.from(`${PROXY_USER}:${listener.secret}`).toString('base64')}`;
}

interface Answer {
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: string;
}

function get(listener: ProxyListener, url: string, agent: Agent, authorization: string | null): Promise<Answer> {
    return new Promise((resolve, reject) => {
        const request = httpRequest(
            {
                host: '127.0.0.1',
                port: listener.port,
                path: url,
                agent,
                headers: { host: new URL(url).host, ...(authorization === null ? {} : { 'proxy-authorization': authorization }) }
            },
            (response) => {
                let body = '';

                response.setEncoding('utf8');
                response.on('data', (chunk: string) => (body += chunk));
                response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
            }
        );

        request.on('error', reject);
        request.end();
    });
}

describe('the proxy of a machine session', () => {
    test('carries requests to two services over one kept connection, each to its own port, with nothing of the proxy at the site', async () => {
        const first = await site('first');
        const second = await site('second');
        const listener = await proxy();
        const agent = new Agent({ keepAlive: true, maxSockets: 1 });

        const one = await get(listener, `http://localhost:${first}/a`, agent, login(listener));
        const two = await get(listener, `http://localhost:${second}/b`, agent, login(listener));
        const three = await get(listener, `http://127.0.0.1:${first}/c`, agent, login(listener));

        agent.destroy();

        expect([one.body, two.body, three.body]).toEqual(['first /a', 'second /b', 'first /c']);
        expect(one.headers['x-host']).toBe(`localhost:${first}`);
        expect(one.headers['x-proxy-headers']).toBe('0');
    });

    test('opens a WebSocket through CONNECT and carries its frames', async () => {
        const port = await site('ws');
        const listener = await proxy();
        const socket = connect({ host: '127.0.0.1', port: listener.port });
        const received: Buffer[] = [];
        const done = new Promise<void>((resolve) => {
            socket.on('data', (chunk: Buffer) => {
                received.push(chunk);

                if (Buffer.concat(received).includes('hello')) {
                    resolve();
                }
            });
        });

        socket.write(`CONNECT localhost:${port} HTTP/1.1\r\nHost: localhost:${port}\r\nProxy-Authorization: ${login(listener)}\r\n\r\n`);
        socket.write(
            `GET /socket HTTP/1.1\r\nHost: localhost:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
        );
        await done;
        socket.destroy();

        const text = Buffer.concat(received).toString('latin1');

        expect(text).toStartWith('HTTP/1.1 200 Connection Established');
        expect(text).toContain('HTTP/1.1 101 Switching Protocols');
        expect(text).toContain('hello');
    });

    test('asks for its secret, refuses another site with a page and says what the machine said about a closed port', async () => {
        const listener = await proxy();
        const agent = new Agent({ keepAlive: false });
        const closed = await site('closed');

        servers.splice(0).forEach((server) => server.close());

        const anonymous = await get(listener, 'http://localhost:3000/', agent, null);
        const elsewhere = await get(listener, 'http://example.com/', agent, login(listener));
        const nothing = await get(listener, `http://localhost:${closed}/`, agent, login(listener));

        expect(anonymous.status).toBe(407);
        expect(elsewhere.status).toBe(403);
        expect(elsewhere.body).toContain('local servers of the project&#39;s machine');
        expect(nothing.status).toBe(502);
        expect(nothing.body).toContain(`Nothing answers on port ${closed}`);
    });
});
