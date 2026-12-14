import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { linkedUiPreloads } from './test-setup.ts';

let root: string;
let project: string;

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-test-setup-')));
    project = join(root, 'project');
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

async function manifest(folder: string, name: string, exports: Record<string, string> = {}): Promise<void> {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'package.json'), JSON.stringify({ name, exports }));
}

test('a project without React or with the published UI needs no preloads', async () => {
    expect(linkedUiPreloads(project)).toEqual([]);
    await manifest(join(project, 'node_modules/react'), 'react');
    await manifest(join(project, 'node_modules/@adecore/ui'), '@adecore/ui');
    expect(linkedUiPreloads(project)).toEqual([]);
});

test('an isolated extension preloads the linked UI dedupe plugin before its copy of React', async () => {
    const extension = join(root, 'extension');
    const ui = join(root, 'ui');
    const react = join(ui, 'node_modules/react');
    await manifest(join(project, 'node_modules/react'), 'react');
    await manifest(join(project, 'node_modules/@adecore/ui'), '@adecore/ui');
    await manifest(extension, '@ruimte/extension');
    await manifest(ui, '@adecore/ui', { './testing/dedupe': './dedupe.js' });
    await manifest(react, 'react', { '.': './index.js' });
    await writeFile(join(ui, 'dedupe.js'), '');
    await writeFile(join(react, 'index.js'), '');
    await mkdir(join(project, 'node_modules/@ruimte'), { recursive: true });
    await mkdir(join(extension, 'node_modules/@adecore'), { recursive: true });
    await symlink(extension, join(project, 'node_modules/@ruimte/extension'), 'junction');
    await symlink(ui, join(extension, 'node_modules/@adecore/ui'), 'junction');

    expect(linkedUiPreloads(project)).toEqual([join(ui, 'dedupe.js'), join(react, 'index.js')]);
});
