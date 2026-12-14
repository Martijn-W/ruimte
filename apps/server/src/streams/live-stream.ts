import { Buffer } from 'node:buffer';
import type { LiveStreamFormat, LiveStreamFrame } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';

export interface LiveFrameSource {
    readonly format?: LiveStreamFormat;
    start(publish: (frame: LiveStreamFrame) => void): Promise<void>;
    stop(): Promise<void>;
    /* For a video source, whose frames after a gap only decode again from a key frame. */
    requestKeyFrame?(): void;
}

interface Entry {
    source: LiveFrameSource;
    viewers: Set<(frame: LiveStreamFrame) => void>;
    lastFrame: LiveStreamFrame | null;
    transition: Promise<void>;
    started: boolean;
}

function frameFormatOf(source: LiveFrameSource, frame: LiveStreamFrame): LiveStreamFormat {
    return frame.format ?? source.format ?? 'jpeg';
}

function isVideoFrame(source: LiveFrameSource, frame: LiveStreamFrame): boolean {
    if (frame.keyFrame !== undefined) {
        return true;
    }

    const format = frameFormatOf(source, frame);

    return format === 'hevc' || format === 'h264';
}

function samePictureFrame(source: LiveFrameSource, previous: LiveStreamFrame, next: LiveStreamFrame): boolean {
    return (
        frameFormatOf(source, previous) === frameFormatOf(source, next) &&
        previous.width === next.width &&
        previous.height === next.height &&
        Buffer.compare(previous.data, next.data) === 0
    );
}

export class LiveStreamHub {
    private readonly entries = new Map<string, Entry>();

    register(id: string, source: LiveFrameSource): () => void {
        if (this.entries.has(id)) {
            throw new Error(`Live stream ${id} already exists`);
        }

        const entry: Entry = { source, viewers: new Set(), lastFrame: null, transition: Promise.resolve(), started: false };
        this.entries.set(id, entry);

        return () => {
            if (this.entries.get(id) !== entry) {
                return;
            }

            this.entries.delete(id);
            entry.viewers.clear();
            entry.lastFrame = null;
            void bestEffort('reconcile', this.reconcile(entry));
        };
    }

    has(id: string): boolean {
        return this.entries.has(id);
    }

    requestKeyFrame(id: string): void {
        this.entries.get(id)?.source.requestKeyFrame?.();
    }

    format(id: string): LiveStreamFormat | null {
        const entry = this.entries.get(id);
        return entry ? (entry.source.format ?? 'jpeg') : null;
    }

    /* The picture a viewer of this stream has on screen; null for a video, which has no frame that stands alone. */
    latest(id: string): LiveStreamFrame | null {
        return this.entries.get(id)?.lastFrame ?? null;
    }

    async subscribe(id: string, viewer: (frame: LiveStreamFrame) => void): Promise<() => void> {
        const entry = this.entries.get(id);

        if (!entry) {
            throw new Error('Live stream does not exist');
        }

        const running = entry.started;
        let received = false;

        const sink = (frame: LiveStreamFrame): void => {
            received = true;
            viewer(frame);
        };

        const release = (): void => {
            if (entry.viewers.delete(sink) && entry.viewers.size === 0 && entry.started) {
                void bestEffort('reconcile', this.reconcile(entry));
            }
        };

        entry.viewers.add(sink);

        try {
            await this.reconcile(entry);

            // A viewer joining a running video would otherwise wait for the encoder's next key frame.
            if (running) {
                entry.source.requestKeyFrame?.();
            }

            // A viewer joining a static picture stream would otherwise wait on an unchanged screen.
            if (!received && entry.lastFrame !== null) {
                viewer(entry.lastFrame);
            }

            return release;
        } catch (error) {
            release();

            throw error;
        }
    }

    private reconcile(entry: Entry): Promise<void> {
        const transition = entry.transition
            .catch(() => undefined)
            .then(async () => {
                if (entry.viewers.size > 0 && !entry.started) {
                    entry.lastFrame = null;

                    await entry.source.start((frame) => {
                        if (!isVideoFrame(entry.source, frame)) {
                            if (entry.lastFrame !== null && samePictureFrame(entry.source, entry.lastFrame, frame)) {
                                return;
                            }

                            entry.lastFrame = frame;
                        }

                        for (const sink of entry.viewers) {
                            sink(frame);
                        }
                    });

                    entry.started = true;
                } else if (entry.viewers.size === 0 && entry.started) {
                    entry.started = false;
                    entry.lastFrame = null;
                    await entry.source.stop();
                }
            });
        entry.transition = transition;

        return transition;
    }
}
