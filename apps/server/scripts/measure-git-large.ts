import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import { listDirectory } from '../src/fs/list.ts';
import { diffFile } from '../src/git/diff.ts';
import { listRefs } from '../src/git/refs.ts';
import { runGit } from '../src/git/run.ts';
import { GitStatusWatcher } from '../src/git/status-watcher.ts';
import { readStatusAt } from '../src/git/status.ts';
import { gitIn } from '../src/git/test-repo.ts';

/*
 * The git reads of the panel and the files tree in a large repository: a status after every file's
 * mtime moved, a listing of a folder with many tracked files, one file's diff and the branch list.
 * Prints the median of each and the git processes it started.
 *
 *   bun apps/server/scripts/measure-git-large.ts [files] [branches] [changed]
 */

const FILES = Number(process.argv[2] ?? 25_000);
const BRANCHES = Number(process.argv[3] ?? 300);
const WIDE_FOLDER_FILES = 1_500;
const CHANGED = Number(process.argv[4] ?? 40);
const RUNS = 7;

const spawn = Bun.spawn;
let counting = false;
let spawned = 0;

Object.assign(Bun, {
    spawn: (...args: Parameters<typeof Bun.spawn>) => {
        const [command] = args;
        const argv = Array.isArray(command) ? command : command.cmd;

        if (counting && argv[0] === 'git') {
            spawned += 1;
        }

        return spawn(...args);
    }
});

function median(values: number[]): number {
    const sorted = [...values].sort((left, right) => left - right);

    return sorted[Math.floor(sorted.length / 2)]!;
}

async function timed(run: () => Promise<unknown>): Promise<{ ms: number; spawns: number }> {
    spawned = 0;
    counting = true;
    const started = performance.now();

    try {
        await run();
    } finally {
        counting = false;
    }

    return { ms: performance.now() - started, spawns: spawned };
}

async function report(name: string, run: () => Promise<unknown>, runs = RUNS): Promise<number> {
    const samples: number[] = [];
    let spawns = 0;

    for (let i = 0; i < runs; i++) {
        const sample = await timed(run);
        samples.push(sample.ms);
        spawns = sample.spawns;
    }

    const value = median(samples);
    console.log(`${name.padEnd(64)} ${value.toFixed(1).padStart(8)} ms   ${String(spawns).padStart(3)} git`);

    return value;
}

async function touchAll(repo: string, paths: readonly string[]): Promise<void> {
    const at = new Date(Date.now() + 1000 * Math.random());
    await Promise.all(paths.map((path) => utimes(join(repo, path), at, at)));
}

const root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-measure-git-large-')));
const repo = join(root, 'repo');

try {
    await mkdir(repo);
    await gitIn(repo, ['init', '--quiet', '--initial-branch=main']);
    const paths: string[] = [];

    for (let i = 0; i < FILES; i++) {
        const path = i < WIDE_FOLDER_FILES ? `wide/file-${i}.ts` : `src/d${i % 50}/e${i % 7}/file-${i}.ts`;
        paths.push(path);
    }

    const folders = new Set(paths.map((path) => path.slice(0, path.lastIndexOf('/'))));
    await Promise.all([...folders].map((folder) => mkdir(join(repo, folder), { recursive: true })));
    await Promise.all(paths.map((path, i) => writeFile(join(repo, path), `export const value${i} = ${i};\n`.repeat(20))));
    await writeFile(join(repo, '.gitignore'), 'dist/\n*.log\n');
    await gitIn(repo, ['add', '-A']);
    await gitIn(repo, ['commit', '--quiet', '-m', 'initial']);

    for (let i = 0; i < BRANCHES; i++) {
        await gitIn(repo, ['branch', `feature/${i}`]);
    }

    for (let i = 0; i < CHANGED; i++) {
        await writeFile(join(repo, paths[WIDE_FOLDER_FILES + i * 97]!), `export const changed = ${i};\n`.repeat(30));
    }

    console.log(`${FILES} tracked files, ${BRANCHES} branches, ${CHANGED} changed files\n`);

    await report('status, warm', () => readStatusAt(repo));

    const afterTouch: number[] = [];

    for (let i = 0; i < 3; i++) {
        await touchAll(repo, paths);
        afterTouch.push((await timed(() => readStatusAt(repo))).ms);
        afterTouch.push((await timed(() => readStatusAt(repo))).ms);
    }

    console.log(`${'status, first and second read after touching every file'.padEnd(64)} ${afterTouch.map((ms) => ms.toFixed(0)).join(' / ')} ms`);
    await report('status, read-only, while the index stays stale', () => readStatusAt(repo), 3);
    await report('git update-index --refresh (what saving the refresh costs)', () => runGit(['update-index', '-q', '--refresh'], repo), 1);
    await report('status, warm again after the refresh was saved', () => readStatusAt(repo));

    const watcher = new GitStatusWatcher(process.platform, new FakeWatch());
    await touchAll(repo, paths);
    const throughWatcher: number[] = [];

    for (let i = 0; i < 3; i++) {
        throughWatcher.push((await timed(() => watcher.status(repo))).ms);
        // The watcher saves the refresh beside the run, so the next read waits for it.
        await Bun.sleep(3000);
    }

    console.log(`${'git.status through the watcher after touching every file'.padEnd(64)} ${throughWatcher.map((ms) => ms.toFixed(0)).join(' / ')} ms`);

    const wide = join(repo, 'wide');
    const widePaths = paths.slice(0, WIDE_FOLDER_FILES).map((path) => join(repo, path));
    await report(`fs.list of a folder with ${WIDE_FOLDER_FILES} tracked files`, () => listDirectory(wide));
    await report('  check-ignore over every entry', () => runGit(['check-ignore', '-z', '--stdin'], repo, { stdin: `${widePaths.join('\0')}\0` }));
    await report('  ls-files of the folder (what leaving tracked ones out costs)', () => runGit(['ls-files', '-z', '--', 'wide'], repo));
    await report('fs.list of the root, depth 3', () => listDirectory(repo, { depth: 3 }));

    const changed = paths[WIDE_FOLDER_FILES]!;
    await report('git.diff of one changed file', () => diffFile(repo, changed, { scope: 'worktree', staged: false, ignoreWhitespace: false }, null));
    await report('  numstat alone', () => runGit(['diff', '--numstat', '--', changed], repo));
    await report('  rev-parse --show-toplevel alone', () => runGit(['rev-parse', '--show-toplevel'], repo));
    await report(`git.refs with ${BRANCHES} branches`, () => listRefs(repo));
} finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
