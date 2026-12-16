import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import { BYTES_CHUNK_MAX, decodeBytesReply, FS_WRITE_PIECE_BYTES, type BytesReplyHeader, type ServerFrame } from '@ruimte/contracts';
import { connectionHostOf } from '../connection-test-helpers.ts';
import { connectionOpener, socketChannel, type OpenConnection, type SocketChannel } from '../connection.ts';
import { MachineHome } from '../disk/machine-home.ts';
import { Dispatcher } from '../dispatcher.ts';
import { fsArea } from '../handlers/fs.ts';
import { NO_LANGUAGE_SERVERS } from '../handlers/test-helpers.ts';
import { realTimers } from '../timers.ts';
import type { ClientAccess } from '../wire.ts';
import { FolderWatcher } from './watch.ts';

type Reply = ServerFrame | { binary: true; result: BytesReplyHeader; bytes: Uint8Array };

/* A client on a real socket, which reads a binary reply the way the client's transport does. */
class Client {
    readonly socket: WebSocket;
    private readonly waiters = new Map<string, (reply: Reply) => void>();
    private sequence = 0;

    constructor(socket: WebSocket) {
        this.socket = socket;
        socket.binaryType = 'arraybuffer';
        socket.addEventListener('message', ({ data }) => {
            if (typeof data !== 'string') {
                const reply = decodeBytesReply(new Uint8Array(data as ArrayBuffer));

                if (reply !== null) {
                    this.settle(reply.id, { binary: true, result: reply.result, bytes: reply.bytes });
                }

                return;
            }

            const frame = JSON.parse(data) as ServerFrame;

            if ('id' in frame && typeof frame.id === 'string') {
                this.settle(frame.id, frame);
            }
        });
    }

    request(type: string, payload: unknown): Promise<Reply> {
        const id = `${++this.sequence}`;
        const reply = new Promise<Reply>((resolve) => {
            this.waiters.set(id, resolve);
        });

        this.socket.send(JSON.stringify({ id, type, payload }));

        return reply;
    }

    async closed(): Promise<void> {
        const done = new Promise<void>((resolve) => this.socket.addEventListener('close', () => resolve(), { once: true }));

        this.socket.close();
        await done;
    }

    private settle(id: string, reply: Reply): void {
        this.waiters.get(id)?.(reply);
        this.waiters.delete(id);
    }
}

let root: string;
let project: string;
let other: string;
let open: string[];
let server: Bun.Server<ClientAccess>;
let closings: Promise<void>[];
const connections = new Map<unknown, { connection: OpenConnection; channel: SocketChannel }>();
const clients: Client[] = [];

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-byte-uploads-')));
    project = join(root, 'project');
    other = join(root, 'other');
    await mkdir(project);
    await mkdir(other);
    open = [project, other];
    closings = [];

    const dispatcher = new Dispatcher();
    const area = fsArea({
        watcher: new FolderWatcher('darwin', new FakeWatch(), 0),
        // What is open on the machine at the moment of each request, so a test can close a project between two.
        boundaryOf: async () => ({ folders: [...open], worktreesOf: async () => [], worktreesRoot: join(root, 'home', 'worktrees') }),
        machineHome: new MachineHome(join(root, 'home')),
        language: NO_LANGUAGE_SERVERS,
        timers: realTimers
    });

    area.handlers?.(dispatcher);

    const connect = connectionOpener(connectionHostOf(dispatcher, [area]));

    server = Bun.serve<ClientAccess>({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (request, host) =>
            host.upgrade(request, { data: { reachability: 'loopback', sessionId: null } }) ? undefined : new Response('', { status: 400 }),
        websocket: {
            open: (socket) => {
                const channel = socketChannel(socket);

                connections.set(socket, { connection: connect(channel, socket.data), channel });
            },
            message: (socket, message) => connections.get(socket)?.connection.receive(message),
            close: (socket) => {
                connections.get(socket)?.channel.closed();
                connections.delete(socket);
            },
            drain: (socket) => connections.get(socket)?.channel.drained()
        }
    });
});

afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.closed()));
    await Promise.all(closings);
    await server.stop(true);

    for (const { channel } of connections.values()) {
        channel.closed();
    }

    connections.clear();
    await rm(root, { recursive: true, force: true });
});

async function connected(): Promise<Client> {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);

    await new Promise<void>((resolve, reject) => {
        socket.addEventListener('open', () => resolve(), { once: true });
        socket.addEventListener('error', () => reject(new Error('The local test socket did not open')), { once: true });
    });

    const client = new Client(socket);

    clients.push(client);

    return client;
}

/* Bytes that repeat nowhere and are no UTF-8, across more pieces than one. */
function noise(length: number): Uint8Array<ArrayBuffer> {
    let state = 0x2545f491;

    return Uint8Array.from({ length }, () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;

        return (state >>> 0) & 0xff;
    });
}

/* Reads a whole file in binary pieces, each after the first held to the version of the first. */
async function readAll(client: Client, path: string, between?: (offset: number) => Promise<void>): Promise<Uint8Array | ServerFrame> {
    let version: string | undefined;
    let whole = new Uint8Array();

    for (let offset = 0; ;) {
        const reply = await client.request('fs.readBytes', {
            path,
            within: project,
            offset,
            length: BYTES_CHUNK_MAX,
            binary: true,
            ...(version ? { version } : {})
        });

        if (!('binary' in reply)) {
            return reply;
        }

        if (version === undefined) {
            version = reply.result.version;
            whole = new Uint8Array(reply.result.size);
        }

        whole.set(reply.bytes, offset);
        offset += reply.bytes.byteLength;

        if (offset >= reply.result.size) {
            return whole;
        }

        await between?.(offset);
    }
}

async function startUpload(client: Client, path: string, bytes: Uint8Array, replace?: boolean): Promise<string> {
    const started = (await client.request('fs.writeBytesStart', {
        path,
        within: project,
        size: bytes.byteLength,
        ...(replace === undefined ? {} : { replace })
    })) as ServerFrame & { result: { uploadId: string } };

    expect(started).toMatchObject({ ok: true });

    return started.result.uploadId;
}

async function sendPieces(client: Client, uploadId: string, bytes: Uint8Array, until = bytes.byteLength): Promise<void> {
    for (let offset = 0; offset < until; offset += FS_WRITE_PIECE_BYTES) {
        const data = Buffer.from(bytes.subarray(offset, Math.min(offset + FS_WRITE_PIECE_BYTES, until))).toString('base64');

        expect(await client.request('fs.writePiece', { uploadId, offset, data })).toMatchObject({ ok: true });
    }
}

async function leftovers(): Promise<string[]> {
    return (await readdir(project, { recursive: true })).filter((name) => name.endsWith('.part'));
}

describe('bytes of a project over a real connection', () => {
    test('read in binary pieces as the file is, with no piece twice', async () => {
        const bytes = noise(BYTES_CHUNK_MAX * 2 + 1234);
        const client = await connected();

        await writeFile(join(project, 'large.bin'), bytes);

        expect(await readAll(client, join(project, 'large.bin'))).toEqual(bytes);
    });

    test('refuse a piece once the file changed between two pieces', async () => {
        const client = await connected();

        await writeFile(join(project, 'moving.bin'), noise(BYTES_CHUNK_MAX + 10));

        const answer = await readAll(client, join(project, 'moving.bin'), () => writeFile(join(project, 'moving.bin'), noise(BYTES_CHUNK_MAX + 20)));

        expect(answer).toMatchObject({ ok: false, error: { code: 'conflict' } });
    });

    test('write many pieces that are no text as one new file, and replace it only when asked', async () => {
        const client = await connected();
        const bytes = noise(FS_WRITE_PIECE_BYTES * 5 + 3);
        const path = join(project, 'export', 'report.pdf');
        const first = await startUpload(client, path, bytes);

        await sendPieces(client, first, bytes);
        expect(await client.request('fs.writeCommit', { uploadId: first })).toMatchObject({ ok: true, result: { size: bytes.byteLength } });
        expect(new Uint8Array(await readFile(path))).toEqual(bytes);

        expect(await client.request('fs.writeBytesStart', { path, within: project, size: 1 })).toMatchObject({ ok: false, error: { code: 'exists' } });

        const again = noise(10);
        const second = await startUpload(client, path, again, true);

        await sendPieces(client, second, again);
        expect(await client.request('fs.writeCommit', { uploadId: second })).toMatchObject({ ok: true, result: { size: 10 } });
        expect(new Uint8Array(await readFile(path))).toEqual(again);
        expect(await leftovers()).toEqual([]);
    });

    test('lose a race with a file made beside it, and leave that file and no part behind', async () => {
        const client = await connected();
        const bytes = noise(100);
        const path = join(project, 'race.bin');
        const uploadId = await startUpload(client, path, bytes);

        await sendPieces(client, uploadId, bytes);
        await writeFile(path, 'made by another program');

        expect(await client.request('fs.writeCommit', { uploadId })).toMatchObject({ ok: false, error: { code: 'exists' } });
        expect(await readFile(path, 'utf8')).toBe('made by another program');
        expect(await leftovers()).toEqual([]);
    });

    test('end an upload whose connection went, so no other connection finishes it and nothing is written', async () => {
        const first = await connected();
        const bytes = noise(FS_WRITE_PIECE_BYTES * 2);
        const path = join(project, 'dropped.bin');
        const uploadId = await startUpload(first, path, bytes);

        await sendPieces(first, uploadId, bytes, FS_WRITE_PIECE_BYTES);
        clients.splice(clients.indexOf(first), 1);
        closings.push(first.closed());
        await Promise.all(closings);

        const second = await connected();

        expect(await second.request('fs.writePiece', { uploadId, offset: FS_WRITE_PIECE_BYTES, data: 'AA==' })).toMatchObject({
            ok: false,
            error: { code: 'upload-gone' }
        });
        expect(await second.request('fs.writeCommit', { uploadId })).toMatchObject({ ok: false, error: { code: 'upload-gone' } });
        expect(await readdir(project)).toEqual([]);
    });

    test('write nothing once the project closed between the start and the commit, and read nothing of it after', async () => {
        const client = await connected();
        const bytes = noise(64);
        const path = join(project, 'late.bin');
        const uploadId = await startUpload(client, path, bytes);

        await sendPieces(client, uploadId, bytes);
        open = [other];

        expect(await client.request('fs.writeCommit', { uploadId })).toMatchObject({ ok: false, error: { code: 'outside-project' } });
        expect(await readdir(project)).toEqual([]);

        await writeFile(join(project, 'kept.bin'), bytes);
        expect(await readAll(client, join(project, 'kept.bin'))).toMatchObject({ ok: false, error: { code: 'outside-project' } });
    });

    test('an aborted upload leaves the file it would replace as it was', async () => {
        const client = await connected();
        const path = join(project, 'kept.bin');
        const kept = noise(32);

        await writeFile(path, kept);

        const uploadId = await startUpload(client, path, noise(FS_WRITE_PIECE_BYTES + 1), true);

        await sendPieces(client, uploadId, noise(FS_WRITE_PIECE_BYTES + 1), FS_WRITE_PIECE_BYTES);
        expect(await client.request('fs.writeAbort', { uploadId })).toMatchObject({ ok: true });
        expect(await client.request('fs.writeCommit', { uploadId })).toMatchObject({ ok: false, error: { code: 'upload-gone' } });
        expect(new Uint8Array(await readFile(path))).toEqual(kept);
        expect(await leftovers()).toEqual([]);
    });
});
