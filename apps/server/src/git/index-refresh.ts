import { copyFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { git, runGit } from './run.ts';

/*
 * Saves the stat refresh a read-only status cannot write. Status runs with optional locks off, so it never
 * writes what it learned. After a checkout or touch that only moved mtimes, every status hashes each file
 * again until something writes the index. The refresh runs on a copy, which takes no lock on the real index.
 * The copy replaces the index only while nobody holds its lock and nobody wrote it since the copy.
 */
export async function saveIndexRefresh(root: string): Promise<boolean> {
    const gitDir = (await git(['rev-parse', '--path-format=absolute', '--git-dir'], root))?.trim();

    if (!gitDir) {
        return false;
    }

    const index = join(gitDir, 'index');
    const before = await stat(index).catch(() => null);

    // A split index points into shared files that a copy of its head alone does not carry.
    if (before === null || (await isLocked(index)) || (await readdir(gitDir)).some((name) => name.startsWith('sharedindex.'))) {
        return false;
    }

    // Ends in `~`, which the status watcher leaves alone, so only the rename below wakes it.
    const copy = `${index}.ruimte-refresh-${process.pid}~`;

    try {
        await copyFile(index, copy);
        const refreshed = await runGit(['update-index', '-q', '--refresh'], root, { env: { GIT_INDEX_FILE: copy } });
        const after = await stat(index).catch(() => null);

        if (refreshed.code !== 0 || after === null || after.mtimeMs !== before.mtimeMs || after.size !== before.size || after.ino !== before.ino) {
            return false;
        }

        if (await isLocked(index)) {
            return false;
        }

        await rename(copy, index);

        return true;
    } finally {
        await rm(copy, { force: true });
    }
}

async function isLocked(index: string): Promise<boolean> {
    return (await stat(`${index}.lock`).catch(() => null)) !== null;
}
