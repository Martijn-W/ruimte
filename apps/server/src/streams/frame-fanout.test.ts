import { describe, expect, test } from 'bun:test';
import type { LiveStreamFrame } from '@ruimte/contracts';
import { LiveSinks, type LiveEvent } from '../client-sinks.ts';
import { FrameFanout } from './frame-fanout.ts';
import { LiveStreamHub } from './live-stream.ts';

function setup(first: LiveStreamFrame) {
    const hub = new LiveStreamHub();
    const sinks = new LiveSinks();
    const fanout = new FrameFanout(hub, sinks);
    const heard: Record<string, number[]> = { 'client-1': [], 'client-2': [] };
    const toEvent = (frame: LiveStreamFrame): LiveEvent => ({
        event: 'browser.frame',
        payload: { browserId: 'page', sequence: frame.sequence, width: frame.width, height: frame.height, data: '' }
    });

    hub.register('stream', {
        async start(publish) {
            publish(first);
        },
        async stop() {}
    });

    for (const clientId of Object.keys(heard)) {
        sinks.subscribe(clientId, (event) => heard[clientId]!.push((event.payload as { sequence: number }).sequence));
    }

    return { fanout, heard, toEvent };
}

describe('FrameFanout', () => {
    test('a failed start cannot remove the replacement that already took its place', async () => {
        const { fanout, heard, toEvent } = setup({ sequence: 4, width: 2, height: 2, data: new Uint8Array([4]) });
        const first = fanout.start('page', 'gone', 'client-1', toEvent);
        const replacement = fanout.start('page', 'stream', 'client-1', toEvent);

        await expect(first).rejects.toThrow('Live stream does not exist');

        await replacement;

        fanout.resend('page', 'client-1');
        fanout.stop('page', 'client-1');
        fanout.resend('page', 'client-1');

        expect(heard['client-1']).toEqual([4, 4]);
    });

    test('sends one client the picture its stream stands on again, and no other client', async () => {
        const { fanout, heard, toEvent } = setup({ sequence: 4, width: 2, height: 2, data: new Uint8Array([4]) });
        await fanout.start('page', 'stream', 'client-1', toEvent);
        await fanout.start('page', 'stream', 'client-2', toEvent);

        fanout.resend('page', 'client-1');

        expect(heard['client-1']).toEqual([4, 4]);
        expect(heard['client-2']).toEqual([4]);
    });

    test('has nothing to send again for a video, or to a client that stopped listening', async () => {
        const { fanout, heard, toEvent } = setup({ sequence: 1, width: 2, height: 2, format: 'h264', keyFrame: true, data: new Uint8Array([1]) });
        await fanout.start('page', 'stream', 'client-1', toEvent);
        fanout.resend('page', 'client-1');
        fanout.stop('page', 'client-1');
        fanout.resend('page', 'client-1');

        expect(heard['client-1']).toEqual([1]);
    });
});
