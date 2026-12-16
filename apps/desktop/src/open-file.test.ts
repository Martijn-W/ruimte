import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFileFilters, parseOpenFileRequest, readPickedFile } from './open-file';

let folder: string;

beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'ruimte-open-file-'));
});

afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
});

describe('the request for a file an extension asks for', () => {
    test('takes extensions without a dot, and none for every file', () => {
        expect(parseOpenFileRequest({ extensions: ['md', 'PNG'] })).toEqual({ extensions: ['md', 'PNG'] });
        expect(parseOpenFileRequest({})).toEqual({ extensions: [] });
    });

    test.each([
        [null],
        ['md'],
        [{ extensions: '.md' }],
        [{ extensions: ['.md'] }],
        [{ extensions: ['m d'] }],
        [{ extensions: Array.from({ length: 17 }, () => 'md') }]
    ])('refuses %p', (request) => {
        expect(() => parseOpenFileRequest(request)).toThrow();
    });

    test('filters on the extensions asked for, and shows every file without them', () => {
        expect(openFileFilters(['md', 'markdown'])).toEqual([{ name: 'MD, MARKDOWN', extensions: ['md', 'markdown'] }]);
        expect(openFileFilters([])).toEqual([]);
    });
});

describe('the file a person picked', () => {
    test('is read whole, bytes as they are', async () => {
        const bytes = new Uint8Array([0, 255, 1, 254, 0x89, 0x50, 0x4e, 0x47]);
        await writeFile(join(folder, 'logo.png'), bytes);

        const opened = await readPickedFile(join(folder, 'logo.png'), 1024);

        expect(opened).toEqual({ kind: 'file', name: 'logo.png', path: join(folder, 'logo.png'), bytes });
    });

    test('reads an empty file as no bytes', async () => {
        await writeFile(join(folder, 'empty.txt'), '');

        expect(await readPickedFile(join(folder, 'empty.txt'), 1024)).toEqual({
            kind: 'file',
            name: 'empty.txt',
            path: join(folder, 'empty.txt'),
            bytes: new Uint8Array()
        });
    });

    test('reads a file of exactly the bound, and refuses one byte more', async () => {
        await writeFile(join(folder, 'exact.bin'), new Uint8Array(16));
        await writeFile(join(folder, 'over.bin'), new Uint8Array(17));

        expect(await readPickedFile(join(folder, 'exact.bin'), 16)).toMatchObject({ kind: 'file', bytes: new Uint8Array(16) });
        expect(await readPickedFile(join(folder, 'over.bin'), 16)).toEqual({ kind: 'too-large', name: 'over.bin', limit: 16 });
    });

    test('reads a file across several pieces in order', async () => {
        const bytes = new Uint8Array(1024 * 1024 * 2 + 3).map((_, index) => index % 251);
        await writeFile(join(folder, 'large.bin'), bytes);

        const opened = await readPickedFile(join(folder, 'large.bin'), 4 * 1024 * 1024);

        expect(opened.kind).toBe('file');
        expect(opened.kind === 'file' && Buffer.from(opened.bytes).equals(Buffer.from(bytes))).toBe(true);
    });

    // Windows makes a symbolic link only with a privilege a CI runner lacks.
    test.skipIf(process.platform === 'win32')('reads nothing through a link, also one to a regular file', async () => {
        await writeFile(join(folder, 'real.txt'), 'secret');
        await symlink(join(folder, 'real.txt'), join(folder, 'link.txt'));

        expect(await readPickedFile(join(folder, 'link.txt'), 1024)).toEqual({ kind: 'not-a-file', name: 'link.txt' });
    });

    test('reads no folder', async () => {
        await mkdir(join(folder, 'docs'));

        expect(await readPickedFile(join(folder, 'docs'), 1024)).toEqual({ kind: 'not-a-file', name: 'docs' });
    });

    test('answers unreadable for a file that went after the dialog', async () => {
        expect(await readPickedFile(join(folder, 'gone.txt'), 1024)).toEqual({ kind: 'unreadable', name: 'gone.txt' });
    });

    // Root reads a file of any mode, so the refusal shows only to a person.
    test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('answers unreadable for a file the shell may not read', async () => {
        await writeFile(join(folder, 'locked.txt'), 'secret');
        await chmod(join(folder, 'locked.txt'), 0o000);

        expect(await readPickedFile(join(folder, 'locked.txt'), 1024)).toEqual({ kind: 'unreadable', name: 'locked.txt' });
    });
});
