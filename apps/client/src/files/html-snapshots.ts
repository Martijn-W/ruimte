import { create } from 'zustand';
import { MAX_CAPTURES, shrinkToWebp } from '@/browser/page-snapshots';
import { guestDrawn } from '@/clients/browser/preview-guests';
import { captureGuest } from '@/clients/browser/registry';
import { orNull } from '@/transport-api/transport';

/*
 * The last picture of each HTML preview, which its file node shows past the render distance. Only in
 * memory, under the machine and the path, and only of a preview that was drawn: Chromium never
 * captures a hidden guest, so a file that never stood live in sight has no picture.
 */
interface HtmlSnapshotStore {
    byKey: Record<string, string>;
}

export const useHtmlSnapshots = create<HtmlSnapshotStore>(() => ({ byKey: {} }));

/* Pictures kept at once over every machine; the one least recently taken or shown goes first. */
export const MAX_HTML_SNAPSHOTS = 100;

interface SnapshotDeps {
    shrink(png: Uint8Array, width: number): Promise<Blob | null>;
    createUrl(blob: Blob): string;
    revokeUrl(url: string): void;
    /* Resolves once a page that just loaded is on screen and can be photographed. */
    drawn(): Promise<void>;
}

interface Job {
    key: string;
    width: number;
    capture(): Promise<Uint8Array | null>;
}

export class HtmlSnapshots {
    private readonly deps: SnapshotDeps;
    private readonly limit: number;
    /* Oldest first, so the front is what goes once the limit is reached. */
    private readonly recent = new Map<string, string>();
    private readonly busy = new Set<string>();
    private queue: Job[] = [];
    private running = 0;

    constructor(deps: SnapshotDeps, limit = MAX_HTML_SNAPSHOTS) {
        this.deps = deps;
        this.limit = limit;
    }

    /* A picture at most `width` pixels wide; a newer ask for the same key replaces one that has not started. */
    take(key: string, width: number, capture: () => Promise<Uint8Array | null>): void {
        this.queue = [...this.queue.filter((queued) => queued.key !== key), { key, width, capture }];
        this.next();
    }

    /* A plate that shows the picture keeps it from going first. */
    touch(key: string): void {
        const url = this.recent.get(key);

        if (url !== undefined) {
            this.recent.delete(key);
            this.recent.set(key, url);
        }
    }

    private next(): void {
        while (this.running < MAX_CAPTURES) {
            const index = this.queue.findIndex((job) => !this.busy.has(job.key));

            if (index === -1) {
                return;
            }

            const [job] = this.queue.splice(index, 1) as [Job];

            this.running += 1;
            this.busy.add(job.key);
            void this.run(job).finally(() => {
                this.running -= 1;
                this.busy.delete(job.key);
                this.next();
            });
        }
    }

    private async run(job: Job): Promise<void> {
        await this.deps.drawn();

        const png = await job.capture();
        const blob = png === null ? null : await orNull('deps.shrink', this.deps.shrink(png, job.width));

        if (blob !== null) {
            this.remember(job.key, this.deps.createUrl(blob));
        }
    }

    private remember(key: string, url: string): void {
        const previous = this.recent.get(key);

        if (previous !== undefined) {
            this.deps.revokeUrl(previous);
            this.recent.delete(key);
        }

        this.recent.set(key, url);

        for (const [oldKey, oldUrl] of this.recent) {
            if (this.recent.size <= this.limit) {
                break;
            }

            this.deps.revokeUrl(oldUrl);
            this.recent.delete(oldKey);
        }

        useHtmlSnapshots.setState({ byKey: Object.fromEntries(this.recent) });
    }
}

export const htmlSnapshots = new HtmlSnapshots({
    shrink: shrinkToWebp,
    createUrl: (blob) => URL.createObjectURL(blob),
    revokeUrl: (url) => URL.revokeObjectURL(url),
    drawn: guestDrawn
});

/*
 * Photographs a preview that just loaded, as wide as its node's plate is at the render distance, the
 * size a browser page's picture has. A preview with no width is not drawn (its source is up), so it is skipped.
 */
export function photographPreview(element: HTMLElement, key: string, zoom: number): void {
    const width = Math.round(element.offsetWidth * zoom * window.devicePixelRatio);

    if (width < 1) {
        return;
    }

    htmlSnapshots.take(key, width, () => (element.isConnected ? captureGuest(element) : Promise.resolve(null)));
}
