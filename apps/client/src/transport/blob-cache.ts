import { messageOf } from '@adecore/ui';

export interface BlobState {
    url: string | null;
    failure: string | null;
}

export interface BlobLease {
    current(): BlobState;
    subscribe(listener: () => void): () => void;
    /* Loads again when the last load failed; a load that worked or is under way is left alone. */
    retry(): void;
    release(): void;
}

interface BlobCacheOptions {
    /* What the blobs nobody draws may add up to before the least recently used go. */
    maxIdleBytes: number;
    createUrl?(blob: Blob): string;
    revokeUrl?(url: string): void;
}

interface Entry {
    readonly key: string;
    readonly load: (signal: AbortSignal) => Promise<Blob>;
    readonly cancelWhenUnused: boolean;
    users: number;
    blob: Blob | null;
    url: string | null;
    failure: string | null;
    loading: AbortController | null;
    lastUsed: number;
    readonly listeners: Set<() => void>;
}

const NOTHING: BlobState = { url: null, failure: null };

/*
 * Revoke a blob URL when its last lease ends, but retain idle bytes within `maxIdleBytes` to avoid
 * refetching scrolled content. Versioned keys keep changed files separate from stale entries.
 */
export class BlobCache {
    private readonly options: BlobCacheOptions;
    private readonly entries = new Map<string, Entry>();
    private clock = 0;

    constructor(options: BlobCacheOptions) {
        this.options = options;
    }

    acquire(key: string, load: Entry['load'], options: { cancelWhenUnused?: boolean } = {}): BlobLease {
        let entry = this.entries.get(key);
        if (!entry) {
            entry = {
                key,
                load,
                cancelWhenUnused: options.cancelWhenUnused === true,
                users: 0,
                blob: null,
                url: null,
                failure: null,
                loading: null,
                lastUsed: 0,
                listeners: new Set()
            };
            this.entries.set(key, entry);
            this.start(entry);
        }
        entry.users += 1;
        if (entry.blob && entry.url === null) {
            entry.url = this.createUrl(entry.blob);
        }
        return this.leaseOf(entry);
    }

    private idleBytes(): number {
        let total = 0;
        for (const entry of this.entries.values()) {
            if (entry.users === 0 && entry.blob) {
                total += entry.blob.size;
            }
        }
        return total;
    }

    private leaseOf(entry: Entry): BlobLease {
        const mine = new Set<() => void>();
        let released = false;
        return {
            current: () => (released ? NOTHING : { url: entry.url, failure: entry.failure }),
            subscribe: (listener) => {
                if (released) {
                    return () => undefined;
                }
                mine.add(listener);
                entry.listeners.add(listener);
                return () => {
                    mine.delete(listener);
                    entry.listeners.delete(listener);
                };
            },
            retry: () => {
                if (!released && entry.failure !== null && !entry.loading && this.entries.get(entry.key) === entry) {
                    this.start(entry);
                }
            },
            release: () => {
                if (released) {
                    return;
                }
                released = true;
                for (const listener of mine) {
                    entry.listeners.delete(listener);
                }
                this.release(entry);
            }
        };
    }

    private start(entry: Entry): void {
        const controller = new AbortController();
        entry.loading = controller;
        entry.failure = null;
        this.notify(entry);
        entry.load(controller.signal).then(
            (blob) => {
                if (entry.loading !== controller || this.entries.get(entry.key) !== entry) {
                    return;
                }
                entry.loading = null;
                entry.blob = blob;
                if (entry.users > 0) {
                    entry.url = this.createUrl(blob);
                } else {
                    // Everyone left while it loaded; it counts as idle from now, not from when they left.
                    entry.lastUsed = ++this.clock;
                }
                this.notify(entry);
                this.evict();
            },
            (e: unknown) => {
                if (entry.loading !== controller || this.entries.get(entry.key) !== entry) {
                    return;
                }
                entry.loading = null;
                entry.failure = messageOf(e);
                if (entry.users === 0) {
                    this.entries.delete(entry.key);
                }
                this.notify(entry);
            }
        );
    }

    private release(entry: Entry): void {
        entry.users -= 1;
        if (entry.users > 0) {
            return;
        }
        if (entry.url !== null) {
            (this.options.revokeUrl ?? URL.revokeObjectURL)(entry.url);
            entry.url = null;
        }
        entry.lastUsed = ++this.clock;
        // An abandoned file preview can tie up the link for minutes. Chat thumbnails may finish for the scroll back.
        if (entry.failure !== null || (entry.cancelWhenUnused && entry.loading !== null)) {
            this.entries.delete(entry.key);
            entry.loading?.abort();
            return;
        }
        this.evict();
    }

    private evict(): void {
        let idle = this.idleBytes();
        if (idle <= this.options.maxIdleBytes) {
            return;
        }
        const candidates = [...this.entries.values()].filter((entry) => entry.users === 0 && entry.blob).sort((a, b) => a.lastUsed - b.lastUsed);
        for (const entry of candidates) {
            if (idle <= this.options.maxIdleBytes) {
                return;
            }
            this.entries.delete(entry.key);
            idle -= entry.blob!.size;
        }
    }

    private createUrl(blob: Blob): string {
        return this.options.createUrl?.(blob) ?? URL.createObjectURL(blob);
    }

    private notify(entry: Entry): void {
        for (const listener of [...entry.listeners]) {
            listener();
        }
    }
}
