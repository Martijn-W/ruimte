import { describe, expect, test } from 'bun:test';
import { RENDER_PNG_MAX_EDGE } from '@ruimte/contracts/extension-client';
import type { RenderPdfRequest, RenderPngRequest } from '@ruimte/desktop-bridge';
import {
    createRenderJobs,
    dialogPrint,
    documentResult,
    parsePrintRequest,
    parseRenderRequest,
    pngCapture,
    pngLayout,
    printResult,
    RenderFailure,
    type RenderJob,
    type RenderJobsOptions
} from './render-jobs';

const PAGE = { size: 'A4', landscape: false, margins: 'default' } as const;

function request(html = '<!doctype html><p>synthetic</p>'): RenderPdfRequest {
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
        const letter = parseRenderRequest({ ...request(), page: { size: 'Letter', landscape: true, margins: 'none' } });
        expect(letter?.format === 'pdf' ? letter.page : null).toEqual({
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

function pngRequest(overrides: Partial<RenderPngRequest> = {}): RenderPngRequest {
    return { format: 'png', html: '<!doctype html><p>synthetic</p>', width: 640, scale: 2, ...overrides };
}

describe('a PNG request from the preload', () => {
    test('is taken with a width and a scale', () => {
        expect(parseRenderRequest(pngRequest())).toEqual(pngRequest());
        expect(parseRenderRequest(pngRequest({ width: 1, scale: 0.5 }))).toEqual(pngRequest({ width: 1, scale: 0.5 }));
        expect(parseRenderRequest(pngRequest({ width: 8192, scale: 4 }))).toEqual(pngRequest({ width: 8192, scale: 4 }));
        expect(parseRenderRequest(pngRequest({ width: 412.5 }))?.format).toBe('png');
    });

    test('is refused with a width or scale out of range, or without them', () => {
        for (const value of [
            pngRequest({ width: 0 }),
            pngRequest({ width: 8193 }),
            pngRequest({ width: Number.NaN }),
            pngRequest({ width: Number.POSITIVE_INFINITY }),
            pngRequest({ scale: 0.25 }),
            pngRequest({ scale: 4.5 }),
            { ...pngRequest(), width: '640' },
            { format: 'png', html: '<p>x</p>' },
            { ...pngRequest(), html: null }
        ]) {
            expect(parseRenderRequest(value)).toBeNull();
        }
    });
});

describe('the layout of a PNG', () => {
    test('is the asked width times the scale, by the document height times the scale', () => {
        const layout = pngLayout(640, 1000.4, 2, 2);
        expect(layout).toEqual({ ok: true, value: { width: 1280, height: 2001, zoom: 1, windowWidth: 640, windowHeight: 1001 } });
    });

    test('zooms the page so the screen draws the asked scale, sharp on any display', () => {
        // Scale 1 on a Retina display: half the zoom, half the window, the same CSS width.
        expect(pngLayout(800, 600, 1, 2)).toEqual({ ok: true, value: { width: 800, height: 600, zoom: 0.5, windowWidth: 400, windowHeight: 300 } });
        // Scale 2 on a plain display: twice the zoom, so the capture is drawn at twice the pixels instead of stretched.
        expect(pngLayout(800, 600, 2, 1)).toEqual({ ok: true, value: { width: 1600, height: 1200, zoom: 2, windowWidth: 1600, windowHeight: 1200 } });
        expect(pngLayout(800, 600, 3, 1.5)).toMatchObject({ ok: true, value: { width: 2400, height: 1800, zoom: 2 } });
    });

    test('keeps the zoom within what Chromium takes, and leaves the rest to scaling the capture', () => {
        const low = pngLayout(800, 600, 0.5, 3);
        expect(low).toMatchObject({ ok: true, value: { width: 400, height: 300, zoom: 0.25, windowWidth: 200, windowHeight: 150 } });
    });

    test('never answers an image of no pixels', () => {
        expect(pngLayout(1, 0, 0.5, 2)).toMatchObject({ ok: true, value: { width: 1, height: 1 } });
    });

    test('refuses more than 32 megapixels with limit, before anything grows', () => {
        // 4000 by 8000 is 32 megapixels exactly, and one row more is over.
        expect(pngLayout(2000, 4000, 2, 2, { maxPixels: 32_000_000, maxEdge: 1_000_000 }).ok).toBe(true);
        expect(pngLayout(2000, 4000.5, 2, 2, { maxPixels: 32_000_000, maxEdge: 1_000_000 })).toEqual({
            ok: false,
            code: 'limit',
            message: 'the image would be 4000 by 8001 pixels, more than 32 megapixels'
        });
    });

    test('refuses a document taller than one capture holds, rather than cutting it', () => {
        // 1000 by 16385 is 16 megapixels, under the limit, but a capture is 16384 device pixels high at most, whatever the display.
        expect(pngLayout(1000, 16384, 1, 2).ok).toBe(true);
        expect(pngLayout(1000, 16385, 1, 2)).toEqual({
            ok: false,
            code: 'limit',
            message: 'the document is 16385 pixels high, higher than one capture of 16384 device pixels holds at scale 1'
        });
        expect(pngLayout(400, 20_000, 1, 1)).toMatchObject({ ok: false, code: 'limit' });
        expect(RENDER_PNG_MAX_EDGE).toBe(16384);
    });

    test('refuses a width the capture cannot hold at the asked scale', () => {
        expect(pngLayout(8192, 1, 4, 2)).toEqual({
            ok: false,
            code: 'limit',
            message: 'a width of 8192 pixels at scale 4 is wider than one capture of 16384 device pixels'
        });
    });
});

describe('the capture of a PNG', () => {
    const layout = { width: 1280, height: 2000, zoom: 1, windowWidth: 640, windowHeight: 1000 };

    test('is taken as is when it has the asked size', () => {
        expect(pngCapture({ width: 1280, height: 2000 }, layout)).toEqual({ ok: true, value: { resize: false } });
    });

    test('is scaled to the asked size when the display had another density than it said', () => {
        expect(pngCapture({ width: 640, height: 1000 }, layout)).toEqual({ ok: true, value: { resize: true } });
        expect(pngCapture({ width: 1920, height: 3000 }, layout)).toEqual({ ok: true, value: { resize: true } });
    });

    test('allows a pixel of rounding in the height', () => {
        expect(pngCapture({ width: 1280, height: 2002 }, layout).ok).toBe(true);
        expect(pngCapture({ width: 1280, height: 1998 }, layout).ok).toBe(true);
    });

    test('refuses a capture the window could not grow to, instead of stretching it', () => {
        expect(pngCapture({ width: 1280, height: 1800 }, layout)).toEqual({
            ok: false,
            code: 'limit',
            message: 'the capture is 1800 pixels high where 2000 were asked; the window did not grow to the document'
        });
    });

    test('refuses an empty capture as failed and a giant one as limit, checked again after the capture', () => {
        expect(pngCapture({ width: 0, height: 0 }, layout)).toMatchObject({ ok: false, code: 'failed' });
        expect(pngCapture({ width: 1280, height: 20_000 }, { ...layout, windowHeight: 10_000 })).toMatchObject({ ok: false, code: 'limit' });
        expect(
            pngCapture({ width: 12_000, height: 12_000 }, { ...layout, windowWidth: 6000, windowHeight: 6000 }, { maxPixels: 32_000_000, maxEdge: 100_000 })
        ).toMatchObject({
            ok: false,
            code: 'limit'
        });
    });
});

describe('a print to the system dialog', () => {
    function printRequest(html = '<!doctype html><p>synthetic</p>') {
        return { format: 'print', html, page: PAGE } as const;
    }

    /* The dialog of a window, answered when the test says so, and the job that ran it. */
    function dialogOf(running: { job: RenderJob; resolve(bytes: Uint8Array): void; reject(error: unknown): void }) {
        let answer: ((success: boolean, failureReason: string) => void) | null = null;
        running.job.waitForPerson();
        dialogPrint((given) => {
            answer = given;
        }).then(
            () => running.resolve(new Uint8Array()),
            (e: unknown) => running.reject(e)
        );
        return (success: boolean, failureReason: string) => answer?.(success, failureReason);
    }

    test('answers once when the person prints, even if the dialog answers again', async () => {
        const { jobs, running } = harness();
        const results: unknown[] = [];
        const answer = jobs.submit(1, 'local:p', printRequest()).then((result) => {
            results.push(printResult(result));
            return result;
        });
        const respond = dialogOf(running[0]!);
        respond(true, '');
        respond(false, 'Print job canceled');
        await answer;
        await settle();
        expect(results).toEqual([{ ok: true }]);
    });

    test('answers refused once when the person cancels', async () => {
        const { jobs, running } = harness();
        const results: unknown[] = [];
        const answer = jobs.submit(1, 'local:p', printRequest()).then((result) => {
            results.push(printResult(result));
            return result;
        });
        const respond = dialogOf(running[0]!);
        respond(false, 'Print job canceled');
        respond(true, '');
        await answer;
        await settle();
        expect(results).toEqual([{ ok: false, code: 'refused', message: 'the print was cancelled' }]);
    });

    test("answers failed with Chromium's reason for any other end of the dialog", async () => {
        await expect(dialogPrint((answer) => answer(false, 'Invalid printer settings'))).rejects.toMatchObject({
            code: 'failed',
            message: 'Invalid printer settings'
        });
        await expect(dialogPrint((answer) => answer(false, ''))).rejects.toMatchObject({ code: 'failed', message: 'the print failed' });
    });

    test('keeps no deadline while the person is in the dialog, but keeps it until then', async () => {
        const { jobs, running, advance, timerCount } = harness();
        const results: unknown[] = [];
        const answer = jobs.submit(1, 'local:p', printRequest()).then((result) => {
            results.push(result);
            return result;
        });
        expect(timerCount()).toBe(1);
        const respond = dialogOf(running[0]!);
        expect(timerCount()).toBe(0);
        advance(10 * 60_000);
        await settle();
        expect(results).toEqual([]);
        respond(true, '');
        expect(printResult(await answer)).toEqual({ ok: true });

        const slow = jobs.submit(1, 'local:p', printRequest());
        advance(30_000);
        expect(printResult(await slow)).toMatchObject({ ok: false, code: 'timeout' });
    });

    test('answers once when the window closes while the dialog is up, and not again when the dialog gives up', async () => {
        const { jobs, running } = harness();
        const results: unknown[] = [];
        const answer = jobs.submit(1, 'local:p', printRequest()).then((result) => {
            results.push(printResult(result));
            return result;
        });
        const respond = dialogOf(running[0]!);
        jobs.cancelOwner(1, 'the window closed');
        expect(running[0]!.job.signal.aborted).toBe(true);
        respond(false, 'Print job canceled');
        await answer;
        await settle();
        expect(results).toEqual([{ ok: false, code: 'failed', message: 'the window closed' }]);
    });

    test('waits behind a PDF of the same window, on the same queue', async () => {
        const { jobs, running } = harness();
        const pdf = jobs.submit(1, 'local:p', request());
        const print = jobs.submit(1, 'local:p', printRequest('<p>print</p>'));
        expect(jobs.counts(1)).toEqual({ active: 1, waiting: 1 });
        running[0]!.resolve(new Uint8Array([1]));
        await pdf;
        expect(running).toHaveLength(2);
        expect(running[1]!.job.request.format).toBe('print');
        expect(jobs.take(running[1]!.job.token)).toBe('<p>print</p>');
        running[1]!.resolve(new Uint8Array());
        expect(printResult(await print)).toEqual({ ok: true });
    });

    test('lets renders of the window run while its dialog is up, and counts the dialog against no limit', async () => {
        const { jobs, running } = harness();
        const print = jobs.submit(1, 'local:p', printRequest());
        const respond = dialogOf(running[0]!);
        const renders = [request('<p>1</p>'), request('<p>2</p>'), request('<p>3</p>')].map((asked) => jobs.submit(1, 'local:p', asked));

        expect(running).toHaveLength(2);
        expect(jobs.take(running[1]!.job.token)).toBe('<p>1</p>');
        expect(jobs.counts(1)).toEqual({ active: 1, waiting: 2 });
        running[1]!.resolve(new Uint8Array([1]));
        expect(await renders[0]).toEqual({ ok: true, bytes: new Uint8Array([1]) });
        running[2]!.resolve(new Uint8Array([2]));
        expect(await renders[1]).toEqual({ ok: true, bytes: new Uint8Array([2]) });
        running[3]!.resolve(new Uint8Array([3]));
        expect(await renders[2]).toEqual({ ok: true, bytes: new Uint8Array([3]) });

        respond(true, '');
        expect(printResult(await print)).toEqual({ ok: true });
    });

    test('keeps one dialog per window: a second print waits until the first is answered, with renders passing it', async () => {
        const { jobs, running } = harness();
        const first = jobs.submit(1, 'local:p', printRequest('<p>first</p>'));
        const respond = dialogOf(running[0]!);
        const second = jobs.submit(1, 'local:p', printRequest('<p>second</p>'));
        const pdf = jobs.submit(1, 'local:p', request('<p>pdf</p>'));

        expect(running.map((run) => run.job.request.html)).toEqual(['<p>first</p>', '<p>pdf</p>']);
        running[1]!.resolve(new Uint8Array([1]));
        await pdf;
        expect(running).toHaveLength(2);

        respond(false, 'Print job canceled');
        expect(printResult(await first)).toMatchObject({ ok: false, code: 'refused' });
        expect(running.map((run) => run.job.request.html)).toEqual(['<p>first</p>', '<p>pdf</p>', '<p>second</p>']);
        running[2]!.resolve(new Uint8Array());
        expect(printResult(await second)).toEqual({ ok: true });
    });

    test('ends the print whose dialog is up with the rest when the window closes, and is idle after', async () => {
        const { jobs, running, idleCount } = harness();
        const print = jobs.submit(1, 'local:p', printRequest());
        dialogOf(running[0]!);
        const pdf = jobs.submit(1, 'local:p', request());

        jobs.cancelOwner(1, 'the window closed');
        expect(printResult(await print)).toMatchObject({ ok: false, code: 'failed' });
        expect(await pdf).toMatchObject({ ok: false, code: 'failed' });
        expect(jobs.counts(1)).toEqual({ active: 0, waiting: 0 });
        expect(idleCount()).toBe(1);
    });

    test('takes a request from the preload only in the shape of the bridge', () => {
        expect(parsePrintRequest({ html: '<p>x</p>', page: PAGE })).toEqual({ html: '<p>x</p>', page: PAGE });
        for (const value of [null, { html: 1, page: PAGE }, { html: '<p>x</p>' }, { html: '<p>x</p>', page: { ...PAGE, size: 'B5' } }]) {
            expect(parsePrintRequest(value)).toBeNull();
        }
    });

    test('never answers a PDF with the code of a cancelled dialog', () => {
        expect(documentResult({ ok: false, code: 'refused', message: 'x' })).toEqual({ ok: false, code: 'failed', message: 'x' });
        expect(documentResult({ ok: false, code: 'limit', message: 'x' })).toEqual({ ok: false, code: 'limit', message: 'x' });
    });
});
