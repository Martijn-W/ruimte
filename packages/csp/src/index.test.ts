import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TELEMETRY_DSN } from '@ruimte/telemetry';
import {
    cspString,
    RENDER_HOST_CSP,
    RENDER_HOST_CSP_DIRECTIVES,
    RENDER_HOST_HEADERS,
    RENDER_HOST_PATH,
    TELEMETRY_INGEST,
    VISUAL_HOST_CSP,
    VISUAL_HOST_CSP_DIRECTIVES,
    VISUAL_HOST_HEADERS,
    VISUAL_HOST_PATH
} from './index.ts';

const INDEX_HTML = join(import.meta.dir, '..', '..', '..', 'apps', 'client', 'index.html');

describe('the client policy', () => {
    /*
     * The html cannot import, so this is what keeps the tag and the headers together: a directive
     * changed in one place fails the run instead of leaving the dev server under another policy
     * than the served client.
     */
    test('is the one in the meta tag of index.html, to the character', () => {
        const html = readFileSync(INDEX_HTML, 'utf8');
        const tag = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html);
        expect(tag?.[1]).toBe(cspString());
    });

    test('an override replaces a directive whole and an unknown name is added', () => {
        const stricter = cspString({ 'base-uri': ["'none'"], 'manifest-src': ["'self'"] });
        expect(stricter).toContain("base-uri 'none'");
        expect(stricter).not.toContain("base-uri 'self'");
        expect(stricter.endsWith("manifest-src 'self'")).toBe(true);
    });
});

function directiveOf(policy: string, name: string): string[] | undefined {
    return policy
        .split(';')
        .map((part) => part.trim().split(/\s+/))
        .find((parts) => parts[0] === name)
        ?.slice(1);
}

describe('the client policy and a chat map', () => {
    /*
     * MapLibre draws on a canvas, parses tiles in workers it starts from a blob that imports the bundled worker file, and
     * fetches the style, tiles, glyphs and sprites of the map service over https: nothing else of the page is opened for it.
     */
    test('lets the map service be fetched, its worker run and its sprites draw, and needs no eval', () => {
        const policy = cspString();
        expect(directiveOf(policy, 'connect-src')).toContain('https:');
        expect(directiveOf(policy, 'worker-src')).toEqual(expect.arrayContaining(["'self'", 'blob:']));
        expect(directiveOf(policy, 'img-src')).toEqual(expect.arrayContaining(['blob:', 'data:', 'https:']));
        expect(directiveOf(policy, 'script-src')).not.toContain("'unsafe-eval'");
        expect(directiveOf(policy, 'style-src')).toContain("'unsafe-inline'");
    });
});

describe('the client policy and a model preview', () => {
    test('fetches the blob URLs the page made for the textures in a model, and no data URL', () => {
        expect(directiveOf(cspString(), 'connect-src')).toContain('blob:');
        expect(directiveOf(cspString(), 'connect-src')).not.toContain('data:');
    });
});

describe('the client policy and crash reports', () => {
    test('lets the page reach the ingest its crash reports go to', () => {
        expect(directiveOf(cspString(), 'connect-src')).toContain(TELEMETRY_INGEST);
        expect(new URL(TELEMETRY_DSN.desktop).origin).toBe(TELEMETRY_INGEST);
        expect(new URL(TELEMETRY_DSN.station).origin).toBe(TELEMETRY_INGEST);
    });
});

describe('the client policy and visuals', () => {
    test('a frame of the client shows only what its own origin serves, which is where the host page of a visual is', () => {
        expect(directiveOf(cspString(), 'frame-src')).toEqual(["'self'"]);
        expect(VISUAL_HOST_PATH).toBe('/__visual/');
    });
});

describe('the policy of the host page of a visual', () => {
    test('runs inline scripts and styles and loads public sources', () => {
        expect(directiveOf(VISUAL_HOST_CSP, 'default-src')).toEqual(["'none'"]);
        expect(directiveOf(VISUAL_HOST_CSP, 'script-src')).toEqual(["'unsafe-inline'", "'unsafe-eval'", 'https:', 'data:', 'blob:']);
        expect(directiveOf(VISUAL_HOST_CSP, 'style-src')).toEqual(["'unsafe-inline'", 'https:', 'data:']);
        for (const name of ['img-src', 'font-src', 'media-src', 'connect-src', 'frame-src']) {
            expect(directiveOf(VISUAL_HOST_CSP, name)).toContain('https:');
        }
        expect(directiveOf(VISUAL_HOST_CSP, 'connect-src')).toContain('wss:');
    });

    test('never reaches plain http or the client, submits no form and is framed by the client alone', () => {
        expect(VISUAL_HOST_CSP).not.toContain('http:');
        expect(VISUAL_HOST_CSP).not.toContain('ws:');
        for (const [name, values] of Object.entries(VISUAL_HOST_CSP_DIRECTIVES)) {
            expect(name === 'frame-ancestors' || !values.includes("'self'")).toBe(true);
        }
        expect(directiveOf(VISUAL_HOST_CSP, 'form-action')).toEqual(["'none'"]);
        expect(directiveOf(VISUAL_HOST_CSP, 'base-uri')).toEqual(["'none'"]);
        expect(directiveOf(VISUAL_HOST_CSP, 'frame-ancestors')).toEqual(["'self'"]);
    });

    test('keeps the page on an opaque origin with exactly the rights of its frame', () => {
        expect(directiveOf(VISUAL_HOST_CSP, 'sandbox')).toEqual(['allow-scripts', 'allow-forms']);
        expect(VISUAL_HOST_CSP).not.toContain('allow-same-origin');
    });

    test('goes out as html that is never sniffed and is asked for again after a release', () => {
        expect(VISUAL_HOST_HEADERS).toEqual({
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': VISUAL_HOST_CSP,
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            'cache-control': 'no-cache'
        });
    });
});

describe('the policy of a document in the render window', () => {
    test('runs no script of any kind', () => {
        expect(directiveOf(RENDER_HOST_CSP, 'default-src')).toEqual(["'none'"]);
        expect(directiveOf(RENDER_HOST_CSP, 'script-src')).toBeUndefined();
        expect(directiveOf(RENDER_HOST_CSP, 'worker-src')).toBeUndefined();
        expect(RENDER_HOST_CSP).not.toContain('unsafe-eval');
    });

    test('takes images and fonts only from data URLs and styles only inline, so nothing leaves the window', () => {
        expect(RENDER_HOST_CSP_DIRECTIVES['img-src']).toEqual(['data:']);
        expect(RENDER_HOST_CSP_DIRECTIVES['font-src']).toEqual(['data:']);
        expect(RENDER_HOST_CSP_DIRECTIVES['style-src']).toEqual(["'unsafe-inline'"]);
        expect(RENDER_HOST_CSP).not.toContain("'self'");
        expect(RENDER_HOST_CSP).not.toMatch(/https?:/);
    });

    test('submits no form, keeps its base and is framed by nobody', () => {
        expect(directiveOf(RENDER_HOST_CSP, 'form-action')).toEqual(["'none'"]);
        expect(directiveOf(RENDER_HOST_CSP, 'base-uri')).toEqual(["'none'"]);
        expect(directiveOf(RENDER_HOST_CSP, 'frame-ancestors')).toEqual(["'none'"]);
    });

    test('goes out as html that is never sniffed or cached, under its own path beside the visual host', () => {
        expect(RENDER_HOST_HEADERS['content-security-policy']).toBe(RENDER_HOST_CSP);
        expect(RENDER_HOST_HEADERS['x-content-type-options']).toBe('nosniff');
        expect(RENDER_HOST_HEADERS['cache-control']).toBe('no-store');
        expect(RENDER_HOST_PATH).not.toBe(VISUAL_HOST_PATH);
        expect(RENDER_HOST_PATH.startsWith('/__')).toBe(true);
    });
});
