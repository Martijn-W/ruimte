import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { SAVE_FILE_NAME_MAX_BYTES } from '@ruimte/contracts/extension-client';
import { createSaveDialog, SAVE_STREAM_PIECE_MAX, saveDialogFilters, SaveStreams } from './save-streams';

const WINDOW = 1;
const OTHER_WINDOW = 2;

let folder: string;
let streams: SaveStreams;

beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'ruimte-save-streams-'));
    streams = new SaveStreams();
});

afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
});

function bytes(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

describe('the page that opened a save dialog', () => {
    test('a reload cancels every pending dialog from the old page and leaves the new one usable', async () => {
        const begin = createSaveDialog(streams);
        const contents = Object.assign(new EventEmitter(), { id: WINDOW, isDestroyed: () => false });
        const choice = Promise.withResolvers<string>();
        const first = begin(contents, () => choice.promise);
        const second = begin(contents, () => choice.promise);
        contents.emit('did-navigate');
        const current = await begin(contents, async () => join(folder, 'current.zip'));
        choice.resolve(join(folder, 'old.zip'));

        expect(await first).toBeNull();
        expect(await second).toBeNull();
        expect(contents.listenerCount('did-navigate')).toBe(1);
        expect(contents.listenerCount('destroyed')).toBe(1);

        if (current === null) {
            throw new Error('The new page could not save');
        }

        await streams.end(WINDOW, current);
        expect(await readdir(folder)).toEqual(['current.zip']);
    });

    test('closing the window cancels its pending choice and opens no more dialogs', async () => {
        const begin = createSaveDialog(streams);
        let destroyed = false;
        const contents = Object.assign(new EventEmitter(), { id: WINDOW, isDestroyed: () => destroyed });
        const choice = Promise.withResolvers<string>();
        const pending = begin(contents, () => choice.promise);
        destroyed = true;
        contents.emit('destroyed');
        choice.resolve(join(folder, 'old.zip'));

        expect(await pending).toBeNull();
        expect(
            await begin(contents, async () => {
                throw new Error('Should not ask for a path');
            })
        ).toBeNull();
        expect(await readdir(folder)).toEqual([]);
    });
});

describe('a save in pieces', () => {
    test('closing a window while a file opens leaves no partial file', async () => {
        const beginning = streams.begin(WINDOW, join(folder, 'build.zip'));
        const [begun, aborted] = await Promise.allSettled([beginning, streams.abortOwner(WINDOW)]);

        expect(aborted.status).toBe('fulfilled');
        expect(await readdir(folder)).toEqual([]);
        expect(begun.status).toBe('rejected');
    });

    test('a failed piece prevents a queued end from replacing an existing file', async () => {
        const target = join(folder, 'build.zip');
        await writeFile(target, 'previous');

        const failing = new SaveStreams(async (path) => {
            const file = await open(path, 'wx');

            return {
                close: () => file.close(),
                async writeFile() {
                    await file.writeFile('partial');

                    throw new Error('Out of space');
                }
            };
        });

        const id = await failing.begin(WINDOW, target);
        const [written, ended] = await Promise.allSettled([failing.write(WINDOW, id, bytes('piece')), failing.end(WINDOW, id)]);

        expect(written.status).toBe('rejected');
        expect(ended.status).toBe('rejected');
        expect(await readFile(target, 'utf8')).toBe('previous');
        expect(await readdir(folder)).toEqual(['build.zip']);
    });

    test('writes beside the target and takes its name only at the end', async () => {
        const target = join(folder, 'build.zip');
        const id = await streams.begin(WINDOW, target);
        await Promise.all([streams.write(WINDOW, id, bytes('one ')), streams.write(WINDOW, id, bytes('two ')), streams.write(WINDOW, id, bytes('three'))]);

        const before = await readdir(folder);
        expect(before).toHaveLength(1);
        expect(before[0]).toStartWith('.build.zip.');
        expect(before[0]).toEndWith('.part');

        expect(await streams.end(WINDOW, id)).toBe(target);
        expect(await readdir(folder)).toEqual(['build.zip']);
        expect(await readFile(target, 'utf8')).toBe('one two three');
    });

    test('an abort leaves nothing behind, and the id is gone after it', async () => {
        const id = await streams.begin(WINDOW, join(folder, 'build.zip'));
        await streams.write(WINDOW, id, bytes('half'));
        await streams.abort(WINDOW, id);
        expect(await readdir(folder)).toEqual([]);
        expect(() => streams.write(WINDOW, id, bytes('more'))).toThrow('No such save');
    });

    test('a failed close is reported and the partial file is still removed', async () => {
        const failing = new SaveStreams(async (path) => {
            const file = await open(path, 'wx');

            return {
                writeFile: file.writeFile.bind(file),
                async close() {
                    await file.close();

                    throw new Error('Close failed');
                }
            };
        });

        const id = await failing.begin(WINDOW, join(folder, 'build.zip'));

        await expect(failing.abort(WINDOW, id)).rejects.toThrow('Close failed');
        expect(await readdir(folder)).toEqual([]);
    });

    test('a window that goes takes its own saves along and leaves the others', async () => {
        const mine = await streams.begin(WINDOW, join(folder, 'mine.zip'));
        const theirs = await streams.begin(OTHER_WINDOW, join(folder, 'theirs.zip'));
        await streams.write(WINDOW, mine, bytes('a'));
        await streams.write(OTHER_WINDOW, theirs, bytes('b'));

        await streams.abortOwner(WINDOW);
        await streams.end(OTHER_WINDOW, theirs);
        expect(await readdir(folder)).toEqual(['theirs.zip']);
    });

    test('an id answers only the window that began it', async () => {
        const target = join(folder, 'build.zip');
        const id = await streams.begin(WINDOW, target);
        expect(() => streams.write(OTHER_WINDOW, id, bytes('x'))).toThrow('No such save');
        await expect(streams.end(OTHER_WINDOW, id)).rejects.toThrow('No such save');
        await streams.abort(OTHER_WINDOW, id);

        await streams.write(WINDOW, id, bytes('kept'));
        await streams.end(WINDOW, id);
        expect(await readFile(target, 'utf8')).toBe('kept');
    });

    test('a piece over the bound is refused and ends the save', async () => {
        const id = await streams.begin(WINDOW, join(folder, 'build.zip'));
        await streams.write(WINDOW, id, new Uint8Array(SAVE_STREAM_PIECE_MAX));
        await expect(streams.write(WINDOW, id, new Uint8Array(SAVE_STREAM_PIECE_MAX + 1))).rejects.toThrow('at most');
        expect(await readdir(folder)).toEqual([]);
        expect(() => streams.write(WINDOW, id, bytes('more'))).toThrow('No such save');
    });
});

describe('the hidden file of a save', () => {
    test('stays within a name of 255 bytes for the longest name an extension may suggest', async () => {
        const created: string[] = [];
        const hidden = new SaveStreams(async (path) => {
            created.push(path);

            return { close: async () => {}, writeFile: async () => {} };
        });
        const name = `${'é'.repeat((SAVE_FILE_NAME_MAX_BYTES - 4) / 2)}.txt`;
        expect(new TextEncoder().encode(name).length).toBe(SAVE_FILE_NAME_MAX_BYTES);

        await hidden.begin(WINDOW, join(folder, name));

        expect(created).toHaveLength(1);
        expect(new TextEncoder().encode(basename(created[0] ?? '')).length).toBeLessThanOrEqual(255);
    });
});

describe('the filter of a save dialog', () => {
    test('filters on the extension of the suggested name', () => {
        expect(saveDialogFilters('drawing.svg', 'image/svg+xml')).toEqual([{ name: 'image/svg+xml', extensions: ['svg'] }]);
        expect(saveDialogFilters('archive.tar.gz', 'application/gzip')).toEqual([{ name: 'application/gzip', extensions: ['gz'] }]);
    });

    test.each([['README'], ['Notes v1.2 final'], ['.bashrc'], ['report.'], ['data.not-an-ext']])('has no filter for %p, which has no extension', (name) => {
        expect(saveDialogFilters(name, 'text/plain')).toEqual([]);
    });
});
