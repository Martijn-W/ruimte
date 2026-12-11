import { describe, expect, test } from 'bun:test';
import { BrokerPeer, brokerHostOf, brokerHelloMessage, signalMessage, type BrokerPeerEvents } from './index.ts';

const key = 'A'.repeat(43);
const otherKey = 'B'.repeat(43);
const signature = 's'.repeat(86);
const nonce = 'n'.repeat(22);

function setup(host = 'broker.example.com') {
    const sent: unknown[] = [];
    const signed: string[] = [];
    const log = { ready: 0, relayed: [] as unknown[], refused: [] as unknown[], failed: [] as string[], ice: [] as unknown[] };
    const events: BrokerPeerEvents = {
        ready: () => {
            log.ready += 1;
        },
        relayed: (frame) => log.relayed.push(frame),
        refused: (frame) => log.refused.push(frame),
        failed: (reason) => log.failed.push(reason),
        ice: (frame) => log.ice.push(frame)
    };
    const peer = new BrokerPeer({
        role: 'client',
        publicKey: key,
        host,
        sign: (message) => {
            signed.push(message);
            return signature;
        },
        send: (frame) => sent.push(JSON.parse(frame)),
        events
    });
    return { peer, sent, signed, log };
}

async function ready(peer: BrokerPeer): Promise<void> {
    peer.start();
    await peer.receive(JSON.stringify({ type: 'challenge', broker: 'broker.example.com', nonce }));
    await peer.receive(JSON.stringify({ type: 'ready' }));
}

describe('BrokerPeer', () => {
    test('announces, answers the challenge over the broker host and signs every relay end to end', async () => {
        const { peer, sent, signed, log } = setup();
        peer.start();
        expect(sent).toEqual([{ type: 'hello', role: 'client', publicKey: key }]);
        expect(await peer.relay(otherKey, { connectionId: 'attempt-1', signal: { kind: 'close', reason: 'done' } })).toBeNull();

        await peer.receive(JSON.stringify({ type: 'challenge', broker: 'broker.example.com', nonce }));
        expect(signed).toEqual([brokerHelloMessage('broker.example.com', 'client', key, nonce)]);
        expect(sent[1]).toEqual({ type: 'prove', signature });

        await peer.receive(JSON.stringify({ type: 'ready' }));
        expect(log.ready).toBe(1);
        const envelope = { connectionId: 'attempt-1', signal: { kind: 'offer' as const, sdp: 'v=0' } };
        const id = await peer.relay(otherKey, envelope);
        expect(sent[2]).toEqual({ type: 'relay', id, to: otherKey, envelope, signature });
        expect(signed[1]).toBe(signalMessage(key, otherKey, envelope));
    });

    test('a late signature cannot send a proof after the peer failed', async () => {
        const { peer, sent, log } = setup();
        peer.start();
        const proof = peer.receive(JSON.stringify({ type: 'challenge', broker: 'broker.example.com', nonce }));

        await peer.receive('invalid');
        await proof;

        expect(log.failed).toHaveLength(1);
        expect(sent).toHaveLength(1);
    });

    test('a pending relay returns no id and sends nothing after failure', async () => {
        const { peer, sent } = setup();

        await ready(peer);
        const relay = peer.relay(otherKey, { connectionId: 'attempt-1', signal: { kind: 'close', reason: 'done' } });

        await peer.receive('invalid');

        expect(await relay).toBeNull();
        expect(sent).toHaveLength(2);
    });

    test('a challenge for another host is a failure, and nothing is signed for it', async () => {
        const { peer, signed, log } = setup('127.0.0.1:4400');
        peer.start();
        await peer.receive(JSON.stringify({ type: 'challenge', broker: 'elsewhere.example.com', nonce }));
        expect(signed).toEqual([]);
        expect(log.failed).toEqual(['The broker at 127.0.0.1:4400 calls itself elsewhere.example.com']);
    });

    test('relays and refusals reach the events; something that is not JSON ends the peer', async () => {
        const { peer, log } = setup();
        await ready(peer);
        const relayed = { type: 'relayed', from: otherKey, envelope: { connectionId: 'attempt-1', signal: { kind: 'answer', sdp: 'v=0' } }, signature };
        await peer.receive(JSON.stringify(relayed));
        await peer.receive(JSON.stringify({ type: 'error', code: 'not-connected', message: 'Nobody', id: 'relay-1' }));
        expect(log.relayed).toEqual([relayed]);
        expect(log.refused).toEqual([{ type: 'error', code: 'not-connected', message: 'Nobody', id: 'relay-1' }]);

        await peer.receive('not json');
        expect(log.failed).toHaveLength(1);
        await peer.receive(JSON.stringify(relayed));
        expect(log.relayed).toHaveLength(1);
    });

    test('a frame from a newer broker and an envelope this version cannot read are passed over, and the peer stays ready', async () => {
        const { peer, log } = setup();
        await ready(peer);

        await peer.receive(JSON.stringify({ type: 'notice', text: 'maintenance' }));
        await peer.receive(
            JSON.stringify({ type: 'relayed', from: otherKey, envelope: { connectionId: 'attempt-1', signal: { kind: 'restart' } }, signature })
        );
        await peer.receive(
            JSON.stringify({ type: 'relayed', from: otherKey, envelope: { connectionId: 'attempt-1', signal: { kind: 'close', reason: 'busy' } }, signature })
        );
        expect(peer.isReady).toBe(true);
        expect(log.failed).toEqual([]);
        expect(log.relayed).toEqual([]);

        const relayed = { type: 'relayed', from: otherKey, envelope: { connectionId: 'attempt-1', signal: { kind: 'answer', sdp: 'v=0' } }, signature };
        await peer.receive(JSON.stringify(relayed));
        expect(log.relayed).toEqual([relayed]);
    });

    test('asks for ICE servers only once ready, and hands the answer to its event', async () => {
        const { peer, sent, log } = setup();
        peer.start();
        expect(peer.ice()).toBeNull();
        await peer.receive(JSON.stringify({ type: 'challenge', broker: 'broker.example.com', nonce }));
        const early = { type: 'ice', id: 'ice-0', servers: [], expiresAt: null };
        await peer.receive(JSON.stringify(early));
        expect(log.ice).toEqual([]);
        await peer.receive(JSON.stringify({ type: 'ready' }));
        const id = peer.ice();
        expect(sent.at(-1)).toEqual({ type: 'ice', id });
        const answer = { type: 'ice', id, servers: [{ urls: 'turn:turn.example.com:3478', username: '1:m-x', credential: 'y' }], expiresAt: 1000 };
        await peer.receive(JSON.stringify(answer));
        expect(log.ice).toEqual([answer]);
    });

    test('the host of a URL is what a broker names', () => {
        expect(brokerHostOf('wss://broker.example.com/')).toBe('broker.example.com');
        expect(brokerHostOf('ws://127.0.0.1:4400')).toBe('127.0.0.1:4400');
    });
});
