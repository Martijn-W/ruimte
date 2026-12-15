import { describe, expect, test } from 'bun:test';
import { MACHINE_PORTS_MAX_STREAMS, MACHINE_PORTS_MESSAGE_BYTES, MACHINE_PORTS_WINDOW_BYTES, type MachinePortsToPage } from '@ruimte/desktop-bridge';
import { IpcRelay } from './ipc-relay';
import type { MachinePortStream, MachinePortStreamEvents } from './relay';

const TARGET = { host: '127.0.0.1', port: 5173 } as const;

function setup() {
    const sent: MachinePortsToPage[] = [];
    const relay = new IpcRelay('machine-1', (message) => sent.push(message));
    const log = { data: [] as Uint8Array[], consumers: [] as Array<() => void>, drains: 0, ends: [] as Array<string | null> };
    const events: MachinePortStreamEvents = {
        data: (bytes, consumed) => {
            log.data.push(bytes);
            log.consumers.push(consumed);
        },
        drain: () => {
            log.drains += 1;
        },
        end: (reason) => log.ends.push(reason)
    };

    async function open(): Promise<{ stream: MachinePortStream; number: number }> {
        const opening = relay.open(TARGET, events);
        const number = (sent.at(-1) as { stream: number }).stream;

        relay.receive({ kind: 'opened', id: 'machine-1', stream: number, error: null });

        return { stream: await opening, number };
    }

    return { relay, sent, log, events, open };
}

describe('IpcRelay', () => {
    test('asks the page for the port and the address, and fails a stream with what the machine said', async () => {
        const { relay, sent, events, open } = setup();
        const { number } = await open();

        expect(sent[0]).toEqual({ kind: 'open', id: 'machine-1', stream: number, port: 5173, host: '127.0.0.1' });

        const failing = relay.open({ host: '::1', port: 8000 }, events);

        expect(sent.at(-1)).toMatchObject({ kind: 'open', port: 8000, host: '::1' });

        relay.receive({ kind: 'opened', id: 'machine-1', stream: number + 1, error: 'Nothing answers on [::1] port 8000' });

        await expect(failing).rejects.toThrow('Nothing answers on [::1] port 8000');
        expect(relay.count).toBe(1);
    });

    test('fails a stream that ends before it opened', async () => {
        const { relay, events } = setup();
        const opening = relay.open(TARGET, events);

        relay.receive({ kind: 'end', id: 'machine-1', stream: 1, reason: 'The connection to the machine was lost' });

        await expect(opening).rejects.toThrow('The connection to the machine was lost');
    });

    test('is full at as many streams as the machine opens for one client', async () => {
        const { relay, events, open } = setup();

        for (let i = 0; i < MACHINE_PORTS_MAX_STREAMS; i += 1) {
            await open();
        }

        expect(relay.full).toBe(true);
        await expect(relay.open(TARGET, events)).rejects.toThrow('Too many');
    });

    test('cuts writes into small messages and blocks at the window until the page says bytes were flushed', async () => {
        const { relay, sent, log, open } = setup();
        const { stream, number } = await open();

        expect(stream.write(new Uint8Array(MACHINE_PORTS_MESSAGE_BYTES * 2 + 5))).toBe(true);
        expect(sent.filter((message) => message.kind === 'write')).toHaveLength(3);
        expect(stream.write(new Uint8Array(MACHINE_PORTS_WINDOW_BYTES))).toBe(false);

        relay.receive({ kind: 'flushed', id: 'machine-1', stream: number, bytes: MACHINE_PORTS_MESSAGE_BYTES * 2 });

        expect(log.drains).toBe(0);

        relay.receive({ kind: 'flushed', id: 'machine-1', stream: number, bytes: MACHINE_PORTS_MESSAGE_BYTES * 2 + 5 + MACHINE_PORTS_WINDOW_BYTES });

        expect(log.drains).toBe(1);
    });

    test('tells the page data was used only once the proxy wrote it', async () => {
        const { relay, sent, log, open } = setup();
        const { number } = await open();

        relay.receive({ kind: 'data', id: 'machine-1', stream: number, data: new Uint8Array(100) });

        expect(sent.some((message) => message.kind === 'consumed')).toBe(false);

        log.consumers[0]!();

        expect(sent.at(-1)).toEqual({ kind: 'consumed', id: 'machine-1', stream: number, bytes: 100 });
    });

    test('closes a stream whose machine sends more than the window while nothing was used', async () => {
        const { relay, log, open } = setup();
        const { number } = await open();

        for (let sentBytes = 0; sentBytes <= MACHINE_PORTS_WINDOW_BYTES + MACHINE_PORTS_MESSAGE_BYTES; sentBytes += MACHINE_PORTS_MESSAGE_BYTES) {
            relay.receive({ kind: 'data', id: 'machine-1', stream: number, data: new Uint8Array(MACHINE_PORTS_MESSAGE_BYTES) });
        }

        expect(log.ends).toEqual(['The machine sent more than the window allowed']);
    });

    test('drops data of a stream it closed, so the next stream on the connection gets nothing of the last', async () => {
        const { relay, log, open } = setup();
        const { stream, number } = await open();

        stream.close();
        relay.receive({ kind: 'data', id: 'machine-1', stream: number, data: new Uint8Array(10) });

        expect(log.data).toEqual([]);
        expect(relay.count).toBe(0);
    });

    test('closes everything when the session closes and fails the streams still opening', async () => {
        const { relay, sent, log, events, open } = setup();
        const { number } = await open();
        const opening = relay.open(TARGET, events);

        relay.closeAll('The window closed');

        await expect(opening).rejects.toThrow('The window closed');
        expect(log.ends).toEqual(['The window closed']);
        expect(sent.filter((message) => message.kind === 'close').map((message) => message.stream)).toContain(number);
        expect(relay.count).toBe(0);
    });
});
