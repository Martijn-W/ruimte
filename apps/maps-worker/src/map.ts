import type { Deps } from './deps.ts';
import type { Env } from './env.ts';
import { upstreamPathAllowed } from './grant.ts';
import { failure } from './http.ts';
import { rewriteDocument } from './rewrite.ts';
import { UPSTREAM_HEADERS, bodyKind, cacheSeconds, upstreamUrl } from './upstream.ts';

/* The answer for a client, with how long it may keep it. TomTom's own headers are never copied across. */
function answer(body: BodyInit | null, contentType: string | null, seconds: number): Response {
    const headers = new Headers({ 'x-content-type-options': 'nosniff', 'cache-control': seconds > 0 ? `private, max-age=${seconds}` : 'no-store' });
    if (contentType) {
        headers.set('content-type', contentType);
    }
    return new Response(body, { headers });
}

/* Under a key without the ticket or TomTom's key in it, since two clients may share what one fetched. */
function cacheKey(path: string, query: readonly (readonly [string, string])[]): Request {
    const sorted = query.toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return new Request(`https://cache.maps.invalid/${path}?${new URLSearchParams(sorted as [string, string][]).toString()}`);
}

export interface Resource {
    /* The upstream path, which `upstreamPathAllowed` has already passed (or the fixed path of the style). */
    path: string;
    query: readonly (readonly [string, string])[];
}

/* A failure of TomTom for the crash reports, by what went wrong and whether it was the style; never the path, which is where someone looked. */
function warnUpstream(what: string, style: boolean): void {
    console.warn(`The map provider failed: ${what}`, { resource: style ? 'style' : 'asset' });
}

function releaseBody(response: Response): void {
    // Canceling one branch of a tee may wait for the client to finish reading the other.
    if (response.body && !response.body.locked && !response.bodyUsed) {
        void response.body.cancel().catch(() => console.warn('Could not release the map cache stream'));
    }
}

async function cachedAnswer(deps: Deps, request: Request): Promise<Response | null> {
    try {
        const cached = await deps.cache.match(request);

        if (cached) {
            // A slow cache write can leave a tile on the edge past the provider's deadline.
            const remaining = Number(cached.headers.get('x-kept-until')) - deps.now();

            if (Number.isFinite(remaining) && remaining > 0) {
                return answer(cached.body, cached.headers.get('content-type'), Math.floor(remaining / 1000));
            }

            releaseBody(cached);
        }
    } catch {
        console.warn('Could not read the map cache');
    }

    return null;
}

async function keep(deps: Deps, request: Request, response: Response): Promise<void> {
    try {
        await deps.cache.put(request, response);
    } catch {
        console.warn('Could not fill the map cache');
        releaseBody(response);
    }
}

/*
 * One GET of a map resource through TomTom. A response is kept at the edge for no longer than TomTom's own
 * Cache-Control allows. A JSON body is rewritten so that it names this service only, and checked for the key
 * after that; a body of a type this service does not know is not passed on at all.
 */
export async function fetchMapResource(deps: Deps, env: Env, resource: Resource, trusted = false): Promise<Response> {
    const key = env.TOMTOM_API_KEY;
    const secret = env.MAP_TICKET_SECRET;
    if (!key || !secret) {
        return failure('maps-unconfigured', 'The maps service is not configured yet');
    }
    if (!trusted && !upstreamPathAllowed(resource.path)) {
        return failure('not-found', 'No such map resource');
    }
    const cacheRequest = cacheKey(resource.path, resource.query);
    const cached = await cachedAnswer(deps, cacheRequest);

    if (cached !== null) {
        return cached;
    }

    let upstream: Response;
    try {
        upstream = await deps.fetch(upstreamUrl(resource.path, resource.query, key), { method: 'GET', headers: UPSTREAM_HEADERS, redirect: 'manual' });
    } catch {
        warnUpstream('no answer', trusted);
        return failure('upstream', 'The map provider did not answer');
    }
    const refuse = async (refusal: Response): Promise<Response> => {
        await upstream.body?.cancel();
        return refusal;
    };

    if (upstream.status === 404) {
        return refuse(failure('not-found', 'No such map resource'));
    }
    if (upstream.status === 429) {
        warnUpstream('rate limited', trusted);
        return refuse(failure('rate-limited', 'The map provider is limiting this service, try again later', { 'retry-after': '60' }));
    }
    if (!upstream.ok) {
        // Whatever TomTom said may echo the key, so the client gets only that it failed.
        warnUpstream(`status ${upstream.status}`, trusted);
        return refuse(failure('upstream', `The map provider refused the request (${upstream.status})`));
    }

    const expires = deps.now() + cacheSeconds(upstream.headers) * 1000;
    const contentType = upstream.headers.get('content-type');
    const kind = bodyKind(contentType);
    if (kind === 'refused') {
        warnUpstream('unknown body type', trusted);
        return refuse(failure('upstream', 'The map provider sent a kind of body this service does not pass on'));
    }
    let body: BodyInit | null = upstream.body;
    if (kind === 'json') {
        let text: string;
        try {
            text = JSON.stringify(await rewriteDocument(JSON.parse(await upstream.text()), secret, key, env.PUBLIC_ORIGIN));
        } catch {
            warnUpstream('unreadable body', trusted);
            return failure('upstream', 'The map provider sent a body this service cannot read');
        }
        if (text.includes(key)) {
            warnUpstream('body with the key', trusted);
            return failure('upstream', 'The map provider sent a body this service will not pass on');
        }
        body = text;
    }

    const seconds = Math.floor((expires - deps.now()) / 1000);

    if (seconds > 0 && body !== null) {
        const [forClient, forCache] = typeof body === 'string' ? [body, body] : (body as ReadableStream).tee();
        const kept = answer(forCache, contentType, seconds);
        kept.headers.set('cache-control', `public, max-age=${seconds}`);
        kept.headers.set('x-kept-until', String(expires));
        deps.defer(keep(deps, cacheRequest, kept));

        return answer(forClient, contentType, seconds);
    }
    return answer(body, contentType, seconds);
}
