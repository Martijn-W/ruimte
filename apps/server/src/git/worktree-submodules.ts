import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileExists } from '@adecore/utils/fs';
import { parseSubmodulePaths } from './repos.ts';
import { git, GitError, gitOrThrow, runGit } from './run.ts';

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

interface Pointer {
    path: string;
    from: string;
    commit: string;
}

const NO_COMMIT = /^0+$/;

/* The submodule pointers that moved between two revisions of a checkout, as path, old and new commit; null when git cannot tell. */
async function changedPointers(checkout: string, range: readonly string[]): Promise<Pointer[] | null> {
    // A person's `submodule.<name>.ignore` would hide the very pointers a merge moves.
    const output = await git(['diff', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none', '-z', ...range], checkout);

    if (output === null) {
        return null;
    }

    const parts = output.split('\0');
    const pointers: Pointer[] = [];

    for (let i = 0; i + 1 < parts.length; i += 2) {
        const [, mode, from, commit] = (parts[i] ?? '').split(' ');
        const path = parts[i + 1];

        if (mode === '160000' && from !== undefined && commit !== undefined && path !== undefined) {
            pointers.push({ path, from, commit });
        }
    }

    return pointers;
}

/*
 * Before a merge moves a submodule pointer, its commit goes from the worktree's submodule into the target checkout's,
 * under `refs/ruimte/worktrees/<branch>`, offline, and so does each pointer that commit moved in a submodule of its own.
 * The target's submodules stay where they are; only the pointer moves. A commit that cannot be carried fails the merge
 * before it starts, since the person's checkout would point at a commit it lacks.
 */
export async function carrySubmoduleCommits(main: string, worktree: string, target: string, into: string, branch: string): Promise<void> {
    const pointers = await changedPointers(main, [`refs/heads/${into}...refs/heads/${branch}`]);

    await carryPointers(worktree, target, pointers ?? [], branch, '');
}

async function carryPointers(worktree: string, target: string, pointers: readonly Pointer[], branch: string, prefix: string): Promise<void> {
    for (const { path, from, commit } of pointers) {
        const source = join(worktree, path);
        const destination = join(target, path);
        const label = `${prefix}${path}`;

        // A submodule the target never initialized has no checkout to miss the commit in.
        if (!(await fileExists(join(destination, '.git')))) {
            continue;
        }

        const sourced = await fileExists(join(source, '.git'));

        if (sourced) {
            await runGit([...LOCAL_ONLY, 'fetch', '--quiet', '--no-tags', source, `+${commit}:refs/ruimte/worktrees/${branch}`], destination, {
                env: LOCAL_ONLY_ENV
            });
        }

        if ((await runGit(['cat-file', '-e', `${commit}^{commit}`], destination)).code !== 0) {
            throw new GitError(
                'git-failed',
                `The submodule ${label} on ${branch} points at a commit its worktree could not hand to ${target}, so nothing was merged.`
            );
        }

        if (!sourced || NO_COMMIT.test(from)) {
            continue;
        }

        const nested = await changedPointers(source, [from, commit]);

        if (nested === null) {
            throw new GitError('git-failed', `What ${branch} changed in the submodule ${label} could not be read, so nothing was merged.`);
        }

        await carryPointers(source, destination, nested, branch, `${label}/`);
    }
}
