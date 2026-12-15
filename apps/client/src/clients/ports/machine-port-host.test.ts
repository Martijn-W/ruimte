import { beforeEach, describe, expect, test } from 'bun:test';
import { PORT_CHUNK_BYTES, PORT_WINDOW_BYTES } from '@ruimte/contracts';
import type { MachinePortsToPage, MachinePortsToShell } from '@ruimte/desktop-bridge';
import { MachinePortHost } from './machine-port-host';
import { FakePortTransport } from './port-test-transport';
import { PortStreamHub } from './stream-client';

let fake: FakePortTransport;
let sent: MachinePortsToShell[];
let listeners: Array<(message: MachinePortsToPage) => void>;
let host: MachinePortHost;

beforeEach(() => {
    fake = new FakePortTransport();
    sent = [];
    listeners = [];
    host = new MachinePortHost({
        id: 'machine-1',
        hub: new PortStreamHub(fake.transport),
        shell: {
            onMachinePorts: (listener) => {
                listeners.push(listener);

                return () => listeners.splice(listeners.indexOf(listener), 1);
            },
            machinePortsSend: (message) => sent.push(message)
        }
    });
    host.start();
});

function fromShell(message: MachinePortsToPage): void {
    listeners.forEach((listener) => listener(message));
}

async function settle(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
    }
}

async function openStream(number = 1, port = 5173): Promise<string> {
    fake.reply('port.open', () => ({ window: PORT_WINDOW_BYTES }));
    fromShell({ kind: 'open', id: 'machine-1', stream: number, port, host: '127.0.0.1' });
    await settle();

    return fake.of('port.open').at(-1)!.streamId as string;
}

describe('MachinePortHost', () => {
    test('opens a stream on the port the shell names and tells the shell it opened', async () => {
        await openStream(1, 5173);
        await openStream(2, 8000);

        expect(fake.of('port.open').map((payload) => payload.port)).toEqual([5173, 8000]);
        expect(sent).toEqual([
            { kind: 'opened', id: 'machine-1', stream: 1, error: null },
            { kind: 'opened', id: 'machine-1', stream: 2, error: null }
        ]);
    });

    test('tells the shell why a stream did not open', async () => {
        fake.reply('port.open', () => Promise.reject(new Error('Port 4210 belongs to Ruimte itself and never opens on another device')));
        fromShell({ kind: 'open', id: 'machine-1', stream: 1, port: 4210, host: '127.0.0.1' });
        await settle();

        expect(sent).toEqual([{ kind: 'opened', id: 'machine-1', stream: 1, error: 'Port 4210 belongs to Ruimte itself and never opens on another device' }]);
    });

    test('ignores messages meant for another machine', async () => {
        fromShell({ kind: 'open', id: 'other', stream: 1, port: 5173, host: '127.0.0.1' });
        await settle();

        expect(fake.of('port.open')).toEqual([]);
    });

    test('carries writes, data and flushed counts', async () => {
        const streamId = await openStream();

        fromShell({ kind: 'write', id: 'machine-1', stream: 1, data: new Uint8Array([1, 2, 3]) });
        fake.emit('port.data', { streamId, offset: 0, data: Buffer.from('abc').toString('base64') });

        expect(fake.of('port.write')).toEqual([{ streamId, offset: 0, data: Buffer.from([1, 2, 3]).toString('base64') }]);
        expect(sent.at(-1)).toEqual({ kind: 'data', id: 'machine-1', stream: 1, data: new Uint8Array(Buffer.from('abc')) });

        fake.first('port.write').resolve({ flushed: 3 });
        await settle();

        expect(sent.at(-1)).toEqual({ kind: 'flushed', id: 'machine-1', stream: 1, bytes: 3 });
    });

    test('holds data that arrives before the shell heard the stream opened', async () => {
        let answerOpen: (value: unknown) => void = () => undefined;

        fake.reply('port.open', () => new Promise((resolve) => (answerOpen = resolve)));
        fromShell({ kind: 'open', id: 'machine-1', stream: 1, port: 5173, host: '127.0.0.1' });
        await settle();
        fake.emit('port.data', { streamId: fake.of('port.open')[0]!.streamId, offset: 0, data: Buffer.from('early').toString('base64') });

        expect(sent).toEqual([]);

        answerOpen({ window: PORT_WINDOW_BYTES });
        await settle();

        expect(sent.map((message) => message.kind)).toEqual(['opened', 'data']);
    });

    test('closes a stream the shell closed while the machine was still opening it', async () => {
        let answerOpen: (value: unknown) => void = () => undefined;

        fake.reply('port.open', () => new Promise((resolve) => (answerOpen = resolve)));
        fromShell({ kind: 'open', id: 'machine-1', stream: 1, port: 5173, host: '127.0.0.1' });
        await settle();
        fromShell({ kind: 'close', id: 'machine-1', stream: 1 });
        answerOpen({ window: PORT_WINDOW_BYTES });
        await settle();

        expect(fake.of('port.close')).toHaveLength(1);
        expect(sent).toEqual([]);
    });

    test('credits the machine for what the shell used and closes the stream when told to', async () => {
        const streamId = await openStream();

        fromShell({ kind: 'consumed', id: 'machine-1', stream: 1, bytes: PORT_CHUNK_BYTES });
        fromShell({ kind: 'close', id: 'machine-1', stream: 1 });

        expect(fake.of('port.credit')).toEqual([{ streamId, offset: PORT_CHUNK_BYTES }]);
        expect(fake.of('port.close')).toEqual([{ streamId }]);
        expect(host.count).toBe(0);
    });

    test('ends every stream with the reason when the link goes, and closes and stops listening when disposed', async () => {
        await openStream(1);
        host.abortAll('The connection to the machine was lost');

        expect(sent.at(-1)).toEqual({ kind: 'end', id: 'machine-1', stream: 1, reason: 'The connection to the machine was lost' });

        const streamId = await openStream(2);

        host.dispose('The page closed');

        expect(fake.of('port.close')).toEqual([{ streamId }]);
        expect(listeners).toEqual([]);
        expect(fake.listening).toBe(0);
    });
});
