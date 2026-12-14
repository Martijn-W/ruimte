import { dirname, join, relative, resolve } from 'node:path';
import { settled, supportsRecursive, SYSTEM_WATCH, type DirectoryWatcher, type Settled, type WatchSeams } from '@adecore/agents';
import { isWithin } from '@adecore/utils/path';

// Long enough to take an install or a checkout as one burst, short enough that a list read after it is fresh.
const FORGET_SETTLE_MS = 250;

// Past this many paths a burst names no files: a hint costs every client more than rereading, and without one a client takes everything as touched.
export const MAX_CHANGED_PATHS = 1000;

type Listener = (event: string, filename: string | null) => void;

interface Subscriber {
    path: string;
    listener: Listener;
    errors: Set<(error: Error) => void>;
}

interface PlatformWatch {
    path: string;
    recursive: boolean;
    handle: DirectoryWatcher | null;
    subscribers: Set<Subscriber>;
}

interface SharedWatchOptions {
    platform?: NodeJS.Platform;
    seams?: WatchSeams;
}

/*
 * The watch seam every watcher of the daemon goes through: the file tree, git status and the language
 * servers each ask for the folders they need, and this opens one platform watcher per folder for all of
 * them. Where the platform watches a tree in one call, a folder under one already watched rides on that
 * one. A cache that keys on folders subscribes to its bursts (`onBurst`) and drops what it holds of the directories they touched.
 */
export class SharedWatch implements WatchSeams {
    private readonly watches: PlatformWatch[] = [];
    private readonly seams: WatchSeams;
    private readonly treeWatch: boolean;
    private readonly burstListeners = new Set<(paths: readonly string[]) => void>();
    private readonly touched = new Set<string>();
    private readonly forgetting: Settled;

    constructor(options: SharedWatchOptions = {}) {
        this.seams = options.seams ?? SYSTEM_WATCH;
        this.treeWatch = supportsRecursive(options.platform ?? process.platform);
        this.forgetting = settled(this.seams, FORGET_SETTLE_MS, () => this.flush());
    }

    watch(path: string, options: { recursive: boolean }, listener: Listener): DirectoryWatcher {
        const target = resolve(path);
        const existing = this.find(target, options.recursive);
        const shared: PlatformWatch = existing ?? { path: target, recursive: options.recursive, handle: null, subscribers: new Set() };

        // A new request also restores any subscribers left on a failed platform watch.
        if (shared.handle === null) {
            this.start(shared);
        }

        if (!existing) {
            this.watches.push(shared);
        }

        const subscriber: Subscriber = { path: target, listener, errors: new Set() };
        shared.subscribers.add(subscriber);

        const handle: DirectoryWatcher = {
            on: (_event, fail) => {
                subscriber.errors.add(fail);

                return handle;
            },
            close: () => {
                if (!shared.subscribers.delete(subscriber)) {
                    return;
                }

                subscriber.errors.clear();

                if (shared.subscribers.size === 0) {
                    const platform = shared.handle;
                    shared.handle = null;
                    this.watches.splice(this.watches.indexOf(shared), 1);
                    platform?.close();
                }
            }
        };

        return handle;
    }

    onBurst(listener: (paths: readonly string[]) => void): () => void {
        this.burstListeners.add(listener);
        return () => {
            this.burstListeners.delete(listener);
        };
    }

    schedule(callback: () => unknown, ms: number): () => void {
        return this.seams.schedule(callback, ms);
    }

    private find(path: string, recursive: boolean): PlatformWatch | undefined {
        const exact = this.watches.find((watch) => watch.path === path && watch.recursive === recursive);
        if (exact !== undefined || !recursive || !this.treeWatch) {
            return exact;
        }
        return this.watches.find((watch) => watch.recursive && isWithin(watch.path, path));
    }

    private start(shared: PlatformWatch): void {
        const handle = this.seams.watch(shared.path, { recursive: shared.recursive }, (event, filename) => {
            if (shared.handle === handle) {
                this.heard(shared, event, filename);
            }
        });

        shared.handle = handle;

        handle.on('error', (error) => {
            if (shared.handle !== handle) {
                return;
            }

            shared.handle = null;
            handle.close();

            // A subscriber may close its own watch or ask for another one in its error handler.
            for (const subscriber of [...shared.subscribers]) {
                for (const fail of [...subscriber.errors]) {
                    fail(error);
                }
            }
        });

        if (shared.handle === null) {
            throw new Error('The directory watch failed while opening');
        }
    }

    private heard(shared: PlatformWatch, event: string, filename: string | null): void {
        const changed = filename === null ? null : join(shared.path, filename);
        this.touched.add(changed === null ? shared.path : dirname(changed));
        this.forgetting.nudge();
        for (const subscriber of [...shared.subscribers]) {
            if (subscriber.path === shared.path || changed === null) {
                subscriber.listener(event, filename);
            } else if (changed !== subscriber.path && isWithin(subscriber.path, changed)) {
                subscriber.listener(event, relative(subscriber.path, changed));
            }
        }
    }

    private flush(): void {
        const paths = [...this.touched].sort();
        this.touched.clear();
        if (paths.length > 0) {
            for (const listener of [...this.burstListeners]) {
                listener(paths);
            }
        }
    }
}
