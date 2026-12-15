import { describe, expect, test } from 'bun:test';
import { Dispatcher } from '../dispatcher.ts';
import { PortStreams } from '../ports/port-streams.ts';
import { base64Of, FakeNetwork, FakeTimers, testAccess } from '../ports/port-test-helpers.ts';
import type { ClientAccess } from '../wire.ts';
import { portsArea } from './ports.ts';
import { askOnce } from './test-helpers.ts';

const ACCOUNT: ClientAccess = { reachability: 'lan', sessionId: 'session-1' };
const PEER: ClientAccess = { reachability: 'lan', sessionId: 'session-2', peer: { machineId: 'machine-b' } };

function setup() {
    const access = testAccess();
    const network = new FakeNetwork();
    const streams = new PortStreams({ allowed: access.allowed, deniedPorts: access.deniedPorts, connect: network.connect, timers: new FakeTimers() });
    const dispatcher = new Dispatcher();

    portsArea({ streams }).handlers?.(dispatcher);

    return { dispatcher, access, network };
}

describe('port handlers', () => {
    test('a client of the account opens any port without asking, on 127.0.0.1 unless it names ::1', async () => {
        const { dispatcher, network } = setup();
        const client = { id: 'a', access: ACCOUNT };

        expect(await askOnce(dispatcher, client, 'port.open', { streamId: 'stream-01', port: 3000 })).toMatchObject({
            ok: true,
            result: { window: 262144 }
        });
        expect(await askOnce(dispatcher, client, 'port.open', { streamId: 'stream-02', port: 5173, host: '::1' })).toMatchObject({ ok: true });
        expect(network.asked).toEqual([
            { host: '127.0.0.1', port: 3000 },
            { host: '::1', port: 5173 }
        ]);
    });

    test('refuses every port while the switch is off, and a port of Ruimte itself with its own code', async () => {
        const { dispatcher, access, network } = setup();
        const client = { id: 'a', access: ACCOUNT };

        expect(await askOnce(dispatcher, client, 'port.open', { streamId: 'stream-01', port: 4210 })).toMatchObject({
            ok: false,
            error: { code: 'port-denied' }
        });

        access.on = false;

        expect(await askOnce(dispatcher, client, 'port.open', { streamId: 'stream-01', port: 3000 })).toMatchObject({
            ok: false,
            error: { code: 'local-servers-off' }
        });
        expect(network.asked).toEqual([]);
    });

    test('another machine gets nothing, before any handler runs', async () => {
        const { dispatcher, network } = setup();

        for (const [type, payload] of [
            ['port.open', { streamId: 'stream-01', port: 3000 }],
            ['port.write', { streamId: 'stream-01', offset: 0, data: base64Of('x') }],
            ['port.credit', { streamId: 'stream-01', offset: 0 }],
            ['port.close', { streamId: 'stream-01' }]
        ] as const) {
            expect(await askOnce(dispatcher, { id: 'p', access: PEER }, type, payload)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        }

        expect(network.asked).toEqual([]);
        expect(dispatcher.peerTypes().filter((type) => type.startsWith('port.'))).toEqual([]);
    });

    test('writes decoded bytes and refuses an empty write', async () => {
        const { dispatcher, network } = setup();
        const client = { id: 'a', access: ACCOUNT };

        await askOnce(dispatcher, client, 'port.open', { streamId: 'stream-01', port: 3000 });

        expect(await askOnce(dispatcher, client, 'port.write', { streamId: 'stream-01', offset: 0, data: base64Of('GET /') })).toMatchObject({
            ok: true,
            result: { flushed: 5 }
        });
        expect(new TextDecoder().decode(network.services[0]!.written[0])).toBe('GET /');
        expect(await askOnce(dispatcher, client, 'port.write', { streamId: 'stream-01', offset: 5, data: '' })).toMatchObject({
            ok: false,
            error: { code: 'bad-request' }
        });
    });
});
