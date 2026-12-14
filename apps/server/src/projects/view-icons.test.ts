import { beforeEach, describe, expect, test } from 'bun:test';
import { lstat, mkdir, readdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ProjectView } from '@ruimte/contracts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { documentPathInFolder, privateDirOf } from './project-files.ts';
import { ICON_MAX_BYTES } from './project-identity.ts';
import {
    VIEW_ICON_RETENTION_MS,
    decodeViewIcon,
    letGoViewIcons,
    placeViewIcons,
    readViewIcon,
    servedViewIcon,
    storedImageOf,
    sweepViewIcons,
    viewIconKeys,
    viewIconPathOf,
    writeViewIcon,
    unplaceViewIcons,
    viewIconsDirOf,
    type DecodedViewIcon
} from './view-icons.ts';

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// A fixed moment; the files' own stamps are set from it, never from the wall clock.
const NOW = 1_800_000_000_000;

function png(fill: number, size = 32): Buffer {
    const bytes = Buffer.alloc(size, fill);
    bytes.set(PNG_HEAD, 0);
    return bytes;
}

function upload(bytes: Uint8Array): DecodedViewIcon {
    return decodeViewIcon(Buffer.from(bytes).toString('base64'));
}

function canvas(id: string, image?: DecodedViewIcon, dark?: DecodedViewIcon): ProjectView {
    return {
        id,
        kind: 'canvas',
        name: id,
        nodes: [],
        texts: [],
        edges: [],
        layouts: [],
        ...(image ? { iconImage: { light: image.variant, ...(dark ? { dark: dark.variant } : {}) } } : {})
    } as ProjectView;
}

const newHome = tempHomes('ruimte-view-icons-');
let folder: string;
let documentPath: string;

beforeEach(async () => {
    folder = join(await newHome(), 'repo');
    documentPath = documentPathInFolder(folder);
    await mkdir(dirname(documentPath), { recursive: true });
});

async function stamp(path: string, at: number): Promise<void> {
    await utimes(path, new Date(at), new Date(at));
}

describe('decodeViewIcon', () => {
    test('takes an image up to the cap and names it by its digest and sniffed type', () => {
        const decoded = upload(png(1, ICON_MAX_BYTES));
        expect(decoded.mime).toBe('image/png');
        expect(decoded.variant.ext).toBe('png');
        expect(decoded.variant.digest).toMatch(/^[0-9a-f]{64}$/);
    });

    test('refuses one byte over the cap, nothing, text that is not base64 and bytes that are no image', () => {
        expect(() => upload(png(1, ICON_MAX_BYTES + 1))).toThrow('larger than 256 KB');
        expect(() => decodeViewIcon('')).toThrow('empty');
        expect(() => decodeViewIcon('not base64!')).toThrow('not base64');
        expect(() => decodeViewIcon(Buffer.from('just some text').toString('base64'))).toThrow('not a PNG');
    });

    test('refuses a text too long for the cap before decoding it', () => {
        expect(() => decodeViewIcon('A'.repeat(Math.ceil(ICON_MAX_BYTES / 3) * 4 + 4))).toThrow('larger than 256 KB');
    });

    test('reads the type from the bytes, so the machine picks the extension', () => {
        const svg = upload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8" /></svg>'));
        expect(svg.variant.ext).toBe('svg');
    });
});

describe('the files of a view', () => {
    test('a written file reads back, on its own side only', async () => {
        const image = upload(png(2));
        await writeViewIcon(documentPath, 'private', image);
        expect((await readViewIcon(documentPath, 'private', image.variant))?.mime).toBe('image/png');
        expect(await readViewIcon(documentPath, 'shared', image.variant)).toBeNull();
        expect(viewIconPathOf(documentPath, 'private', image.variant)).toContain(join('.ruimte', 'private', 'view-icons'));
    });

    test('a file replaced outside Ruimte under the digest is no image, and the next upload writes it again', async () => {
        const image = upload(png(3));
        await writeViewIcon(documentPath, 'shared', image);
        const path = viewIconPathOf(documentPath, 'shared', image.variant);
        await writeFile(path, png(4));
        expect(await readViewIcon(documentPath, 'shared', image.variant)).toBeNull();
        await writeViewIcon(documentPath, 'shared', image);
        expect(await readViewIcon(documentPath, 'shared', image.variant)).not.toBeNull();
    });

    test('a symlink out of the project folder is refused', async () => {
        const image = upload(png(5));
        const outside = join(dirname(folder), 'outside.png');
        await writeFile(outside, png(5));
        const path = viewIconPathOf(documentPath, 'shared', image.variant);
        await mkdir(dirname(path), { recursive: true });
        await symlink(outside, path);
        expect(await readViewIcon(documentPath, 'shared', image.variant)).toBeNull();
    });

    test('serves the variant of the theme, falls back to light, and only under the digest asked for', async () => {
        const light = upload(png(6));
        const dark = upload(png(7));
        await writeViewIcon(documentPath, 'shared', light);
        await writeViewIcon(documentPath, 'shared', dark);
        const both = { light: light.variant, dark: dark.variant };
        expect(await servedViewIcon(documentPath, both, 'shared', 'dark', dark.variant.digest)).toEqual({ bytes: dark.bytes, mime: 'image/png' });
        expect(await servedViewIcon(documentPath, both, 'shared', 'dark', light.variant.digest)).toBeNull();
        expect(await servedViewIcon(documentPath, { light: light.variant }, 'shared', 'dark', light.variant.digest)).toEqual({
            bytes: light.bytes,
            mime: 'image/png'
        });
    });
});

describe('placing and letting go', () => {
    const sides = (views: ProjectView[], shared: string[] = []) => ({ views, shared });

    test('a view that is shared takes its file along, and the private side lets go of it at once', async () => {
        const image = upload(png(8));
        await writeViewIcon(documentPath, 'private', image);
        const before = sides([canvas('a', image)]);
        const after = sides([canvas('a', image)], ['a']);
        expect(await placeViewIcons(documentPath, before, after, new Set(['a']))).toEqual([{ side: 'shared', variant: image.variant }]);
        expect(await readViewIcon(documentPath, 'shared', image.variant)).not.toBeNull();
        await letGoViewIcons(documentPath, before, after, NOW);
        expect(await readViewIcon(documentPath, 'private', image.variant)).toBeNull();
    });

    test('a shared view that only gets another image copies nothing out of the private folder', async () => {
        const image = upload(png(15));
        await writeViewIcon(documentPath, 'private', image);
        const placed = await placeViewIcons(documentPath, sides([canvas('a')], ['a']), sides([canvas('a', image)], ['a']), new Set());
        expect(placed).toEqual([]);
        expect(await readViewIcon(documentPath, 'shared', image.variant)).toBeNull();
    });

    test('a file a failed write placed is taken away again', async () => {
        const image = upload(png(16));
        await writeViewIcon(documentPath, 'private', image);
        const placed = await placeViewIcons(documentPath, sides([canvas('a', image)]), sides([canvas('a', image)], ['a']), new Set(['a']));
        await unplaceViewIcons(documentPath, placed);
        expect(await readdir(viewIconsDirOf(documentPath, 'shared'))).toEqual([]);
        expect(await readViewIcon(documentPath, 'private', image.variant)).not.toBeNull();
    });

    test('a dark variant that cannot be placed takes back the light one too', async () => {
        const light = upload(png(1));
        const dark = upload(png(2));
        const views = [canvas('a', light, dark)];
        await writeViewIcon(documentPath, 'private', light);
        await writeViewIcon(documentPath, 'private', dark);
        await mkdir(viewIconPathOf(documentPath, 'shared', dark.variant), { recursive: true });

        await expect(placeViewIcons(documentPath, sides(views), sides(views, ['a']), new Set(['a']))).rejects.toThrow();

        expect(await readViewIcon(documentPath, 'shared', light.variant)).toBeNull();
        expect(await readViewIcon(documentPath, 'private', light.variant)).not.toBeNull();
        expect(await readViewIcon(documentPath, 'private', dark.variant)).not.toBeNull();
    });

    test('a duplicate on the same side shares the file and copies nothing', async () => {
        const image = upload(png(9));
        await writeViewIcon(documentPath, 'shared', image);
        const after = sides([canvas('a', image), canvas('b', image)], ['a', 'b']);
        expect(viewIconKeys(after.views, after.shared).size).toBe(1);
        expect(await placeViewIcons(documentPath, sides([canvas('a', image)], ['a']), after, new Set())).toEqual([]);
        expect(await readdir(viewIconsDirOf(documentPath, 'shared'))).toHaveLength(1);
    });

    test('a shared file no shared view wears leaves the shared folder and waits on the private side', async () => {
        const image = upload(png(10));
        await writeViewIcon(documentPath, 'shared', image);
        await letGoViewIcons(documentPath, sides([canvas('a', image)], ['a']), sides([canvas('a')], ['a']), NOW);
        expect(await readdir(viewIconsDirOf(documentPath, 'shared'))).toEqual([]);
        const kept = viewIconPathOf(documentPath, 'private', image.variant);
        expect((await lstat(kept)).mtimeMs).toBe(NOW);
        await sweepViewIcons(documentPath, [canvas('a')], ['a'], NOW + VIEW_ICON_RETENTION_MS - 1);
        expect(await readViewIcon(documentPath, 'private', image.variant)).not.toBeNull();
        await sweepViewIcons(documentPath, [canvas('a')], ['a'], NOW + VIEW_ICON_RETENTION_MS);
        expect(await readViewIcon(documentPath, 'private', image.variant)).toBeNull();
    });

    test('a private copy of a shared view that changes its image keeps the old file for an undo', async () => {
        const first = upload(png(17));
        const second = upload(png(18));
        await writeViewIcon(documentPath, 'shared', first);
        await writeViewIcon(documentPath, 'private', first);
        await writeViewIcon(documentPath, 'private', second);
        const before = sides([canvas('s', first), canvas('p', first)], ['s']);
        const after = sides([canvas('s', first), canvas('p', second)], ['s']);
        await letGoViewIcons(documentPath, before, after, NOW);
        expect(await readViewIcon(documentPath, 'private', first.variant)).not.toBeNull();
        expect(await readViewIcon(documentPath, 'shared', first.variant)).not.toBeNull();
    });
});

describe('the managed folders', () => {
    test('an upload through a symlinked folder writes nothing outside the project and is refused', async () => {
        const outside = join(dirname(folder), 'elsewhere');
        await mkdir(outside);
        await symlink(outside, viewIconsDirOf(documentPath, 'shared'));
        await expect(writeViewIcon(documentPath, 'shared', upload(png(19)))).rejects.toMatchObject({ code: 'project-invalid' });
        expect(await readdir(outside)).toEqual([]);
    });

    test('a symlink from one side to the other is no managed folder either', async () => {
        const image = upload(png(20));
        await writeViewIcon(documentPath, 'private', image);
        await symlink(viewIconsDirOf(documentPath, 'private'), viewIconsDirOf(documentPath, 'shared'));
        expect(await readViewIcon(documentPath, 'shared', image.variant)).toBeNull();
        await expect(writeViewIcon(documentPath, 'shared', image)).rejects.toMatchObject({ code: 'project-invalid' });
    });

    test('the sweep leaves the files behind a symlinked folder alone', async () => {
        const outside = join(dirname(folder), 'elsewhere');
        await mkdir(outside);
        const old = join(outside, `${'b'.repeat(64)}.png`);
        await writeFile(old, png(21));
        await stamp(old, NOW - 2 * VIEW_ICON_RETENTION_MS);
        await mkdir(privateDirOf(documentPath), { recursive: true });
        await symlink(outside, viewIconsDirOf(documentPath, 'private'));
        await sweepViewIcons(documentPath, [], [], NOW);
        expect(await readdir(outside)).toEqual([`${'b'.repeat(64)}.png`]);
    });
});

describe('sweepViewIcons', () => {
    test('removes only old files nobody names, in the two folders Ruimte keeps', async () => {
        const kept = upload(png(11));
        const loose = upload(png(12));
        const otherSide = upload(png(13));
        await writeViewIcon(documentPath, 'shared', kept);
        await writeViewIcon(documentPath, 'shared', loose);
        await writeViewIcon(documentPath, 'shared', otherSide);
        const dir = dirname(viewIconPathOf(documentPath, 'shared', kept.variant));
        const person = join(dir, 'notes.txt');
        await writeFile(person, 'mine');
        for (const name of await readdir(dir)) {
            await stamp(join(dir, name), NOW - 2 * VIEW_ICON_RETENTION_MS);
        }
        // `otherSide` is named, but by a private view, so the shared copy is nobody's.
        await sweepViewIcons(documentPath, [canvas('a', kept), canvas('b', otherSide)], ['a'], NOW);
        expect((await readdir(dir)).sort()).toEqual([`${kept.variant.digest}.png`, 'notes.txt'].sort());
    });

    test('a file under a digest name with an extension this machine never writes stays', async () => {
        await writeViewIcon(documentPath, 'shared', upload(png(22)));
        const stray = join(viewIconsDirOf(documentPath, 'shared'), `${'c'.repeat(64)}.txt`);
        await writeFile(stray, 'a note');
        await stamp(stray, NOW - 2 * VIEW_ICON_RETENTION_MS);
        await sweepViewIcons(documentPath, [], [], NOW);
        expect(await readdir(viewIconsDirOf(documentPath, 'shared'))).toContain(`${'c'.repeat(64)}.txt`);
        expect(await readViewIcon(documentPath, 'shared', { digest: 'c'.repeat(64), ext: 'txt' })).toBeNull();
    });

    test('a view of a kind this version cannot read still holds its file', async () => {
        const image = upload(png(14));
        await writeViewIcon(documentPath, 'private', image);
        await stamp(viewIconPathOf(documentPath, 'private', image.variant), NOW - 2 * VIEW_ICON_RETENTION_MS);
        const unknown = {
            id: 'x',
            kind: 'unknown',
            name: 'x',
            raw: { id: 'x', kind: 'future', iconImage: { light: image.variant } }
        } as unknown as ProjectView;
        expect(storedImageOf(unknown)).toEqual({ light: image.variant });
        await sweepViewIcons(documentPath, [unknown], [], NOW);
        expect(await readViewIcon(documentPath, 'private', image.variant)).not.toBeNull();
    });

    test('a project without either folder sweeps nothing', async () => {
        await sweepViewIcons(documentPath, [], [], NOW);
    });
});
