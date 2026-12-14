import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createSocket } from 'node:dgram';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DIRECT_STREAM_COMPRESSION } from '@ruimte/contracts';
import {
    lanDoorMessage,
    lanDoorUrl,
    peerStatementMessage,
    signalMessage,
    type LanDoorMachineFrame,
    type PeerStatement,
    type SignalEnvelope
} from '@ruimte/pulsar';
import { verifySignature } from '@ruimte/pulsar/verify-node';
import { classes, Message, methods, parseMessage, RTCPeerConnection } from 'werift';
import { AuthStore } from '../auth/auth-store.ts';
import { Handshake } from '../auth/handshake.ts';
import { generateKeyPair, signMessage } from '../auth/keys.ts';
import { admitClient } from '../auth/test-admit.ts';
import { HIGH_WATER_MARK } from '../backpressure.ts';
import { connectionOpener } from '../connection.ts';
import { Dispatcher } from '../dispatcher.ts';
import type { ClientAccess } from '../wire.ts';
import { authenticateChannel } from './channel-auth.ts';
import { AUTHENTICATED_FRAME_CHARS, type DirectChannel } from './data-channel.ts';
import { DirectClient, type DirectCredential } from './direct-client.ts';
import { LanDoor } from './lan-door.ts';
import { DirectPeers } from './peers.ts';
import { SignalGate } from './signal-gate.ts';
import { StatementGate } from './statement.ts';
import { hostWith, signedSignal } from './test-helpers.ts';

/*
 * Both ends of a direct connection in one process, over real ICE, DTLS and SCTP on loopback: the
 * daemon's `DirectPeers` with the real handshake in front of a real dispatcher, and werift as the
 * client. The signals are handed across by a function, which is all the peers ever see of a socket.
 */

const DAEMON_ID = 'daemon-direct';
const LOCAL_SECRET = 'the-local-secret-of-this-home';
const daemonKey = generateKeyPair();

let home: string;
let store: AuthStore;
let handshake: Handshake;
let peers: DirectPeers;
let door: LanDoor;
const opened: Array<{ channel: DirectChannel; access: ClientAccess }> = [];
const logged: string[] = [];
const clients: DirectClient[] = [];
const proofFrames: string[] = [];

const logger = { log: (...parts: unknown[]) => logged.push(parts.join(' ')), warn: (...parts: unknown[]) => logged.push(parts.join(' ')) };

beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'ruimte-direct-'));
    store = new AuthStore(home);
    handshake = new Handshake(store, { id: DAEMON_ID, publicKey: daemonKey.publicKey, sign: (message) => signMessage(daemonKey.privateKey, message) });
    const dispatcher = new Dispatcher();
    dispatcher.register('server.ping', (payload) => ({ ...payload, serverTime: Date.now() }) as never, { peer: true });
    dispatcher.register(
        'endpoint.info',
        (_payload, client) => ({ reachability: client.access?.reachability, authenticated: client.access?.sessionId !== null }) as never
    );
    const openConnection = connectionOpener(hostWith(dispatcher));
    peers = new DirectPeers({
        iceServers: () => [],
        portRange: null,
        hostAddresses: [],
        attemptTimeoutMs: 10_000,
        log: logger,
        authenticate: (channel, binding) => {
            const receiveWith = channel.receiveWith.bind(channel);
            const observed = {
                ...channel,
                receiveWith: (listener: (frame: string) => void, maxChars: number) => {
                    receiveWith((frame) => {
                        proofFrames.push(frame);
                        listener(frame);
                    }, maxChars);
                }
            };
            return authenticateChannel({
                channel: observed,
                binding,
                handshake,
                daemonId: DAEMON_ID,
                localSecret: LOCAL_SECRET,
                reachability: 'lan',
                timeoutMs: 5_000
            });
        },
        open: (channel, access) => {
            opened.push({ channel, access });
            const connection = openConnection(channel, access);
            channel.receiveWith((frame) => connection.receive(frame), AUTHENTICATED_FRAME_CHARS);
        }
    });
    const gate = new SignalGate({
        publicKey: daemonKey.publicKey,
        isPaired: async (publicKey) => (await store.sessionForPublicKey(publicKey)) !== null,
        receive: (envelope, reply) => peers.receive(envelope, reply),
        log: { warn: () => undefined }
    });
    door = new LanDoor({
        port: 0,
        identity: { machineId: DAEMON_ID, publicKey: daemonKey.publicKey, sign: (message) => signMessage(daemonKey.privateKey, message) },
        gate,
        log: { log: () => undefined, warn: () => undefined }
    });
    expect(door.start()).toBe(true);
});

afterEach(() => {
    for (const client of clients.splice(0)) {
        client.close();
    }
});

afterAll(async () => {
    door.stop();
    peers.closeAll();
    await rm(home, { recursive: true, force: true });
});

function connect(credential: DirectCredential, signal?: (client: DirectClient, envelope: Parameters<DirectPeers['receive']>[0]) => void): DirectClient {
    const client: DirectClient = new DirectClient({
        stunServers: [],
        credential,
        timeoutMs: 10_000,
        signal: (envelope) => (signal ? signal(client, envelope) : peers.receive(envelope, (reply) => client.receiveSignal(reply)))
    });
    clients.push(client);
    return client;
}

async function pairedKey() {
    const key = generateKeyPair();
    return { ...key, sessionId: await admitClient(store, key.publicKey, 'direct test') };
}

describe('a direct connection', () => {
    test('a route discovered after the answer can be the only way to open the channel', async () => {
        const stun = createSocket('udp4');
        await new Promise<void>((resolve) => stun.bind(0, '127.0.0.1', resolve));
        const answerSent = Promise.withResolvers<void>();

        stun.once('message', async (packet, remote) => {
            const request = parseMessage(packet);

            if (!request) {
                return;
            }

            const response = new Message(methods.BINDING, classes.RESPONSE, request.transactionId, [['XOR-MAPPED-ADDRESS', [remote.address, remote.port]]]);
            await answerSent.promise;
            stun.send(response.bytes, remote.port, remote.address);
        });

        const answering = new DirectPeers({
            iceServers: () => [{ urls: `stun:127.0.0.1:${stun.address().port}` }],
            portRange: null,
            hostAddresses: [],
            createPeer: (config) => new RTCPeerConnection({ ...config, iceInterfaceAddresses: { udp4: '127.0.0.1' }, iceUseIpv6: false }),
            log: logger,
            authenticate: (channel, binding) =>
                authenticateChannel({
                    channel,
                    binding,
                    handshake,
                    daemonId: DAEMON_ID,
                    localSecret: LOCAL_SECRET,
                    reachability: 'lan',
                    timeoutMs: 5_000
                }),
            open: () => undefined
        });

        // Hide the host routes in both directions so an early connectivity check cannot teach either side the other address.
        const hideHosts = (sdp: string) => sdp.replace(/^a=candidate:.* typ host.*\r?\n/gm, '');
        const signals: string[] = [];

        const client = connect({ kind: 'secret', secret: LOCAL_SECRET, daemonId: DAEMON_ID }, (caller, offer) => {
            if (offer.signal.kind === 'offer') {
                offer.signal.sdp = hideHosts(offer.signal.sdp).replace(/^a=end-of-candidates\r?\n/gm, '');
            }

            answering.receive(offer, (reply) => {
                signals.push(reply.signal.kind);

                if (reply.signal.kind === 'answer') {
                    reply.signal.sdp = hideHosts(reply.signal.sdp);
                    answerSent.resolve();
                }

                caller.receiveSignal(reply);
            });
        });

        try {
            await client.open();

            expect(client.isOpen).toBe(true);
            expect(signals).toEqual(['answer', 'candidate']);
        } finally {
            client.close();
            answering.closeAll();
            stun.close();
        }
    }, 20_000);

    test('a paired key passes the handshake and its requests reach the dispatcher', async () => {
        const key = await pairedKey();
        const client = connect({
            kind: 'key',
            publicKey: key.publicKey,
            privateKey: key.privateKey,
            daemonId: DAEMON_ID,
            daemonPublicKey: daemonKey.publicKey
        });
        const verdict = await client.open();

        const opening = logged.find((line) => line.startsWith(`Direct connection ${client.connectionId.slice(0, 8)} opened`));
        expect(opening).toMatch(/answer \d+ ms, channel \d+ ms, handshake \d+ ms/);
        expect(verdict.ticket).not.toBeNull();
        expect(client.compression).toBe(DIRECT_STREAM_COMPRESSION);
        expect(opened.at(-1)?.channel.compression).toBe(DIRECT_STREAM_COMPRESSION);
        expect(opened.at(-1)?.access).toEqual({ reachability: 'lan', sessionId: key.sessionId });
        const info = await client.request<{ authenticated: boolean }>('endpoint.info', {});
        expect(info.authenticated).toBe(true);
        for (let i = 0; i < 5; i++) {
            const pong = await client.request<{ serverTime: number }>('server.ping', {});
            expect(typeof pong.serverTime).toBe('number');
        }
    }, 20_000);

    test('the local secret passes without ever crossing the channel', async () => {
        proofFrames.length = 0;
        const client = connect({ kind: 'secret', secret: LOCAL_SECRET, daemonId: DAEMON_ID });
        await client.open();
        expect(opened.at(-1)?.access.sessionId).toBeNull();
        expect(proofFrames).toHaveLength(1);
        expect(JSON.parse(proofFrames[0]!)).toMatchObject({ type: 'direct.secret', proof: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
        expect(proofFrames.join('')).not.toContain(LOCAL_SECRET);
        await expect(client.request('endpoint.info', {})).resolves.toEqual({ reachability: 'lan', authenticated: false });
    }, 20_000);

    test('a key nobody paired and a wrong secret get nothing', async () => {
        const stranger = generateKeyPair();
        const count = opened.length;
        await expect(
            connect({
                kind: 'key',
                publicKey: stranger.publicKey,
                privateKey: stranger.privateKey,
                daemonId: DAEMON_ID,
                daemonPublicKey: daemonKey.publicKey
            }).open()
        ).rejects.toThrow(/does not know this device/);
        await expect(connect({ kind: 'secret', secret: 'not-the-secret', daemonId: DAEMON_ID }).open()).rejects.toThrow(/not the secret/);
        expect(opened.length).toBe(count);
    }, 40_000);

    test('a request sent in place of a proof is refused, not answered', async () => {
        const count = opened.length;
        // The refusal is the only frame that comes back; a reply to the request would fail the verdict's schema with its own text.
        await expect(connect({ kind: 'none' }).open()).rejects.toThrow(/^Expected a proof$/);
        expect(opened.length).toBe(count);
    }, 20_000);

    test('backpressure: a burst past the high-water mark is buffered and drains', async () => {
        const client = connect({ kind: 'secret', secret: LOCAL_SECRET, daemonId: DAEMON_ID });
        await client.open();
        const channel = opened.at(-1)!.channel;
        let drained = 0;
        channel.onDrain(() => {
            drained += 1;
        });
        let received = 0;
        client.onFrame((frame) => {
            received += frame.length;
        });
        const frame = JSON.stringify({ type: 'event', event: 'session.output', payload: { sessionId: 'burst', data: 'x'.repeat(40_000) } });
        let sent = 0;
        let peak = 0;
        while (sent < HIGH_WATER_MARK * 3) {
            expect(channel.send(frame)).toBe(frame.length);
            sent += frame.length;
            peak = Math.max(peak, channel.bufferedAmount());
        }
        expect(peak).toBeGreaterThan(HIGH_WATER_MARK);
        const deadline = Date.now() + 20_000;
        while (received < sent && Date.now() < deadline) {
            await Bun.sleep(20);
        }
        expect(received).toBe(sent);
        expect(drained).toBeGreaterThanOrEqual(1);
    }, 40_000);

    test('an attempt that times out is logged with that reason', async () => {
        const connectionId = `silent-${Date.now()}`;
        const quick = new DirectPeers({
            iceServers: () => [],
            portRange: null,
            hostAddresses: [],
            attemptTimeoutMs: 300,
            log: logger,
            authenticate: async () => null,
            open: () => undefined
        });
        const offerer = new DirectClient({
            stunServers: [],
            credential: { kind: 'none' },
            signal: (envelope) => quick.receive({ ...envelope, connectionId }, () => undefined)
        });
        clients.push(offerer);
        void offerer.open().catch(() => undefined);
        const deadline = Date.now() + 10_000;
        while (!logged.some((line) => line.includes(connectionId.slice(0, 8)) && line.includes('ended')) && Date.now() < deadline) {
            await Bun.sleep(20);
        }
        expect(logged.find((line) => line.includes(connectionId.slice(0, 8)) && line.includes('ended'))).toMatch(/did not open in time/);
        expect(quick.size).toBe(0);
    }, 20_000);

    test('closing the client ends the attempt on the daemon', async () => {
        const client = connect({ kind: 'secret', secret: LOCAL_SECRET, daemonId: DAEMON_ID });
        await client.open();
        const channel = opened.at(-1)!.channel;
        let closed = false;
        let clientIce: string | null = null;
        channel.onClose(() => {
            closed = true;
            clientIce = client.iceState;
        });
        const before = peers.size;
        client.close();
        // Well inside the 30 s of ICE consent, so only the channel's own close can pass this.
        const deadline = Date.now() + 5_000;
        while (!closed && Date.now() < deadline) {
            await Bun.sleep(20);
        }
        expect(closed).toBe(true);
        // The daemon heard it while the client's peer was still up, not by luck in a race with its teardown.
        expect(clientIce).not.toBe('closed');
        expect(peers.size).toBe(before - 1);
    }, 20_000);
});

/*
 * A client of the door on the local network, as the app is one: hello first, the machine's proof
 * checked against the pinned key, and only then the signals, signed for the machine's key.
 */
async function throughDoor(key: { publicKey: string; privateKey: string }): Promise<{ client: DirectClient; socket: WebSocket }> {
    const socket = new WebSocket(lanDoorUrl('127.0.0.1', door.port!));
    await new Promise((resolve, reject) => {
        socket.onopen = resolve;
        socket.onerror = reject;
    });
    const nonce = 'n'.repeat(32);
    let client: DirectClient | null = null;
    const proven = new Promise<void>((resolve, reject) => {
        socket.onmessage = (message) => {
            const frame = JSON.parse(String(message.data)) as LanDoorMachineFrame;
            if (frame.type === 'door') {
                if (
                    frame.publicKey !== daemonKey.publicKey ||
                    !verifySignature(daemonKey.publicKey, lanDoorMessage(nonce, frame.machineId, frame.publicKey), frame.signature)
                ) {
                    reject(new Error('The door did not prove the pinned key'));
                    return;
                }
                resolve();
                return;
            }
            if (
                frame.type === 'signal' &&
                verifySignature(daemonKey.publicKey, signalMessage(daemonKey.publicKey, key.publicKey, frame.envelope), frame.signature)
            ) {
                client?.receiveSignal(frame.envelope);
            }
        };
    });
    socket.send(JSON.stringify({ type: 'hello', nonce }));
    await proven;
    client = connect(
        { kind: 'key', publicKey: key.publicKey, privateKey: key.privateKey, daemonId: DAEMON_ID, daemonPublicKey: daemonKey.publicKey },
        (_client, envelope: SignalEnvelope) => socket.send(JSON.stringify({ type: 'signal', ...signedSignal(key, daemonKey.publicKey, envelope) }))
    );
    return { client, socket };
}

describe('the door on the local network', () => {
    test('a key the machine let in opens a direct channel through it without any broker', async () => {
        const key = await pairedKey();
        const { client, socket } = await throughDoor(key);
        const verdict = await client.open();
        expect(verdict.ticket).not.toBeNull();
        expect(opened.at(-1)?.access).toEqual({ reachability: 'lan', sessionId: key.sessionId });
        // The door only carried the signals; the channel outlives it.
        socket.close();
        const info = await client.request<{ authenticated: boolean }>('endpoint.info', {});
        expect(info.authenticated).toBe(true);
    }, 20_000);

    test('anything but the door answers 404', async () => {
        expect((await fetch(`http://127.0.0.1:${door.port}/ws`)).status).toBe(404);
        expect((await fetch(`http://127.0.0.1:${door.port}/health`)).status).toBe(404);
    });
});

describe('a machine of the account working here as a peer', () => {
    const addressBook = generateKeyPair();
    const peerMachine = generateKeyPair();

    function statementFor(peerKey: string, nonce: string): PeerStatement {
        const issuedAt = Date.now();
        const expiresAt = issuedAt + 600_000;
        const fields = [DAEMON_ID, daemonKey.publicKey, 'owner', peerKey, 'machine-a', peerMachine.publicKey, nonce, issuedAt, expiresAt] as const;
        return {
            machineId: DAEMON_ID,
            machinePublicKey: daemonKey.publicKey,
            accountId: 'owner',
            peerPublicKey: peerKey,
            peerMachineId: 'machine-a',
            peerMachinePublicKey: peerMachine.publicKey,
            nonce,
            issuedAt,
            expiresAt,
            signature: signMessage(addressBook.privateKey, peerStatementMessage(...fields))
        };
    }

    // The offer goes through a gate that takes peer statements, signed by the peer key the way a daemon on the other end signs it.
    function viaGate(peerKey: { publicKey: string; privateKey: string }, access: PeerStatement | null): DirectClient {
        const statements = new StatementGate({
            machineId: DAEMON_ID,
            machinePublicKey: daemonKey.publicKey,
            trustedKeys: [addressBook.publicKey],
            store,
            log: { log: () => undefined, warn: () => undefined }
        });
        const gate = new SignalGate({
            publicKey: daemonKey.publicKey,
            isPaired: async (publicKey) => (await store.sessionForPublicKey(publicKey)) !== null,
            admitStatement: (publicKey, offered) => statements.admit(publicKey, offered),
            receive: (envelope, reply) => peers.receive(envelope, reply),
            log: { warn: () => undefined }
        });
        const client: DirectClient = new DirectClient({
            stunServers: [],
            credential: {
                kind: 'key',
                publicKey: peerKey.publicKey,
                privateKey: peerKey.privateKey,
                daemonId: DAEMON_ID,
                daemonPublicKey: daemonKey.publicKey
            },
            timeoutMs: 10_000,
            ...(access === null ? {} : { access: { peer: access, label: 'Studio' } }),
            signal: (envelope) => {
                const signal = signedSignal(peerKey, daemonKey.publicKey, envelope);
                void gate.accept(signal.from, signal.envelope, signal.signature, (reply) => client.receiveSignal(reply));
            }
        });
        clients.push(client);
        return client;
    }

    test('is let in by its statement, gets no ticket, and asks the peer list and nothing else', async () => {
        const key = generateKeyPair();
        const client = viaGate(key, statementFor(key.publicKey, 'first-peer-nonce'.padEnd(22, 'n')));
        const verdict = await client.open();
        expect(verdict.ticket).toBeNull();
        const access = opened.at(-1)?.access;
        expect(access).toMatchObject({ reachability: 'lan', peer: { machineId: 'machine-a' } });
        expect(access?.sessionId).not.toBeNull();

        expect(await client.request<{ serverTime: number }>('server.ping', {})).toMatchObject({ serverTime: expect.any(Number) });
        await expect(client.request('endpoint.info', {})).rejects.toMatchObject({ code: 'forbidden' });
        await expect(client.request('fs.read', { path: '/etc/passwd' })).rejects.toMatchObject({ code: 'forbidden' });
    }, 20_000);

    test('proves its key from then on without a statement, until a person revokes it', async () => {
        const key = generateKeyPair();
        await viaGate(key, statementFor(key.publicKey, 'second-peer-nonce'.padEnd(22, 'n'))).open();
        const again = viaGate(key, null);
        expect((await again.open()).ticket).toBeNull();
        expect(opened.at(-1)?.access.peer).toEqual({ machineId: 'machine-a' });

        const sessionId = (await store.sessionForPublicKey(key.publicKey))!;
        await store.revoke(sessionId);
        await expect(viaGate(key, null).open()).rejects.toMatchObject({ code: 'not-paired' });
        await expect(viaGate(key, statementFor(key.publicKey, 'third-peer-nonce'.padEnd(22, 'n'))).open()).rejects.toMatchObject({ code: 'not-paired' });
    }, 40_000);
});
