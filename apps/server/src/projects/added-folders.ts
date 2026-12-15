import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, parse } from 'node:path';
import { CodedError } from '@adecore/agents';
import { Serializer } from '@adecore/utils/async';
import { fileExists, writeAtomic } from '@adecore/utils/fs';
import { isWithin } from '@adecore/utils/path';
import { z } from 'zod';
import { ClientSinks } from '../client-sinks.ts';
import { realOrNull } from '../disk/real-path.ts';
import type { SessionSink } from '../wire.ts';

// Each folder is a checkout every agent of the project may reach, so a handful covers a person's setup.
export const MAX_ADDED_FOLDERS = 8;

// `folder` is the project folder the folders were added for, so the lists of its repositories find them without the index.
const FileSchema = z.object({ version: z.literal(1), folder: z.string(), folders: z.array(z.string()) });

interface Entry {
    folder: string;
    folders: readonly string[];
}

/* The folders an added one may not be: what holds the machine's own state, and folders too wide to hand an agent. */
export interface AddedFolderLimits {
    home: string;
    worktreeFolder(): string;
}

/* A worktree set as far as a grant goes: the folder its agent starts in, and the checkout of each member. */
interface GrantingSet {
    path: string;
    members: ReadonlyArray<{ path: string }>;
}

/*
 * The folders outside its project a chat's CLI may reach besides its own (Bas, December 15, 2026): never a cwd, only a
 * grant. An agent in the project folder gets the checkouts a person added; an agent in a worktree set gets its set's
 * worktrees of them and never the checkouts; any other worktree gets none.
 */
export function grantedFolders(added: readonly string[], projectFolder: string, cwd: string, set: GrantingSet | null): string[] {
    if (isWithin(projectFolder, cwd)) {
        return [...added];
    }

    if (set === null) {
        return [];
    }

    // A member of an added repository is the one that sits outside the set's own folder.
    return set.members.filter((member) => !isWithin(set.path, member.path) && !isWithin(member.path, set.path)).map((member) => member.path);
}

/*
 * The folders outside a project a person added for its agents, as real absolute paths, in
 * `$RUIMTE_HOME/project-folders/<projectId>.json`: never in the project's own files, which an agent with a shell can
 * rewrite to grant itself reach. Kept in memory as well, since a chat's CLI asks for its folders as it starts.
 */
export class AddedFolders {
    private readonly dir: string;
    private readonly limits: AddedFolderLimits;
    private readonly known = new Map<string, Entry>();
    private readonly writes = new Serializer();
    private readonly sinks = new ClientSinks();

    constructor(limits: AddedFolderLimits) {
        this.limits = limits;
        this.dir = join(limits.home, 'project-folders');
    }

    subscribe(clientId: string, sink: SessionSink): () => void {
        return this.sinks.subscribe(clientId, sink);
    }

    /* Reads every project's folders into memory, once at start. */
    async load(): Promise<void> {
        for (const name of (await readdir(this.dir).catch(() => [])).filter((candidate) => candidate.endsWith('.json'))) {
            const projectId = decodeURIComponent(name.slice(0, -'.json'.length));
            const entry = await this.read(projectId);

            if (entry !== null) {
                this.known.set(projectId, entry);
            }
        }
    }

    /* The folders of a project that are still there. */
    of(projectId: string): readonly string[] {
        return (this.known.get(projectId)?.folders ?? []).filter((folder) => existsSync(folder));
    }

    /* The folders added for the project in this folder that are still there. */
    ofFolder(folder: string): readonly string[] {
        for (const [projectId, entry] of this.known) {
            if (entry.folder === folder) {
                return this.of(projectId);
            }
        }

        return [];
    }

    private fileOf(projectId: string): string {
        return join(this.dir, `${encodeURIComponent(projectId)}.json`);
    }

    private async read(projectId: string): Promise<Entry | null> {
        const raw = await readFile(this.fileOf(projectId), 'utf8').catch(() => null);
        let parsed: ReturnType<typeof FileSchema.safeParse> | null = null;

        try {
            parsed = raw === null ? null : FileSchema.safeParse(JSON.parse(raw));
        } catch {
            return null;
        }

        return parsed?.success === true ? { folder: parsed.data.folder, folders: parsed.data.folders } : null;
    }

    /* Adds a checkout outside the project folder, refused for a folder too wide, too close to the machine's state or the project's own. */
    async add(projectId: string, projectFolder: string, path: string): Promise<readonly string[]> {
        const real = await this.refusalOf(projectFolder, path);

        return await this.change(projectId, projectFolder, (folders) => {
            if (folders.includes(real)) {
                return folders;
            }

            if (folders.length >= MAX_ADDED_FOLDERS) {
                throw new CodedError('too-many-folders', `A project takes at most ${MAX_ADDED_FOLDERS} folders outside it.`);
            }

            return [...folders, real];
        });
    }

    async remove(projectId: string, projectFolder: string, path: string): Promise<readonly string[]> {
        const real = (await realOrNull(path)) ?? path;

        return await this.change(projectId, projectFolder, (folders) => folders.filter((folder) => folder !== real && folder !== path));
    }

    private async refusalOf(projectFolder: string, path: string): Promise<string> {
        if (!isAbsolute(path)) {
            throw new CodedError('folder-not-absolute', `${path} is not an absolute path.`);
        }

        const real = await realOrNull(path);

        if (real === null) {
            throw new CodedError('folder-missing', `${path} is not there.`);
        }

        if (!(await fileExists(join(real, '.git')))) {
            throw new CodedError('not-a-checkout', `${path} is not a git checkout; add the top folder of a repository.`);
        }

        const [project, home, state, worktrees] = await Promise.all([
            realOrNull(projectFolder),
            realOrNull(homedir()),
            realOrNull(this.limits.home),
            realOrNull(this.limits.worktreeFolder())
        ]);

        if (parse(real).root === real || real === home) {
            throw new CodedError('folder-refused', `${path} is too wide a folder to hand an agent.`);
        }

        if ((state !== null && isWithin(state, real)) || (worktrees !== null && isWithin(worktrees, real))) {
            throw new CodedError('folder-refused', `${path} holds the machine's own state or its worktrees.`);
        }

        if (project !== null && isWithin(real, project)) {
            throw new CodedError('folder-refused', `${path} holds the project folder itself.`);
        }

        if (project !== null && isWithin(project, real)) {
            throw new CodedError('folder-in-project', `${path} is inside the project folder, whose repositories its agents reach already.`);
        }

        return real;
    }

    private async change(projectId: string, folder: string, apply: (folders: readonly string[]) => readonly string[]): Promise<readonly string[]> {
        return await this.writes.run(async () => {
            const before = (await this.read(projectId))?.folders ?? [];
            const after = apply(before);

            if (after !== before) {
                if (after.length === 0) {
                    await rm(this.fileOf(projectId), { force: true });
                } else {
                    await mkdir(this.dir, { recursive: true, mode: 0o700 });
                    await writeAtomic(this.fileOf(projectId), `${JSON.stringify({ version: 1, folder, folders: after }, null, 2)}\n`);
                }

                this.known.set(projectId, { folder, folders: after });
                this.sinks.emit({ event: 'project.foldersChanged', payload: { projectId, folders: [...after] } });
            }

            return after;
        });
    }
}
