import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import {
    splitContent,
    withViewIcon,
    type ProjectCanvasView,
    type ProjectContent,
    type ProjectSetViewImagePayload,
    type ProjectView,
    type ViewImage
} from '@ruimte/contracts';
import { projectOverlays } from './overlays.ts';
import { documentOnDisk, projectLinks } from './project-file-test-helpers.ts';
import { documentPathInFolder, privatePathOf, serializePrivateFile, serializeSharedFile } from './project-files.ts';
import { ProjectStore } from './project-store.ts';
import { PROJECT_WRITE_IO, pendingWritePathOf, type ProjectWriteIO } from './project-write.ts';
import { VIEW_ICON_RETENTION_MS, digestOf, viewIconPathOf, viewIconsDirOf } from './view-icons.ts';

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const DAY = 24 * 60 * 60 * 1000;

let root: string;
let home: string;
let folder: string;
let documentPath: string;
let clock: number;
let store: ProjectStore;
let projectId: string;

function png(fill: number): Buffer {
    const bytes = Buffer.alloc(48, fill);
    bytes.set(PNG_HEAD, 0);
    return bytes;
}

function upload(bytes: Uint8Array): { mime: string; base64: string } {
    return { mime: 'image/png', base64: Buffer.from(bytes).toString('base64') };
}

function variantOf(bytes: Uint8Array) {
    return { digest: digestOf(bytes), ext: 'png' };
}

function newStore(writeIO: ProjectWriteIO = PROJECT_WRITE_IO): ProjectStore {
    return new ProjectStore(home, projectLinks(), projectOverlays(home), new FakeWatch(), writeIO, () => clock);
}

function canvasView(id: string, extra: Partial<ProjectCanvasView> = {}): ProjectCanvasView {
    return { kind: 'canvas', id, name: id, nodes: [], texts: [], edges: [], layouts: [], ...extra };
}

function content(views: ProjectView[] = [canvasView('main')]): ProjectContent {
    return { name: 'repo', color: '#123456', views };
}

async function revision(): Promise<number> {
    return store.revision(projectId);
}

async function setImage(image: ProjectSetViewImagePayload['image'], variant: 'light' | 'dark' = 'light', viewId = 'main') {
    return store.setViewImage({ projectId, viewId, rev: await revision(), variant, image });
}

async function imageOnDisk(viewId = 'main'): Promise<ViewImage | null> {
    const view = (await documentOnDisk(folder)).views.find((candidate) => candidate.id === viewId) as ProjectCanvasView | undefined;
    return view?.iconImage ?? null;
}

async function filesIn(side: 'shared' | 'private'): Promise<string[]> {
    return readdir(viewIconsDirOf(documentPath, side)).catch(() => []);
}

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ruimte-view-images-'));
    home = join(root, 'home');
    folder = join(root, 'repo');
    documentPath = documentPathInFolder(folder);
    await mkdir(folder);
    clock = 1_800_000_000_000;
    store = newStore();
    projectId = (await store.openProject({ folder })).summary.projectId;
    await store.save(projectId, 0, content());
});

afterEach(async () => {
    store.closeAll();
    await rm(root, { recursive: true, force: true });
});

describe('setViewImage', () => {
    test('gives a private view an image under the private folder only, and answers the new rev', async () => {
        const result = await setImage(upload(png(1)));
        expect(result).toEqual({ rev: 2, image: { light: variantOf(png(1)) }, previous: { image: null, icon: null } });
        expect(await imageOnDisk()).toEqual({ light: variantOf(png(1)) });
        expect(await filesIn('private')).toEqual([`${digestOf(png(1))}.png`]);
        expect(await filesIn('shared')).toEqual([]);
        const served = await store.viewIconBytes(projectId, 'main', 'light', digestOf(png(1)));
        expect(Buffer.from(served!.bytes).equals(png(1))).toBe(true);
    });

    test('the same upload again writes nothing', async () => {
        await setImage(upload(png(1)));
        expect(await setImage(upload(png(1)))).toMatchObject({
            rev: 2,
            image: { light: variantOf(png(1)) },
            previous: { image: { light: variantOf(png(1)) } }
        });
        expect(await revision()).toBe(2);
    });

    test('a stale rev changes nothing', async () => {
        await expect(store.setViewImage({ projectId, viewId: 'main', rev: 0, variant: 'light', image: upload(png(1)) })).rejects.toMatchObject({
            code: 'rev-conflict'
        });
        expect(await imageOnDisk()).toBeNull();
        expect(await revision()).toBe(1);
    });

    test('a refused upload leaves the image the view wore readable', async () => {
        await setImage(upload(png(1)));
        await expect(setImage({ mime: 'image/png', base64: Buffer.from('not an image').toString('base64') })).rejects.toMatchObject({ code: 'bad-icon' });
        expect(await imageOnDisk()).toEqual({ light: variantOf(png(1)) });
        expect(await store.viewIconBytes(projectId, 'main', 'light', digestOf(png(1)))).not.toBeNull();
    });

    test('refuses a view that is not there or wears no mark', async () => {
        await expect(setImage(upload(png(1)), 'light', 'nope')).rejects.toMatchObject({ code: 'view-without-mark' });
    });

    test('a dark variant is chosen by the theme, falls back to light, and goes alone', async () => {
        await expect(setImage(upload(png(2)), 'dark')).rejects.toMatchObject({ code: 'bad-icon' });
        await setImage(upload(png(1)));
        await setImage(upload(png(2)), 'dark');
        expect(await imageOnDisk()).toEqual({ light: variantOf(png(1)), dark: variantOf(png(2)) });
        expect(Buffer.from((await store.viewIconBytes(projectId, 'main', 'dark', digestOf(png(2))))!.bytes).equals(png(2))).toBe(true);
        await setImage(null, 'dark');
        expect(await imageOnDisk()).toEqual({ light: variantOf(png(1)) });
        expect(Buffer.from((await store.viewIconBytes(projectId, 'main', 'dark', digestOf(png(1))))!.bytes).equals(png(1))).toBe(true);
        await setImage(null, 'light');
        expect(await imageOnDisk()).toBeNull();
    });

    test('a file replaced outside Ruimte is not served, and the next upload writes it again', async () => {
        await setImage(upload(png(1)));
        await writeFile(viewIconPathOf(documentPath, 'private', variantOf(png(1))), png(9));
        expect(await store.viewIconBytes(projectId, 'main', 'light', digestOf(png(1)))).toBeNull();
        await setImage(null);
        await setImage(upload(png(1)));
        expect(await store.viewIconBytes(projectId, 'main', 'light', digestOf(png(1)))).not.toBeNull();
    });

    test('serves nothing under another version', async () => {
        await setImage(upload(png(1)));
        expect(await store.viewIconBytes(projectId, 'main', 'light', digestOf(png(2)))).toBeNull();
    });
});

describe('undo', () => {
    test('puts back the image before, also after another client opened and closed the project', async () => {
        await setImage(upload(png(1)));
        await setImage(upload(png(2)));
        await store.closeProject(projectId, 'other');
        clock += DAY;
        await store.openProject({ projectId });
        await store.closeProject(projectId, 'other');
        await store.openProject({ projectId });
        const undone = await setImage({ restore: { light: variantOf(png(1)) }, expect: { image: { light: variantOf(png(2)) }, icon: null } });
        expect(undone.image).toEqual({ light: variantOf(png(1)) });
        expect(await imageOnDisk()).toEqual({ light: variantOf(png(1)) });
    });

    test('is refused once another client picked a mark since', async () => {
        await setImage(upload(png(1)));
        await store.mutate(projectId, (current) => ({
            content: { ...current, views: withViewIcon(current.views, 'main', { kind: 'lucide', value: 'star' })! },
            result: null
        }));
        await expect(setImage({ restore: null, expect: { image: { light: variantOf(png(1)) }, icon: null } })).rejects.toMatchObject({
            code: 'view-image-changed'
        });
        expect((await documentOnDisk(folder)).views[0]).toMatchObject({ icon: { kind: 'lucide', value: 'star' } });
    });

    test('is refused once the sweep took the image', async () => {
        await setImage(upload(png(1)));
        await setImage(upload(png(2)));
        clock += VIEW_ICON_RETENTION_MS + DAY;
        await store.closeProject(projectId, 'other');
        await store.openProject({ projectId });
        expect(await filesIn('private')).toEqual([`${digestOf(png(2))}.png`]);
        await expect(setImage({ restore: { light: variantOf(png(1)) }, expect: { image: { light: variantOf(png(2)) }, icon: null } })).rejects.toMatchObject({
            code: 'bad-icon'
        });
        expect(await imageOnDisk()).toEqual({ light: variantOf(png(2)) });
    });
});

describe('sides', () => {
    test('a failed machine binding leaves the image private and the node unbound', async () => {
        await setImage(upload(png(1)));
        const views = (await store.read(projectId)).views;
        const other = canvasView('private', {
            nodes: [{ id: 'shell', kind: 'terminal', machine: 'machine-b', title: 'Shell', x: 0, y: 0, w: 560, h: 360 }]
        });
        const bind = store.remote.bind.bind(store.remote);
        const failing = spyOn(store.remote, 'bind').mockImplementationOnce(async (...args) => {
            await bind(...args);
            throw new Error('Could not persist the binding');
        });

        try {
            await expect(store.save(projectId, await revision(), content([...views, other]), ['main'])).rejects.toThrow('Could not persist the binding');
        } finally {
            failing.mockRestore();
        }

        expect(await filesIn('shared')).toEqual([]);
        expect(await filesIn('private')).toEqual([`${digestOf(png(1))}.png`]);
        expect(store.remote.machineOf(projectId, 'shell')).toBeNull();
    });

    test('sharing a view moves its image to the shared folder, and making it private moves it back', async () => {
        await setImage(upload(png(1)));
        const views = (await store.read(projectId)).views;
        await store.save(projectId, await revision(), content(views), ['main']);
        expect(await filesIn('shared')).toEqual([`${digestOf(png(1))}.png`]);
        expect(await filesIn('private')).toEqual([]);
        await store.save(projectId, await revision(), content(views), []);
        expect(await filesIn('private')).toEqual([`${digestOf(png(1))}.png`]);
        expect(await filesIn('shared')).toEqual([]);
    });

    test('a duplicate shares the file of the view it copies', async () => {
        await setImage(upload(png(1)));
        await store.mutate(projectId, (current) => ({
            content: { ...current, views: [...current.views, { ...current.views[0]!, id: 'copy', name: 'copy' }] },
            result: null
        }));
        expect(await imageOnDisk('copy')).toEqual({ light: variantOf(png(1)) });
        expect(await filesIn('private')).toEqual([`${digestOf(png(1))}.png`]);
        await setImage(null, 'light', 'copy');
        expect(await store.viewIconBytes(projectId, 'main', 'light', digestOf(png(1)))).not.toBeNull();
    });

    test('a private duplicate of a shared view gets the file on its own side', async () => {
        await setImage(upload(png(1)));
        await store.save(projectId, await revision(), content((await store.read(projectId)).views), ['main']);
        await store.mutate(projectId, (current) => ({
            content: { ...current, views: [...current.views, { ...current.views[0]!, id: 'copy', name: 'copy' }] },
            result: null
        }));
        expect(await filesIn('private')).toEqual([`${digestOf(png(1))}.png`]);
        expect(await filesIn('shared')).toEqual([`${digestOf(png(1))}.png`]);
    });

    test('a share that stops before the write leaves the document as it was and the view its image', async () => {
        await setImage(upload(png(1)));
        const views = (await store.read(projectId)).views;
        store.closeAll();
        const failing: ProjectWriteIO = {
            ...PROJECT_WRITE_IO,
            write: async (path, ...rest) => {
                if (path === pendingWritePathOf(documentPath)) {
                    throw new Error('the disk is full');
                }
                return PROJECT_WRITE_IO.write(path, ...rest);
            }
        };
        store = newStore(failing);
        await store.openProject({ projectId });
        await expect(store.save(projectId, await revision(), content(views), ['main'])).rejects.toThrow('the disk is full');
        expect((await documentOnDisk(folder)).shared).toEqual([]);
        expect(await filesIn('shared')).toEqual([]);
        expect(await store.viewIconBytes(projectId, 'main', 'light', digestOf(png(1)))).not.toBeNull();
    });

    test('an edit from outside that shares a view copies nothing out of the private folder', async () => {
        await setImage(upload(png(1)));
        const current = await store.read(projectId);
        const rev = await revision();
        store.closeAll();
        // What a pull of a teammate's commit leaves: the view in the shared file, its image not.
        const split = splitContent(current, ['main'], rev, [], {});
        await writeFile(documentPath, serializeSharedFile(split.shared));
        await writeFile(privatePathOf(documentPath), serializePrivateFile(split.private));
        store = newStore();
        await store.openProject({ projectId });
        await store.mutate(projectId, (document) => ({ content: { ...document, name: 'renamed' }, result: null }));
        expect(await filesIn('shared')).toEqual([]);
        expect(await store.viewIconBytes(projectId, 'main', 'light', digestOf(png(1)))).toBeNull();
    });
});

describe('the sweep', () => {
    test('takes only old files no view names, at close', async () => {
        await setImage(upload(png(1)));
        await setImage(upload(png(2)));
        clock += VIEW_ICON_RETENTION_MS - 1;
        await store.closeProject(projectId, 'other');
        expect((await filesIn('private')).sort()).toEqual([`${digestOf(png(1))}.png`, `${digestOf(png(2))}.png`].sort());
        await store.openProject({ projectId });
        clock += 1;
        await store.closeProject(projectId, 'other');
        expect(await filesIn('private')).toEqual([`${digestOf(png(2))}.png`]);
    });

    test('a project deleted with its files takes both folders along', async () => {
        await setImage(upload(png(1)));
        await store.save(projectId, await revision(), content((await store.read(projectId)).views), ['main']);
        await store.delete(projectId, true);
        expect(await filesIn('shared')).toEqual([]);
        expect(await filesIn('private')).toEqual([]);
    });
});

describe('an image kept through undo, copies, failed writes and a reopen', () => {
    function mutateViews(change: (views: ProjectView[]) => ProjectView[]) {
        return store.mutate(projectId, (current) => ({ content: { ...current, views: change(current.views) }, result: null }));
    }

    test('the same light image again keeps the dark variant and the rev, and mends a damaged file', async () => {
        await setImage(upload(png(1)));
        await setImage(upload(png(2)), 'dark');
        const rev = await revision();
        await writeFile(viewIconPathOf(documentPath, 'private', variantOf(png(1))), png(9));
        expect(await setImage(upload(png(1)))).toMatchObject({ rev, image: { light: variantOf(png(1)), dark: variantOf(png(2)) } });
        expect(await revision()).toBe(rev);
        expect(await store.viewIconBytes(projectId, 'main', 'light', digestOf(png(1)))).not.toBeNull();
    });

    test('an undo puts back the symbol under the image, in the same write, and says what it replaced', async () => {
        const star = { kind: 'lucide' as const, value: 'star' };
        const rocket = { kind: 'lucide' as const, value: 'rocket' };
        await mutateViews((views) => views.map((view) => ({ ...view, icon: star })));
        await setImage(upload(png(1)));
        // Picking a symbol takes the image away, as the client does it.
        await mutateViews((views) => withViewIcon(views, 'main', rocket)!);
        const rev = await revision();
        const undone = await setImage({ restore: { light: variantOf(png(1)) }, expect: { image: null, icon: rocket }, icon: star });
        expect(undone).toEqual({ rev: rev + 1, image: { light: variantOf(png(1)) }, previous: { image: null, icon: rocket } });
        expect((await documentOnDisk(folder)).views[0]).toMatchObject({ icon: star, iconImage: { light: variantOf(png(1)) } });
    });

    test('a private copy of a shared view that changes its image undoes at once', async () => {
        await setImage(upload(png(1)));
        const [main] = (await store.read(projectId)).views;
        await store.save(projectId, await revision(), content([main!, { ...main!, id: 'copy', name: 'copy' }]), ['main']);
        await setImage(upload(png(2)), 'light', 'copy');
        expect(await filesIn('private')).toContain(`${digestOf(png(1))}.png`);
        const undone = await setImage({ restore: { light: variantOf(png(1)) }, expect: { image: { light: variantOf(png(2)) }, icon: null } }, 'light', 'copy');
        expect(undone.image).toEqual({ light: variantOf(png(1)) });
        expect(await store.viewIconBytes(projectId, 'copy', 'light', digestOf(png(1)))).not.toBeNull();
    });

    test('a removed image of a shared view leaves the shared folder at once, and an undo brings it back there', async () => {
        await setImage(upload(png(1)));
        await store.save(projectId, await revision(), content((await store.read(projectId)).views), ['main']);
        await setImage(null);
        expect(await filesIn('shared')).toEqual([]);
        expect(await filesIn('private')).toEqual([`${digestOf(png(1))}.png`]);
        await setImage({ restore: { light: variantOf(png(1)) }, expect: { image: null, icon: null } });
        expect(await filesIn('shared')).toEqual([`${digestOf(png(1))}.png`]);
        expect(await store.viewIconBytes(projectId, 'main', 'light', digestOf(png(1)))).not.toBeNull();
    });

    test('a save that gives a shared view an image only the private folder has copies nothing there', async () => {
        await setImage(upload(png(1)), 'light');
        await store.save(projectId, await revision(), content([...(await store.read(projectId)).views, canvasView('team')]), ['team']);
        const views = (await store.read(projectId)).views.map((view) => (view.id === 'team' ? { ...view, iconImage: { light: variantOf(png(1)) } } : view));
        await store.save(projectId, await revision(), content(views), ['team']);
        expect(await filesIn('shared')).toEqual([]);
        expect(await store.viewIconBytes(projectId, 'team', 'light', digestOf(png(1)))).toBeNull();
    });

    test('a verb whose write fails takes back the file it placed', async () => {
        await setImage(upload(png(1)));
        await store.save(projectId, await revision(), content((await store.read(projectId)).views), ['main']);
        expect(await filesIn('private')).toEqual([]);
        store.closeAll();
        store = newStore({
            ...PROJECT_WRITE_IO,
            write: async (path, ...rest) => {
                if (path === pendingWritePathOf(documentPath)) {
                    throw new Error('the disk is full');
                }
                return PROJECT_WRITE_IO.write(path, ...rest);
            }
        });
        await store.openProject({ projectId });
        // A private duplicate of the shared view gets the file on its own side before the write, which then fails.
        await expect(
            store.mutate(projectId, (current) => ({
                content: { ...current, views: [...current.views, { ...current.views[0]!, id: 'copy', name: 'copy' }] },
                result: null
            }))
        ).rejects.toThrow('the disk is full');
        expect(await filesIn('private')).toEqual([]);
        expect(await filesIn('shared')).toEqual([`${digestOf(png(1))}.png`]);
    });

    test('an upload whose write fails takes its new file away', async () => {
        store.closeAll();
        store = newStore({
            ...PROJECT_WRITE_IO,
            write: async (path, ...rest) => {
                if (path === pendingWritePathOf(documentPath)) {
                    throw new Error('the disk is full');
                }
                return PROJECT_WRITE_IO.write(path, ...rest);
            }
        });
        await store.openProject({ projectId });
        await expect(setImage(upload(png(1)))).rejects.toThrow('the disk is full');
        expect(await filesIn('private')).toEqual([]);
    });

    test('a verb without a revision is held to none', async () => {
        const result = await store.setViewImage({ projectId, viewId: 'main', variant: 'light', image: upload(png(1)) });
        expect(result.rev).toBe(2);
    });

    test('opening a project whose file is missing sweeps nothing', async () => {
        await setImage(upload(png(1)));
        await setImage(upload(png(2)));
        clock += VIEW_ICON_RETENTION_MS + DAY;
        store.closeAll();
        await writeFile(documentPath, '{ not json');
        store = newStore();
        await store.openProject({ folder });
        expect((await filesIn('private')).sort()).toEqual([`${digestOf(png(1))}.png`, `${digestOf(png(2))}.png`].sort());
    });

    test('opening a project whose private file was set aside sweeps nothing', async () => {
        await setImage(upload(png(1)));
        clock += VIEW_ICON_RETENTION_MS + DAY;
        store.closeAll();
        await writeFile(privatePathOf(documentPath), '{ not json');
        store = newStore();
        await store.openProject({ folder });
        expect(await filesIn('private')).toEqual([`${digestOf(png(1))}.png`]);
    });

    test('an icon of a project nobody has open is served from the index', async () => {
        await setImage(upload(png(1)));
        await store.closeProject(projectId, 'other');
        const served = await store.viewIconBytes(projectId, 'main', 'light', digestOf(png(1)));
        expect(Buffer.from(served!.bytes).equals(png(1))).toBe(true);
    });
});
