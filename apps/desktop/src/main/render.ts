import { randomBytes } from 'node:crypto';
import { DESKTOP_APP_SCHEME } from '@ruimte/contracts';
import type { PrintDocumentResult, RenderDocumentResult, RenderPage, RenderPngRequest } from '@ruimte/desktop-bridge';
import { electron } from '../electron';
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
    type PngLayout,
    type RenderJob,
    type RenderJobRequest
} from '../render-jobs';
import { RENDER_PARTITION, renderJobUrl, renderRequestAllowed } from '../web-guards';
import type { DesktopIpc } from './ipc';

const { BrowserWindow, screen, session } = electron;

/* An isolated world of the shell's own: the document's policy has no `script-src`, and no page policy reaches here. */
const READY_WORLD = 1201;

/*
 * Whether the document is whole, read from outside it: every font it uses and every image settled,
 * then decoded. A face or an image that failed means the snapshot lost something, so nothing is printed.
 */
const READY_CODE = `(async () => {
    await document.fonts.ready;
    const images = [...document.images];
    await Promise.all(images.map((image) => image.complete ? null : new Promise((done) => {
        image.addEventListener('load', done, { once: true });
        image.addEventListener('error', done, { once: true });
    })));
    const decoded = await Promise.all(images.map((image) => image.decode().then(() => true, () => false)));
    return {
        images: images.length,
        brokenImages: images.filter((image, i) => image.naturalWidth === 0 || !decoded[i]).length,
        brokenFonts: [...document.fonts].filter((face) => face.status === 'error').length,
        height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0)
    };
})()`;

/* Two frames after the window grew, so the capture has its new size; a timer, since a hidden window may get no frame. */
const FRAMES_CODE = `new Promise((done) => {
    let frames = 0;
    const tick = () => (++frames >= 2 ? done(true) : requestAnimationFrame(tick));
    requestAnimationFrame(tick);
    setTimeout(() => done(false), 250);
})`;

/* How often a capture that came back smaller than the grown window is taken again before the job gives up. */
const CAPTURE_ATTEMPTS = 3;

interface Readiness {
    images: number;
    brokenImages: number;
    brokenFonts: number;
    /* In CSS pixels, at the width the document laid out at. */
    height: number;
}

function isReadiness(value: unknown): value is Readiness {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const { images, brokenImages, brokenFonts, height } = value as Record<string, unknown>;
    return typeof images === 'number' && typeof brokenImages === 'number' && typeof brokenFonts === 'number' && typeof height === 'number';
}

/* The window of a PNG opens on the primary display, so its density is known before the first frame; the capture checks it. */
function pngStart(request: RenderPngRequest): { layout: PngLayout; deviceScale: number; area: Electron.Rectangle } {
    const display = screen.getPrimaryDisplay();
    const layout = pngLayout(request.width, 1, request.scale, display.scaleFactor);
    if (!layout.ok) {
        throw new RenderFailure(layout.code, layout.message);
    }
    return { layout: layout.value, deviceScale: display.scaleFactor, area: display.workArea };
}

function pdfOptions(page: RenderPage): Electron.PrintToPDFOptions {
    return {
        pageSize: page.size,
        landscape: page.landscape,
        printBackground: true,
        // The document's `@page` (the client's `page.ts`) decides the paper and margins; these are for one without.
        preferCSSPageSize: true,
        ...(page.margins === 'none' ? { margins: { top: 0, bottom: 0, left: 0, right: 0 } } : {})
    };
}

/* The system's dialog, with the page as it opens; whatever the person picks there wins. */
function dialogOptions(page: RenderPage): Electron.WebContentsPrintOptions {
    return {
        silent: false,
        printBackground: true,
        pageSize: page.size,
        landscape: page.landscape,
        ...(page.margins === 'none' ? { margins: { marginType: 'none' } } : {})
    };
}

interface RenderWiring {
    /* The app scheme's answer on the render session (`answerRenderRequest` in `app-scheme.ts`), handed the job store. */
    answer(request: Request, take: (token: string) => string | null): Response;
    /* What a window shows, so its jobs end when it turns to another project. */
    projectOf(window: Electron.BrowserWindow): string | null;
}

export interface Render {
    /* After the app is ready: the render partition gets the scheme and refuses everything else. */
    sealSession(): void;
}

/*
 * Prints a page's document in a hidden window on the render partition, with no preload, no Node and
 * no script of the document running: to PDF bytes, or through the system's print dialog. The document
 * is served once under its job's token; every way a job ends closes its window (`render-jobs.ts`).
 */
export function installRender(ipc: DesktopIpc, wiring: RenderWiring): Render {
    const renderSession = () => session.fromPartition(RENDER_PARTITION);
    const askers = new WeakMap<RenderJobRequest, Electron.BrowserWindow>();
    const served = new Set<string>();
    const watched = new WeakSet<Electron.BrowserWindow>();

    const jobs = createRenderJobs({
        run,
        // Hex, since the token is a host and a host has one case.
        newToken: () => randomBytes(24).toString('hex'),
        setTimer: (fire, ms) => {
            const timer = setTimeout(fire, ms);
            return () => clearTimeout(timer);
        },
        byteLength: (text) => Buffer.byteLength(text, 'utf8'),
        idle: () => {
            const own = renderSession();
            Promise.all([own.clearCache(), own.clearStorageData()]).catch((e: unknown) => {
                console.warn('The render session could not be cleared:', e instanceof Error ? e.message : e);
            });
        }
    });

    function take(token: string): string | null {
        const html = jobs.take(token);
        if (html !== null) {
            served.add(token);
        }
        return html;
    }

    /* Once per asking window: closing it, a crash or a new page ends what it asked for. */
    function watch(window: Electron.BrowserWindow): void {
        if (watched.has(window)) {
            return;
        }
        watched.add(window);
        const id = window.id;
        const contents = window.webContents;
        window.once('closed', () => jobs.cancelOwner(id, 'the window closed'));
        contents.on('render-process-gone', () => jobs.cancelOwner(id, 'the page stopped'));
        contents.on('did-start-navigation', (details) => {
            if (details.isMainFrame && !details.isSameDocument) {
                jobs.cancelOwner(id, 'the page left');
            }
        });
    }

    async function run(job: RenderJob): Promise<Uint8Array> {
        const asker = askers.get(job.request);
        const current = (): void => {
            if (asker !== undefined && !asker.isDestroyed()) {
                jobs.projectIs(asker.id, wiring.projectOf(asker));
            }
            if (job.signal.aborted) {
                throw new RenderFailure('failed', 'the job ended');
            }
        };
        current();
        const request = job.request;
        const png = request.format === 'png' ? pngStart(request) : null;
        const window = new BrowserWindow({
            show: false,
            // A PNG's window starts one point high: the document's height is read as its scroll height, which is never less than the window.
            ...(png === null ? { width: 794, height: 1123 } : { width: png.layout.windowWidth, height: 1, x: png.area.x, y: png.area.y }),
            useContentSize: true,
            enableLargerThanScreen: true,
            paintWhenInitiallyHidden: true,
            webPreferences: {
                session: renderSession(),
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
                nodeIntegrationInSubFrames: false,
                webviewTag: false,
                webgl: false,
                spellcheck: false,
                devTools: false,
                disableDialogs: true,
                navigateOnDragDrop: false,
                backgroundThrottling: false,
                // Chromium keeps a zoom per host, and each job is a host of its own (`renderJobUrl`).
                zoomFactor: png?.layout.zoom ?? 1
            }
        });
        const contents = window.webContents;
        const close = (): void => {
            if (!window.isDestroyed()) {
                window.destroy();
            }
        };
        job.signal.addEventListener('abort', close, { once: true });
        contents.on('will-navigate', (event) => event.preventDefault());
        contents.on('will-redirect', (event) => event.preventDefault());
        contents.on('will-attach-webview', (event) => event.preventDefault());
        contents.setWindowOpenHandler(() => ({ action: 'deny' }));
        const stopped = new Promise<never>((_resolve, reject) => {
            contents.once('render-process-gone', (_event, details) => reject(new RenderFailure('failed', `the render window stopped (${details.reason})`)));
        });
        // Held only to race against; a crash after the job ended has nobody left to tell.
        stopped.catch(() => undefined);
        const step = <T>(work: Promise<T>): Promise<T> => Promise.race([work, stopped]);
        try {
            await step(contents.loadURL(renderJobUrl(job.token)));
            if (!served.delete(job.token)) {
                throw new RenderFailure('failed', 'the document was not served');
            }
            current();
            const readiness: unknown = await step(contents.executeJavaScriptInIsolatedWorld(READY_WORLD, [{ code: READY_CODE }]));
            if (!isReadiness(readiness)) {
                throw new RenderFailure('failed', 'the document did not say whether it is ready');
            }
            if (readiness.brokenImages > 0 || readiness.brokenFonts > 0) {
                throw new RenderFailure('failed', `${readiness.brokenImages} images and ${readiness.brokenFonts} fonts of the document did not load`);
            }
            current();
            if (request.format === 'print') {
                // From here the job waits on the person, for as long as they take; the window, the page and a crash still end it.
                job.waitForPerson();
                await step(dialogPrint((answer) => contents.print(dialogOptions(request.page), answer)));
                return new Uint8Array();
            }
            if (request.format === 'pdf') {
                const pdf = await step(contents.printToPDF(pdfOptions(request.page)));
                current();
                return new Uint8Array(pdf.buffer, pdf.byteOffset, pdf.byteLength);
            }
            const bytes = await capture(window, request, png!.deviceScale, readiness.height, step);
            current();
            return bytes;
        } finally {
            served.delete(job.token);
            job.signal.removeEventListener('abort', close);
            close();
        }
    }

    /*
     * Grows the window to the whole document, checked against the limits first, and captures it. A
     * capture at another density than the display said is scaled to the asked size; one that came back
     * shorter than the window is taken again, and refused once the window would not grow.
     */
    async function capture(
        window: Electron.BrowserWindow,
        request: RenderPngRequest,
        deviceScale: number,
        height: number,
        step: <T>(work: Promise<T>) => Promise<T>
    ): Promise<Uint8Array> {
        const planned = pngLayout(request.width, height, request.scale, deviceScale);
        if (!planned.ok) {
            throw new RenderFailure(planned.code, planned.message);
        }
        const layout = planned.value;
        const contents = window.webContents;
        window.setContentSize(layout.windowWidth, layout.windowHeight);
        let refusal: { code: 'limit' | 'failed' | 'timeout'; message: string } = { code: 'failed', message: 'nothing was captured' };
        for (let attempt = 0; attempt < CAPTURE_ATTEMPTS; attempt++) {
            await step(contents.executeJavaScriptInIsolatedWorld(READY_WORLD, [{ code: FRAMES_CODE }]));
            const image = await step(contents.capturePage());
            const checked = pngCapture(image.getSize(), layout);
            if (!checked.ok) {
                refusal = checked;
                continue;
            }
            const result = checked.value.resize ? image.resize({ width: layout.width, height: layout.height, quality: 'best' }) : image;
            const size = result.getSize();
            if (size.width !== layout.width || size.height !== layout.height) {
                throw new RenderFailure(
                    'failed',
                    `the image came out ${size.width} by ${size.height} pixels where ${layout.width} by ${layout.height} were asked`
                );
            }
            const png = result.toPNG();
            return new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
        }
        throw new RenderFailure(refusal.code, refusal.message);
    }

    ipc.handle('render:document', async (event, value: unknown): Promise<RenderDocumentResult> => {
        const window = ipc.senderWindow(event);
        if (window === null) {
            return { ok: false, code: 'failed', message: 'no window asked' };
        }
        const request = parseRenderRequest(value);
        if (request === null) {
            return { ok: false, code: 'failed', message: 'not a render request' };
        }
        watch(window);
        askers.set(request, window);
        return documentResult(await jobs.submit(window.id, wiring.projectOf(window), request));
    });

    ipc.handle('render:print', async (event, value: unknown): Promise<PrintDocumentResult> => {
        const window = ipc.senderWindow(event);
        if (window === null) {
            return { ok: false, code: 'failed', message: 'no window asked' };
        }
        const parsed = parsePrintRequest(value);
        if (parsed === null) {
            return { ok: false, code: 'failed', message: 'not a print request' };
        }
        const request: RenderJobRequest = { format: 'print', ...parsed };
        watch(window);
        askers.set(request, window);
        return printResult(await jobs.submit(window.id, wiring.projectOf(window), request));
    });

    return {
        sealSession: () => {
            const own = renderSession();
            own.protocol.handle(DESKTOP_APP_SCHEME, (request) => wiring.answer(request, take));
            own.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !renderRequestAllowed(details.url) }));
            own.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
            own.setPermissionCheckHandler(() => false);
            own.on('will-download', (event) => event.preventDefault());
            own.setSpellCheckerEnabled(false);
        }
    };
}
