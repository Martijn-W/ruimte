import { createAppScheme, type AppScheme } from '@adecore/shell';
import { DESKTOP_APP_ORIGIN, DESKTOP_APP_SCHEME } from '@ruimte/contracts';
import { cspString, EXTENSION_FILES_PATH, RENDER_HOST_HEADERS, RENDER_HOST_PATH } from '@ruimte/csp';
import { VISUAL_HOST, visualHostResponse } from '@ruimte/csp/visual-host';
import type { ClientExtensions } from './main/extensions';

export const STORAGE_MOVE_PATH = '/__ruimte-storage';

export function createDesktopAppScheme(root: string, pageUrl?: string): AppScheme {
    return createAppScheme({
        scheme: DESKTOP_APP_SCHEME,
        host: new URL(DESKTOP_APP_ORIGIN).host,
        root,
        headers: { 'content-security-policy': cspString() },
        pageUrl
    });
}

/* The page the storage move writes through with executeJavaScript, without booting the client or its policy. */
export function storageMovePage(): Response {
    return new Response('<!doctype html><title>Ruimte</title>', { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

export function answerAppRequest(scheme: AppScheme, request: Request, extensions?: Pick<ClientExtensions, 'answer'>): Promise<Response> | Response {
    if (scheme.originOf(request.url) === DESKTOP_APP_ORIGIN) {
        const { pathname } = new URL(request.url);
        if (pathname === STORAGE_MOVE_PATH) {
            return storageMovePage();
        }
        if (extensions !== undefined && pathname.startsWith(EXTENSION_FILES_PATH)) {
            return extensions.answer(pathname, DESKTOP_APP_ORIGIN);
        }
        if (pathname === VISUAL_HOST.path) {
            return visualHostResponse();
        }
        // A document to print is answered only on the render session (`answerRenderRequest`), never to the app's page.
        if (pathname.startsWith(RENDER_HOST_PATH)) {
            return notFound();
        }
    }
    return scheme.handle(request);
}

function notFound(): Response {
    return new Response('Not found', { status: 404 });
}

/*
 * The scheme on the render session answers one thing: the document of a running job, once, under its
 * token. Nothing of the client is there, since a document carries its images and fonts inside it.
 */
export function answerRenderRequest(scheme: AppScheme, request: Request, take: (token: string) => string | null): Response {
    if (request.method !== 'GET' || scheme.originOf(request.url) !== DESKTOP_APP_ORIGIN) {
        return notFound();
    }
    const { pathname, search } = new URL(request.url);
    const token = pathname.startsWith(RENDER_HOST_PATH) ? pathname.slice(RENDER_HOST_PATH.length) : '';
    if (search !== '' || !/^[\w-]{16,}$/.test(token)) {
        return notFound();
    }
    const html = take(token);
    return html === null ? notFound() : new Response(html, { headers: RENDER_HOST_HEADERS });
}
