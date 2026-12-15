import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileExists } from '@adecore/utils/fs';
import { parseSubmodulePaths } from './repos.ts';
import { git, gitOrThrow, runGit } from './run.ts';

/*
 * Git may only clone and fetch over the local file protocol here, so a submodule commit the checkout it comes from
 * lacks fails instead of reaching the network.
 */
export const LOCAL_ONLY = ['-c', 'protocol.file.allow=always'];
export const LOCAL_ONLY_ENV = { GIT_ALLOW_PROTOCOL: 'file' };

/* The name `.gitmodules` gives each submodule path, which is what its configuration is keyed on. */
async function submoduleNames(checkout: string): Promise<Map<string, string>> {
    const output = (await git(['config', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], checkout)) ?? '';
    const names = new Map<string, string>();

    for (const line of output.split('\n')) {
        const match = /^submodule\.(.+)\.path (.+)$/.exec(line.trim());

        if (match?.[1] !== undefined && match[2] !== undefined) {
            names.set(match[2], match[1]);
        }
    }

    return names;
}

/*
 * Where a submodule of a worktree pushes: where the same submodule of the checkout it came from pushes, else the
 * URL `.gitmodules` names when that is no relative path. Never the checkout it was cloned from.
 */
async function pushUrlOf(from: string, worktree: string, name: string): Promise<string | null> {
    const own = (await git(['remote', 'get-url', 'origin'], from))?.trim();

    if (own) {
        return own;
    }

    const declared = (await git(['config', '--file', '.gitmodules', `submodule.${name}.url`], worktree))?.trim();

    return declared && !declared.startsWith('.') ? declared : null;
}

/*
 * Initializes the submodules of a new worktree, however deep they nest, from the same submodules of the checkout it was
 * made from: a local clone with hardlinked objects, never a fetch over the network. Each submodule then pushes where the
 * checkout's own does and is on the worktree's branch, so a commit in it lands on a branch. Answers the paths, relative to
 * the worktree, of the submodules it left empty: ones the checkout never initialized, or ones it could not clone.
 */
export async function initSubmodules(from: string, worktree: string, branch: string, prefix = ''): Promise<string[]> {
    const skipped: string[] = [];

    if (!(await fileExists(join(worktree, '.gitmodules')))) {
        return skipped;
    }

    for (const [path, name] of await submoduleNames(worktree)) {
        const source = join(from, path);
        const target = join(worktree, path);

        if (!(await fileExists(join(source, '.git')))) {
            skipped.push(`${prefix}${path}`);
            continue;
        }

        const cloned = await runGit([...LOCAL_ONLY, '-c', `submodule.${name}.url=${source}`, 'submodule', 'update', '--init', '--', path], worktree, {
            env: LOCAL_ONLY_ENV
        });

        if (cloned.code !== 0) {
            skipped.push(`${prefix}${path}`);
            continue;
        }

        const url = await pushUrlOf(source, worktree, name);
        await (url === null ? runGit(['remote', 'remove', 'origin'], target) : runGit(['remote', 'set-url', 'origin', url], target));
        await runGit(['checkout', '--quiet', '-B', branch], target);
        skipped.push(...(await initSubmodules(source, target, branch, `${prefix}${path}/`)));
    }

    return skipped;
}

/* The paths of the initialized submodules of a checkout, however deep they nest, relative to it. */
export async function initializedSubmodules(checkout: string): Promise<string[]> {
    if (!(await fileExists(join(checkout, '.gitmodules')))) {
        return [];
    }

    return parseSubmodulePaths((await git(['submodule', 'status', '--recursive'], checkout)) ?? '');
}

/*
 * Empties the submodules of a worktree about to be removed, which git refuses to remove while they hold a checkout.
 * Not `submodule deinit`: that unsets the submodule in the configuration the worktree shares with the main checkout.
 */
export async function clearSubmodules(worktree: string): Promise<void> {
    const paths = await initializedSubmodules(worktree);

    if (paths.length === 0) {
        return;
    }

    for (const path of paths.filter((path) => !paths.some((other) => other !== path && path.startsWith(`${other}/`)))) {
        await rm(join(worktree, path), { recursive: true, force: true });
        await mkdir(join(worktree, path), { recursive: true });
    }

    const gitDir = (await git(['rev-parse', '--absolute-git-dir'], worktree))?.trim();

    if (gitDir) {
        await rm(join(gitDir, 'modules'), { recursive: true, force: true });
    }
}

/* Commits what changed inside the submodules of a worktree, the deepest first, so the commit of each holds its pointer. */
export async function commitSubmodules(worktree: string, message: string): Promise<void> {
    const deepestFirst = (await initializedSubmodules(worktree)).sort((left, right) => right.split('/').length - left.split('/').length);

    for (const path of deepestFirst) {
        const submodule = join(worktree, path);

        if (((await git(['status', '--porcelain'], submodule)) ?? '').trim() === '') {
            continue;
        }

        await gitOrThrow(['add', '--all'], submodule);
        await gitOrThrow(['commit', '--quiet', '--message', message], submodule);
    }
}

/* The submodule pointers a branch changed since it left `into`, as path and commit. */
async function changedPointers(main: string, into: string, branch: string): Promise<Array<{ path: string; commit: string }>> {
    const output = (await git(['diff', '--raw', '--no-abbrev', '--no-renames', '-z', `refs/heads/${into}...refs/heads/${branch}`], main)) ?? '';
    const parts = output.split('\0');
    const pointers: Array<{ path: string; commit: string }> = [];

    for (let i = 0; i + 1 < parts.length; i += 2) {
        const [, mode, , commit] = (parts[i] ?? '').split(' ');
        const path = parts[i + 1];

        if (mode === '160000' && commit !== undefined && path !== undefined) {
            pointers.push({ path, commit });
        }
    }

    return pointers;
}

/*
 * Before a merge moves a submodule pointer, its commit goes from the worktree's submodule into the target checkout's,
 * under `refs/ruimte/worktrees/<branch>`, offline. The target's submodule stays where it is; only the pointer moves.
 */
export async function carrySubmoduleCommits(main: string, worktree: string, target: string, into: string, branch: string): Promise<void> {
    for (const { path, commit } of await changedPointers(main, into, branch)) {
        const source = join(worktree, path);
        const destination = join(target, path);

        if (!(await fileExists(join(source, '.git'))) || !(await fileExists(join(destination, '.git')))) {
            continue;
        }

        await runGit([...LOCAL_ONLY, 'fetch', '--quiet', '--no-tags', source, `+${commit}:refs/ruimte/worktrees/${branch}`], destination, {
            env: LOCAL_ONLY_ENV
        });
    }
}
