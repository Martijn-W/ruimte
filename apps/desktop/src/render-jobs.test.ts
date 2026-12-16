import { describe, expect, test } from 'bun:test';
import type { RenderDocumentRequest } from '@ruimte/desktop-bridge';
import { createRenderJobs, parseRenderRequest, RenderFailure, type RenderJob, type RenderJobsOptions } from './render-jobs';

const PAGE = { size: 'A4', landscape: false, margins: 'default' } as const;

function request(html = '<!doctype html><p>synthetic</p>'): RenderDocumentRequest {
    return { format: 'pdf', html, page: PAGE };
}

interface Running {
    job: RenderJob;
    resolve(bytes: Uint8Array): void;
    reject(error: unknown): void;
}

/* A shell whose windows print when the test says so, with a clock the test turns. */
function harness(overrides: Partial<RenderJobsOptions> = {}) {
    const running: Running[] = [];
    const timers = new Set<{ at: number; fire: () => void }>();
    let now = 0;
    let tokens = 0;
    let idle = 0;
    const jobs = createRenderJobs({
        run: (job) =>
            new Promise<Uint8Array>((resolve, reject) => {
                running.push({ job, resolve, reject });
            }),
        newToken: () => `token-${++tokens}`,
        setTimer: (fire, ms) => {
            const timer = { at: now + ms, fire };
            timers.add(timer);
            return () => timers.delete(timer);
        },
        byteLength: (text) => new TextEncoder().encode(text).length,
        idle: () => {
            idle++;
        },
        ...overrides
    });
    return {
        jobs,
        running,
        idleCount: () => idle,
        advance(ms: number) {
            now += ms;
            for (const timer of [...timers]) {
                if (timer.at <= now) {
                    timers.delete(timer);
                    timer.fire();
                }
            }
        },
        timerCount: () => timers.size
    };
}

const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve));

describe('a render job', () => {
    test('prints and answers the bytes, and its document is served once under its token', async () => {
        const { jobs, running, idleCount, timerCount } = harness();
        const answer = jobs.submit(1, 'local:p', request('<p>one</p>'));
        expect(running).toHaveLength(1);
        const { job } = running[0]!;
        expect(job.token).toBe('token-1');
        expect(jobs.take(job.token)).toBe('<p>one</p>');
        expect(jobs.take(job.token)).toBeNull();
        running[0]!.resolve(new Uint8Array([37, 80, 68, 70]));
        expect(await answer).toEqual({ ok: true, bytes: new Uint8Array([37, 80, 68, 70]) });
        expect(job.signal.aborted).toBe(true);
        expect(timerCount()).toBe(0);
        expect(idleCount()).toBe(1);
    });

    test('serves no document for a token it never made or a job that ended', async () => {
        const { jobs, running } = harness();
        expect(jobs.take('token-1')).toBeNull();
        const answer = jobs.submit(1, null, request());
        running[0]!.resolve(new Uint8Array());
        await answer;
        expect(jobs.take('token-1')).toBeNull();
        expect(jobs.take('')).toBeNull();
    });

    test('gives every job a token of its own', async () => {
        const { jobs, running } = harness();
        void jobs.submit(1, null, request());
        void jobs.submit(2, null, request());
        expect(running.map((entry) => entry.job.token)).toEqual(['token-1', 'token-2']);
    });
});

describe('the queue of a window', () => {
    test('runs one job at a time and the next once it ended, per window', async () => {
        const { jobs, running } = harness();
        const first = jobs.submit(1, null, request('<p>1</p>'));
        void jobs.submit(1, null, request('<p>2</p>'));
        void jobs.submit(2, null, request('<p>other window</p>'));
        expect(running.map((entry) => entry.job.request.html)).toEqual(['<p>1</p>', '<p>other window</p>']);
        expect(jobs.counts(1)).toEqual({ active: 1, waiting: 1 });
        running[0]!.resolve(new Uint8Array([1]));
        await first;
        expect(running.map((entry) => entry.job.request.html)).toEqual(['<p>1</p>', '<p>other window</p>', '<p>2</p>']);
        expect(jobs.counts(1)).toEqual({ active: 1, waiting: 0 });
    });

    test('lets two wait behind the running one and refuses a fourth with limit', async () => {
        const { jobs, running } = harness();
        void jobs.submit(1, null, request());
        void jobs.submit(1, null, request());
        void jobs.submit(1, null, request());
        const fourth = await jobs.submit(1, null, request());
        expect(fourth).toEqual({ ok: false, code: 'limit', message: 'this window already prints 3 documents' });
        expect(running).toHaveLength(1);
        expect(jobs.counts(1)).toEqual({ active: 1, waiting: 2 });
    });
});

describe('the size of a document', () => {
    test('refuses more than 32 MiB with limit before anything runs, counted in UTF-8 bytes', async () => {
        const { jobs, running } = harness({ maxBytes: 4 });
        expect(await jobs.submit(1, null, request('éé€'))).toEqual({ ok: false, code: 'limit', message: 'the document is 7 bytes, more than 4' });
        expect(running).toHaveLength(0);
        expect(jobs.counts(1)).toEqual({ active: 0, waiting: 0 });
    });

    test('takes exactly the limit', async () => {
        const { jobs, running } = harness({ maxBytes: 4 });
        void jobs.submit(1, null, request('abcd'));
        expect(running).toHaveLength(1);
    });

    test('defaults to 32 MiB', async () => {
        const { jobs, running } = harness();
        const answer = await jobs.submit(1, null, request('x'.repeat(32 * 1024 * 1024 + 1)));
        expect(answer.ok).toBe(false);
        expect(running).toHaveLength(0);
    });
});

describe('ending a job without its result', () => {
    test('answers timeout at the deadline, frees the window and starts the next', async () => {
        const { jobs, running, advance } = harness();
        const first = jobs.submit(1, null, request('<p>slow</p>'));
        void jobs.submit(1, null, request('<p>next</p>'));
        advance(29_999);
        expect(running).toHaveLength(1);
        advance(1);
        expect(await first).toEqual({ ok: false, code: 'timeout', message: 'not printed within 30 s' });
        expect(running[0]!.job.signal.aborted).toBe(true);
        expect(jobs.take(running[0]!.job.token)).toBeNull();
        expect(running[1]!.job.request.html).toBe('<p>next</p>');
    });

    test('ignores a result that comes after the deadline', async () => {
        const { jobs, running, advance } = harness({ deadlineMs: 10 });
        const answer = jobs.submit(1, null, request());
        advance(10);
        running[0]!.resolve(new Uint8Array([1]));
        await settle();
        expect((await answer).ok).toBe(false);
    });

    test('answers failed with why when printing throws, as after a crash of the render window', async () => {
        const { jobs, running, timerCount } = harness();
        const answer = jobs.submit(1, null, request());
        running[0]!.reject(new Error('the render window crashed (oom)'));
        expect(await answer).toEqual({ ok: false, code: 'failed', message: 'the render window crashed (oom)' });
        expect(timerCount()).toBe(0);
    });

    test('keeps the code of a RenderFailure', async () => {
        const { jobs, running } = harness();
        const answer = jobs.submit(1, null, request());
        running[0]!.reject(new RenderFailure('limit', 'the page is too large'));
        expect(await answer).toEqual({ ok: false, code: 'limit', message: 'the page is too large' });
    });

    test('answers failed when run throws before it returns a promise', async () => {
        const { jobs } = harness({
            run: () => {
                throw new Error('no window');
            }
        });
        expect(await jobs.submit(1, null, request())).toEqual({ ok: false, code: 'failed', message: 'no window' });
    });

    test('ends every job of a window that closed, the waiting ones without ever running them', async () => {
        const { jobs, running, idleCount } = harness();
        const answers = [jobs.submit(1, null, request()), jobs.submit(1, null, request()), jobs.submit(1, null, request())];
        const other = jobs.submit(2, null, request());
        jobs.cancelOwner(1, 'the window closed');
        for (const answer of answers) {
            expect(await answer).toEqual({ ok: false, code: 'failed', message: 'the window closed' });
        }
        // Only the running job of the closed window and the one of the other window ever ran.
        expect(running).toHaveLength(2);
        expect(running[0]!.job.signal.aborted).toBe(true);
        expect(running[1]!.job.signal.aborted).toBe(false);
        expect(jobs.counts(1)).toEqual({ active: 0, waiting: 0 });
        expect(idleCount()).toBe(0);
        running[1]!.resolve(new Uint8Array());
        await other;
        expect(idleCount()).toBe(1);
    });

    test('ends the jobs asked under another project once the window shows a new one, and keeps the rest', async () => {
        const { jobs, running } = harness();
        const old = jobs.submit(1, 'local:a', request('<p>a</p>'));
        const current = jobs.submit(1, 'local:b', request('<p>b</p>'));
        jobs.projectIs(1, 'local:b');
        expect(await old).toEqual({ ok: false, code: 'failed', message: 'the window turned to another project' });
        expect(running.map((entry) => entry.job.request.html)).toEqual(['<p>a</p>', '<p>b</p>']);
        jobs.projectIs(1, 'local:b');
        running[1]!.resolve(new Uint8Array([2]));
        expect(await current).toEqual({ ok: true, bytes: new Uint8Array([2]) });
    });
});

describe('a request from the preload', () => {
    test('is taken in the shape of the bridge', () => {
        expect(parseRenderRequest(request())).toEqual(request());
        expect(parseRenderRequest({ ...request(), page: { size: 'Letter', landscape: true, margins: 'none' } })?.page).toEqual({
            size: 'Letter',
            landscape: true,
            margins: 'none'
        });
    });

    test('is refused in any other shape', () => {
        for (const value of [
            null,
            'html',
            { ...request(), format: 'png' },
            { ...request(), html: 42 },
            { ...request(), page: null },
            { ...request(), page: { ...PAGE, size: 'B5' } },
            { ...request(), page: { ...PAGE, landscape: 'yes' } },
            { ...request(), page: { ...PAGE, margins: 12 } }
        ]) {
            expect(parseRenderRequest(value)).toBeNull();
        }
    });
});
