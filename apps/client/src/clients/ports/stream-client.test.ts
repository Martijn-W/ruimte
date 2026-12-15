import { beforeEach, describe, expect, test } from 'bun:test';
import { PORT_CHUNK_BYTES, PORT_WINDOW_BYTES } from '@ruimte/contracts';
import { FakePortTransport } from './port-test-transport';
import { PortStreamHub, type PortStreamClient, type PortStreamHandlers } from './stream-client';

let fake: FakePortTransport;
let hub: PortStreamHub;
let received: Uint8Array[];
let flushed: number[];
let ends: Array<string | null>;

beforeEach(() => {
    fake = new FakePortTransport();
    hub = new PortStreamHub(fake.transport);
    received = [];
    flushed = [];
    ends = [];
});

const handlers = (): PortStreamHandlers => ({
    data: (bytes) => received.push(bytes),
    flushed: (total) => flushed.push(total),
    end: (reason) => ends.push(reason)
});

async function opened(window = PORT_WINDOW_BYTES): Promise<PortStreamClient> {
    fake.reply('port.open', () => ({ window }));

    return hub.open({ port: 5173, host: '127.0.0.1' }, handlers());
}

function base64(text: string): string {
    return Buffer.from(text).toString('base64');
}

async function settle(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
}

describe('PortStreamClient', () => {
    test('opens a stream with an id of its own on the port, naming the address only for ::1', async () => {
        const stream = await opened();

        await hub.open({ port: 8000, host: '::1' }, handlers());

        expect(fake.of('port.open')).toEqual([
            { streamId: stream.id, port: 5173 },
            { streamId: expect.stringMatching(/^s-/), port: 8000, host: '::1' }
        ]);
        expect(hub.count).toBe(2);
    });

    test('forgets a stream the machine refused to open', async () => {
        fake.reply('port.open', () => Promise.reject(new Error('This machine does not let your devices open its local servers')));

        await expect(hub.open({ port: 5173, host: '127.0.0.1' }, handlers())).rejects.toThrow('does not let your devices');
        expect(hub.count).toBe(0);
    });

    test('cuts writes into chunks with the offset of each and stops at the window until the machine answers', async () => {
        const stream = await opened(2 * PORT_CHUNK_BYTES);

        stream.write(new Uint8Array(PORT_CHUNK_BYTES * 3 + 5));

        expect(fake.of('port.write').map((write) => write.offset)).toEqual([0, PORT_CHUNK_BYTES]);

        fake.first('port.write').resolve({ flushed: PORT_CHUNK_BYTES });
        await settle();

        expect(flushed).toEqual([PORT_CHUNK_BYTES]);
        expect(fake.of('port.write').map((write) => write.offset)).toEqual([0, PORT_CHUNK_BYTES, 2 * PORT_CHUNK_BYTES]);
    });

    test('ends the stream and tells the machine when a write is refused', async () => {
        const stream = await opened();

        stream.write(new Uint8Array(10));
        fake.first('port.write').reject(new Error('The service did not take the bytes in time'));
        await settle();

        expect(ends).toEqual(['The service did not take the bytes in time']);
        expect(fake.of('port.close')).toEqual([{ streamId: stream.id }]);
        expect(hub.count).toBe(0);
    });

    test('hands on data in order and refuses a gap', async () => {
        const stream = await opened();

        fake.emit('port.data', { streamId: stream.id, offset: 0, data: base64('hel') });
        fake.emit('port.data', { streamId: stream.id, offset: 3, data: base64('lo') });
        fake.emit('port.data', { streamId: stream.id, offset: 99, data: base64('x') });

        expect(received.map((bytes) => Buffer.from(bytes).toString())).toEqual(['hel', 'lo']);
        expect(ends).toEqual(['Bytes of the page were lost on the way']);
    });

    test('passes the end on only when every byte arrived, and the reason when the machine did not finish it', async () => {
        const stream = await opened();

        fake.emit('port.data', { streamId: stream.id, offset: 0, data: base64('abc') });
        fake.emit('port.end', { streamId: stream.id, offset: 3, reason: 'eof' });

        const second = await opened();

        fake.emit('port.end', { streamId: second.id, offset: 0, reason: 'revoked', message: 'Devices may no longer open sites on this machine' });

        expect(ends).toEqual([null, 'Devices may no longer open sites on this machine']);
    });

    test('gives the machine credit in steps of what the page used, as an absolute number', async () => {
        const stream = await opened();

        stream.consumed(4 * 1024);
        stream.consumed(4 * 1024);

        expect(fake.of('port.credit')).toEqual([]);

        stream.consumed(8 * 1024);
        stream.consumed(20 * 1024);

        expect(fake.of('port.credit')).toEqual([
            { streamId: stream.id, offset: 16 * 1024 },
            { streamId: stream.id, offset: 36 * 1024 }
        ]);
    });

    test('shuts the write side only after the writes before it were answered', async () => {
        const stream = await opened();

        stream.write(new Uint8Array(10));
        stream.closeWrite();

        expect(fake.of('port.close')).toEqual([]);

        fake.first('port.write').resolve({ flushed: 10 });
        await settle();

        expect(fake.of('port.close')).toEqual([{ streamId: stream.id, half: 'write' }]);
    });

    test('closing tells the machine once, and abortAll ends every stream without telling it', async () => {
        const first = await opened();

        await opened();
        first.close();
        first.close();
        hub.abortAll('The connection to the machine was lost');

        expect(fake.of('port.close')).toEqual([{ streamId: first.id }]);
        expect(ends).toEqual(['The connection to the machine was lost']);
        expect(hub.count).toBe(0);
    });

    test('stops listening when the hub is disposed', async () => {
        await opened();
        hub.dispose('done');

        expect(fake.listening).toBe(0);
    });
});
