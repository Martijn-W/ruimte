import type { LiveStreamFrame } from '@ruimte/contracts';
import type { LiveEvent, LiveSinks } from '../client-sinks.ts';
import type { LiveStreamHub } from './live-stream.ts';

/* Cancellable before `subscribe` returns its release; a frame arriving in between reads the flag. */
interface FrameSubscription {
    streamId: string;
    send(frame: LiveStreamFrame): void;
    cancelled: boolean;
    release: (() => void) | null;
}

export function streamKeyOf(...parts: string[]): string {
    return JSON.stringify(parts);
}

/*
 * Who hears the frames of a live stream over the socket, per stream and per client. A page or a
 * device draws itself from a direct channel wherever it can; this is the way that is always there.
 */
export class FrameFanout {
    private readonly streams: LiveStreamHub;
    private readonly sinks: LiveSinks;
    private readonly byStream = new Map<string, Map<string, FrameSubscription>>();

    constructor(streams: LiveStreamHub, sinks: LiveSinks) {
        this.streams = streams;
        this.sinks = sinks;
    }

    /*
     * Sends this client the frames of one stream, replacing whatever it heard before. A subscribe
     * that fails leaves nothing behind and throws on: the caller says what that failure is called.
     */
    async start(streamKey: string, streamId: string, clientId: string, toEvent: (frame: LiveStreamFrame) => LiveEvent): Promise<void> {
        this.stop(streamKey, clientId);
        const subscription: FrameSubscription = {
            streamId,
            send: (frame) => {
                if (!subscription.cancelled) {
                    this.sinks.to(clientId, toEvent(frame));
                }
            },
            cancelled: false,
            release: null
        };
        const byClient = this.byStream.get(streamKey) ?? new Map<string, FrameSubscription>();
        byClient.set(clientId, subscription);
        this.byStream.set(streamKey, byClient);
        try {
            const release = await this.streams.subscribe(streamId, subscription.send);
            if (subscription.cancelled) {
                release();
            } else {
                subscription.release = release;
            }
        } catch (error) {
            // A replacement may already own the same key while this subscribe settles.
            if (!subscription.cancelled) {
                this.forget(streamKey, clientId);
            }

            throw error;
        }
    }

    /*
     * Sends this client the picture the stream stands on once more. A stream that sends only what
     * changed has no next frame for a client that lost this one or was not yet reading.
     */
    resend(streamKey: string, clientId: string): void {
        const subscription = this.byStream.get(streamKey)?.get(clientId);
        const frame = subscription ? this.streams.latest(subscription.streamId) : null;

        if (subscription && frame !== null) {
            subscription.send(frame);
        }
    }

    stop(streamKey: string, clientId: string): void {
        const subscription = this.byStream.get(streamKey)?.get(clientId);
        if (!subscription) {
            return;
        }
        subscription.cancelled = true;
        subscription.release?.();
        this.forget(streamKey, clientId);
    }

    stopAll(streamKey: string): void {
        for (const clientId of [...(this.byStream.get(streamKey)?.keys() ?? [])]) {
            this.stop(streamKey, clientId);
        }
    }

    private forget(streamKey: string, clientId: string): void {
        const byClient = this.byStream.get(streamKey);
        if (!byClient) {
            return;
        }
        byClient.delete(clientId);
        if (byClient.size === 0) {
            this.byStream.delete(streamKey);
        }
    }
}
