import { expect, test } from 'bun:test';
import * as client from '@ruimte/extension/client';
import { createTestHost } from '@ruimte/extension/testing';

const PERMISSIONS = { 'files.read': 'Reads exports', 'files.write': 'Writes exports' };

test('a test host hands bytes over as they are, each side with a copy of its own', async () => {
    const written: { path: string; bytes: Uint8Array; options: { replace: boolean } }[] = [];
    const served = Uint8Array.from([0xff, 0x00, 0x80]);

    await createTestHost({
        manifest: { permissions: PERMISSIONS },
        project: { folder: '/work/a' },
        answers: {
            'files.readBytes': (path) => (path === 'report.pdf' ? served : new Uint8Array()),
            'files.writeBytes': (path, bytes, options) => {
                written.push({ path, bytes, options });
            }
        }
    });

    const read = await client.files.readBytes('report.pdf');

    expect(read).toEqual({ ok: true, value: Uint8Array.from([0xff, 0x00, 0x80]) });

    // The extension changing what it read leaves what the machine has alone.
    if (read.ok) {
        read.value[0] = 1;
    }

    expect(served[0]).toBe(0xff);

    const bytes = Uint8Array.from([1, 2, 3]);
    const write = client.files.writeBytes('export/report.pdf', bytes, { replace: true });

    bytes.fill(0);

    expect(await write).toEqual({ ok: true, value: undefined });
    expect(await client.files.writeBytes('export/new.pdf', new Uint8Array())).toEqual({ ok: true, value: undefined });
    expect(written).toEqual([
        { path: 'export/report.pdf', bytes: Uint8Array.from([1, 2, 3]), options: { replace: true } },
        { path: 'export/new.pdf', bytes: new Uint8Array(), options: { replace: false } }
    ]);
});

test('a test host answers unavailable for bytes no answer gives, and limit for more than one read carries', async () => {
    await createTestHost({
        manifest: { permissions: PERMISSIONS },
        project: { folder: '/work/a' },
        answers: { 'files.readBytes': () => new Uint8Array(32 * 1024 * 1024 + 1) }
    });

    expect(await client.files.readBytes('huge.bin')).toMatchObject({ ok: false, error: { code: 'limit' } });
    expect(await client.files.writeBytes('a.bin', Uint8Array.from([1]))).toMatchObject({ ok: false, error: { code: 'unavailable' } });
});
