import { describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign, verify, createPublicKey, type KeyObject } from 'node:crypto';
import {
    BrokerPeer,
    BrokerServerFrameSchema,
    brokerHelloMessage,
    signalMessage,
    type BrokerRole,
    type BrokerServerFrame,
    type SignalEnvelope
} from '@ruimte/pulsar';
import { Broker, CLOSE, type BrokerMeter, type Peer, type PeerSocket } from './broker.ts';
import { DEFAULT_LIMITS, type BrokerLimits } from './config.ts';
import type { TurnPeer, TurnProvider } from './turn.ts';

interface TestKey {
    publicKey: string;
    privateKey: KeyObject;
}

function newKey(): TestKey {
    const pair = generateKeyPairSync('ed25519');
    return { publicKey: (pair.publicKey.export({ format: 'jwk' }) as { x: string }).x, privateKey: pair.privateKey };
}

function signWith(key: TestKey, message: string): string {
    return sign(null, Buffer.from(message), key.privateKey).toString('base64url');
}

function verifies(publicKey: string, message: string, signature: string): boolean {
    return verify(
        null,
        Buffer.from(message),
        createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' }),
        Buffer.from(signature, 'base64url')
    );
}

// The broker schedules nothing and signing is synchronous, so one turn of the event loop settles every exchange.
function settle(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

const BROKER_NAME = 'broker.example.com';

class FakeSocket implements PeerSocket {
    readonly sent: BrokerServerFrame[] = [];
    pings = 0;
    closed: number | null = null;
    onFrame: ((frame: string) => void) | null = null;

    send(frame: string): boolean {
        this.sent.push(JSON.parse(frame) as BrokerServerFrame);
        this.onFrame?.(frame);

        return true;
    }

    close(code: number): void {
        this.closed = code;
    }

    ping(): void {
        this.pings += 1;
    }
}

/* A broker on a clock that stands still, so no rate limit refills halfway through a test. */
function newBroker(limits: Partial<BrokerLimits> = {}, turn?: TurnProvider): Broker {
    return new Broker({ ...DEFAULT_LIMITS, ...limits }, () => 0, turn, { warn: () => undefined });
}

let nextAddress = 1;

/* One peer on a fake socket, driven by the same `BrokerPeer` a daemon and a client use: every frame it hears, and how the socket closed. */
function connect(broker: Broker, role: BrokerRole, key: TestKey, options: { signer?: TestKey; ip?: string } = {}) {
    const socket = new FakeSocket();
    const handle: Peer = broker.open(socket, options.ip ?? `192.0.2.${nextAddress++}`, BROKER_NAME);
    const state = {
        frames: socket.sent,
        ready: false,
        get closed(): number | null {
            return socket.closed;
        }
    };
    const signer = options.signer ?? key;
    const peer = new BrokerPeer({
        role,
        publicKey: key.publicKey,
        host: BROKER_NAME,
        sign: (message) => signWith(signer, message),
        send: (frame) => broker.message(handle, frame),
        events: {
            ready: () => {
                state.ready = true;
            },
            relayed: () => undefined,
            refused: () => undefined,
            failed: () => undefined
        }
    });
    socket.onFrame = (frame) => {
        BrokerServerFrameSchema.parse(JSON.parse(frame));
        void peer.receive(frame);
    };
    peer.start();
    return { handle, socket, peer, state, key };
}

const offer: SignalEnvelope = { connectionId: 'attempt-0001', signal: { kind: 'offer', sdp: 'v=0\r\na=fingerprint:sha-256 AA' } };
const answer: SignalEnvelope = { connectionId: 'attempt-0001', signal: { kind: 'answer', sdp: 'v=0\r\na=fingerprint:sha-256 BB' } };

function framesOf<T extends BrokerServerFrame['type']>(state: { frames: BrokerServerFrame[] }, type: T): Extract<BrokerServerFrame, { type: T }>[] {
    return state.frames.filter((frame): frame is Extract<BrokerServerFrame, { type: T }> => frame.type === type);
}

describe('the broker between peers', () => {
    test('a machine and a client announce, and a signal travels both ways with the sender filled in', async () => {
        const broker = newBroker();
        const machine = connect(broker, 'machine', newKey());
        const client = connect(broker, 'client', newKey());
        await settle();
        expect(machine.state.ready && client.state.ready).toBe(true);
        expect(broker.counts).toEqual({ sockets: 2, machines: 1, clients: 1 });

        const offerId = await client.peer.relay(machine.key.publicKey, offer);
        await settle();
        const received = framesOf(machine.state, 'relayed');
        expect(received).toHaveLength(1);
        expect(received[0]!.from).toBe(client.key.publicKey);
        expect(received[0]!.envelope).toEqual(offer);
        // Untouched on the way, so the machine can check it against the client's key.
        expect(verifies(client.key.publicKey, signalMessage(client.key.publicKey, machine.key.publicKey, offer), received[0]!.signature)).toBe(true);
        expect(framesOf(client.state, 'delivered').some((frame) => frame.id === offerId)).toBe(true);

        await machine.peer.relay(client.key.publicKey, answer);
        await settle();
        expect(framesOf(client.state, 'relayed')).toHaveLength(1);
        expect(framesOf(client.state, 'relayed')[0]!.from).toBe(machine.key.publicKey);
        expect(framesOf(client.state, 'relayed')[0]!.envelope).toEqual(answer);
    });

    test('an envelope goes on byte for byte as the sender wrote it, fields this broker does not know included', async () => {
        const broker = newBroker();
        const machine = connect(broker, 'machine', newKey());
        const client = connect(broker, 'client', newKey());
        await settle();
        const heard: string[] = [];
        const onFrame = machine.socket.onFrame;
        machine.socket.onFrame = (frame) => {
            heard.push(frame);
            onFrame?.(frame);
        };
        const envelope = { connectionId: 'attempt-0001', later: { nested: [1, 'two', null] }, signal: { kind: 'offer', sdp: 'v=0', alsoLater: true } };
        const signature = 's'.repeat(86);
        broker.message(client.handle, JSON.stringify({ type: 'relay', id: 'r1', to: machine.key.publicKey, envelope, signature }));
        expect(heard).toEqual([JSON.stringify({ type: 'relayed', from: client.key.publicKey, envelope, signature })]);
    });

    test('an envelope an older receiver could not read is refused, so it never drops that receiver from the broker', async () => {
        const broker = newBroker();
        const machine = connect(broker, 'machine', newKey());
        const client = connect(broker, 'client', newKey());
        await settle();
        const envelope = { connectionId: 'attempt-0001', signal: { kind: 'restart' } };
        broker.message(client.handle, JSON.stringify({ type: 'relay', id: 'r1', to: machine.key.publicKey, envelope, signature: 's'.repeat(86) }));
        expect(framesOf(machine.state, 'relayed')).toEqual([]);
        expect(framesOf(client.state, 'error').map((frame) => frame.code)).toEqual(['bad-frame']);
        expect(client.state.closed).toBeNull();
    });

    test('a wrong signature gets nothing: the socket closes and the key is not reachable', async () => {
        const broker = newBroker();
        const victim = newKey();
        const impostor = connect(broker, 'machine', victim, { signer: newKey() });
        await settle();
        expect(impostor.state.closed).toBe(CLOSE.badSignature);
        expect(framesOf(impostor.state, 'error').map((frame) => frame.code)).toEqual(['bad-signature']);
        expect(impostor.state.ready).toBe(false);

        const client = connect(broker, 'client', newKey());
        await settle();
        const id = await client.peer.relay(victim.publicKey, offer);
        await settle();
        expect(framesOf(client.state, 'error')).toEqual([expect.objectContaining({ code: 'not-connected', id })]);
        expect(broker.counts.machines).toBe(0);
    });

    test('a relay is not acknowledged when the target socket drops it or throws', async () => {
        const broker = newBroker();
        const machine = connect(broker, 'machine', newKey());
        const client = connect(broker, 'client', newKey());
        await settle();
        machine.socket.send = () => false;
        const dropped = await client.peer.relay(machine.key.publicKey, offer);

        machine.socket.send = () => {
            throw new Error('Socket closed');
        };

        const closed = await client.peer.relay(machine.key.publicKey, offer);
        await settle();

        expect(framesOf(client.state, 'delivered')).toEqual([]);
        expect(framesOf(client.state, 'error')).toEqual([
            expect.objectContaining({ code: 'not-connected', id: dropped }),
            expect.objectContaining({ code: 'not-connected', id: closed })
        ]);
    });

    test('a relay to a key nobody announced is refused with the id it was about', async () => {
        const broker = newBroker();
        const client = connect(broker, 'client', newKey());
        await settle();
        const id = await client.peer.relay(newKey().publicKey, offer);
        await settle();
        expect(framesOf(client.state, 'error')).toEqual([{ type: 'error', code: 'not-connected', message: 'Nobody with that key is connected', id: id! }]);
        expect(framesOf(client.state, 'delivered')).toEqual([]);
    });

    test('a client cannot reach another client, only a machine', async () => {
        const broker = newBroker();
        const first = connect(broker, 'client', newKey());
        const second = connect(broker, 'client', newKey());
        await settle();
        await first.peer.relay(second.key.publicKey, offer);
        await settle();
        expect(framesOf(first.state, 'error').map((frame) => frame.code)).toEqual(['not-connected']);
        expect(framesOf(second.state, 'relayed')).toEqual([]);
    });

    test('a second announcement of the same key replaces the first', async () => {
        const broker = newBroker();
        const key = newKey();
        const first = connect(broker, 'machine', key);
        await settle();
        expect(first.state.ready).toBe(true);
        const second = connect(broker, 'machine', key);
        await settle();
        expect(second.state.ready).toBe(true);
        expect(first.state.closed).toBe(CLOSE.replaced);
        expect(framesOf(first.state, 'error').map((frame) => frame.code)).toEqual(['replaced']);

        const client = connect(broker, 'client', newKey());
        await settle();
        await client.peer.relay(key.publicKey, offer);
        await settle();
        expect(framesOf(second.state, 'relayed')).toHaveLength(1);
        expect(framesOf(first.state, 'relayed')).toEqual([]);
        expect(broker.counts).toEqual({ sockets: 2, machines: 1, clients: 1 });
    });

    test('relays per key are limited, and the refusal says how long to wait', async () => {
        const broker = newBroker({ relaysPerMinutePerKey: 3 });
        const machine = connect(broker, 'machine', newKey());
        const client = connect(broker, 'client', newKey());
        await settle();
        const ids = [];
        for (let i = 0; i < 4; i++) {
            ids.push(await client.peer.relay(machine.key.publicKey, offer));
        }
        await settle();
        expect(framesOf(client.state, 'delivered')).toHaveLength(3);
        const limited = framesOf(client.state, 'rate-limited');
        expect(limited).toHaveLength(1);
        expect(limited[0]!.scope).toBe('key');
        expect(limited[0]!.id).toBe(ids[3]!);
        expect(limited[0]!.retryAfterMs).toBeGreaterThan(0);
        expect(limited[0]!.retryAfterMs).toBeLessThanOrEqual(20_000);
        expect(framesOf(machine.state, 'relayed')).toHaveLength(3);
    });

    test('frames per address are limited before they are parsed', async () => {
        const broker = newBroker({ framesPerSecondPerIp: 3 });
        const client = connect(broker, 'client', newKey());
        await settle();
        expect(client.state.ready).toBe(true);
        // Hello and prove spent two of three, so the second of these is over the limit.
        broker.message(client.handle, '{"type":"relay"}');
        broker.message(client.handle, '{"type":"relay"}');
        expect(framesOf(client.state, 'rate-limited').map((frame) => frame.scope)).toEqual(['ip']);
    });

    test('connections and sockets per address are limited at the upgrade', () => {
        const perMinute = newBroker({ connectionsPerMinutePerIp: 2 });
        expect(perMinute.admit('192.0.2.1')).toBeNull();
        expect(perMinute.admit('192.0.2.1')).toBeNull();
        expect(perMinute.admit('192.0.2.1')?.retryAfterMs).toBeGreaterThan(0);
        expect(perMinute.admit('192.0.2.2')).toBeNull();

        const perAddress = newBroker({ maxSocketsPerIp: 1 });
        const only = perAddress.open(new FakeSocket(), '192.0.2.1', BROKER_NAME);
        expect(perAddress.admit('192.0.2.1')?.message).toBe('Too many sockets from this address');
        perAddress.closed(only);
        expect(perAddress.admit('192.0.2.1')).toBeNull();
    });

    test('a key that announces too often is told to wait and closed', async () => {
        const broker = newBroker({ announcesPerMinutePerKey: 1 });
        const key = newKey();
        const first = connect(broker, 'machine', key);
        await settle();
        expect(first.state.ready).toBe(true);
        const second = connect(broker, 'machine', key);
        await settle();
        expect(second.state.closed).toBe(CLOSE.rateLimited);
        expect(framesOf(second.state, 'rate-limited')[0]!.scope).toBe('key');
        // The first stays: a flood of announcements is exactly what must not knock a machine off.
        expect(first.state.closed).toBeNull();
    });

    test('a flood of hellos with a key nobody proved leaves that key free to announce', async () => {
        const broker = newBroker({ announcesPerMinutePerKey: 2 });
        const victim = newKey();
        for (let i = 0; i < 10; i++) {
            const socket = new FakeSocket();
            broker.message(
                broker.open(socket, `198.51.100.${i}`, BROKER_NAME),
                JSON.stringify({ type: 'hello', role: 'machine', publicKey: victim.publicKey })
            );
            expect(socket.sent.map((frame) => frame.type)).toEqual(['challenge']);
        }
        for (let i = 0; i < 10; i++) {
            connect(broker, 'machine', victim, { signer: newKey() });
        }
        await settle();

        const machine = connect(broker, 'machine', victim);
        await settle();
        expect(machine.state.ready).toBe(true);
        expect(framesOf(machine.state, 'rate-limited')).toEqual([]);
    });

    test('a frame over the size cap closes the socket', async () => {
        const broker = newBroker({ maxMessageBytes: 2048 });
        const client = connect(broker, 'client', newKey());
        await settle();
        broker.message(client.handle, 'x'.repeat(4096));
        expect(client.state.closed).toBe(CLOSE.tooLarge);
        expect(framesOf(client.state, 'relayed')).toEqual([]);
    });

    test('a relay before the signature and a frame that is not one end the socket', () => {
        const broker = newBroker();
        const socket = new FakeSocket();
        const peer = broker.open(socket, '192.0.2.1', BROKER_NAME);
        broker.message(peer, JSON.stringify({ type: 'relay', id: 'r1', to: newKey().publicKey, envelope: offer, signature: 's'.repeat(86) }));
        expect(socket.closed).toBe(CLOSE.badFrame);
        expect(socket.sent.map((frame) => frame.type)).toEqual(['error']);

        const other = new FakeSocket();
        broker.message(broker.open(other, '192.0.2.2', BROKER_NAME), 'not json');
        expect(other.closed).toBe(CLOSE.badFrame);
    });
});

describe('ICE servers from the broker', () => {
    const fakeTurn = () => {
        const asked: TurnPeer[] = [];
        let failing = false;
        const provider: TurnProvider = {
            iceServersFor: async (peer) => {
                asked.push(peer);
                if (failing) {
                    throw new Error('secret file missing');
                }
                return { servers: [{ urls: 'turn:turn.example.com:3478', username: `1:${peer.publicKey.slice(0, 4)}`, credential: 'x' }], expiresAt: 5_000 };
            }
        };
        return {
            provider,
            asked,
            fail: () => {
                failing = true;
            }
        };
    };

    test('a key that proved itself gets the servers of the provider for its role and key, under the id it asked with', async () => {
        const turn = fakeTurn();
        const broker = newBroker({}, turn.provider);
        const machine = connect(broker, 'machine', newKey());
        await settle();
        const id = machine.peer.ice();
        await settle();
        expect(turn.asked).toEqual([{ role: 'machine', publicKey: machine.key.publicKey }]);
        expect(framesOf(machine.state, 'ice')).toEqual([
            {
                type: 'ice',
                id: id!,
                servers: [{ urls: 'turn:turn.example.com:3478', username: `1:${machine.key.publicKey.slice(0, 4)}`, credential: 'x' }],
                expiresAt: 5_000
            }
        ]);
    });

    test('a broker without TURN answers no servers', async () => {
        const broker = newBroker();
        const client = connect(broker, 'client', newKey());
        await settle();
        const id = client.peer.ice();
        await settle();
        expect(framesOf(client.state, 'ice')).toEqual([{ type: 'ice', id: id!, servers: [], expiresAt: null }]);
    });

    test('a socket that never signed gets nothing, and is closed like any frame before its signature', async () => {
        const turn = fakeTurn();
        const broker = newBroker({}, turn.provider);
        const socket = new FakeSocket();
        broker.message(broker.open(socket, '192.0.2.9', BROKER_NAME), JSON.stringify({ type: 'ice', id: 'ice-1' }));
        await settle();
        expect(turn.asked).toEqual([]);
        expect(socket.closed).toBe(CLOSE.badFrame);
        expect(socket.sent.map((frame) => frame.type)).toEqual(['error']);
    });

    test('an address that makes a key per question is told to wait, and another address is not', async () => {
        const turn = fakeTurn();
        const broker = newBroker({ iceRequestsPerMinutePerIp: 3 }, turn.provider);
        const fresh = Array.from({ length: 4 }, () => connect(broker, 'client', newKey(), { ip: '203.0.113.7' }));
        const elsewhere = connect(broker, 'client', newKey(), { ip: '203.0.113.8' });
        await settle();
        const ids = fresh.map((client) => client.peer.ice()!);
        const otherId = elsewhere.peer.ice();
        await settle();
        expect(fresh.flatMap((client) => framesOf(client.state, 'ice').map((frame) => frame.id))).toEqual(ids.slice(0, 3));
        expect(framesOf(fresh[3]!.state, 'rate-limited')).toEqual([expect.objectContaining({ scope: 'ip', id: ids[3] })]);
        expect(framesOf(elsewhere.state, 'ice').map((frame) => frame.id)).toEqual([otherId!]);
        expect(turn.asked).toHaveLength(4);
    });

    test('the addresses of one IPv6 /64 share a budget, since a host gets the whole prefix', async () => {
        const turn = fakeTurn();
        const broker = newBroker({ iceRequestsPerMinutePerIp: 2 }, turn.provider);
        const hopping = ['2001:db8:7:1::1', '2001:db8:7:1::2', '2001:db8:7:1:ffff:ffff:ffff:fffe'].map((ip) => connect(broker, 'client', newKey(), { ip }));
        const neighbor = connect(broker, 'client', newKey(), { ip: '2001:db8:7:2::1' });
        await settle();
        const ids = hopping.map((client) => client.peer.ice()!);
        const neighborId = neighbor.peer.ice();
        await settle();
        expect(framesOf(hopping[2]!.state, 'rate-limited')).toEqual([expect.objectContaining({ scope: 'ip', id: ids[2] })]);
        expect(framesOf(neighbor.state, 'ice').map((frame) => frame.id)).toEqual([neighborId!]);

        const crowded = newBroker({ maxSocketsPerIp: 2 });
        crowded.open(new FakeSocket(), '2001:db8:9:1::a', BROKER_NAME);
        crowded.open(new FakeSocket(), '2001:db8:9:1:0:0:0:b', BROKER_NAME);
        expect(crowded.admit('2001:db8:9:1::c')).not.toBeNull();
        expect(crowded.admit('2001:db8:9:2::c')).toBeNull();
    });

    test('every key and address together have one budget, so a crowd of prefixes cannot mint credentials without end', async () => {
        const turn = fakeTurn();
        const warnings: string[] = [];
        const broker = new Broker({ ...DEFAULT_LIMITS, iceRequestsPerMinute: 2 }, () => 0, turn.provider, {
            warn: (message: string) => warnings.push(message)
        });
        const crowd = Array.from({ length: 4 }, (_, index) => connect(broker, 'client', newKey(), { ip: `2001:db8:${index}::1` }));
        await settle();
        const ids = crowd.map((client) => client.peer.ice()!);
        await settle();
        expect(crowd.flatMap((client) => framesOf(client.state, 'ice').map((frame) => frame.id))).toEqual(ids.slice(0, 2));
        // An older peer only knows these two scopes, and an address is the nearest.
        expect(framesOf(crowd[2]!.state, 'rate-limited')).toEqual([expect.objectContaining({ scope: 'ip', id: ids[2] })]);
        expect(turn.asked).toHaveLength(2);
        expect(warnings).toHaveLength(1);
    });

    test('a key that asks too often is told to wait with the id, and a provider that fails is an internal error with the id', async () => {
        const turn = fakeTurn();
        const broker = newBroker({ iceRequestsPerMinutePerKey: 2 }, turn.provider);
        const client = connect(broker, 'client', newKey());
        await settle();
        const ids = [client.peer.ice(), client.peer.ice(), client.peer.ice()];
        await settle();
        expect(framesOf(client.state, 'ice').map((frame) => frame.id)).toEqual([ids[0]!, ids[1]!]);
        const limited = framesOf(client.state, 'rate-limited');
        expect(limited).toHaveLength(1);
        expect(limited[0]).toMatchObject({ scope: 'key', id: ids[2]! });
        expect(turn.asked).toHaveLength(2);

        turn.fail();
        const other = connect(broker, 'machine', newKey());
        await settle();
        const failedId = other.peer.ice();
        await settle();
        expect(framesOf(other.state, 'error')).toEqual([
            { type: 'error', code: 'internal', message: 'The broker could not hand out ICE servers', id: failedId! }
        ]);
        expect(other.state.closed).toBeNull();
    });
});

describe('the broker without sockets', () => {
    const announce = (broker: Broker, socket: FakeSocket, key: TestKey) => {
        const peer = broker.open(socket, '192.0.2.1', BROKER_NAME);
        broker.message(peer, JSON.stringify({ type: 'hello', role: 'machine', publicKey: key.publicKey }));
        const challenge = socket.sent.at(-1) as Extract<BrokerServerFrame, { type: 'challenge' }>;
        expect(challenge.broker).toBe(BROKER_NAME);
        broker.message(
            peer,
            JSON.stringify({ type: 'prove', signature: signWith(key, brokerHelloMessage(BROKER_NAME, 'machine', key.publicKey, challenge.nonce)) })
        );
        return peer;
    };

    test('a socket that stops answering pings is dropped after two heartbeats, and one that answers stays', () => {
        let now = 0;
        const broker = new Broker({ ...DEFAULT_LIMITS, heartbeatMs: 1_000 }, () => now);
        const silent = new FakeSocket();
        const alive = new FakeSocket();
        const silentPeer = announce(broker, silent, newKey());
        const alivePeer = announce(broker, alive, newKey());
        expect(silent.sent.at(-1)).toEqual({ type: 'ready' });

        for (let step = 1; step <= 5; step++) {
            now = step * 1_000;
            broker.sweep();
            broker.heard(alivePeer);
        }
        expect(silent.pings).toBe(2);
        expect(silent.closed).toBe(CLOSE.timeout);
        expect(silentPeer.state).toBe('closed');
        expect(alive.closed).toBeNull();
        expect(alive.pings).toBe(5);
        expect(broker.counts).toEqual({ sockets: 1, machines: 1, clients: 0 });
    });

    test('a socket that never proves a key is dropped after the hello timeout', () => {
        let now = 0;
        const broker = new Broker({ ...DEFAULT_LIMITS, helloTimeoutMs: 500 }, () => now);
        const socket = new FakeSocket();
        broker.open(socket, '192.0.2.1', BROKER_NAME);
        now = 400;
        broker.sweep();
        expect(socket.closed).toBeNull();
        now = 600;
        broker.sweep();
        expect(socket.closed).toBe(CLOSE.timeout);
    });

    test('a nonce answers once: a second prove on the same socket is a bad frame', () => {
        const broker = new Broker(DEFAULT_LIMITS);
        const socket = new FakeSocket();
        const key = newKey();
        const peer = announce(broker, socket, key);
        broker.message(peer, JSON.stringify({ type: 'prove', signature: 's'.repeat(86) }));
        expect(socket.sent.at(-1)).toMatchObject({ type: 'error', code: 'bad-frame' });
        // Already announced, so the socket stays; only the frame was wrong.
        expect(socket.closed).toBeNull();
    });
});

describe('what the broker counts', () => {
    function recordingMeter() {
        const counted: string[] = [];
        const meter: BrokerMeter = {
            rateLimited: (limit) => counted.push(`limited:${limit}`),
            relayed: (outcome) => counted.push(`relay:${outcome}`),
            ice: (outcome) => counted.push(`ice:${outcome}`),
            online: () => undefined
        };
        return { meter, counted };
    }

    test('a relay that arrives, one to nobody and one over the limit', async () => {
        const { meter, counted } = recordingMeter();
        const broker = new Broker({ ...DEFAULT_LIMITS, relaysPerMinutePerKey: 2 }, () => 0, undefined, { warn: () => undefined }, meter);
        const machine = connect(broker, 'machine', newKey());
        const client = connect(broker, 'client', newKey());
        await settle();
        await client.peer.relay(machine.key.publicKey, offer);
        await client.peer.relay(newKey().publicKey, offer);
        await client.peer.relay(machine.key.publicKey, offer);
        await settle();
        expect(counted).toEqual(['relay:delivered', 'relay:not-connected', 'limited:relays']);
    });

    test('a refused upgrade, and ICE servers handed out or not, without a key or an address', async () => {
        const { meter, counted } = recordingMeter();
        let failing = false;
        const turn: TurnProvider = {
            iceServersFor: async () => {
                if (failing) {
                    throw new Error('secret file missing');
                }
                return { servers: [], expiresAt: 5_000 };
            }
        };
        const broker = new Broker({ ...DEFAULT_LIMITS, connectionsPerMinutePerIp: 1 }, () => 0, turn, { warn: () => undefined }, meter);
        broker.admit('192.0.2.1');
        broker.admit('192.0.2.1');
        const machine = connect(broker, 'machine', newKey());
        await settle();
        machine.peer.ice();
        await settle();
        failing = true;
        machine.peer.ice();
        await settle();
        expect(counted).toEqual(['limited:connections', 'ice:issued', 'ice:failed']);
    });
});
