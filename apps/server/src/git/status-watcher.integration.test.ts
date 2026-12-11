import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WatchSeams } from '@adecore/agents';
import { FakeWatch } from '@adecore/agents/testing';
import type { GitChangedEvent, GitStatusEvent } from '@ruimte/contracts';
import { MAX_CHANGED_PATHS } from '../disk/shared-watch.ts';
import { SharedWatch } from '../disk/shared-watch.ts';
import { FolderWatcher } from '../fs/watch.ts';
import { RepositoryRoots } from './repository-roots.ts';
import { GitStatusWatcher } from './status-watcher.ts';
import { forgetBase, readStatus, readStatusAt } from './status.ts';
import { gitIn, initRepo } from './test-repo.ts';

let root: string;
let repo: string;
let fake: FakeWatch;
let watcher: GitStatusWatcher;
let events: GitStatusEvent[];
let changed: GitChangedEvent[];
let unsubscribe: () => void;
let clock: number;
let runTakes: number;
let runs: number;
/* While set, a status run waits for it after reading, standing in for a run that is slow to come back. */
let hold: (() => Promise<void>) | null;

/* A watcher whose status runs take as long as `runMs` says, whatever the machine is doing. */
function watcherWith(runMs: number, seams: WatchSeams = fake): GitStatusWatcher {
    runTakes = runMs;
    const next = new GitStatusWatcher(
        'darwin',
        seams,
        () => clock,
        async (cwd) => {
            runs += 1;
            const status = await readStatus(cwd);
            await hold?.();
            clock += runTakes;
            return status;
        }
    );
    unsubscribe = next.subscribe('c1', (frame) => {
        if (frame.event === 'git.status') {
            events.push(frame.payload);
        }
        if (frame.event === 'git.changed') {
            changed.push(frame.payload);
        }
    });
    return next;
}

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-git-watch-')));
    repo = join(root, 'repo');
    await initRepo(repo, { 'tracked.txt': 'one\n', '.gitignore': 'build/\n' });
    forgetBase();
    clock = 0;
    runs = 0;
    hold = null;
    events = [];
    changed = [];
    fake = new FakeWatch();
    watcher = watcherWith(0);
});

afterEach(async () => {
    watcher.detachAll('c1');
    unsubscribe();
    await rm(root, { recursive: true, force: true });
});

describe('GitStatusWatcher', () => {
    test('detaching during repository discovery leaves only the remaining client watching', async () => {
        const first = watcher.watch('c1', repo);
        const second = watcher.watch('c2', repo);
        watcher.detachAll('c1');
        await Promise.all([first, second]);

        expect(fake.openOn(repo)).toHaveLength(1);
        watcher.detachAll('c2');
        expect(fake.openOn(repo)).toHaveLength(0);
    });

    test('a checkout the platform cannot watch reports that it needs a manual refresh', async () => {
        const failing = spyOn(fake, 'watch').mockImplementation(() => {
            throw new Error('No more descriptors');
        });

        try {
            await watcher.watch('c1', repo);
            expect((await watcher.status(repo)).live).toBe(false);
        } finally {
            failing.mockRestore();
        }

        expect((await watcher.status(repo)).live).toBe(true);
        expect(fake.openOn(repo)).toHaveLength(1);
    });

    test('a failing shared watch leaves pending worktree changes intact and waits for a refresh to retry', async () => {
        const tree = join(root, 'tree');
        const common = join(repo, '.git');
        await gitIn(repo, ['worktree', 'add', '--quiet', '-b', 'side', tree]);
        const failures = new Map<string, (error: Error) => void>();

        const shared = new SharedWatch({
            platform: 'darwin',
            seams: {
                schedule: fake.schedule,
                watch(path, options, listener) {
                    const directory = fake.watch(path, options, listener);

                    return { on: (_event, fail) => failures.set(path, fail), close: () => directory.close() };
                }
            }
        });

        unsubscribe();
        watcher = watcherWith(0, shared);
        await watcher.watch('c1', tree);
        expect((await watcher.status(tree)).live).toBe(true);

        const original = fake.on(tree);
        await writeFile(join(tree, 'tracked.txt'), 'two\n');
        original.emit('tracked.txt');
        const fail = failures.get(common)!;
        fail(new Error('Lost watch'));
        await fake.settle();

        expect(events.at(-1)?.status.live).toBe(false);
        expect(events.at(-1)?.status.files.map((file) => file.path)).toEqual(['tracked.txt']);
        expect(changed).toEqual([{ cwd: tree }]);
        expect(fake.openOn(common)).toHaveLength(0);
        expect(fake.on(tree)).toBe(original);
        expect(fake.pending).toBe(0);

        expect((await watcher.status(tree)).live).toBe(true);
        fail(new Error('Late error from the old handle'));
        expect(fake.openOn(common)).toHaveLength(1);
        expect(fake.on(tree)).toBe(original);
        expect(fake.pending).toBe(0);
    });

    test('an error as soon as a watcher opens cannot start a cycle of status runs', async () => {
        unsubscribe();
        watcher = watcherWith(0, {
            schedule: fake.schedule,
            watch(path, options, listener) {
                const directory = fake.watch(path, options, listener);

                return { on: (_event, fail) => fail(new Error('No more descriptors')), close: () => directory.close() };
            }
        });

        await watcher.watch('c1', repo);
        expect((await watcher.status(repo)).live).toBe(false);
        await fake.settle();
        expect(fake.pending).toBe(0);
        expect(fake.openOn(repo)).toHaveLength(0);
        expect(runs).toBeLessThanOrEqual(2);
    });

    test('retrying a missing common directory keeps the worktree watcher and its pending changes', async () => {
        const tree = join(root, 'tree');
        const common = join(repo, '.git');
        await gitIn(repo, ['worktree', 'add', '--quiet', '-b', 'side', tree]);
        const watch = fake.watch;

        const failing = spyOn(fake, 'watch').mockImplementation((path, options, listener) => {
            if (path === common) {
                throw new Error('No more descriptors');
            }

            return watch(path, options, listener);
        });

        try {
            await watcher.watch('c1', tree);
            const original = fake.on(tree);
            const reading = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();

            hold = () => {
                hold = null;
                reading.resolve();

                return release.promise;
            };

            const status = watcher.status(tree);
            await reading.promise;
            original.emit('tracked.txt');
            release.resolve();

            expect((await status).live).toBe(false);
            expect(fake.pending).toBe(1);
            await fake.settle();
            expect(changed).toEqual([{ cwd: tree, changedPaths: [join(tree, 'tracked.txt')] }]);
            expect(fake.on(tree)).toBe(original);
        } finally {
            failing.mockRestore();
        }

        expect((await watcher.status(tree)).live).toBe(true);
        expect(fake.openOn(common)).toHaveLength(1);
        expect(fake.watchers.filter((directory) => directory.path === tree)).toHaveLength(1);
    });

    test('two watches of one checkout asked at once keep one watcher', async () => {
        await Promise.all([watcher.watch('c1', repo), watcher.watch('c1', repo)]);
        expect(fake.openOn(repo)).toHaveLength(1);

        watcher.detachAll('c1');
        expect(fake.openOn(repo)).toHaveLength(0);
    });

    test('a burst of writes is one status, and it names the files that changed', async () => {
        await watcher.watch('c1', repo);
        await Promise.all([writeFile(join(repo, 'tracked.txt'), 'one\ntwo\n'), writeFile(join(repo, 'a.txt'), 'a\n'), writeFile(join(repo, 'b.txt'), 'b\n')]);
        for (const name of ['tracked.txt', 'a.txt', 'b.txt']) {
            fake.on(repo).emit(name);
        }
        expect(fake.pending).toBe(1);
        await fake.settle();

        expect(events).toHaveLength(1);
        expect(events[0]!.cwd).toBe(repo);
        expect(events[0]!.status.live).toBe(true);
        expect(events[0]!.status.files.map((file) => file.path).sort()).toEqual(['a.txt', 'b.txt', 'tracked.txt']);
        expect(changed).toEqual([{ cwd: repo, changedPaths: ['a.txt', 'b.txt', 'tracked.txt'].map((path) => join(repo, path)) }]);
    });

    test.skipIf(process.platform === 'win32')('a checkout watched through a symlink hears its root and changed files as it spelled them', async () => {
        const link = join(root, 'linked');
        await symlink(repo, link);
        await watcher.watch('c1', link);
        await writeFile(join(repo, 'a.txt'), 'a\n');
        fake.on(repo).emit('a.txt');
        await fake.settle();

        expect((await watcher.status(link)).root).toBe(link);
        expect(events[0]!.status.root).toBe(link);
        expect(changed).toEqual([{ cwd: link, changedPaths: [join(link, 'a.txt')] }]);
    });

    test('a burst past the limit says everything was touched instead of naming each file', async () => {
        await watcher.watch('c1', repo);
        await writeFile(join(repo, 'a.txt'), 'a\n');
        for (let i = 0; i <= MAX_CHANGED_PATHS; i++) {
            fake.on(repo).emit(`generated-${i}.txt`);
        }
        await fake.settle();

        expect(changed).toEqual([{ cwd: repo }]);
    });

    test('a status that did not change is not sent again, and the burst it slept through is still reported as a change', async () => {
        await watcher.watch('c1', repo);
        await writeFile(join(repo, 'tracked.txt'), 'one\ntwo\n');
        fake.on(repo).emit('tracked.txt');
        await fake.settle();
        // The same file again: every word of the status reads the same, the bytes of its diff do not.
        await writeFile(join(repo, 'tracked.txt'), 'one\nthree\n');
        fake.on(repo).emit('tracked.txt');
        await fake.settle();

        expect(events).toHaveLength(1);
        expect(changed.map((event) => event.cwd)).toEqual([repo, repo]);
    });

    test('a write that lands while a status runs is published once that run is over', async () => {
        await watcher.watch('c1', repo);
        const { promise: gate, resolve: release } = Promise.withResolvers<void>();
        const { promise: inside, resolve: entered } = Promise.withResolvers<void>();
        hold = async () => {
            hold = null;
            entered();
            await gate;
        };
        await writeFile(join(repo, 'a.txt'), 'a\n');
        fake.on(repo).emit('a.txt');
        const firstRun = fake.settle();
        await inside;
        await writeFile(join(repo, 'b.txt'), 'b\n');
        fake.on(repo).emit('b.txt');
        const secondRun = fake.settle();
        release();
        await Promise.all([firstRun, secondRun]);

        expect(runs).toBe(2);
        expect(
            events
                .at(-1)!
                .status.files.map((file) => file.path)
                .sort()
        ).toEqual(['a.txt', 'b.txt']);
    });

    test('a write git ignores, and git moving its own objects and locks, are not worth a status run', async () => {
        await watcher.watch('c1', repo);
        await mkdir(join(repo, 'build'));
        await writeFile(join(repo, 'build', 'out.js'), 'noise\n');
        fake.on(repo).emit(join('build', 'out.js'));
        fake.on(repo).emit(join('.git', 'objects', 'ab', 'cdef'));
        fake.on(repo).emit(join('.git', 'index.lock'));
        await fake.settle();

        expect(events).toEqual([]);
        expect(runs).toBe(0);
        expect(changed).toEqual([]);
    });

    test('an unwatched checkout goes quiet', async () => {
        await watcher.watch('c1', repo);
        fake.on(repo).emit('a.txt');
        watcher.unwatch('c1', repo);

        expect(fake.pending).toBe(0);
        expect(fake.openOn(repo)).toEqual([]);
    });

    test('a folder outside a repository is nothing to watch', async () => {
        await watcher.watch('c1', root);

        expect(fake.watchers).toEqual([]);
    });

    test('a status run slower than the limit gives the watch up while runs stay slow', async () => {
        unsubscribe();
        watcher = watcherWith(1500);
        await watcher.watch('c1', repo);
        await writeFile(join(repo, 'a.txt'), 'a\n');
        fake.on(repo).emit('a.txt');
        await fake.settle();

        expect(events).toHaveLength(1);
        expect(events[0]!.status.live).toBe(false);
        expect(fake.openOn(repo)).toEqual([]);
        expect((await watcher.status(repo)).live).toBe(false);
    });

    test('a fast run after a slow one opens the watch again', async () => {
        unsubscribe();
        watcher = watcherWith(1500);
        await watcher.watch('c1', repo);
        fake.on(repo).emit('tracked.txt');
        await fake.settle();
        expect(fake.openOn(repo)).toEqual([]);

        runTakes = 10;
        expect((await watcher.status(repo)).live).toBe(true);
        expect(fake.openOn(repo)).toHaveLength(1);
    });

    test('a slow root is watched again by a watch asked once a few minutes passed', async () => {
        unsubscribe();
        watcher = watcherWith(1500);
        await watcher.watch('c1', repo);
        fake.on(repo).emit('tracked.txt');
        await fake.settle();
        watcher.unwatch('c1', repo);

        await watcher.watch('c1', repo);
        expect(fake.openOn(repo)).toEqual([]);
        watcher.unwatch('c1', repo);

        clock += 5 * 60 * 1000;
        await watcher.watch('c1', repo);
        expect(fake.openOn(repo)).toHaveLength(1);
    });

    test('two clients of one repository share its watcher and one status run per burst, each under its own folder', async () => {
        const nested = join(repo, 'nested');
        await mkdir(nested);
        const second: Array<{ event: string; cwd: string }> = [];
        const unsubscribeSecond = watcher.subscribe('c2', (frame) => {
            if (frame.event === 'git.status' || frame.event === 'git.changed') {
                second.push({ event: frame.event, cwd: frame.payload.cwd });
            }
        });
        await watcher.watch('c1', repo);
        await watcher.watch('c2', nested);
        expect(fake.watchers).toHaveLength(1);

        await writeFile(join(repo, 'a.txt'), 'a\n');
        fake.on(repo).emit('a.txt');
        await fake.settle();

        expect(runs).toBe(1);
        expect(events.map((event) => event.cwd)).toEqual([repo]);
        expect(second).toEqual([
            { event: 'git.status', cwd: nested },
            { event: 'git.changed', cwd: nested }
        ]);

        watcher.detachAll('c1');
        expect(fake.openOn(repo)).toHaveLength(1);
        watcher.detachAll('c2');
        expect(fake.openOn(repo)).toEqual([]);
        unsubscribeSecond();
    });

    test('statuses asked while one runs share the one run after it', async () => {
        const { promise: gate, resolve: release } = Promise.withResolvers<void>();
        const { promise: inside, resolve: entered } = Promise.withResolvers<void>();
        hold = async () => {
            hold = null;
            entered();
            await gate;
        };
        const first = watcher.status(repo);
        await inside;
        const lookups = spyOn(RepositoryRoots.prototype, 'of');
        try {
            const asked = [watcher.status(repo), watcher.status(repo), watcher.status(repo)];
            expect(lookups).toHaveBeenCalledTimes(3);
            // Each status attached its continuation before this barrier, so all three queued while the first read is held.
            await Promise.all(lookups.mock.results.map((result) => result.value));
            expect(runs).toBe(1);
            await writeFile(join(repo, 'latest.txt'), 'latest\n');
            release();
            const [before, ...after] = await Promise.all([first, ...asked]);
            expect(before!.files).toEqual([]);
            expect(after.map((status) => status.files.map((file) => file.path))).toEqual([['latest.txt'], ['latest.txt'], ['latest.txt']]);
            expect(runs).toBe(2);
        } finally {
            release();
            await first;
            lookups.mockRestore();
        }
    });

    test('a repository inside a folder the file tree watches rides on its platform watcher', async () => {
        const shared = new SharedWatch({ platform: 'darwin', seams: fake });
        const files = new FolderWatcher('darwin', shared, 0);
        unsubscribe();
        watcher = new GitStatusWatcher('darwin', shared, () => clock, readStatus);
        unsubscribe = watcher.subscribe('c1', (frame) => {
            if (frame.event === 'git.status') {
                events.push(frame.payload);
            }
        });
        await files.watch('c1', root);
        await watcher.watch('c1', repo);
        expect(fake.watchers).toHaveLength(1);

        await writeFile(join(repo, 'a.txt'), 'a\n');
        fake.on(root).emit(join('repo', 'a.txt'));
        await fake.settle();

        expect(events.map((event) => event.status.files.map((file) => file.path))).toEqual([['a.txt']]);
        files.detachAll('c1');
    });

    test('twenty clients that come back at once ask git for the checkout root once', async () => {
        // Reads the way the daemon does, from the root it was handed, so every root lookup counted is the watcher's.
        const daemonLike = new GitStatusWatcher('darwin', fake, () => clock, readStatusAt);
        const spawned = spyOn(Bun, 'spawn');
        try {
            await Promise.all(Array.from({ length: 20 }, (_, i) => daemonLike.watch(`c${i}`, repo).then(() => daemonLike.status(repo))));
            // The run helpers always hand Bun.spawn the argument list.
            const commands = spawned.mock.calls.map(([command]) => (command as string[]).join(' '));

            expect(commands.filter((line) => line.includes('rev-parse --show-toplevel'))).toHaveLength(1);
            // The size check that opens a watch, so the twenty share one.
            expect(commands.filter((line) => line.includes('ls-files'))).toHaveLength(1);
        } finally {
            spawned.mockRestore();
            for (let i = 0; i < 20; i++) {
                daemonLike.detachAll(`c${i}`);
            }
        }
    });

    test('a commit in another worktree reads no status of the main checkout, its own HEAD, branch and packed refs do', async () => {
        const other = join(root, 'other');
        const metadata = join(repo, '.git');
        await gitIn(repo, ['worktree', 'add', '--quiet', '-b', 'other', other]);
        await watcher.watch('c1', repo);
        await watcher.watch('c1', other);
        await Promise.all([watcher.status(repo), watcher.status(other)]);
        runs = 0;

        for (const path of [
            join('worktrees', 'other', 'index'),
            join('worktrees', 'other', 'logs', 'HEAD'),
            join('refs', 'heads', 'other'),
            join('logs', 'refs', 'heads', 'other')
        ]) {
            fake.on(repo).emit(join('.git', path));
        }
        await fake.settle();
        expect(runs).toBe(0);

        for (const path of [join('.git', 'HEAD'), join('.git', 'refs', 'heads', 'main'), join('.git', 'packed-refs')]) {
            fake.on(repo).emit(path);
            await fake.settle();
        }
        expect(runs).toBe(3);

        fake.on(metadata).emit(join('worktrees', 'other', 'HEAD'));
        await fake.settle();
        expect(runs).toBe(4);
    });

    test('a status asked by hand that differs from the last one reaches every client watching', async () => {
        await watcher.watch('c1', repo);
        await writeFile(join(repo, 'a.txt'), 'a\n');
        await watcher.status(repo);

        expect(events.map((event) => event.status.files.map((file) => file.path))).toEqual([['a.txt']]);
    });
});

test.each([null, '.git/index'])('a metadata or unnamed change %s invalidates every file', async (name) => {
    await watcher.watch('c1', repo);
    fake.on(repo).emit('tracked.txt');
    fake.on(repo).emit(name);
    await fake.settle();
    expect(changed).toEqual([{ cwd: repo }]);
});

test.each(['bun.lock', 'src/objects/item.ts', 'notes~'])('working-tree path %s survives mixed and standalone bursts', async (path) => {
    await watcher.watch('c1', repo);
    fake.on(repo).emit('tracked.txt');
    fake.on(repo).emit(path);
    await fake.settle();
    expect(changed).toEqual([{ cwd: repo, changedPaths: [join(repo, path), join(repo, 'tracked.txt')].sort() }]);

    changed.length = 0;
    fake.on(repo).emit(path);
    await fake.settle();
    expect(changed).toEqual([{ cwd: repo, changedPaths: [join(repo, path)] }]);
});
