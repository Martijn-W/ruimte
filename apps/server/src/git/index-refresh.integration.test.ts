import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import type { GitStatus } from '@ruimte/contracts';
import { saveIndexRefresh } from './index-refresh.ts';
import { GitStatusWatcher } from './status-watcher.ts';
import { noRepository } from './status.ts';
import { gitIn, initRepo } from './test-repo.ts';

let root: string;
let repo: string;

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-index-refresh-')));
    repo = join(root, 'repo');
    await initRepo(repo, { 'tracked.txt': 'one\n' });
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

/* The mtime the index holds for a file, in seconds, as `ls-files --debug` prints it. */
async function indexedMtime(path: string): Promise<number> {
    const debug = await gitIn(repo, ['ls-files', '--debug', '--', path]);

    return Number(/mtime: (\d+):/.exec(debug)?.[1]);
}

async function touch(path: string): Promise<number> {
    const at = new Date(Date.UTC(2030, 0, 1));
    await utimes(join(repo, path), at, at);

    return at.getTime() / 1000;
}

describe('saveIndexRefresh', () => {
    test('writes the stat data a read-only status left stale', async () => {
        const moved = await touch('tracked.txt');

        expect(await indexedMtime('tracked.txt')).not.toBe(moved);
        expect(await saveIndexRefresh(repo)).toBe(true);
        expect(await indexedMtime('tracked.txt')).toBe(moved);
        expect(await gitIn(repo, ['status', '--porcelain'])).toBe('');
        expect((await readdir(join(repo, '.git'))).filter((name) => name.includes('ruimte-refresh'))).toEqual([]);
    });

    test('leaves the index alone while someone holds its lock', async () => {
        await touch('tracked.txt');
        const index = join(repo, '.git', 'index');
        const before = await readFile(index);
        await writeFile(`${index}.lock`, '');

        expect(await saveIndexRefresh(repo)).toBe(false);
        expect(await readFile(index)).toEqual(before);
        expect((await stat(`${index}.lock`)).size).toBe(0);
    });

    test('does nothing outside a repository', async () => {
        expect(await saveIndexRefresh(root)).toBe(false);
    });
});

describe('the status watcher', () => {
    test('saves a refresh after a slow run, at most once a minute per repository', async () => {
        let clock = 0;
        const refreshed: string[] = [];
        const watcher = new GitStatusWatcher(
            'darwin',
            new FakeWatch(),
            () => clock,
            async (cwd): Promise<GitStatus> => {
                clock += 400;

                return { ...noRepository(), repo: true, root: cwd };
            },
            async (cwd) => {
                refreshed.push(cwd);
            }
        );

        await watcher.status(repo);
        await watcher.status(repo);

        expect(refreshed).toEqual([repo]);

        clock += 60_000;
        await watcher.status(repo);

        expect(refreshed).toEqual([repo, repo]);
    });
});
