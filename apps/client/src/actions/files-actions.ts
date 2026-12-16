import { ActionRefusal, FILE_READ_MAX_LINES, type ActionActorKind, type ActionHandlers } from '@ruimte/actions';
import { absoluteOf, isAbsolutePath, isPathBelow, relativeTo } from '@ruimte/contracts';
import type { FileLocation } from '@ruimte/contracts';
import { refusing, type Requester } from '@/actions/refusal';
import { copyTextOrRefuse } from '@/clipboard';
import { desktop } from '@/desktop/bridge';
import { basenameOf } from '@/paths/file-path';
import { currentEndpointId } from '@/state/current-endpoint';
import { forgetDeleted, moveFile } from '@/state/file-moves';
import { useFiles } from '@/state/files';
import { useProject } from '@/state/project';
import { useSettings } from '@/state/settings';
import { canCopyFilesOn } from '@/surface/panels/file-copy';
import { revealableInFiles } from '@/surface/panels/files-tree';
import { readFileContent } from '@/transport/file-content';
import { machineFor } from '@/workspace/connections';

/* What the file actions reach outside the document; a test hands in a fake of each. */
export interface FilesMachine {
    transport(): Requester | null;
    /* The project folder on the machine it runs on, or null for a project without one. */
    folder(): string | null;
    endpointId(): string;
    writeText(text: string): Promise<void>;
    /* Puts files and folders on the clipboard as themselves, for the file manager to paste. */
    copyFiles(paths: string[]): Promise<void>;
    /* Whether the preview has this file open as itself, not as a diff. */
    isOpen(path: string): boolean;
    open(location: FileLocation): void;
    close(path: string): void;
    /* Closes the tabs of a path that is gone, folder contents included, dropping drafts nobody can save any more. */
    forget(path: string): void;
    /* Moves a file or folder on the machine, with what is open on it and what the language servers change for it. */
    move(from: string, to: string): Promise<void>;
    reveal(path: string): void;
}

const LIVE_MACHINE: FilesMachine = {
    endpointId: currentEndpointId,
    transport: () => machineFor(currentEndpointId())?.transport ?? null,
    folder: () => useProject.getState().current?.folder ?? null,
    writeText: copyTextOrRefuse,
    copyFiles: async (paths) => {
        const copyFiles = desktop()?.copyFiles;
        if (!canCopyFilesOn(currentEndpointId()) || copyFiles === undefined) {
            throw new ActionRefusal('not-this-computer', 'Only files of a project on this computer, in the desktop app, can be copied as files.');
        }
        if (!(await copyFiles(paths))) {
            throw new ActionRefusal('not-copied', 'The files could not be copied; one of them may no longer exist.');
        }
    },
    // A file tab is named by its path, so that is also what says whether it is open.
    isOpen: (path) => useFiles.getState().tabs.some((tab) => tab.key === path),
    open: ({ path, ...position }) => useFiles.getState().open(path, useSettings.getState().filesTabLimit, undefined, position),
    close: (path) => useFiles.getState().close(path),
    forget: (path) => {
        const endpointId = currentEndpointId();
        const current = useProject.getState().current;
        const transport = machineFor(endpointId)?.transport;
        forgetDeleted(endpointId, path);
        if (current !== null && transport !== undefined) {
            // Loaded here and not at the top: the start screen reaches these actions and carries no editor code.
            void import('@/language/ruimte-project').then(({ forgetDeletedEdits }) => forgetDeletedEdits(transport, current.projectId, current.folder, path));
        }
    },
    move: async (from, to) => {
        const endpointId = currentEndpointId();
        const transport = machineFor(endpointId)?.transport;
        if (transport === undefined) {
            throw new ActionRefusal('no-machine', "This project's machine is not connected.");
        }
        await moveFile(transport, endpointId, useProject.getState().current?.projectId ?? null, from, to, { edits: true });
    },
    reveal: (path) => useFiles.getState().revealInFiles(path)
};

/* Lets the language servers of the open project hear of a file that is made or deleted. */
function projectScope(): { projectId?: string } {
    const projectId = useProject.getState().current?.projectId;
    return projectId === undefined ? {} : { projectId };
}

/* What anyone but a person gets when nothing bounds it: enough to answer with, few enough to read out. */
const DEFAULT_RESULTS = 50;
const MAX_LISTED = 200;
const MAX_READ_CHARACTERS = 40_000;

function hasParentStep(path: string): boolean {
    return path.split(/[\\/]/).includes('..');
}

/*
 * What a file action names, as the absolute path the daemon takes. A person names any file a node or
 * a view can show; anyone else stays inside the project folder, since a read hands the bytes to a
 * model outside this machine.
 */
export function projectPathOf(folder: string | null, path: string, actor: ActionActorKind): string {
    const absolute = isAbsolutePath(path) ? path : folder === null ? null : absoluteOf(folder, path);
    if (absolute === null) {
        throw new ActionRefusal('no-folder', 'This project has no folder, so a path has to be absolute.');
    }
    if (actor !== 'person' && (folder === null || hasParentStep(path) || !revealableInFiles(folder, absolute))) {
        throw new ActionRefusal('outside-project', `“${path}” is not inside the project folder.`);
    }
    return absolute;
}

function resolvedPath(machine: FilesMachine, path: string, actor: ActionActorKind): string {
    return projectPathOf(machine.folder(), path, actor);
}

function outermostPaths(machine: FilesMachine, paths: readonly string[], actor: ActionActorKind): string[] {
    const absolutes = [...new Set(paths.map((path) => resolvedPath(machine, path, actor)))];
    return absolutes.filter((path) => !absolutes.some((other) => isPathBelow(other, path)));
}

/*
 * None of these writes over a file; only a person creates, renames, moves or deletes one (to the
 * trash). Revealing a file in the file manager stays the menu's own: it acts on the screen of the
 * project's machine.
 */
export function filesActions(overrides: Partial<FilesMachine> = {}): ActionHandlers<void> {
    const machine: FilesMachine = { ...LIVE_MACHINE, ...overrides };

    const connected = (): Requester => {
        const transport = machine.transport();
        if (transport === null) {
            throw new ActionRefusal('no-machine', "This project's machine is not connected.");
        }
        return transport;
    };

    const projectFolder = (): string => {
        const folder = machine.folder();
        if (folder === null) {
            throw new ActionRefusal('no-folder', 'This project has no folder to look in.');
        }
        return folder;
    };

    return {
        'file.list': async ({ path, hidden }, { actor }) => {
            const folder = path === null ? projectFolder() : resolvedPath(machine, path, actor.kind);
            const result = await refusing(connected().request('fs.list', { path: folder, hidden }));
            if (actor.kind === 'person' || result.entries.length <= MAX_LISTED) {
                return { output: result };
            }
            return { output: { ...result, entries: result.entries.slice(0, MAX_LISTED), truncated: true } };
        },
        'file.search': async ({ query, limit, folder }) => {
            const cwd = folder ?? projectFolder();
            return { output: await refusing(connected().request('fs.search', { cwd, query, limit: limit ?? DEFAULT_RESULTS })) };
        },
        'file.grep': async ({ query, regex, caseSensitive, wholeWord, limit }) => {
            const cwd = projectFolder();
            return {
                output: await refusing(connected().request('fs.grep', { cwd, query, regex, caseSensitive, wholeWord, limit: limit ?? DEFAULT_RESULTS }))
            };
        },
        'file.read': async ({ path, fromLine, lines }, { actor }) => {
            const absolute = resolvedPath(machine, path, actor.kind);
            const read = await refusing(readFileContent(connected(), absolute));
            const from = fromLine ?? 1;
            if (read.kind !== 'text') {
                return {
                    output: { path: absolute, kind: read.kind, text: null, fromLine: from, toLine: from - 1, totalLines: 0, truncated: false, size: read.size }
                };
            }
            const all = read.text.split('\n');
            const wanted = all.slice(from - 1, from - 1 + (lines ?? FILE_READ_MAX_LINES));
            let text = wanted.join('\n');
            const cut = text.length > MAX_READ_CHARACTERS;
            if (cut) {
                text = text.slice(0, MAX_READ_CHARACTERS);
            }
            const toLine = from - 1 + (cut ? text.split('\n').length : wanted.length);
            return {
                output: {
                    path: absolute,
                    kind: 'text',
                    text,
                    fromLine: from,
                    toLine,
                    totalLines: all.length,
                    truncated: cut || toLine < all.length,
                    size: read.size
                }
            };
        },
        'file.preview': ({ path, line, column, endLine, endpointId }, { actor }) => {
            const owner = machine.endpointId();
            if (endpointId !== undefined && endpointId !== owner) {
                throw new ActionRefusal('wrong-machine', 'Open this file in the workspace of the machine that owns it.');
            }
            const absolute = resolvedPath(machine, path, actor.kind);
            const opened = !machine.isOpen(absolute);
            machine.open({ path: absolute, line: line ?? undefined, column, endLine });
            return {
                output: { path: absolute, file: basenameOf(absolute), opened },
                ...(opened
                    ? {
                          undo: () => {
                              if (machine.endpointId() === owner && machine.isOpen(absolute)) {
                                  machine.close(absolute);
                              }
                          }
                      }
                    : {})
            };
        },
        'file.reveal': ({ path }, { actor }) => {
            const absolute = resolvedPath(machine, path, actor.kind);
            if (!revealableInFiles(machine.folder(), absolute)) {
                throw new ActionRefusal('outside-folder', `The files panel lists the project folder, and “${path}” is outside it.`);
            }
            machine.reveal(absolute);
            return { output: { path: absolute } };
        },
        'file.create': async ({ path, kind, text }, { actor }) => {
            const absolute = resolvedPath(machine, path, actor.kind);
            await refusing(connected().request('fs.create', { path: absolute, kind, ...(text === null ? {} : { text }), ...projectScope() }));
            return { output: { path: absolute, kind } };
        },
        'file.delete': async ({ paths }, { actor }) => {
            const targets = outermostPaths(machine, paths, actor.kind);
            for (const target of targets) {
                await refusing(connected().request('fs.delete', { path: target, ...projectScope() }));
                machine.forget(target);
            }
            return { output: { paths: targets } };
        },
        'file.rename': async ({ path, to }, { actor }) => {
            const from = resolvedPath(machine, path, actor.kind);
            const target = resolvedPath(machine, to, actor.kind);
            await refusing(machine.move(from, target));
            return { output: { path: target, to: target } };
        },
        'file.copyPath': async ({ path, relative }, { actor }) => {
            const absolute = resolvedPath(machine, path, actor.kind);
            const copied = relative ? relativeTo(projectFolder(), absolute) : absolute;
            await machine.writeText(copied);
            return { output: { path: absolute, copied } };
        },
        'file.copy': async ({ paths }, { actor }) => {
            const targets = outermostPaths(machine, paths, actor.kind);
            await machine.copyFiles(targets);
            return { output: { paths: targets } };
        }
    };
}
