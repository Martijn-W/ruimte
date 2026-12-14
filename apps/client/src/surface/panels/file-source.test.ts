import { afterEach, expect, spyOn, test } from 'bun:test';
import { BYTES_CHUNK_MAX, BYTES_REPLY_MAX_BYTES, type BytesReadPayload } from '@ruimte/contracts';
import { useEndpoints, type Endpoint } from '@/state/endpoints';
import { pool } from '@/transport';
import { DormantTransport } from '@/transport/dormant-transport';
import { fileSource, readSourceBytes } from './file-source';

const MB = 1024 * 1024;
const file = fileSource('/work/scene.glb');
const version = { size: 34 * MB + 1, mtime: 1 };
const studio: Endpoint = {
    id: 'model-test',
    label: 'Studio',
    httpBaseUrl: 'http://localhost:4210',
    wsBaseUrl: 'ws://localhost:4210',
    reachability: 'loopback',
    daemonId: 'studio',
    daemonPublicKey: null
};

afterEach(() => {
    useEndpoints.getState().remove(studio.id);
});

test('a local model over 32 MiB loads from the file route', async () => {
    useEndpoints.getState().add(studio);
    const bytes = new Uint8Array(version.size);
    bytes.set([0x67, 0x6c, 0x54, 0x46, 2]);
    bytes[version.size - 1] = 17;
    const fetch = spyOn(globalThis, 'fetch').mockResolvedValue(new Response(bytes, { headers: { 'content-length': String(version.size) } }));
    try {
        const body = new Uint8Array(await readSourceBytes(studio.id, file, version));
        expect(body.byteLength).toBe(version.size);
        expect(body[0]).toBe(0x67);
        expect(body.at(-1)).toBe(17);
        expect(String(fetch.mock.calls[0]![0])).toContain('/fs/file?path=');
    } finally {
        fetch.mockRestore();
    }
});

test('a remote model over 32 MiB fills three binary slots without exceeding the output gate', async () => {
    useEndpoints.getState().add({ ...studio, reachability: 'lan', direct: true });
    let requests = 0;
    let active = 0;
    let peak = 0;
    const readBytes = async ({ offset, length }: BytesReadPayload) => {
        requests += 1;
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active -= 1;
        const bytes = new Uint8Array(Math.min(version.size - offset, length));
        bytes[0] = offset / BYTES_CHUNK_MAX;
        return { binary: true as const, offset, size: version.size, version: 'v', mime: 'model/gltf-binary', bytes };
    };
    const peek = spyOn(pool, 'peek').mockReturnValue(Object.assign(new DormantTransport(), { readBytes }));
    try {
        const body = new Uint8Array(await readSourceBytes(studio.id, file, version));
        expect(body.length).toBe(version.size);
        expect(body.at(-1)).toBe(Math.floor(version.size / BYTES_CHUNK_MAX));
        expect(requests).toBe(Math.ceil(version.size / BYTES_CHUNK_MAX));
        expect(peak).toBe(3);
        expect(peak * BYTES_REPLY_MAX_BYTES).toBeLessThan(MB);
    } finally {
        peek.mockRestore();
    }
});

test('rejects a known oversized model before asking for bytes, with the same rounding as the footer', async () => {
    await expect(readSourceBytes(studio.id, file, { size: 257 * MB + 1, mtime: 1 })).rejects.toThrow('257 MB, too large to load here. The limit is 256 MB');
});
