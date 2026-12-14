import { afterEach, describe, expect, test } from 'bun:test';
import { useEndpoints, type Endpoint } from '@/state/endpoints';
import { httpUrlFor, machineResourceKey, readMachineFile, type MachineResource } from './machine-url';

const studio: Endpoint = {
    id: 'studio',
    label: 'Studio',
    httpBaseUrl: 'http://studio.local:4210',
    wsBaseUrl: 'ws://studio.local:4210',
    reachability: 'lan',
    daemonId: 'studio',
    daemonPublicKey: null
};

const attachment: MachineResource = { kind: 'attachment', chatId: 'chat-1', attachmentId: 'shot.png' };

afterEach(() => {
    useEndpoints.getState().remove(studio.id);
});

describe('the HTTP route to bytes on a machine', () => {
    test('is on the machine the bytes belong to', () => {
        useEndpoints.getState().add(studio);
        expect(httpUrlFor(studio.id, attachment)).toBe('http://studio.local:4210/attachments/chat-1/shot.png');
    });

    test('is not there for a machine this client no longer knows, rather than asked of the active one', () => {
        expect(httpUrlFor('forgotten', attachment)).toBeNull();
    });

    test("names a view's image by its project, view, theme and digest", () => {
        useEndpoints.getState().add(studio);
        const digest = 'a'.repeat(64);
        const url = httpUrlFor(studio.id, { kind: 'viewIcon', projectId: 'atlas', viewId: 'view 1', theme: 'dark', version: digest });

        expect(url).toBe(`http://studio.local:4210/projects/atlas/views/view%201/icon?v=${digest}&theme=dark`);
    });
});

describe('the cache key of bytes on a machine', () => {
    const icon = { kind: 'viewIcon', projectId: 'atlas', viewId: 'canvas', theme: 'light', version: 'a'.repeat(64) } as const;

    test("tells a view's image apart by machine, project, view, theme and digest", () => {
        const keys = new Set([
            machineResourceKey('studio', icon),
            machineResourceKey('laptop', icon),
            machineResourceKey('studio', { ...icon, projectId: 'other' }),
            machineResourceKey('studio', { ...icon, viewId: 'chat' }),
            machineResourceKey('studio', { ...icon, theme: 'dark' }),
            machineResourceKey('studio', { ...icon, version: 'b'.repeat(64) })
        ]);

        expect(keys.size).toBe(6);
    });

    test("never shares a key between a view's image and its project's", () => {
        expect(machineResourceKey('studio', icon)).not.toBe(
            machineResourceKey('studio', { kind: 'projectIcon', projectId: 'atlas', theme: 'light', version: icon.version })
        );
    });
});

describe('reading a file whole over HTTP', () => {
    const realFetch = globalThis.fetch;
    const file = { path: '/work/big.bin', mtime: 1, size: 0 };
    const MB = 1024 * 1024;

    afterEach(() => {
        globalThis.fetch = realFetch;
    });

    // A body in 1 MB chunks, counting what the reader pulled, with the length header only when asked.
    function serve(megabytes: number, declared: boolean): { pulled: () => number } {
        let pulled = 0;
        globalThis.fetch = (async () => {
            const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                    if (pulled === megabytes) {
                        controller.close();
                        return;
                    }
                    pulled += 1;
                    controller.enqueue(new Uint8Array(MB));
                }
            });
            return new Response(body, { headers: declared ? { 'content-length': String(megabytes * MB) } : {} });
        }) as unknown as typeof fetch;

        return { pulled: () => pulled };
    }

    test('stops a body without a length once it passes the limit', async () => {
        useEndpoints.getState().add(studio);
        const body = serve(64, false);

        await expect(readMachineFile(studio.id, file, 4 * MB)).rejects.toThrow('too large');
        expect(body.pulled()).toBeLessThan(8);
    });

    test('refuses a body whose length says it is larger before reading it', async () => {
        useEndpoints.getState().add(studio);
        const body = serve(64, true);

        await expect(readMachineFile(studio.id, file, 4 * MB)).rejects.toThrow('too large');
        expect(body.pulled()).toBeLessThan(2);
    });

    test.each([true, false])('hands back a body within the limit whole (content length declared: %s)', async (declared) => {
        useEndpoints.getState().add(studio);
        serve(3, declared);

        expect((await readMachineFile(studio.id, file, 4 * MB)).byteLength).toBe(3 * MB);
    });

    test.each([2, 4])('refuses a response that claims %i bytes but sends three', async (declared) => {
        useEndpoints.getState().add(studio);
        globalThis.fetch = (async () => new Response('abc', { headers: { 'content-length': String(declared) } })) as unknown as typeof fetch;
        await expect(readMachineFile(studio.id, file, MB)).rejects.toThrow('The file changed while it was loading');
    });
});
