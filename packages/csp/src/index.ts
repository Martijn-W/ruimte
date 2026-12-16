/*
 * The client's Content Security Policy as data, for the header of the desktop app's scheme and of the
 * station. The `<meta>` in `apps/client/index.html` covers Vite and an Electron window (without it
 * `eval` is free); html cannot import, so a test holds that tag against this table.
 */

export type CspDirectives = Readonly<Record<string, readonly string[]>>;

/* Where the client sends its crash reports (`TELEMETRY_DSN` in `@ruimte/telemetry`), named apart from `https:` so it stays allowed if that ever narrows. */
export const TELEMETRY_INGEST = 'https://ingest.bmnw.nl';

/*
 * `connect-src`, `img-src` and `media-src` are wide because a machine's LAN door and broker are whatever
 * address it reports or a person picks. Shiki needs WebAssembly and the UI libraries inject styles. A
 * frame only ever shows a visual's sandbox host page, on the page's own origin. The model preview
 * fetches the textures it unpacks from a file through `blob:` URLs the page made itself.
 */
const CLIENT_CSP_DIRECTIVES = {
    'default-src': ["'self'"],
    'base-uri': ["'self'"],
    'object-src': ["'none'"],
    'frame-src': ["'self'"],
    'script-src': ["'self'", "'wasm-unsafe-eval'"],
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'data:', 'blob:', 'http:', 'https:'],
    'media-src': ["'self'", 'data:', 'blob:', 'http:', 'https:'],
    'font-src': ["'self'", 'data:'],
    'connect-src': ["'self'", 'blob:', 'ws:', 'wss:', 'http:', 'https:', TELEMETRY_INGEST],
    'worker-src': ["'self'", 'blob:']
} satisfies CspDirectives;

function directivesString(directives: CspDirectives): string {
    return Object.entries(directives)
        .map(([name, values]) => `${name} ${values.join(' ')}`)
        .join('; ');
}

export const EXTENSION_FILES_PATH = '/__extensions/';

export const EXTENSION_FILE_TYPES: Readonly<Record<string, string>> = {
    js: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8',
    html: 'text/html; charset=utf-8',
    json: 'application/json',
    png: 'image/png',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    woff2: 'font/woff2',
    wasm: 'application/wasm'
};

/* The policy of a frame an extension draws: its own files, and only the hosts its manifest names. */
export function extensionFrameCsp(origin: string, hosts: readonly string[]): string {
    return directivesString({
        'default-src': ["'none'"],
        'script-src': [origin, "'unsafe-inline'", "'wasm-unsafe-eval'"],
        'style-src': [origin, "'unsafe-inline'"],
        'img-src': [origin, 'data:', 'blob:'],
        'font-src': [origin, 'data:'],
        'media-src': [origin, 'data:', 'blob:'],
        'connect-src': [origin, ...hosts],
        'worker-src': ['blob:']
    });
}

/* The policy as a header value. An override replaces a directive whole, and a name that is not in the table is added to the end. */
export function cspString(overrides: CspDirectives = {}): string {
    return directivesString({ ...CLIENT_CSP_DIRECTIVES, ...overrides });
}

// On the client's own origin (Vite, the desktop scheme, the station); the frame's sandbox makes the page's origin opaque.
export const VISUAL_HOST_PATH = '/__visual/';

/*
 * An agent's page runs under this policy, never the client's: inline code and public sources such as a
 * CDN chart library. Plain `http:` and `ws:` only reach the person's own computer, so they stay out. The
 * sandbox repeats the frame's, so the page never gets the client's origin even when framed without one.
 */
export const VISUAL_HOST_CSP_DIRECTIVES = {
    'default-src': ["'none'"],
    'script-src': ["'unsafe-inline'", "'unsafe-eval'", 'https:', 'data:', 'blob:'],
    'style-src': ["'unsafe-inline'", 'https:', 'data:'],
    'img-src': ['https:', 'data:', 'blob:'],
    'font-src': ['https:', 'data:'],
    'media-src': ['https:', 'data:', 'blob:'],
    'connect-src': ['https:', 'wss:', 'data:', 'blob:'],
    'worker-src': ['blob:', 'data:'],
    'frame-src': ['https:', 'data:', 'blob:'],
    'form-action': ["'none'"],
    'base-uri': ["'none'"],
    'frame-ancestors': ["'self'"],
    sandbox: ['allow-scripts', 'allow-forms']
} satisfies CspDirectives;

export const VISUAL_HOST_CSP = directivesString(VISUAL_HOST_CSP_DIRECTIVES);

/* What every answer of the host page carries. No-cache, so a release that changes the page reaches a frame on its next load. */
export const VISUAL_HOST_HEADERS: Readonly<Record<string, string>> = {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': VISUAL_HOST_CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-cache'
};

// On the desktop app's scheme, answered only on the render session (`apps/desktop/src/main/render.ts`), once per token.
export const RENDER_HOST_PATH = '/__render/';

/*
 * A document printed in the hidden render window runs no script and reaches nothing: its snapshot embeds
 * every image and font as a data URL and its styles inline. Without `script-src` the shell still reads
 * whether the document is ready from an isolated world, which no page policy covers.
 */
export const RENDER_HOST_CSP_DIRECTIVES = {
    'default-src': ["'none'"],
    'style-src': ["'unsafe-inline'"],
    'img-src': ['data:'],
    'font-src': ['data:'],
    'form-action': ["'none'"],
    'base-uri': ["'none'"],
    'frame-ancestors': ["'none'"]
} satisfies CspDirectives;

export const RENDER_HOST_CSP = directivesString(RENDER_HOST_CSP_DIRECTIVES);

/* No-store: the document lives under its token once and never in a cache. */
export const RENDER_HOST_HEADERS: Readonly<Record<string, string>> = {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': RENDER_HOST_CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store'
};

export { notFoundForMissingAsset, staticAssetsWorker, withHeaders, type AssetsEnv } from './static-assets.ts';
