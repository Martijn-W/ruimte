import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { ANSWER_TIMEOUT_MS, decodeLiveFrame, type LiveFrame, type ServerFrame } from '@ruimte/contracts';
import { HIGH_WATER_MARK, LOW_WATER_MARK, OutputGate, ReplyTurns, type BackpressuredSocket } from './backpressure.ts';
import { realTimers } from './timers.ts';

class FakeSocket implements BackpressuredSocket {
    readonly frames: ServerFrame[] = [];
    readonly live: LiveFrame[] = [];
    buffered = 0;
    // What the next send answers: 0 dropped, -1 queued under backpressure, else bytes sent.
    status = 1;

    send(data: string | Uint8Array): number {
        if (typeof data === 'string') {
            this.frames.push(JSON.parse(data) as ServerFrame);
        } else {
            this.live.push(decodeLiveFrame(data)!);
        }
        return this.status;
    }

    getBufferedAmount(): number {
        return this.buffered;
    }

    of(event: string): Array<Record<string, unknown>> {
        return this.frames
            .filter((frame): frame is Extract<ServerFrame, { type: 'event' }> => 'event' in frame && frame.event === event)
            .map((frame) => frame.payload as Record<string, unknown>);
    }

    get events(): string[] {
        return this.frames.map((frame) => ('event' in frame ? frame.event : 'reply'));
    }
}

function output(sessionId: string, data: string): ServerFrame {
    return { type: 'event', event: 'session.output', payload: { sessionId, data } };
}
function browserFrame(sequence: number): ServerFrame {
    return {
        type: 'event',
        event: 'browser.frame',
        payload: { browserId: 'browser-1', sequence, width: 800, height: 600, data: 'jpeg' }
    };
}

function deviceFrame(sequence: number, keyFrame?: boolean): ServerFrame {
    return {
        type: 'event',
        event: 'device.frame',
        payload: {
            deviceId: 'phone-1',
            backendId: 'android',
            platform: 'android',
            sequence,
            width: 800,
            height: 600,
            format: keyFrame === undefined ? 'jpeg' : 'h264',
            ...(keyFrame === undefined ? {} : { keyFrame }),
            data: 'AA=='
        }
    };
}

function setup(screens: Record<string, string | null> = { a: 'screen-a', b: 'screen-b' }) {
    const socket = new FakeSocket();
    const keyFrameRequests: string[] = [];
    const pictureRequests: string[] = [];
    const gate = new OutputGate({
        socket,
        // A session answers a screen later, the way the emulator's parse marker does.
        screenOf: (sessionId, deliver) => {
            const screen = screens[sessionId];
            if (screen === null || screen === undefined) {
                return false;
            }
            queueMicrotask(() => deliver(screen));
            return true;
        },
        requestKeyFrame: ({ backendId, deviceId }) => keyFrameRequests.push(`${backendId}/${deviceId}`),
        resendPicture: (stream) => pictureRequests.push('browserId' in stream ? stream.browserId : `${stream.backendId}/${stream.deviceId}`)
    });
    return { socket, gate, screens, keyFrameRequests, pictureRequests };
}

// The gate resyncs across an await; one macrotask is enough for its whole loop.
function flush(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('OutputGate', () => {
    test('output stops above the high-water mark and the sessions that lost it are marked', () => {
        const { socket, gate } = setup();
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.send(output('a', 'the frame that filled the queue'));
        gate.send(output('a', 'dropped'));
        gate.send(output('b', 'dropped too'));

        expect(socket.of('session.output').map((payload) => payload.data)).toEqual(['the frame that filled the queue']);
        expect(gate.staleSessions().sort()).toEqual(['a', 'b']);
    });

    test('a send that answers -1 pauses output but keeps that frame', () => {
        const { socket, gate } = setup();
        socket.status = -1;
        gate.send(output('a', 'queued'));
        socket.status = 1;
        gate.send(output('a', 'dropped'));

        expect(socket.of('session.output').map((payload) => payload.data)).toEqual(['queued']);
        expect(gate.staleSessions()).toEqual(['a']);
    });

    test('a dropped frame marks its session even without a full queue', () => {
        const { socket, gate } = setup();
        socket.status = 0;
        gate.send(output('a', 'gone'));
        expect(gate.staleSessions()).toEqual(['a']);
    });

    test('replies and other events keep flowing while output is paused', () => {
        const { socket, gate } = setup();
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.send(output('a', 'first'));
        gate.send(output('a', 'dropped'));
        gate.send({ id: 'r1', ok: true, result: {} });
        gate.send({ type: 'event', event: 'session.exit', payload: { sessionId: 'a', exitCode: 0 } });

        expect(socket.events).toEqual(['session.output', 'reply', 'session.exit']);
    });

    test('browser frames are dropped while the client is behind and resume after drain', async () => {
        const { socket, gate } = setup();
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.send(browserFrame(1));
        gate.send(browserFrame(2));
        expect(socket.of('browser.frame')).toEqual([]);

        socket.buffered = 0;
        gate.onDrain();
        await flush();
        gate.send(browserFrame(3));
        expect(socket.of('browser.frame').map((payload) => payload.sequence)).toEqual([3]);
    });

    test('device pictures are dropped while the client is behind, and nothing asks for a key frame', async () => {
        const { socket, gate, keyFrameRequests } = setup();
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.send(deviceFrame(1));
        socket.buffered = 0;
        gate.onDrain();
        await flush();
        gate.send(deviceFrame(2));

        expect(socket.of('device.frame').map((payload) => payload.sequence)).toEqual([2]);
        expect(keyFrameRequests).toEqual([]);
    });

    test('a picture stream that lost its last frame is asked for it once the socket has room, and one that sent a newer frame is not', () => {
        const { socket, gate, pictureRequests } = setup();
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.send(deviceFrame(1));
        gate.send(browserFrame(1));
        gate.onDrain();
        expect(pictureRequests).toEqual([]);

        socket.buffered = 0;
        gate.onDrain();
        expect(pictureRequests).toEqual(['android/phone-1', 'browser-1']);

        gate.send(deviceFrame(2));
        gate.onDrain();
        expect(pictureRequests).toEqual(['android/phone-1', 'browser-1']);
    });

    test('a picture sent again into a socket that filled up again waits for the next drain', () => {
        const socket = new FakeSocket();
        let asked = 0;
        const gate = new OutputGate({
            socket,
            screenOf: () => false,
            resendPicture: () => {
                asked += 1;
                socket.buffered = asked === 1 ? HIGH_WATER_MARK + 1 : 0;
                gate.send(deviceFrame(1));
            }
        });
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.send(deviceFrame(1));

        socket.buffered = 0;
        gate.onDrain();
        expect(socket.of('device.frame')).toEqual([]);

        socket.buffered = 0;
        gate.onDrain();
        expect(asked).toBe(2);
        expect(socket.of('device.frame').map((payload) => payload.sequence)).toEqual([1]);
    });

    test('a video that lost a frame skips to the next key frame, asked for once the socket has room', async () => {
        const { socket, gate, keyFrameRequests } = setup();
        gate.send(deviceFrame(1, true));
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.send(deviceFrame(2, false));
        gate.send(deviceFrame(3, true));
        expect(keyFrameRequests).toEqual([]);

        socket.buffered = 0;
        gate.onDrain();
        await flush();
        expect(keyFrameRequests).toEqual(['android/phone-1']);

        gate.send(deviceFrame(4, false));
        gate.send(deviceFrame(5, true));
        gate.send(deviceFrame(6, false));

        expect(socket.of('device.frame').map((payload) => payload.sequence)).toEqual([1, 5, 6]);
    });

    test('a drain sends one resync per marked session and then streams again', async () => {
        const { socket, gate } = setup();
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.send(output('a', 'first'));
        gate.send(output('a', 'dropped'));
        gate.send(output('b', 'dropped'));
        gate.send(output('b', 'dropped again'));

        socket.buffered = 0;
        gate.onDrain();
        await flush();

        expect(socket.of('session.resync')).toEqual([
            { sessionId: 'a', screen: 'screen-a' },
            { sessionId: 'b', screen: 'screen-b' }
        ]);
        expect(gate.staleSessions()).toEqual([]);

        gate.send(output('a', 'after'));
        expect(socket.events).toEqual(['session.output', 'session.resync', 'session.resync', 'session.output']);
    });

    test('output for a marked session waits for its screen, output for another session does not', async () => {
        const { socket, gate } = setup();
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.send(output('a', 'first'));
        gate.send(output('a', 'dropped'));

        socket.buffered = 0;
        gate.onDrain();
        // Still inside the resync: `a` has no screen yet, `b` never lost a byte.
        gate.send(output('a', 'too early'));
        gate.send(output('b', 'unaffected'));
        await flush();

        expect(socket.events).toEqual(['session.output', 'session.output', 'session.resync']);
        expect(socket.of('session.output').map((payload) => payload.data)).toEqual(['first', 'unaffected']);
    });

    test('a drain while the queue is still over the low-water mark changes nothing', async () => {
        const { socket, gate } = setup();
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.send(output('a', 'first'));
        gate.send(output('a', 'dropped'));

        socket.buffered = LOW_WATER_MARK + 1;
        gate.onDrain();
        await flush();

        expect(socket.of('session.resync')).toEqual([]);
        expect(gate.staleSessions()).toEqual(['a']);
    });

    test('a session that is gone loses its mark without a resync', async () => {
        const { socket, gate } = setup({ a: null, b: 'screen-b' });
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.send(output('a', 'first'));
        gate.send(output('a', 'dropped'));
        gate.send(output('b', 'dropped'));

        socket.buffered = 0;
        gate.onDrain();
        await flush();

        expect(socket.of('session.resync')).toEqual([{ sessionId: 'b', screen: 'screen-b' }]);
        expect(gate.staleSessions()).toEqual([]);
    });

    test('a session marked while a resync waits for a screen gets its own once that resync ends', async () => {
        const socket = new FakeSocket();
        const waiting: Array<() => void> = [];
        const gate = new OutputGate({
            socket,
            screenOf: (sessionId, deliver) => {
                waiting.push(() => deliver(`screen-${sessionId}`));
                return true;
            }
        });
        socket.status = -1;
        gate.send(output('a', 'queued'));
        gate.send(output('a', 'lost'));
        socket.status = 1;
        gate.onDrain();
        expect(waiting).toHaveLength(1);

        // `c` loses a frame while the screen of `a` is still being taken, and the socket drains again.
        socket.status = -1;
        gate.send(output('c', 'queued'));
        gate.send(output('c', 'lost'));
        socket.status = 1;
        gate.onDrain();
        waiting.shift()!();
        await flush();
        waiting.shift()?.();
        await flush();

        expect(socket.of('session.resync').map((payload) => payload.sessionId)).toEqual(['a', 'c']);
        expect(gate.staleSessions()).toEqual([]);
        gate.send(output('c', 'after'));
        expect(socket.of('session.output').at(-1)).toEqual({ sessionId: 'c', data: 'after' });
    });

    test('a resync that fills the queue again leaves the rest for the next drain', async () => {
        const { socket, gate } = setup();
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.send(output('a', 'first'));
        gate.send(output('a', 'dropped'));
        gate.send(output('b', 'dropped'));

        socket.buffered = 0;
        gate.onDrain();
        socket.buffered = HIGH_WATER_MARK + 1;
        await flush();

        expect(socket.of('session.resync')).toEqual([{ sessionId: 'a', screen: 'screen-a' }]);
        expect(gate.staleSessions()).toEqual(['b']);

        socket.buffered = 0;
        gate.onDrain();
        await flush();

        expect(socket.of('session.resync')).toEqual([
            { sessionId: 'a', screen: 'screen-a' },
            { sessionId: 'b', screen: 'screen-b' }
        ]);
    });

    test('binary live frames are dropped and skip to a key frame exactly as their JSON twins', async () => {
        const { socket, gate, keyFrameRequests } = setup();
        const video = (sequence: number, keyFrame: boolean): LiveFrame => ({
            event: 'device.frame',
            payload: { deviceId: 'phone-1', backendId: 'android', platform: 'android', sequence, width: 800, height: 600, format: 'h264', keyFrame },
            bytes: new Uint8Array([sequence])
        });
        const picture = (sequence: number): LiveFrame => ({
            event: 'browser.frame',
            payload: { browserId: 'browser-1', sequence, width: 800, height: 600 },
            bytes: new Uint8Array([sequence])
        });
        gate.sendLive(video(1, true));
        gate.sendLive(picture(1));
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.sendLive(video(2, false));
        gate.sendLive(picture(2));
        gate.send(output('a', 'lost'));

        socket.buffered = 0;
        gate.onDrain();
        await flush();
        expect(keyFrameRequests).toEqual(['android/phone-1']);
        gate.sendLive(video(3, false));
        gate.sendLive(video(4, true));
        gate.sendLive(picture(3));

        expect(socket.live.map((frame) => `${frame.event}:${frame.payload.sequence}`)).toEqual([
            'device.frame:1',
            'browser.frame:1',
            'device.frame:4',
            'browser.frame:3'
        ]);
        expect(socket.live[0]!.bytes).toEqual(new Uint8Array([1]));
        expect(socket.of('session.resync')).toEqual([{ sessionId: 'a', screen: 'screen-a' }]);
    });
});

describe('OutputGate with a share', () => {
    // The fake counts frames rather than bytes: the channel holds two before output waits.
    const share = { budget: 2, backlogChars: 50, sliceChars: 10 };

    // Every frame sent stays buffered until the test drains it, the way a slow channel holds it.
    function shared(screens: Record<string, string> = { busy: 'screen-busy', quiet: 'screen-quiet' }) {
        const socket = new FakeSocket();
        const send = socket.send.bind(socket);
        socket.send = (data) => {
            socket.buffered += 1;
            return send(data);
        };
        const gate = new OutputGate({
            socket,
            screenOf: (sessionId, deliver) => {
                queueMicrotask(() => {
                    gate.screenTaken(sessionId);
                    deliver(screens[sessionId]!);
                });
                return true;
            },
            share
        });
        const drain = (): void => {
            do {
                socket.buffered = 0;
                gate.onDrain();
            } while (gate.waitingSessions().length > 0);
        };
        const outputs = (): string[] => socket.of('session.output').map((payload) => `${payload.sessionId}:${payload.data}`);
        return { socket, gate, drain, outputs };
    }

    test('output goes at once while the channel holds less than the budget', () => {
        const { gate, outputs } = shared();
        gate.send(output('quiet', 'echo'));
        expect(outputs()).toEqual(['quiet:echo']);
        expect(gate.waitingSessions()).toEqual([]);
    });

    test('a quiet session waits behind one slice of a busy one, not behind its backlog', () => {
        const { socket, gate, drain, outputs } = shared();
        socket.buffered = share.budget;
        gate.send(output('busy', 'b'.repeat(40)));
        gate.send(output('quiet', 'echo'));
        expect(outputs()).toEqual([]);
        expect(gate.waitingSessions()).toEqual(['busy', 'quiet']);

        socket.buffered = share.budget - 1;
        gate.onDrain();
        expect(outputs()).toEqual(['busy:bbbbbbbbbb']);
        socket.buffered = share.budget - 1;
        gate.onDrain();
        expect(outputs()).toEqual(['busy:bbbbbbbbbb', 'quiet:echo']);

        drain();
        expect(outputs().slice(2)).toEqual(['busy:bbbbbbbbbb', 'busy:bbbbbbbbbb', 'busy:bbbbbbbbbb']);
        expect(gate.waitingSessions()).toEqual([]);
    });

    test('waiting output joins the last slice while it has room and never splits a surrogate pair', () => {
        const { socket, gate, drain, outputs } = shared();
        socket.buffered = share.budget;
        gate.send(output('busy', 'abc'));
        gate.send(output('busy', 'defgh'));
        gate.send(output('busy', 'ijk\u{1F600}lmn'));
        drain();
        expect(outputs()).toEqual(['busy:abcdefghij', 'busy:k\u{1F600}lmn']);
    });

    test('a surrogate pair starts its own slice when the last one has one unit left', () => {
        const { socket, gate, drain, outputs } = shared();
        socket.buffered = share.budget;
        gate.send(output('busy', 'abcdefghi'));
        gate.send(output('busy', '\u{1F600}j'));
        drain();

        expect(outputs()).toEqual(['busy:abcdefghi', 'busy:\u{1F600}j']);
    });

    test('an empty chunk leaves no queue entry for the next turn', () => {
        const { gate, outputs } = shared();
        gate.send(output('quiet', ''));

        expect(gate.waitingSessions()).toEqual([]);
        expect(outputs()).toEqual([]);
    });

    test('a session past its backlog loses its output, repaints from a screen and streams on, while another keeps its own', async () => {
        const { socket, gate, drain, outputs } = shared();
        socket.buffered = share.budget;
        gate.send(output('quiet', 'echo'));
        gate.send(output('busy', 'b'.repeat(30)));
        gate.send(output('busy', 'b'.repeat(30)));
        expect(gate.staleSessions()).toEqual(['busy']);
        gate.send(output('busy', 'dropped while stale'));
        expect(gate.waitingSessions()).toEqual(['quiet']);

        drain();
        await flush();
        expect(outputs()).toEqual(['quiet:echo']);
        expect(socket.of('session.resync')).toEqual([{ sessionId: 'busy', screen: 'screen-busy' }]);
        expect(gate.staleSessions()).toEqual([]);

        drain();
        gate.send(output('busy', 'after'));
        expect(outputs()).toEqual(['quiet:echo', 'busy:after']);
    });

    test('replies and events about no waiting session go at once, ahead of waiting output', () => {
        const { socket, gate } = shared();
        socket.buffered = share.budget;
        gate.send(output('busy', 'waiting'));
        gate.send({ id: 'r1', ok: true, result: {} });
        gate.send({ type: 'event', event: 'chat.status', payload: { chatId: 'chat-1' } });
        gate.send({ type: 'event', event: 'session.exit', payload: { sessionId: 'quiet', exitCode: 0 } });
        gate.send({ id: 'r2', ok: true, result: {} });
        expect(socket.frames.map((frame) => ('event' in frame ? frame.event : frame.id))).toEqual(['r1', 'chat.status', 'session.exit', 'r2']);
    });

    test('an event about a session follows the output it has waiting', () => {
        const { socket, gate, drain } = shared();
        socket.buffered = share.budget;
        gate.send(output('busy', 'last words'));
        gate.send({ type: 'event', event: 'session.exit', payload: { sessionId: 'busy', exitCode: 0 } });
        expect(socket.events).toEqual([]);
        drain();
        expect(socket.events).toEqual(['session.output', 'session.exit']);
    });

    test('a screen taken for a session drops the output it has waiting and keeps its events', () => {
        const { socket, gate, drain } = shared();
        socket.buffered = share.budget;
        gate.send(output('busy', 'in the screen'));
        gate.send({ type: 'event', event: 'session.exit', payload: { sessionId: 'busy', exitCode: 0 } });
        gate.send(output('quiet', 'echo'));
        gate.screenTaken('busy');
        drain();
        expect(socket.frames.map((frame) => ('event' in frame ? `${frame.event}:${(frame.payload as { sessionId: string }).sessionId}` : 'reply'))).toEqual([
            'session.exit:busy',
            'session.output:quiet'
        ]);
    });

    test('above the high-water mark output is dropped and repaired as without a share', async () => {
        const { socket, gate, drain, outputs } = shared();
        socket.buffered = HIGH_WATER_MARK + 1;
        gate.send({ id: 'r1', ok: true, result: { big: true } });
        gate.send(output('quiet', 'lost'));
        expect(gate.staleSessions()).toEqual(['quiet']);
        drain();
        await flush();
        expect(outputs()).toEqual([]);
        expect(socket.of('session.resync')).toEqual([{ sessionId: 'quiet', screen: 'screen-quiet' }]);
    });
});

class FakeChannel {
    readonly id = 'client-1';
    closed = false;
    buffered = 0;
    readonly drains = new Set<() => void>();

    bufferedAmount(): number {
        return this.buffered;
    }

    onDrain(listener: () => void): () => void {
        this.drains.add(listener);

        return () => void this.drains.delete(listener);
    }

    drain(): void {
        for (const listener of [...this.drains]) {
            listener();
        }
    }
}

// Fake timers leave setImmediate alone, so every turn that began has settled by then.
function settled(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

function replyTurns() {
    const channel = new FakeChannel();
    const turns = new ReplyTurns(realTimers);
    const begun: string[] = [];
    const take = (name: string): void => void turns.take(channel).then(() => begun.push(name));

    return { channel, turns, begun, take };
}

describe('ReplyTurns', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('a turn waits while the queue is past the high-water mark and begins on the drain', async () => {
        const { channel, begun, take } = replyTurns();
        channel.buffered = HIGH_WATER_MARK;
        take('read');
        await settled();
        expect(begun).toEqual([]);

        channel.buffered = 0;
        channel.drain();
        await settled();
        expect(begun).toEqual(['read']);
    });

    test('turns asked at once on an empty queue begin one after the other', async () => {
        const { channel, turns, begun, take } = replyTurns();
        take('first');
        take('second');
        await settled();
        expect(begun).toEqual(['first']);

        turns.done(channel.id);
        await settled();
        expect(begun).toEqual(['first', 'second']);
    });

    test('one drain begins one turn, and the next waits until the reply before it is sent and the queue is low', async () => {
        const { channel, turns, begun, take } = replyTurns();
        channel.buffered = HIGH_WATER_MARK;
        take('first');
        take('second');
        channel.buffered = 0;
        channel.drain();
        channel.drain();
        await settled();
        expect(begun).toEqual(['first']);

        channel.buffered = HIGH_WATER_MARK;
        turns.done(channel.id);
        await settled();
        expect(begun).toEqual(['first']);

        channel.buffered = 0;
        channel.drain();
        await settled();
        expect(begun).toEqual(['first', 'second']);
    });

    test('a turn that waited the answer timeout begins anyway', async () => {
        const { channel, begun, take } = replyTurns();
        channel.buffered = HIGH_WATER_MARK;
        take('read');
        jest.advanceTimersByTime(ANSWER_TIMEOUT_MS - 1);
        await settled();
        expect(begun).toEqual([]);

        jest.advanceTimersByTime(1);
        await settled();
        expect(begun).toEqual(['read']);
    });

    test('a channel that closes lets its waiting turns go and keeps nothing of them', async () => {
        const { channel, turns, begun, take } = replyTurns();
        channel.buffered = HIGH_WATER_MARK;
        take('first');
        take('second');
        turns.drop(channel.id);
        await settled();
        expect(begun).toEqual(['first', 'second']);
        expect(channel.drains.size).toBe(0);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('a turn for a channel that already closed begins at once', async () => {
        const { channel, begun, take } = replyTurns();
        channel.buffered = HIGH_WATER_MARK;
        channel.closed = true;
        take('late');
        await settled();
        expect(begun).toEqual(['late']);
        expect(channel.drains.size).toBe(0);
        expect(jest.getTimerCount()).toBe(0);
    });
});
