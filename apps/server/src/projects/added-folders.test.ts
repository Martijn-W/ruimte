import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { AddedFolders, grantedFolders, MAX_ADDED_FOLDERS } from './added-folders.ts';
import { workspaceFolderPaths, workspaceSuggestions } from './code-workspace.ts';

const newHome = tempHomes('ruimte-added-folders-');

let root: string;
let project: string;
let folders: AddedFolders;

async function checkout(path: string): Promise<string> {
    await mkdir(join(path, '.git'), { recursive: true });

    return path;
}

beforeEach(async () => {
    root = await realpath(await newHome());
    project = await checkout(join(root, 'work', 'app'));
    folders = new AddedFolders({ home: join(root, 'home'), worktreeFolder: () => join(root, 'home', 'worktrees') });
});

describe('AddedFolders', () => {
    test('adds a checkout beside the project once, keeps it across a restart and removes it', async () => {
        const shared = await checkout(join(root, 'work', 'shared'));

        expect(await folders.add('p1', project, shared)).toEqual([shared]);
        expect(await folders.add('p1', project, shared)).toEqual([shared]);

        const again = new AddedFolders({ home: join(root, 'home'), worktreeFolder: () => join(root, 'home', 'worktrees') });
        await again.load();

        expect(again.of('p1')).toEqual([shared]);
        expect(again.ofFolder(project)).toEqual([shared]);
        expect(await again.remove('p1', project, shared)).toEqual([]);
        expect(again.of('p1')).toEqual([]);
    });

    test('refuses a relative, missing or plain folder, one too wide, the machine state, the project and what it holds', async () => {
        const plain = join(root, 'plain');
        await mkdir(plain, { recursive: true });
        const state = await checkout(join(root, 'home', 'worktrees', 'x'));
        const above = join(root, 'work');
        await checkout(above);
        const inside = await checkout(join(project, 'inner'));

        await expect(folders.add('p1', project, 'shared')).rejects.toMatchObject({ code: 'folder-not-absolute' });
        await expect(folders.add('p1', project, join(root, 'gone'))).rejects.toMatchObject({ code: 'folder-missing' });
        await expect(folders.add('p1', project, plain)).rejects.toMatchObject({ code: 'not-a-checkout' });
        await expect(folders.add('p1', project, state)).rejects.toMatchObject({ code: 'folder-refused' });
        await expect(folders.add('p1', project, above)).rejects.toMatchObject({ code: 'folder-refused' });
        await expect(folders.add('p1', project, inside)).rejects.toMatchObject({ code: 'folder-in-project' });
        expect(folders.of('p1')).toEqual([]);
    });

    test('takes no more than the cap', async () => {
        for (let i = 0; i < MAX_ADDED_FOLDERS; i++) {
            await folders.add('p1', project, await checkout(join(root, `repo-${i}`)));
        }

        await expect(folders.add('p1', project, await checkout(join(root, 'one-more')))).rejects.toMatchObject({ code: 'too-many-folders' });
    });
});

describe('grantedFolders', () => {
    const added = ['/work/shared'];
    const set = {
        path: '/worktrees/app-1/fix/app',
        members: [{ path: '/worktrees/app-1/fix/app' }, { path: '/worktrees/app-1/fix/app/api' }, { path: '/worktrees/app-1/fix/shared' }]
    };

    test('an agent in the project folder gets the added checkouts, one in a set only the set worktrees of them, any other worktree none', () => {
        expect(grantedFolders(added, '/work/app', '/work/app/src', null)).toEqual(['/work/shared']);
        expect(grantedFolders(added, '/work/app', '/worktrees/app-1/fix/app', set)).toEqual(['/worktrees/app-1/fix/shared']);
        expect(grantedFolders(added, '/work/app', '/worktrees/app-2/lexer', null)).toEqual([]);
    });
});

describe('code-workspace', () => {
    test('reads the folder paths of a workspace file with comments and trailing commas', () => {
        expect(workspaceFolderPaths('{\n  // the folders\n  "folders": [{ "path": "." }, { "path": "../shared" },],\n}')).toEqual(['.', '../shared']);
        expect(workspaceFolderPaths('not json')).toEqual([]);
    });

    test('suggests only the checkouts outside the project folder', async () => {
        const shared = await checkout(join(root, 'work', 'shared'));
        await mkdir(join(root, 'work', 'docs'), { recursive: true });
        await writeFile(join(project, 'app.code-workspace'), JSON.stringify({ folders: [{ path: '.' }, { path: '../shared' }, { path: '../docs' }] }));

        expect(await workspaceSuggestions(project)).toEqual([shared]);
    });
});
