import { describe, expect, test } from 'bun:test';
import { FS_WRITE_MAX_BYTES } from '@ruimte/contracts';
import type { Timers } from '../timers.ts';
import { MAX_UPLOAD_BYTES_PER_CLIENT, UPLOAD_IDLE_MS, Uploads, uploadedText } from './uploads.ts';

/* Timers a test runs by hand: each waits until `pass` moves past it. */
function manualTimers(): Timers & { pass(ms: number): void } {
    let now = 0;
    const waiting = new Set<{ at: number; run: () => void }>();

    return {
        set: (run, ms) => {
            const timer = { at: now + ms, run };

            waiting.add(timer);

            return () => void waiting.delete(timer);
        },
        pass: (ms) => {
            now += ms;

            for (const timer of [...waiting]) {
                if (timer.at <= now) {
                    waiting.delete(timer);
                    timer.run();
                }
            }
        }
    };
}

const piece = (bytes: number[]) => Buffer.from(bytes).toString('base64');

describe('uploads', () => {
    test('hand back the bytes as they came, without reading them as text', () => {
        const uploads = new Uploads<string>(manualTimers(), () => 'one');
        const id = uploads.start('a', 3, 'target');

        uploads.piece('a', id, 0, piece([0xff, 0x00, 0x80]));

        expect(uploads.finish('a', id)).toEqual({ target: 'target', bytes: Uint8Array.from([0xff, 0x00, 0x80]) });
        expect(() => uploadedText(Uint8Array.from([0xff]))).toThrow(expect.objectContaining({ code: 'not-text' }));
    });

    test('finish an empty upload without a piece', () => {
        const uploads = new Uploads<string>(manualTimers(), () => 'one');

        expect(uploads.finish('a', uploads.start('a', 0, 'empty')).bytes.byteLength).toBe(0);
    });

    test('go after a while without a piece, and a piece keeps one alive', () => {
        const timers = manualTimers();
        const uploads = new Uploads<string>(timers, () => 'one');
        const quiet = uploads.start('a', 2, 'quiet');
        const busy = uploads.start('a', 2, 'busy');

        timers.pass(UPLOAD_IDLE_MS - 1);
        uploads.piece('a', busy, 0, piece([1]));
        timers.pass(1);

        expect(() => uploads.piece('a', quiet, 0, piece([1]))).toThrow(expect.objectContaining({ code: 'upload-gone' }));
        uploads.piece('a', busy, 1, piece([2]));
        expect(uploads.finish('a', busy).bytes).toEqual(Uint8Array.from([1, 2]));
    });

    test("go with their client, and leave another client's alone", () => {
        const uploads = new Uploads<string>(manualTimers(), () => 'one');
        const mine = uploads.start('a', 1, 'mine');
        const theirs = uploads.start('b', 1, 'theirs');

        uploads.drop('a');

        expect(uploads.heldBy('a')).toBe(0);
        expect(() => uploads.finish('a', mine)).toThrow(expect.objectContaining({ code: 'upload-gone' }));
        expect(uploads.heldBy('b')).toBe(1);
        expect(() => uploads.finish('a', theirs)).toThrow(expect.objectContaining({ code: 'upload-gone' }));
    });

    test("hold one client to a total, pushing out its own oldest and never another client's", () => {
        const uploads = new Uploads<string>(manualTimers(), () => 'one');
        const other = uploads.start('b', FS_WRITE_MAX_BYTES, 'other');
        const first = uploads.start('a', FS_WRITE_MAX_BYTES, 'first');

        uploads.start('a', FS_WRITE_MAX_BYTES, 'second');
        uploads.start('a', FS_WRITE_MAX_BYTES, 'third');

        expect(uploads.heldBy('a')).toBeLessThanOrEqual(MAX_UPLOAD_BYTES_PER_CLIENT);
        expect(() => uploads.finish('a', first)).toThrow(expect.objectContaining({ code: 'upload-gone' }));
        expect(uploads.heldBy('b')).toBe(FS_WRITE_MAX_BYTES);
        expect(() => uploads.piece('b', other, 0, piece([1]))).not.toThrow();
    });

    test('hold one client to a number of uploads', () => {
        const uploads = new Uploads<string>(manualTimers(), () => 'one');
        const ids = Array.from({ length: 5 }, (_, i) => uploads.start('a', 1, `upload-${i}`));

        expect(uploads.heldBy('a')).toBe(4);
        expect(() => uploads.finish('a', ids[0]!)).toThrow(expect.objectContaining({ code: 'upload-gone' }));
    });

    test('keep a budget per pool, so a batch of bytes never pushes out a save of text', () => {
        const uploads = new Uploads<string>(manualTimers(), (target) => target.split(':')[0]!);
        const save = uploads.start('a', FS_WRITE_MAX_BYTES, 'text:notes.md');

        for (let i = 0; i < 5; i++) {
            uploads.start('a', FS_WRITE_MAX_BYTES, `bytes:export-${i}.pdf`);
        }

        expect(() => uploads.piece('a', save, 0, piece([1]))).not.toThrow();
        expect(uploads.heldBy('a')).toBe(FS_WRITE_MAX_BYTES + MAX_UPLOAD_BYTES_PER_CLIENT);
    });
});
