import { join, resolve, sep } from 'node:path';
import { PerClientWatches, settled, supportsRecursive, SYSTEM_WATCH, type DirectoryWatcher, type Settled, type WatchSeams } from '@adecore/agents';
import { isWithin } from '@adecore/utils/path';
import type { GitStatus } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { ClientSinks } from '../client-sinks.ts';
import { MAX_CHANGED_PATHS } from '../disk/shared-watch.ts';
import type { SessionEvent, SessionSink } from '../wire.ts';
import { movesStatus, statusRefs, type GitLayout } from './checkout-paths.ts';
import { ignoredPaths } from './ignore.ts';
import { saveIndexRefresh } from './index-refresh.ts';
import { nativePath } from './native-path.ts';
import { RepositoryRoots } from './repository-roots.ts';
import { git, rootAsAsked } from './run.ts';
import { noRepository, readStatusAt, trackedFiles } from './status.ts';

// A save, a formatter and a checkout all touch the repository in a burst; one status per burst is enough.
const SETTLE_MS = 300;
// A status run past this makes a live watch cost more than it is worth on this repository.
const SLOW_STATUS_MS = 1000;
// A run past this may be hashing files whose mtime moved; a saved refresh makes the next one fast if so.
const REFRESH_AFTER_MS = 250;
const REFRESH_EVERY_MS = 60 * 1000;
// And so does a repository this big, before the first run even proves it. The timed runs catch a
// repository that is slow at any size, so this only keeps out the ones no watch should try.
const MAX_TRACKED_FILES = 25_000;
// What made a run slow (an install, a busy machine) passes, so a slow root gets another chance after this.
const DEGRADED_MS = 5 * 60 * 1000;

function isMetadata(path: string, root: string): boolean {
    return !isWithin(root, path) || isWithin(join(root, '.git'), path);
}

/* One repository watched for every client that asked, in whichever folder of it each one asked. */
interface RootWatch {
    root: string;
    /* The working tree, and the common git directory when it lies outside it. */
    dirs: string[];
    /* Null when git would not say, which counts every change in its folders. */
    layout: GitLayout | null;
    /* The refs the last status named, null before the first one. */
    refs: ReadonlySet<string> | null;
    watchers: Map<string, DirectoryWatcher>;
    touched: Set<string>;
    settle: Settled;
    /* What was last published, so an unchanged status is not sent again. */
    fingerprint: string | null;
    /* Per client, the folders it watches this repository by, which is what its events name. */
    clients: Map<string, Set<string>>;
    /* Per such folder, the root as that folder spells it (`rootAsAsked`), which the paths in its events start with. */
    spelled: Map<string, string>;
}

function respell(path: string, root: string, spelled: string): string {
    return spelled === root || !isWithin(root, path) ? path : spelled + path.slice(root.length);
}

interface Subscription {
    clientId: string;
    cwd: string;
    ready?: Promise<void>;
    watch?: RootWatch;
}

/* The run under way for a root and the one that follows it, which every caller who came meanwhile shares. */
interface Flight {
    current: Promise<GitStatus> | null;
    queued: Promise<GitStatus> | null;
}

/*
 * Watches the working tree and git directory of a repository while some client needs its live status,
 * and runs one status per root for all of them. Large repositories or slow status runs degrade to
 * `live: false`, letting the client refresh only when needed.
 */
export class GitStatusWatcher {
    private readonly sinks = new ClientSinks();
    private readonly watches = new PerClientWatches<Subscription>((subscription) => this.leave(subscription));
    private readonly roots = new Map<string, RootWatch>();
    /* Concurrent subscribers share the lookup. Only a client still listening opens the watch. */
    private readonly preparing = new Map<string, Promise<GitLayout | null>>();
    private readonly checkouts = new RepositoryRoots();
    private readonly flights = new Map<string, Flight>();
    /* Repository roots whose last run was too slow to watch, with the moment it was. */
    private readonly degraded = new Map<string, number>();
    private readonly tooBig = new Set<string>();
    private readonly platform: NodeJS.Platform;
    private readonly seams: WatchSeams;
    private readonly now: () => number;
    private readonly read: (root: string) => Promise<GitStatus>;
    private readonly refresh: (root: string) => Promise<unknown>;
    /* When a root's index refresh was last saved, so a repository slow for another reason does not refresh on every run. */
    private readonly refreshed = new Map<string, number>();

    constructor(
        platform: NodeJS.Platform = process.platform,
        seams: WatchSeams = SYSTEM_WATCH,
        now: () => number = Date.now,
        read: (root: string) => Promise<GitStatus> = readStatusAt,
        refresh: (root: string) => Promise<unknown> = saveIndexRefresh
    ) {
        this.platform = platform;
        this.seams = seams;
        this.now = now;
        this.read = read;
        this.refresh = refresh;
    }

    subscribe(clientId: string, sink: SessionSink): () => void {
        return this.sinks.subscribe(clientId, sink);
    }

    /* The status of a checkout, with the flag that says whether it keeps itself up to date. */
    async status(cwd: string): Promise<GitStatus> {
        const root = await this.checkouts.of(cwd);
        if (root === null) {
            return { ...noRepository(), live: false };
        }

        // Retry a failed directory before the read so a change during it still reaches the next burst.
        this.recover(root);
        const status = await this.run(root);

        return { ...status, root: await rootAsAsked(cwd, root) };
    }

    async watch(clientId: string, cwd: string, access?: Promise<void>): Promise<void> {
        const key = resolve(cwd);
        const current = this.watches.get(clientId, key);

        if (current !== undefined) {
            await Promise.all([access, current.ready]);

            return;
        }

        // An unwatch can arrive while even the folder's access check is in flight.
        const subscription: Subscription = { clientId, cwd: key };
        this.watches.put(clientId, key, subscription);

        try {
            subscription.ready = this.join(subscription, access);
            await subscription.ready;
        } finally {
            delete subscription.ready;

            if (subscription.watch === undefined && this.watches.get(clientId, key) === subscription) {
                this.watches.remove(clientId, key);
            }
        }
    }

    private async join(subscription: Subscription, access: Promise<void> | undefined): Promise<void> {
        const { clientId, cwd } = subscription;
        const active = () => this.watches.get(clientId, cwd) === subscription;
        await access;

        if (!active()) {
            return;
        }

        const root = await this.checkouts.of(cwd);

        if (root === null || !active()) {
            return;
        }

        const spelled = await rootAsAsked(cwd, root);
        const layout = this.roots.has(root) ? null : await this.prepared(root);

        if (!active()) {
            return;
        }

        const watch = this.roots.get(root) ?? this.createWatch(root, layout);
        subscription.watch = watch;
        watch.spelled.set(cwd, spelled);
        const cwds = watch.clients.get(clientId) ?? new Set<string>();
        cwds.add(cwd);
        watch.clients.set(clientId, cwds);
    }

    unwatch(clientId: string, cwd: string): void {
        this.watches.remove(clientId, resolve(cwd));
    }

    detachAll(clientId: string): void {
        this.watches.detachAll(clientId);
    }

    private prepared(root: string): Promise<GitLayout | null> {
        const pending = this.preparing.get(root);
        if (pending !== undefined) {
            return pending;
        }
        const preparing = this.prepare(root).finally(() => this.preparing.delete(root));
        this.preparing.set(root, preparing);
        return preparing;
    }

    private async prepare(root: string): Promise<GitLayout | null> {
        if ((await trackedFiles(root, this.now())) > MAX_TRACKED_FILES) {
            this.tooBig.add(root);
        } else {
            this.tooBig.delete(root);
        }
        // A linked worktree keeps its refs in the repository it came from, where a commit on its base or
        // upstream makes its ahead and behind move. Which paths there are its own is `movesStatus`.
        const printed = (await git(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], root))?.trim().split('\n');
        const [gitDir, commonDir] = (printed ?? []).map((line) => nativePath(line.trim()));

        return gitDir && commonDir ? { gitDir, commonDir } : null;
    }

    private createWatch(root: string, layout: GitLayout | null): RootWatch {
        const watch: RootWatch = {
            root,
            dirs: layout !== null && !layout.commonDir.startsWith(root + sep) ? [root, layout.commonDir] : [root],
            layout,
            refs: null,
            watchers: new Map(),
            touched: new Set(),
            settle: settled(this.seams, SETTLE_MS, () => this.flush(watch)),
            fingerprint: null,
            clients: new Map(),
            spelled: new Map()
        };
        this.roots.set(root, watch);
        if (this.isLive(root)) {
            this.open(watch);
        }
        return watch;
    }

    private leave(subscription: Subscription): void {
        const { watch, clientId, cwd } = subscription;

        if (watch === undefined) {
            return;
        }

        const cwds = watch.clients.get(clientId);
        cwds?.delete(cwd);
        if (cwds?.size === 0) {
            watch.clients.delete(clientId);
        }
        if (![...watch.clients.values()].some((others) => others.has(cwd))) {
            watch.spelled.delete(cwd);
        }
        if (watch.clients.size === 0 && this.roots.get(watch.root) === watch) {
            GitStatusWatcher.stop(watch);
            this.roots.delete(watch.root);
        }
    }

    /*
     * A status of the root, shared: a caller who comes while one runs waits for the run after it,
     * which every caller who came meanwhile shares, so nobody gets a status read before they asked.
     */
    private run(root: string): Promise<GitStatus> {
        const flight = this.flights.get(root) ?? { current: null, queued: null };
        this.flights.set(root, flight);
        if (flight.queued !== null) {
            return flight.queued;
        }
        if (flight.current === null) {
            return this.start(root, flight);
        }
        const queued = flight.current
            .catch(() => undefined)
            .then(() => {
                flight.queued = null;
                return this.start(root, flight);
            });
        flight.queued = queued;
        return queued;
    }

    private start(root: string, flight: Flight): Promise<GitStatus> {
        const current = this.timed(root).finally(() => {
            flight.current = null;
            if (flight.queued === null && this.flights.get(root) === flight) {
                this.flights.delete(root);
            }
        });
        flight.current = current;
        return current;
    }

    /* Every run is timed: a slow one closes the watch of its root, a fast one opens it again. */
    private async timed(root: string): Promise<GitStatus> {
        const started = this.now();
        const read = await this.read(root);
        const took = this.now() - started;
        if (took > REFRESH_AFTER_MS && read.root !== null) {
            this.saveRefresh(root);
        }
        if (took > SLOW_STATUS_MS) {
            this.degrade(root);
        } else if (this.degraded.delete(root)) {
            this.recover(root);
        }
        const watch = this.roots.get(root);
        const live = read.root !== null && this.isLive(root) && (watch === undefined || watch.watchers.size === watch.dirs.length);
        const status = { ...read, live };

        if (watch === undefined) {
            return status;
        }

        watch.refs = status.root === null ? null : statusRefs(status);
        const fingerprint = JSON.stringify(status);

        if (fingerprint !== watch.fingerprint) {
            watch.fingerprint = fingerprint;
            this.publish(watch, (cwd, spell) => ({
                event: 'git.status',
                payload: { cwd, status: status.root === null ? status : { ...status, root: spell(status.root) } }
            }));
        }
        return status;
    }

    private saveRefresh(root: string): void {
        const last = this.refreshed.get(root);

        if (last !== undefined && this.now() - last < REFRESH_EVERY_MS) {
            return;
        }

        this.refreshed.set(root, this.now());
        void bestEffort('Saving the index refresh', this.refresh(root));
    }

    private publish(watch: RootWatch, frame: (cwd: string, spell: (path: string) => string) => SessionEvent): void {
        for (const [clientId, cwds] of watch.clients) {
            for (const cwd of cwds) {
                const spelled = watch.spelled.get(cwd) ?? watch.root;
                this.sinks.to(
                    clientId,
                    frame(cwd, (path) => respell(path, watch.root, spelled))
                );
            }
        }
    }

    private isLive(root: string): boolean {
        if (this.tooBig.has(root)) {
            return false;
        }
        const since = this.degraded.get(root);
        if (since === undefined) {
            return true;
        }
        if (this.now() - since < DEGRADED_MS) {
            return false;
        }
        this.degraded.delete(root);
        return true;
    }

    private degrade(root: string): void {
        this.degraded.set(root, this.now());
        const watch = this.roots.get(root);
        if (watch !== undefined) {
            GitStatusWatcher.stop(watch);
        }
    }

    private recover(root: string): void {
        const watch = this.roots.get(root);

        if (watch !== undefined && watch.watchers.size !== watch.dirs.length && this.isLive(root)) {
            this.open(watch);
        }
    }

    private open(watch: RootWatch): void {
        // A linked worktree may still report changes while the common directory is unavailable.
        for (const dir of watch.dirs) {
            if (!watch.watchers.has(dir)) {
                this.attach(watch, dir);
            }
        }
    }

    private attach(watch: RootWatch, dir: string): void {
        let watcher: DirectoryWatcher;
        try {
            watcher = this.seams.watch(dir, { recursive: supportsRecursive(this.platform) }, (_event, filename) => {
                if (watch.watchers.get(dir) !== watcher) {
                    return;
                }

                const name = typeof filename === 'string' ? filename : null;
                // A platform that reports no name could have touched anything under the directory.
                watch.touched.add(name === null ? dir : join(dir, name));
                watch.settle.nudge();
            });
        } catch {
            // A directory that cannot be watched leaves the panel on its refresh button.
            return;
        }

        watch.watchers.set(dir, watcher);

        watcher.on('error', () => {
            if (watch.watchers.get(dir) !== watcher) {
                return;
            }

            watch.watchers.delete(dir);
            watcher.close();
            // A lost stream could have missed any path. Refresh once, leaving retries to a client request.
            watch.touched.add(watch.root);
            watch.settle.nudge();
        });
    }

    private async flush(watch: RootWatch): Promise<void> {
        const touched = [...watch.touched];
        watch.touched.clear();
        if (touched.length === 0 || !(await this.matters(watch, touched)) || this.roots.get(watch.root) !== watch) {
            return;
        }
        await this.run(watch.root);
        // A diff reads the bytes, not the status, so it is told about a burst the status slept through.
        const broad =
            touched.length > MAX_CHANGED_PATHS ||
            touched.some((path) => path === watch.root || !isWithin(watch.root, path) || path.split(sep).includes('.git'));
        const changed = broad ? null : touched.sort();
        this.publish(watch, (cwd, spell) => ({ event: 'git.changed', payload: { cwd, ...(changed === null ? {} : { changedPaths: changed.map(spell) }) } }));
    }

    /* Whether a burst is worth a status run: a build writing into an ignored folder is not, and neither is another worktree's commit. */
    private async matters(watch: RootWatch, touched: string[]): Promise<boolean> {
        if (touched.includes(watch.root)) {
            return true;
        }
        if (touched.some((path) => isMetadata(path, watch.root) && movesStatus(path, watch.layout, watch.refs))) {
            return true;
        }
        const tree = touched.filter((path) => !isMetadata(path, watch.root));
        if (tree.length === 0) {
            return false;
        }
        const ignored = await ignoredPaths(tree, watch.root);
        return tree.some((path) => !ignored.has(path));
    }

    private static stop(watch: RootWatch): void {
        watch.settle.stop();

        for (const [dir, watcher] of watch.watchers) {
            watch.watchers.delete(dir);
            watcher.close();
        }
    }
}
