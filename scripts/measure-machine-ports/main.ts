import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import { createServer as createNet, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DesktopIpc } from '../../apps/desktop/src/main/ipc.ts';
import { installMachinePorts } from '../../apps/desktop/src/main/machine-ports.ts';
import { hardenGuestPreferences } from '../../apps/desktop/src/web-guards.ts';

/*
 * The measurement of how the pages of another machine's local servers reach it from the desktop: the same fake site
 * (a) loaded straight on this computer and (b) through the shell's session proxy and fixed IPC messages of
 * `apps/desktop/src/machine-ports` and the page's port streams. This file is the Electron main process; `run.ts`
 * starts it.
 */

// A plain require: the bundler's ESM interop copies enumerable keys, and electron's are getters.
const { app, BrowserWindow, ipcMain } = require('electron') as typeof import('electron');

const RUNS = Number(process.env.RUNS ?? 3);
const RESULT_FILE = process.env.RESULT_FILE ?? join(tmpdir(), 'machine-ports-result.json');
const MACHINE_URL = process.env.MACHINE_URL ?? '';
const HERE = process.env.HARNESS_DIR ?? __dirname;
const SITE_PORT = Number(process.env.SITE_PORT ?? 0);
const SEEN_PORT = Number(process.env.SEEN_PORT ?? 0);
const SMALL_BYTES = 1024;
const BIG_MB = Number(process.env.BIG_MB ?? 8);

const PAGE = `<!doctype html><title>measure</title><script>
(async () => {
    const r = {};
    const nav = performance.getEntriesByType('navigation')[0];
    r.ttfbMs = Math.round(nav.responseStart);
    const pool = async (count, width, task) => {
        let next = 0;
        await Promise.all(Array.from({ length: width }, async () => { while (next < count) { await task(next++); } }));
    };
    let start = performance.now();
    await pool(200, 6, (i) => fetch('/small/' + i, { cache: 'no-store' }).then((x) => x.arrayBuffer()));
    r.smallMs = Math.round(performance.now() - start);
    start = performance.now();
    const big = await (await fetch('/big?mb=${BIG_MB}', { cache: 'no-store' })).arrayBuffer();
    r.bigMs = Math.round(performance.now() - start);
    start = performance.now();
    const up = await (await fetch('/up', { method: 'POST', body: new Uint8Array(2 * 1024 * 1024) })).json();
    r.upMs = Math.round(performance.now() - start);
    r.upBytes = up.bytes;
    r.siteAuthStatus = (await fetch('/protected', { cache: 'no-store' })).status;
    r.proxyHeadersSeenBySite = (await (await fetch('/seen', { cache: 'no-store' })).json()).proxyHeaders;
    start = performance.now();
    r.ws = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve('timeout'), 5000);
        const socket = new WebSocket('ws://' + location.host + '/ws');
        socket.onmessage = () => { clearTimeout(timer); resolve(Math.round(performance.now() - start)); };
        socket.onerror = () => { clearTimeout(timer); resolve('error'); };
    });
    document.title = 'RESULT:' + JSON.stringify(r);
})().catch((e) => { document.title = 'RESULT:' + JSON.stringify({ error: String(e) }); });
</script>`;

/* A site with the traffic of a development server: a page, small assets, a large bundle, an upload and a WebSocket. */
async function startSite(port: number): Promise<{ stop(): void }> {
    let proxyHeaders = 0;
    const server = createHttp((request, response) => {
        const url = new URL(request.url ?? '/', 'http://site');
        const headers = { 'cache-control': 'no-store', 'content-type': 'application/octet-stream' };

        if (Object.keys(request.headers).some((name) => name.startsWith('proxy-'))) {
            proxyHeaders += 1;
        }

        if (url.pathname === '/') {
            response.writeHead(200, { ...headers, 'content-type': 'text/html' });
            response.end(PAGE);
        } else if (url.pathname.startsWith('/small/')) {
            response.writeHead(200, { ...headers, 'content-length': SMALL_BYTES });
            response.end(Buffer.alloc(SMALL_BYTES, 97));
        } else if (url.pathname === '/big') {
            const total = Number(url.searchParams.get('mb') ?? 1) * 1024 * 1024;
            let sent = 0;

            response.writeHead(200, { ...headers, 'content-length': total });

            const push = (): void => {
                while (sent < total) {
                    const piece = Buffer.alloc(Math.min(65536, total - sent), 98);

                    sent += piece.length;

                    if (!response.write(piece)) {
                        response.once('drain', push);

                        return;
                    }
                }

                response.end();
            };

            push();
        } else if (url.pathname === '/protected') {
            // The site's own 401: a login for this must never be answered with the proxy's secret.
            response.writeHead(401, { ...headers, 'www-authenticate': 'Basic realm="site"', 'content-length': 0 });
            response.end();
        } else if (url.pathname === '/seen') {
            response.writeHead(200, { ...headers, 'content-type': 'application/json' });
            response.end(JSON.stringify({ proxyHeaders }));
        } else if (url.pathname === '/up') {
            let bytes = 0;

            request.on('data', (chunk: Buffer) => (bytes += chunk.length));
            request.on('end', () => {
                response.writeHead(200, { ...headers, 'content-type': 'application/json' });
                response.end(JSON.stringify({ bytes }));
            });
        } else {
            response.writeHead(404).end();
        }
    });

    server.on('upgrade', (request, socket) => {
        const accept = createHash('sha1')
            .update(`${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
            .digest('base64');

        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        socket.write(Buffer.from([0x81, 0x05, ...Buffer.from('hello')]));
        socket.on('data', () => undefined);
        socket.on('error', () => undefined);
    });

    await new Promise<void>((resolve) => server.listen({ host: '127.0.0.1', port }, () => resolve()));

    return { stop: () => server.close() };
}

/* This computer's own loopback on the port the page names: whatever reaches it went around the machine and is a leak. */
async function startDecoy(port: number): Promise<{ hits(): number; stop(): void }> {
    let hits = 0;
    const servers: Server[] = [];

    for (const host of ['127.0.0.1', '::1']) {
        const server = createNet((socket) => {
            hits += 1;
            socket.on('error', () => undefined);
            socket.destroy();
        });

        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen({ host, port }, () => resolve());
        });
        servers.push(server);
    }

    return { hits: () => hits, stop: () => servers.forEach((server) => server.close()) };
}

interface Sample {
    peakMainRssMb: number;
    peakAllWorkingSetMb: number;
}

function sampler(): { stop(): Sample } {
    let main = 0;
    let all = 0;
    const timer = setInterval(() => {
        main = Math.max(main, process.memoryUsage().rss);
        all = Math.max(
            all,
            app.getAppMetrics().reduce((sum, metric) => sum + metric.memory.workingSetSize * 1024, 0)
        );
    }, 25);

    return {
        stop: () => {
            clearInterval(timer);

            return { peakMainRssMb: Math.round(main / 1048576), peakAllWorkingSetMb: Math.round(all / 1048576) };
        }
    };
}

void app.whenReady().then(async () => {
    const guestPreload = join(tmpdir(), 'machine-ports-empty-guest.cjs');

    writeFileSync(guestPreload, '');

    const site = await startSite(SITE_PORT);
    const decoy = await startDecoy(SEEN_PORT);
    const relayWindow = new BrowserWindow({
        show: false,
        webPreferences: {
            preload: join(HERE, 'preload.cjs'),
            webviewTag: true,
            contextIsolation: true,
            sandbox: true,
            additionalArguments: [`--machine=${MACHINE_URL}`]
        }
    });
    const contents = relayWindow.webContents;
    const ipc = {
        handle: (channel: string, handler: (...args: never[]) => unknown) => ipcMain.handle(channel, handler as never),
        on: (channel: string, listener: (...args: never[]) => void) => ipcMain.on(channel, listener as never),
        senderWindow: () => relayWindow
    } as unknown as DesktopIpc;
    const ports = installMachinePorts(ipc, guestPreload);

    contents.on('will-attach-webview', (event, preferences) => {
        const own = hardenGuestPreferences(preferences, (partition) => ports.owns(contents, partition));

        if (!own && !(preferences.partition ?? '').startsWith('baseline-')) {
            event.preventDefault();
        }
    });

    await contents.loadFile(join(HERE, 'relay.html'));

    const results: Array<Record<string, unknown>> = [];

    for (const kind of ['baseline', 'bridge'] as const) {
        for (let run = 1; run <= RUNS; run += 1) {
            const sampling = sampler();
            const before = decoy.hits();
            let outcome: unknown;

            try {
                outcome = await contents.executeJavaScript(`window.runScenario(${JSON.stringify({ kind, sitePort: SITE_PORT, seenPort: SEEN_PORT, run })})`);
            } catch (e) {
                outcome = { error: String(e) };
            }

            results.push({ kind, run, leakedToLocalLoopback: decoy.hits() - before, ...sampling.stop(), ...(outcome as object) });
        }
    }

    writeFileSync(RESULT_FILE, JSON.stringify(results, null, 2));
    site.stop();
    decoy.stop();
    app.quit();
});

app.on('window-all-closed', () => undefined);
