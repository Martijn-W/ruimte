import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileExists } from '@adecore/utils/fs';
import { isWithin } from '@adecore/utils/path';
import { realOrNull } from '../disk/real-path.ts';

/* The folder paths a `*.code-workspace` names, as its text gives them; nothing for a file that does not parse. */
export function workspaceFolderPaths(text: string): string[] {
    let parsed: unknown;

    try {
        parsed = Bun.JSONC.parse(text);
    } catch {
        return [];
    }

    const folders = typeof parsed === 'object' && parsed !== null && 'folders' in parsed ? parsed.folders : null;

    if (!Array.isArray(folders)) {
        return [];
    }

    return folders.flatMap((folder: unknown) =>
        typeof folder === 'object' && folder !== null && 'path' in folder && typeof folder.path === 'string' && folder.path !== '' ? [folder.path] : []
    );
}

/*
 * The checkouts outside a project folder that a `*.code-workspace` in it names, as real paths: suggestions a person may
 * add, never added by themselves.
 */
export async function workspaceSuggestions(projectFolder: string): Promise<string[]> {
    const names = (await readdir(projectFolder).catch(() => [])).filter((name) => name.endsWith('.code-workspace'));
    const project = await realOrNull(projectFolder);
    const found = new Set<string>();

    for (const name of names) {
        const text = await readFile(join(projectFolder, name), 'utf8').catch(() => '');

        for (const path of workspaceFolderPaths(text)) {
            const real = await realOrNull(resolve(projectFolder, path));

            if (real !== null && project !== null && !isWithin(project, real) && (await fileExists(join(real, '.git')))) {
                found.add(real);
            }
        }
    }

    return [...found];
}
