import {
    RENDER_DOCUMENT_MAX_BYTES,
    RENDER_PAPER_SIZES,
    type RenderDocumentRequest,
    type RenderDocumentResult,
    type RenderErrorCode
} from '@ruimte/desktop-bridge';

/*
 * The rules of printing a page's document in the hidden render window, without Electron, so every path
 * that ends a job is tested: one job runs per window and at most two wait behind it, a document is served
 * once under a token of its job, and a job ends on its result, its deadline, a crash, its window going or
 * the window turning to another project. `main/render.ts` only wires these to the window.
 */

export const RENDER_DEADLINE_MS = 30_000;
export const RENDER_MAX_WAITING = 2;

/* What `run` throws to end its job with a code of its own; anything else it throws is `failed`. */
export class RenderFailure extends Error {
    readonly code: RenderErrorCode;

    constructor(code: RenderErrorCode, message: string) {
        super(message);
        this.code = code;
    }
}

export interface RenderJob {
    readonly token: string;
    readonly request: RenderDocumentRequest;
    /* Aborted when the job ended without `run`, so it closes its window and stops. */
    readonly signal: AbortSignal;
}

export interface RenderJobsOptions {
    run(job: RenderJob): Promise<Uint8Array>;
    newToken(): string;
    /* Starts a timer and answers how to stop it. */
    setTimer(fire: () => void, ms: number): () => void;
    byteLength(text: string): number;
    /* Called once no job runs in any window, so the render session can forget what it held. */
    idle?(): void;
    deadlineMs?: number;
    maxWaiting?: number;
    maxBytes?: number;
}

export interface RenderJobs {
    /* `owner` is the asking window, `project` what it shows; the answer is never a throw. */
    submit(owner: number, project: string | null, request: RenderDocumentRequest): Promise<RenderDocumentResult>;
    /* The html under a token, the first time and only while its job runs. */
    take(token: string): string | null;
    /* Ends every job of a window that closed, crashed or left its page. */
    cancelOwner(owner: number, message: string): void;
    /* Ends the jobs a window asked for under another project than the one it now shows. */
    projectIs(owner: number, project: string | null): void;
    counts(owner: number): { active: number; waiting: number };
}

interface Entry {
    readonly owner: number;
    readonly project: string | null;
    readonly request: RenderDocumentRequest;
    readonly resolve: (result: RenderDocumentResult) => void;
    readonly controller: AbortController;
    token: string | null;
    taken: boolean;
    settled: boolean;
    stopTimer: (() => void) | null;
}

interface Queue {
    active: Entry | null;
    waiting: Entry[];
}

function failure(code: RenderErrorCode, message: string): RenderDocumentResult {
    return { ok: false, code, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/* The request as the preload sent it, or null for anything else: the page is trusted, its shape is not assumed. */
export function parseRenderRequest(value: unknown): RenderDocumentRequest | null {
    if (!isRecord(value) || value.format !== 'pdf' || typeof value.html !== 'string' || !isRecord(value.page)) {
        return null;
    }
    const { size, landscape, margins } = value.page;
    if (!(RENDER_PAPER_SIZES as readonly unknown[]).includes(size) || typeof landscape !== 'boolean' || (margins !== 'default' && margins !== 'none')) {
        return null;
    }
    return { format: 'pdf', html: value.html, page: { size: size as RenderDocumentRequest['page']['size'], landscape, margins } };
}

export function createRenderJobs(options: RenderJobsOptions): RenderJobs {
    const deadlineMs = options.deadlineMs ?? RENDER_DEADLINE_MS;
    const maxWaiting = options.maxWaiting ?? RENDER_MAX_WAITING;
    const maxBytes = options.maxBytes ?? RENDER_DOCUMENT_MAX_BYTES;
    const queues = new Map<number, Queue>();
    const tokens = new Map<string, Entry>();

    const queueOf = (owner: number): Queue => {
        let queue = queues.get(owner);
        if (queue === undefined) {
            queue = { active: null, waiting: [] };
            queues.set(owner, queue);
        }
        return queue;
    };

    function finish(entry: Entry, result: RenderDocumentResult): void {
        if (entry.settled) {
            return;
        }
        entry.settled = true;
        entry.stopTimer?.();
        if (entry.token !== null) {
            tokens.delete(entry.token);
        }
        // `run` may still hold the window; the abort is how it learns to let go.
        entry.controller.abort();
        entry.resolve(result);
        const queue = queues.get(entry.owner);
        if (queue === undefined) {
            return;
        }
        if (queue.active === entry) {
            queue.active = null;
            const next = queue.waiting.shift();
            if (next !== undefined) {
                start(queue, next);
            }
        } else {
            queue.waiting = queue.waiting.filter((waiting) => waiting !== entry);
        }
        if (queue.active === null && queue.waiting.length === 0) {
            queues.delete(entry.owner);
        }
        if (queues.size === 0) {
            options.idle?.();
        }
    }

    function start(queue: Queue, entry: Entry): void {
        queue.active = entry;
        const token = options.newToken();
        entry.token = token;
        tokens.set(token, entry);
        entry.stopTimer = options.setTimer(() => finish(entry, failure('timeout', `not printed within ${deadlineMs / 1000} s`)), deadlineMs);
        let running: Promise<Uint8Array>;
        try {
            running = options.run({ token, request: entry.request, signal: entry.controller.signal });
        } catch (e) {
            running = Promise.reject(e);
        }
        running.then(
            (bytes) => finish(entry, { ok: true, bytes }),
            (e: unknown) =>
                finish(entry, e instanceof RenderFailure ? failure(e.code, e.message) : failure('failed', e instanceof Error ? e.message : String(e)))
        );
    }

    /* The waiting ones first, so ending the active one starts none of them only to end it at once. */
    function entriesOf(owner: number): Entry[] {
        const queue = queues.get(owner);
        if (queue === undefined) {
            return [];
        }
        return queue.active === null ? [...queue.waiting] : [...queue.waiting, queue.active];
    }

    return {
        submit: (owner, project, request) => {
            const size = options.byteLength(request.html);
            if (size > maxBytes) {
                return Promise.resolve(failure('limit', `the document is ${size} bytes, more than ${maxBytes}`));
            }
            const queue = queueOf(owner);
            if (queue.active !== null && queue.waiting.length >= maxWaiting) {
                return Promise.resolve(failure('limit', `this window already prints ${1 + maxWaiting} documents`));
            }
            return new Promise<RenderDocumentResult>((resolve) => {
                const entry: Entry = {
                    owner,
                    project,
                    request,
                    resolve,
                    controller: new AbortController(),
                    token: null,
                    taken: false,
                    settled: false,
                    stopTimer: null
                };
                if (queue.active === null) {
                    start(queue, entry);
                } else {
                    queue.waiting.push(entry);
                }
            });
        },
        take: (token) => {
            const entry = tokens.get(token);
            if (entry === undefined || entry.taken) {
                return null;
            }
            entry.taken = true;
            return entry.request.html;
        },
        cancelOwner: (owner, message) => {
            for (const entry of entriesOf(owner)) {
                finish(entry, failure('failed', message));
            }
        },
        projectIs: (owner, project) => {
            for (const entry of entriesOf(owner)) {
                if (entry.project !== project) {
                    finish(entry, failure('failed', 'the window turned to another project'));
                }
            }
        },
        counts: (owner) => {
            const queue = queues.get(owner);
            return { active: queue?.active ? 1 : 0, waiting: queue?.waiting.length ?? 0 };
        }
    };
}
