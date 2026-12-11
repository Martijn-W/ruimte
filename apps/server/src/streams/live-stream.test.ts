import { describe, expect, test } from 'bun:test';
import type { LiveStreamFrame } from '@ruimte/contracts';
import { LiveStreamHub, type LiveFrameSource } from './live-stream.ts';

function frame(sequence: number): LiveStreamFrame {
    return { sequence, width: 2, height: 2, data: new Uint8Array([sequence]) };
}

describe('LiveStreamHub', () => {
    test('a viewer whose cached picture failed is gone when the next frame arrives', async () => {
        const hub = new LiveStreamHub();
        let publish: (next: LiveStreamFrame) => void = () => undefined;

        hub.register('browser:one', {
            async start(next) {
                publish = next;
                next(frame(1));
            },
            async stop() {}
        });

        const heard: number[] = [];
        const off = await hub.subscribe('browser:one', (next) => heard.push(next.sequence));

        const failed = hub.subscribe('browser:one', () => {
            throw new Error('Viewer closed');
        });

        await expect(failed).rejects.toThrow('Viewer closed');

        publish(frame(2));

        expect(heard).toEqual([1, 2]);

        off();
    });

    test('asks a running video for a key frame when another viewer joins', async () => {
        let requests = 0;
        const hub = new LiveStreamHub();
        hub.register('device:pixel', {
            format: 'h264',
            async start() {},
            async stop() {},
            requestKeyFrame() {
                requests += 1;
            }
        });

        await hub.subscribe('device:pixel', () => undefined);
        expect(requests).toBe(0);
        await hub.subscribe('device:pixel', () => undefined);
        expect(requests).toBe(1);
    });

    test('starts on the first viewer and stops after the last one', async () => {
        let publish: ((next: LiveStreamFrame) => void) | null = null;
        let starts = 0;
        let stops = 0;
        const source: LiveFrameSource = {
            async start(next) {
                starts += 1;
                publish = next;
            },
            async stop() {
                stops += 1;
            }
        };
        const hub = new LiveStreamHub();
        hub.register('browser:one', source);
        const first: number[] = [];
        const second: number[] = [];
        const offFirst = await hub.subscribe('browser:one', (next) => first.push(next.sequence));
        const offSecond = await hub.subscribe('browser:one', (next) => second.push(next.sequence));

        publish!(frame(1));
        expect(starts).toBe(1);
        expect(first).toEqual([1]);
        expect(second).toEqual([1]);
        offFirst();
        expect(stops).toBe(0);
        offSecond();
        await Bun.sleep(0);
        expect(stops).toBe(1);
    });

    test('skips consecutive identical picture frames and replays the latest cached frame to a new viewer', async () => {
        let publish: ((next: LiveStreamFrame) => void) | null = null;
        const hub = new LiveStreamHub();
        hub.register('device:ios-sim', {
            format: 'jpeg',
            async start(next) {
                publish = next;
            },
            async stop() {}
        });

        const first: LiveStreamFrame[] = [];
        const offFirst = await hub.subscribe('device:ios-sim', (next) => first.push(next));

        publish!({ sequence: 1, width: 100, height: 200, data: new Uint8Array([1, 2, 3]) });
        publish!({ sequence: 2, width: 100, height: 200, data: new Uint8Array([1, 2, 3]) });
        publish!({ sequence: 3, width: 100, height: 200, data: new Uint8Array([1, 2, 4]) });
        publish!({ sequence: 4, width: 200, height: 100, data: new Uint8Array([1, 2, 4]) });

        expect(first.map((item) => item.sequence)).toEqual([1, 3, 4]);

        const second: LiveStreamFrame[] = [];
        const offSecond = await hub.subscribe('device:ios-sim', (next) => second.push(next));

        expect(second.map((item) => item.sequence)).toEqual([4]);

        // Unchanged frames stay suppressed even after another viewer joins.
        publish!({ sequence: 5, width: 200, height: 100, data: new Uint8Array([1, 2, 4]) });
        expect(first.map((item) => item.sequence)).toEqual([1, 3, 4]);
        expect(second.map((item) => item.sequence)).toEqual([4]);

        offFirst();
        offSecond();
        await Bun.sleep(0);

        // Restarting after all viewers leave clears the cached frame so stale pixels are never replayed.
        const third: LiveStreamFrame[] = [];
        const offThird = await hub.subscribe('device:ios-sim', (next) => third.push(next));
        expect(third).toHaveLength(0);

        publish!({ sequence: 6, width: 200, height: 100, data: new Uint8Array([1, 2, 4]) });
        expect(third.map((item) => item.sequence)).toEqual([6]);
        offThird();
    });

    test('never suppresses video frames or replays cached video frames to a new viewer', async () => {
        let publish: ((next: LiveStreamFrame) => void) | null = null;
        let keyFrameRequests = 0;
        const hub = new LiveStreamHub();
        hub.register('device:android', {
            format: 'h264',
            async start(next) {
                publish = next;
            },
            async stop() {},
            requestKeyFrame() {
                keyFrameRequests += 1;
            }
        });

        const first: number[] = [];
        const offFirst = await hub.subscribe('device:android', (next) => first.push(next.sequence));
        const identicalBytes = new Uint8Array([0, 0, 0, 1, 0x65, 0xaa]);

        publish!({ sequence: 1, width: 390, height: 844, format: 'h264', keyFrame: true, data: identicalBytes });
        publish!({ sequence: 2, width: 390, height: 844, format: 'h264', keyFrame: true, data: new Uint8Array(identicalBytes) });
        publish!({ sequence: 3, width: 390, height: 844, format: 'h264', keyFrame: false, data: new Uint8Array([0, 0, 1, 0x41]) });
        publish!({ sequence: 4, width: 390, height: 844, format: 'h264', keyFrame: false, data: new Uint8Array([0, 0, 1, 0x41]) });

        expect(first).toEqual([1, 2, 3, 4]);

        const second: number[] = [];
        const offSecond = await hub.subscribe('device:android', (next) => second.push(next.sequence));

        expect(second).toEqual([]);
        expect(keyFrameRequests).toBe(1);

        offFirst();
        offSecond();
    });
});
