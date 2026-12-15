import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { ProxyConnection, PROXY_USER, type ProxySocket } from './proxy-connection';
import type { MachinePortRelay, MachinePortStream, MachinePortStreamEvents, MachinePortTarget } from './relay';

const SECRET = 'unique-secret-marker';
const LOGIN = `Proxy-Authorization: Basic ${Buffer.from(`${PROXY_USER}:${SECRET}`).toString('base64')}\r\n`;

class FakeSocket implements ProxySocket {
    readonly written: Buffer[] = [];
    paused = false;
    ended = false;
    destroyed = false;
    readonly flushes: Array<() => void> = [];

    write(bytes: Uint8Array, flushed?: () => void): boolean {
        this.written.push(Buffer.from(bytes));

        if (flushed !== undefined) {
            this.flushes.push(flushed);
        }

        return true;
    }

    pause(): void {
        this.paused = true;
    }

    resume(): void {
        this.paused = false;
    }

    end(): void {
        this.ended = true;
    }

    destroy(): void {
        this.destroyed = true;
    }

    get text(): string {
        return Buffer.concat(this.written).toString('latin1');
    }
}

class FakeStream implements MachinePortStream {
    readonly written: Buffer[] = [];
    full = false;
    closed = false;
    readonly target: MachinePortTarget;
    readonly events: MachinePortStreamEvents;

    constructor(target: MachinePortTarget, events: MachinePortStreamEvents) {
        this.target = target;
        this.events = events;
    }

    write(bytes: Uint8Array): boolean {
        this.written.push(Buffer.from(bytes));

        return !this.full;
    }

    closeWrite(): void {}

    close(): void {
        this.closed = true;
    }

    get text(): string {
        return Buffer.concat(this.written).toString('latin1');
    }
}

class FakeRelay implements MachinePortRelay {
    readonly streams: FakeStream[] = [];
    failure: string | null = null;
    full = false;

    async open(target: MachinePortTarget, events: MachinePortStreamEvents): Promise<MachinePortStream> {
        if (this.failure !== null) {
            throw new Error(this.failure);
        }

        const stream = new FakeStream(target, events);

        this.streams.push(stream);

        return stream;
    }
}

let socket: FakeSocket;
let relay: FakeRelay;
let connection: ProxyConnection;
let roomAsked: number;

function connect(options: { headTimeoutMs?: number } = {}): void {
    socket = new FakeSocket();
    connection = new ProxyConnection({ socket, relay, secret: SECRET, makeRoom: () => (roomAsked += 1), ...options });
}

beforeEach(() => {
    relay = new FakeRelay();
    roomAsked = 0;
    connect();
});

function send(text: string): void {
    connection.receive(Buffer.from(text, 'latin1'));
}

async function settle(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
}

function get(target: string, headers = ''): string {
    return `GET ${target} HTTP/1.1\r\n${LOGIN}Proxy-Connection: keep-alive\r\nAccept: */*\r\n${headers}\r\n`;
}

describe('the head deadline', () => {
    const DEADLINE = 10_000;

    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('ends a connection that drips a head without ever finishing it', () => {
        connect({ headTimeoutMs: DEADLINE });

        for (let second = 0; second < 9; second++) {
            send('X');
            jest.advanceTimersByTime(1000);
        }

        expect(socket.destroyed).toBe(false);

        jest.advanceTimersByTime(1000);

        expect(socket.destroyed).toBe(true);
    });

    test('lets a page that sent a whole head with the secret keep its connection as long as it likes', async () => {
        connect({ headTimeoutMs: DEADLINE });
        send(get('http://localhost:3000/'));
        await settle();
        jest.advanceTimersByTime(DEADLINE * 10);

        expect(socket.destroyed).toBe(false);
    });
});

describe('the proxy login', () => {
    test('asks for credentials when there are none and opens no stream', async () => {
        send('GET http://localhost:3000/ HTTP/1.1\r\nHost: localhost:3000\r\n\r\n');
        await settle();

        expect(socket.text).toStartWith('HTTP/1.1 407');
        expect(socket.text).toContain('Proxy-Authenticate: Basic realm="ruimte-machine"');
        expect(socket.ended).toBe(true);
        expect(relay.streams).toEqual([]);
    });

    test('refuses a wrong secret the same way', async () => {
        send(`GET http://localhost:3000/ HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from('ruimte:other').toString('base64')}\r\n\r\n`);
        await settle();

        expect(socket.text).toStartWith('HTTP/1.1 407');
        expect(relay.streams).toEqual([]);
    });
});

describe('a request', () => {
    test('goes to the machine in origin-form with the headers of the proxy gone', async () => {
        send(get('http://localhost:3000/app?x=1', 'Authorization: Bearer site-token\r\nCookie: a=b\r\n'));
        await settle();

        const forwarded = relay.streams[0]!.text;

        expect(relay.streams[0]!.target).toEqual({ host: '127.0.0.1', port: 3000 });
        expect(forwarded).toStartWith('GET /app?x=1 HTTP/1.1\r\nHost: localhost:3000\r\n');
        expect(forwarded).toContain('Authorization: Bearer site-token');
        expect(forwarded).toContain('Cookie: a=b');
        expect(forwarded).not.toContain('Proxy-');
        expect(forwarded).not.toContain(SECRET);
    });

    test('opens [::1] on the machine as ::1, and a name under localhost as 127.0.0.1', async () => {
        send(get('http://[::1]/'));
        await settle();
        connect();
        send(get('http://app.localhost:5173/'));
        await settle();

        expect(relay.streams.map((stream) => stream.target)).toEqual([
            { host: '::1', port: 80 },
            { host: '127.0.0.1', port: 5173 }
        ]);
        expect(relay.streams[0]!.text).toStartWith('GET / HTTP/1.1\r\nHost: [::1]\r\n');
    });

    test('refuses another host, another scheme and a smuggled authority with a page and no stream', async () => {
        for (const target of [
            'http://example.com:3000/',
            'http://127.1:3000/',
            'http://localhost:3000@evil.test/',
            'https://localhost:3000/',
            'ftp://localhost/'
        ]) {
            connect();
            send(get(target));
            await settle();

            expect(socket.text).toStartWith('HTTP/1.1 403');
            expect(socket.text).toContain('Content-Type: text/html');
            expect(socket.text).toContain('local servers of the project&#39;s machine');
        }

        expect(relay.streams).toEqual([]);
    });

    test('refuses a Host header that names another authority than the address', async () => {
        send(get('http://localhost:3000/', 'Host: localhost:9999\r\n'));
        await settle();

        expect(socket.text).toStartWith('HTTP/1.1 400');
        expect(relay.streams).toEqual([]);
    });

    test('refuses a request that names a length and chunks', async () => {
        send(get('http://localhost:3000/', 'Content-Length: 4\r\nTransfer-Encoding: chunked\r\n'));
        await settle();

        expect(socket.text).toStartWith('HTTP/1.1 400');
        expect(relay.streams).toEqual([]);
    });

    test('keeps one stream for requests to the same service on one connection', async () => {
        send(get('http://localhost:3000/upload', 'Content-Length: 5\r\n').replace('GET', 'POST') + 'hello');
        await settle();
        send(get('http://127.0.0.1:3000/next'));
        await settle();

        expect(relay.streams).toHaveLength(1);
        expect(relay.streams[0]!.text).toContain('\r\n\r\nhello');
        expect(relay.streams[0]!.text).toContain('GET /next HTTP/1.1');
    });

    test('closes the stream of the last service and opens one for another port', async () => {
        send(get('http://localhost:3000/one'));
        await settle();
        send(get('http://localhost:4000/two'));
        await settle();

        expect(relay.streams).toHaveLength(2);
        expect(relay.streams[0]!.closed).toBe(true);
        expect(relay.streams[0]!.text).not.toContain('/two');
        expect(relay.streams[1]!.target.port).toBe(4000);
        expect(relay.streams[1]!.text).toStartWith('GET /two HTTP/1.1');
    });

    test('asks for room before it opens a stream while the machine has none', async () => {
        relay.full = true;
        send(get('http://localhost:3000/'));
        await settle();

        expect(roomAsked).toBe(1);
    });

    test('answers 502 with what the machine said when it does not open the stream', async () => {
        relay.failure = 'This machine does not let your devices open its local servers';
        send(get('http://localhost:3000/'));
        await settle();

        expect(socket.text).toStartWith('HTTP/1.1 502');
        expect(socket.text).toContain('localhost:3000 did not open');
        expect(socket.text).toContain('This machine does not let your devices open its local servers');
    });

    test('writes what the machine said as text, never as markup', async () => {
        relay.failure = '<script>alert(1)</script>';
        send(get('http://localhost:3000/'));
        await settle();

        expect(socket.text).not.toContain('<script>');
        expect(socket.text).toContain('&#60;script&#62;');
    });

    test('pauses the page while the machine holds too much and goes on at the drain', async () => {
        send(get('http://localhost:3000/', 'Content-Length: 4\r\n').replace('GET', 'POST'));
        await settle();
        relay.streams[0]!.full = true;
        send('abcd');

        expect(socket.paused).toBe(true);

        relay.streams[0]!.events.drain();

        expect(socket.paused).toBe(false);
    });
});

describe('the answer', () => {
    test('goes back to the page and frees the machine once it was written', async () => {
        send(get('http://localhost:3000/'));
        await settle();

        let consumed = 0;

        relay.streams[0]!.events.data(Buffer.from('HTTP/1.1 200 OK\r\n\r\nok'), () => (consumed += 1));

        expect(socket.text).toBe('HTTP/1.1 200 OK\r\n\r\nok');
        expect(consumed).toBe(0);

        socket.flushes[0]!();

        expect(consumed).toBe(1);
    });

    test('ends the page when the service ends, and closes the stream when the page goes', async () => {
        send(get('http://localhost:3000/'));
        await settle();
        relay.streams[0]!.events.end(null);

        expect(socket.ended).toBe(true);

        connect();
        send(get('http://localhost:3000/'));
        await settle();
        connection.closed();

        expect(relay.streams[1]!.closed).toBe(true);
    });

    test('marks a connection idle only between requests with a stream', async () => {
        expect(connection.idle).toBe(false);

        send(get('http://localhost:3000/'));
        await settle();

        expect(connection.idle).toBe(true);
    });
});

describe('CONNECT and upgrades', () => {
    test('answers a CONNECT to a loopback port and then carries bytes unread', async () => {
        send(`CONNECT localhost:3000 HTTP/1.1\r\nHost: localhost:3000\r\n${LOGIN}\r\n`);
        await settle();

        expect(socket.text).toStartWith('HTTP/1.1 200 Connection Established');

        send('GET /ws HTTP/1.1\r\nUpgrade: websocket\r\n\r\n');

        expect(relay.streams[0]!.text).toBe('GET /ws HTTP/1.1\r\nUpgrade: websocket\r\n\r\n');
    });

    test('refuses a CONNECT to any other host', async () => {
        send(`CONNECT example.com:443 HTTP/1.1\r\n${LOGIN}\r\n`);
        await settle();

        expect(socket.text).toStartWith('HTTP/1.1 403');
        expect(relay.streams).toEqual([]);
    });

    test('goes opaque for a WebSocket only after the service answered 101', async () => {
        send(get('http://localhost:3000/socket', 'Connection: Upgrade\r\nUpgrade: websocket\r\n'));
        await settle();
        relay.streams[0]!.events.data(Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n'), () => undefined);
        send('frame-bytes');

        expect(socket.text).toStartWith('HTTP/1.1 101');
        expect(relay.streams[0]!.text).toEndWith('frame-bytes');
    });

    test('reads a refused upgrade as one answer and sends nothing more to the service', async () => {
        send(get('http://localhost:3000/socket', 'Connection: Upgrade\r\nUpgrade: websocket\r\n'));
        await settle();
        relay.streams[0]!.events.data(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nno'), () => undefined);

        const before = relay.streams[0]!.text;

        send(get('http://localhost:4000/sneaky'));

        expect(relay.streams).toHaveLength(1);
        expect(relay.streams[0]!.text).toBe(before);
    });
});
