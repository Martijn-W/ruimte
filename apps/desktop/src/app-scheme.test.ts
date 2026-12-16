import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_APP_ORIGIN, VISUAL_HOST_PAGE } from '@ruimte/contracts';
import { RENDER_HOST_CSP, RENDER_HOST_PATH, VISUAL_HOST_CSP, VISUAL_HOST_PATH } from '@ruimte/csp';
import { answerAppRequest, answerRenderRequest, createDesktopAppScheme, STORAGE_MOVE_PATH } from './app-scheme';
import { renderJobUrl } from './web-guards';

let root: string;
let scheme: ReturnType<typeof createDesktopAppScheme>;

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ruimte-app-scheme-'));
    await mkdir(join(root, 'assets'));
    await writeFile(join(root, 'index.html'), '<!doctype html><title>Ruimte</title>');
    await writeFile(join(root, 'assets', 'app.js'), 'export {};');
    await writeFile(join(root, 'assets', 'shiki.wasm'), new Uint8Array([0, 97, 115, 109]));
    scheme = createDesktopAppScheme(root);
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

async function request(url: string): Promise<Response> {
    return answerAppRequest(scheme, new Request(url));
}

describe('the shared app scheme in Ruimte', () => {
    test('serves the page at the root and at routes without an extension', async () => {
        for (const path of ['/', '/?window=a&view=b', '/projects/abc']) {
            const response = await request(`${DESKTOP_APP_ORIGIN}${path}`);
            expect(response.status).toBe(200);
            expect(await response.text()).toContain('<title>Ruimte</title>');
            expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
            expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
        }
    });

    test('serves chunks and WebAssembly with their type and the client policy', async () => {
        const script = await request(`${DESKTOP_APP_ORIGIN}/assets/app.js`);
        expect(await script.text()).toBe('export {};');
        expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
        expect(script.headers.get('content-security-policy')).toContain("default-src 'self'");
        const wasm = await request(`${DESKTOP_APP_ORIGIN}/assets/shiki.wasm`);
        expect(wasm.headers.get('content-type')).toBe('application/wasm');
        expect(new Uint8Array(await wasm.arrayBuffer())).toEqual(new Uint8Array([0, 97, 115, 109]));
    });

    test('refuses missing chunks, other origins and malformed paths', async () => {
        for (const url of [
            `${DESKTOP_APP_ORIGIN}/assets/gone-1234.js`,
            'app://elsewhere/',
            'https://ruimte/assets/app.js',
            `${DESKTOP_APP_ORIGIN}/%E0%A4%A`,
            `${DESKTOP_APP_ORIGIN}/%2e%2e%2fsecrets.txt`
        ]) {
            expect((await request(url)).status).toBe(404);
        }
    });

    test('does not serve a symlink that leaves the client build', async () => {
        const outside = await mkdtemp(join(tmpdir(), 'ruimte-app-outside-'));
        try {
            await writeFile(join(outside, 'private.txt'), 'private');
            await symlink(join(outside, 'private.txt'), join(root, 'assets', 'private.txt'));
            expect((await request(`${DESKTOP_APP_ORIGIN}/assets/private.txt`)).status).toBe(404);
        } finally {
            await rm(outside, { recursive: true, force: true });
        }
    });

    test('keeps the storage move on a blank page without booting the client', async () => {
        const blank = await request(`${DESKTOP_APP_ORIGIN}${STORAGE_MOVE_PATH}`);
        expect(await blank.text()).toBe('<!doctype html><title>Ruimte</title>');
        expect(blank.headers.get('content-security-policy')).toBeNull();
        expect((await request(`app://elsewhere${STORAGE_MOVE_PATH}`)).status).toBe(404);
    });

    test('answers the host page of a visual under its own policy, never the client', async () => {
        const host = await request(`${DESKTOP_APP_ORIGIN}${VISUAL_HOST_PATH}`);
        expect(host.status).toBe(200);
        expect(await host.text()).toBe(VISUAL_HOST_PAGE);
        expect(host.headers.get('content-type')).toBe('text/html; charset=utf-8');
        expect(host.headers.get('content-security-policy')).toBe(VISUAL_HOST_CSP);
        expect(host.headers.get('x-content-type-options')).toBe('nosniff');
        expect(host.headers.get('cache-control')).toBe('no-cache');
        expect(host.headers.get('x-frame-options')).toBeNull();
        expect((await request(`app://elsewhere${VISUAL_HOST_PATH}`)).status).toBe(404);
        const beside = await request(`${DESKTOP_APP_ORIGIN}/__visual/other`);
        expect(await beside.text()).toContain('<title>Ruimte</title>');
        expect(beside.headers.get('content-security-policy')).toContain("default-src 'self'");
    });

    test('binds packaged navigation and IPC to the registered app origin', () => {
        expect(scheme.url).toBe(`${DESKTOP_APP_ORIGIN}/`);
        expect(scheme.origin).toBe(DESKTOP_APP_ORIGIN);
        expect(scheme.privileged.privileges).toEqual({
            standard: true,
            secure: true,
            supportFetchAPI: true,
            corsEnabled: true,
            stream: true,
            codeCache: true,
            allowServiceWorkers: true
        });
        expect(scheme.navigation(`${DESKTOP_APP_ORIGIN}/projects/a`)).toBe('allow');
        expect(scheme.navigation('https://example.com/')).toBe('external');
        expect(scheme.navigation('file:///etc/hosts')).toBe('refuse');
        expect(scheme.isAppSender(true, { url: scheme.url, parent: null })).toBe(true);
        expect(scheme.isAppSender(false, { url: scheme.url, parent: null })).toBe(false);
        expect(scheme.isAppSender(true, { url: scheme.url, parent: {} })).toBe(false);
        expect(scheme.isAppSender(true, { url: 'app://elsewhere/', parent: null })).toBe(false);
    });

    test('uses the dev origin for guards while still serving the storage migration', async () => {
        scheme = createDesktopAppScheme(root, 'http://localhost:4212');
        expect(scheme.url).toBe('http://localhost:4212');
        expect(scheme.origin).toBe('http://localhost:4212');
        expect(scheme.isAppUrl('http://localhost:4212/projects/a')).toBe(true);
        expect(scheme.isAppUrl(`${DESKTOP_APP_ORIGIN}/`)).toBe(false);
        expect(scheme.isAppSender(true, { url: scheme.url, parent: null })).toBe(true);
        expect(scheme.isAppSender(true, { url: `${DESKTOP_APP_ORIGIN}/`, parent: null })).toBe(false);
        expect(scheme.navigation('http://localhost:4212/projects/a')).toBe('allow');
        expect(scheme.navigation(`${DESKTOP_APP_ORIGIN}/`)).toBe('refuse');
        expect(await (await request(`${DESKTOP_APP_ORIGIN}${STORAGE_MOVE_PATH}`)).text()).toBe('<!doctype html><title>Ruimte</title>');
    });
});

const TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef';

/* A job store that hands out one document under one token, once, the way `render-jobs.ts` does. */
function onceStore(token: string, html: string): { take: (token: string) => string | null; asked: string[] } {
    let left: string | null = html;
    const asked: string[] = [];
    return {
        asked,
        take: (asking) => {
            asked.push(asking);
            if (asking !== token || left === null) {
                return null;
            }
            const answer = left;
            left = null;
            return answer;
        }
    };
}

describe('the document of a render job on the app scheme', () => {
    test('is served once on its job host, under the render policy without scripts', async () => {
        const store = onceStore(TOKEN, '<!doctype html><p>synthetic</p>');
        const url = renderJobUrl(TOKEN);
        const first = answerRenderRequest(new Request(url), store.take);
        expect(first.status).toBe(200);
        expect(await first.text()).toBe('<!doctype html><p>synthetic</p>');
        expect(first.headers.get('content-type')).toBe('text/html; charset=utf-8');
        expect(first.headers.get('content-security-policy')).toBe(RENDER_HOST_CSP);
        expect(first.headers.get('content-security-policy')).not.toContain('script-src');
        expect(first.headers.get('cache-control')).toBe('no-store');
        expect(first.headers.get('x-content-type-options')).toBe('nosniff');
        expect(answerRenderRequest(new Request(url), store.take).status).toBe(404);
    });

    test('answers nothing else on the render session: no client, no other host, path, query or method, and no short token', async () => {
        const store = onceStore(TOKEN, '<p>x</p>');
        for (const url of [
            `${DESKTOP_APP_ORIGIN}/`,
            `${DESKTOP_APP_ORIGIN}/assets/app.js`,
            `${DESKTOP_APP_ORIGIN}${VISUAL_HOST_PATH}`,
            `${DESKTOP_APP_ORIGIN}${RENDER_HOST_PATH}${TOKEN}`,
            `app://${TOKEN}.elsewhere${RENDER_HOST_PATH}`,
            `app://${TOKEN}.render.ruimte${RENDER_HOST_PATH}`,
            `app://${TOKEN}.render:8080${RENDER_HOST_PATH}`,
            `https://${TOKEN}.render${RENDER_HOST_PATH}`,
            `${renderJobUrl(TOKEN)}?again=1`,
            `${renderJobUrl(TOKEN)}#again`,
            `${renderJobUrl(TOKEN)}more`,
            `app://${TOKEN}.render/`,
            renderJobUrl('0123456789abcdef'),
            renderJobUrl(`${TOKEN}_`)
        ]) {
            expect(answerRenderRequest(new Request(url), store.take).status).toBe(404);
        }
        expect(answerRenderRequest(new Request(renderJobUrl(TOKEN), { method: 'POST', body: 'x' }), store.take).status).toBe(404);
        // Only a well-formed token reached the store, and it is still unspent.
        expect(store.asked).toEqual([]);
        expect(answerRenderRequest(new Request(renderJobUrl(TOKEN)), store.take).status).toBe(200);
    });

    test('is never answered to the app page, not even as the client page a route without an extension would be', async () => {
        for (const url of [`${DESKTOP_APP_ORIGIN}${RENDER_HOST_PATH}${TOKEN}`, `${DESKTOP_APP_ORIGIN}${RENDER_HOST_PATH}`, renderJobUrl(TOKEN)]) {
            const response = await request(url);
            expect(response.status).toBe(404);
            expect(await response.text()).not.toContain('<title>Ruimte</title>');
        }
    });
});
