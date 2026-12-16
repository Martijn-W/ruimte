import { isExtensionErrorCode, type ExtensionErrorCode } from '@ruimte/contracts';
import { RenderError, type RenderClock } from '@/render-port/render-port';

/*
 * When what the stage draws has settled: its fonts are there, nothing in it says it is still busy, every image is decoded,
 * and then two frames pass without a change. The loop is pure over a clock and a page it is handed, so a test drives both.
 */

export type ReadyClock = RenderClock;

export interface ReadyFailure {
    code: ExtensionErrorCode;
    message: string;
}

/* What the page holds now: why it failed, or what it still waits on, and what to decode once nothing does. */
export interface ReadyInspection {
    failure: ReadyFailure | null;
    pending: string[];
    decode: (() => Promise<void>)[];
}

export interface ReadyPage {
    inspect(): ReadyInspection;
    /* Calls back on every change of the page, also an image that loaded; answers how to stop. */
    watch(changed: () => void): () => void;
    fonts(): Promise<unknown>;
}

export const RENDER_DEADLINE_MS = 30_000;
/* How often the page is looked at again while nothing tells of a change, such as an image that is still loading. */
const POLL_MS = 50;
/* What a frame waits at most, since a window that is covered or hidden gets no animation frames. */
const FRAME_FALLBACK_MS = 100;
const QUIET_FRAMES = 2;

class Expired extends Error {}

export async function waitUntilReady(page: ReadyPage, clock: ReadyClock, deadlineMs: number = RENDER_DEADLINE_MS): Promise<void> {
    let changes = 0;
    let wake: (() => void) | null = null;
    let expire: (reason: Expired) => void = () => undefined;
    const expired = new Promise<never>((_resolve, reject) => {
        expire = reject;
    });
    // Nobody may wait on it when the deadline passes between two awaits.
    expired.catch(() => undefined);

    const deadline = clock.setTimeout(() => expire(new Expired()), deadlineMs);
    const stop = page.watch(() => {
        changes += 1;
        wake?.();
    });
    const within = <Value>(work: Promise<Value>): Promise<Value> => Promise.race([work, expired]);
    const after = (ms: number, wakes: boolean): Promise<void> =>
        new Promise<void>((resolve) => {
            const timer = clock.setTimeout(done, ms);

            function done(): void {
                clock.clearTimeout(timer);
                wake = null;
                resolve();
            }

            if (wakes) {
                wake = done;
            }
        });
    const frame = (): Promise<void> =>
        new Promise<void>((resolve) => {
            let handle: unknown = null;
            const timer = clock.setTimeout(done, FRAME_FALLBACK_MS);

            function done(): void {
                clock.clearTimeout(timer);

                if (handle !== null) {
                    clock.cancelFrame?.(handle);
                }

                resolve();
            }

            handle = clock.requestFrame?.(done) ?? null;
        });

    try {
        await within(page.fonts());

        for (;;) {
            const inspection = page.inspect();

            if (inspection.failure !== null) {
                throw new RenderError(inspection.failure.code, inspection.failure.message);
            }

            if (inspection.pending.length > 0) {
                await within(after(POLL_MS, true));
                continue;
            }

            const before = changes;

            await within(
                Promise.all(inspection.decode.map((decode) => decode())).catch((e: unknown) => {
                    throw new RenderError('failed', e instanceof RenderError ? e.message : 'An image could not be shown');
                })
            );

            for (let count = 0; count < QUIET_FRAMES; count += 1) {
                await within(frame());
            }

            if (changes === before) {
                const settled = page.inspect();

                if (settled.failure === null && settled.pending.length === 0) {
                    return;
                }
            }
        }
    } catch (e) {
        if (e instanceof Expired) {
            const open = page.inspect().pending;

            throw new RenderError(
                'timeout',
                `What was rendered did not settle within ${Math.round(deadlineMs / 1000)} s: ${open.length > 0 ? `still waiting on ${open.join(', ')}` : 'it kept changing'}`
            );
        }

        throw e;
    } finally {
        stop();
        clock.clearTimeout(deadline);
        wake = null;
    }
}

/* The clock of the page itself. */
export function pageClock(): ReadyClock {
    return {
        now: () => performance.now(),
        setTimeout: (run, ms) => window.setTimeout(run, ms),
        clearTimeout: (handle) => window.clearTimeout(handle as number),
        requestFrame: (run) => window.requestAnimationFrame(run),
        cancelFrame: (handle) => window.cancelAnimationFrame(handle as number)
    };
}

/*
 * What marks a piece of the stage as still coming, or as failed. `data-render-pending` is Ruimte's own for content of an
 * extension or the stage, its value saying what it waits on; `data-render-error` holds why it failed, with its code in
 * `data-render-error-code`.
 */
export const RENDER_PENDING = 'data-render-pending';
export const RENDER_ERROR = 'data-render-error';
export const RENDER_ERROR_CODE = 'data-render-error-code';
/* A diagram the stage wraps, so it can tell a diagram that failed from one that is still drawing. */
export const RENDER_DIAGRAM = 'data-render-diagram';

function describe(element: Element): string {
    const pending = element.getAttribute(RENDER_PENDING);

    if (pending !== null && pending !== '') {
        return pending;
    }

    return element.closest(`[${RENDER_DIAGRAM}]`) !== null ? 'a diagram' : `a busy ${element.tagName.toLowerCase()}`;
}

function failureOf(element: Element): ReadyFailure {
    const code = element.getAttribute(RENDER_ERROR_CODE);

    return {
        code: code !== null && isExtensionErrorCode(code) ? code : 'failed',
        message: element.getAttribute(RENDER_ERROR) || 'Part of what was rendered failed'
    };
}

/*
 * A diagram wrapped by the stage: drawing while it says it is busy, drawn once it holds its picture, and failed when it
 * holds neither, which is how a diagram that could not be laid out shows its source. `data-diagram-state`, where the
 * diagram says it itself, goes before that reading.
 */
function diagramState(wrapper: Element): 'pending' | 'ready' | 'failed' {
    const said = wrapper.querySelector('[data-diagram-state]')?.getAttribute('data-diagram-state');

    if (said === 'pending' || said === 'ready' || said === 'failed') {
        return said;
    }

    if (wrapper.querySelector('[aria-busy="true"]') !== null) {
        return 'pending';
    }

    return wrapper.querySelector('img') !== null ? 'ready' : 'failed';
}

/* What the container holds now, as the loop reads it. */
export function inspectContainer(container: HTMLElement): ReadyInspection {
    const failed = container.querySelector(`[${RENDER_ERROR}]`);

    if (failed !== null) {
        return { failure: failureOf(failed), pending: [], decode: [] };
    }

    const diagrams = [...container.querySelectorAll(`[${RENDER_DIAGRAM}]`)];

    if (diagrams.some((diagram) => diagramState(diagram) === 'failed')) {
        return { failure: { code: 'failed', message: 'A diagram could not be drawn' }, pending: [], decode: [] };
    }

    const images = [...container.querySelectorAll('img')];
    const sourceless = images.find((image) => !image.hasAttribute(RENDER_PENDING) && image.getAttribute('src') === null);

    if (sourceless !== undefined) {
        return { failure: { code: 'failed', message: `An image has no source${sourceless.alt ? `: ${sourceless.alt}` : ''}` }, pending: [], decode: [] };
    }

    const pending = [
        ...[...container.querySelectorAll(`[${RENDER_PENDING}], [aria-busy="true"]`)].map(describe),
        ...diagrams.filter((diagram) => diagramState(diagram) === 'pending' && diagram.querySelector('[aria-busy="true"]') === null).map(() => 'a diagram'),
        // A code block holds its place invisibly until its highlighter is there.
        ...[...container.querySelectorAll('.chat-code pre[aria-hidden="true"]')].map(() => 'a code block'),
        ...images.filter((image) => !image.complete).map((image) => `the image ${image.alt || image.getAttribute('src')?.slice(0, 64)}`)
    ];

    return {
        failure: null,
        pending: [...new Set(pending)],
        decode: images.map((image) => () => image.decode())
    };
}

/* The container as a page the loop waits on: what changes in it, an image that loads or fails in it, and the fonts of the document. */
export function containerPage(container: HTMLElement): ReadyPage {
    return {
        inspect: () => inspectContainer(container),
        watch(changed) {
            const observer = new MutationObserver(changed);

            observer.observe(container, { subtree: true, childList: true, attributes: true, characterData: true });
            container.addEventListener('load', changed, true);
            container.addEventListener('error', changed, true);

            return () => {
                observer.disconnect();
                container.removeEventListener('load', changed, true);
                container.removeEventListener('error', changed, true);
            };
        },
        fonts: () => container.ownerDocument.fonts?.ready ?? Promise.resolve()
    };
}
