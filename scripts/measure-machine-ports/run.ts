import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

/*
 * Builds the measurement and runs it against Electron once per round trip time.
 *
 *   bun scripts/measure-machine-ports/run.ts --electron apps/desktop/node_modules/.bin/electron --rtt 0,100 --runs 3
 *
 * The fake machine is the real dispatcher and port streams of the daemon behind a WebSocket on loopback
 * (`machine.ts`), so what is measured is the path inside the desktop app plus the daemon's side of the wire, with
 * the round trip added on the link and no network.
 */
const { values } = parseArgs({
    options: {
        electron: { type: 'string' },
        rtt: { type: 'string', default: '0,100' },
        runs: { type: 'string', default: '3' },
        mb: { type: 'string', default: '8' }
    }
});

if (values.electron === undefined) {
    throw new Error('Pass --electron with the path of the Electron binary');
}

async function freePort(): Promise<number> {
    const server = createServer();

    await new Promise<void>((resolve) => server.listen({ host: '127.0.0.1', port: 0 }, () => resolve()));

    const port = (server.address() as { port: number }).port;

    await new Promise<void>((resolve) => server.close(() => resolve()));

    return port;
}

const here = import.meta.dir;
const out = join(tmpdir(), `machine-ports-${Date.now()}`);

mkdirSync(out, { recursive: true });
copyFileSync(join(here, 'relay.html'), join(out, 'relay.html'));

for (const [entry, target, name] of [
    ['main.ts', 'node', 'main.cjs'],
    ['preload.ts', 'node', 'preload.cjs'],
    ['relay-page.ts', 'browser', 'relay-page.js']
] as const) {
    const built = await Bun.build({
        entrypoints: [join(here, entry)],
        target,
        format: target === 'node' ? 'cjs' : 'iife',
        external: ['electron'],
        conditions: ['source'],
        outdir: out,
        naming: name
    });

    if (!built.success) {
        throw new Error(built.logs.join('\n'));
    }
}

const table: string[][] = [];

for (const rtt of values.rtt!.split(',')) {
    const sitePort = await freePort();
    const seenPort = await freePort();
    const machine = Bun.spawn(['bun', join(here, 'machine.ts'), '--rtt', rtt, '--map', `${seenPort}:${sitePort}`], { stdout: 'pipe', stderr: 'inherit' });
    const ready = new TextDecoder().decode((await machine.stdout.getReader().read()).value);
    const port = /READY (\d+)/.exec(ready)?.[1];

    if (port === undefined) {
        machine.kill();
        throw new Error(`The machine did not start: ${ready}`);
    }

    const resultFile = join(out, `result-${rtt}.json`);
    const electron = Bun.spawn([values.electron, join(out, 'main.cjs')], {
        env: {
            ...process.env,
            MACHINE_URL: `ws://127.0.0.1:${port}`,
            RESULT_FILE: resultFile,
            HARNESS_DIR: out,
            RUNS: values.runs!,
            BIG_MB: values.mb!,
            SITE_PORT: String(sitePort),
            SEEN_PORT: String(seenPort)
        },
        stdout: 'inherit',
        stderr: 'inherit'
    });

    await electron.exited;
    machine.kill();

    const rows = JSON.parse(readFileSync(resultFile, 'utf8')) as Array<Record<string, number | string>>;

    for (const kind of ['baseline', 'bridge']) {
        const mine = rows.filter((row) => row.kind === kind);
        const median = (key: string): string => {
            const numbers = mine
                .map((row) => row[key])
                .filter((value): value is number => typeof value === 'number')
                .sort((a, b) => a - b);

            return numbers.length === 0 ? String(mine[0]?.[key] ?? mine[0]?.error ?? '-') : String(numbers[Math.floor(numbers.length / 2)]);
        };
        const bigMs = Number(median('bigMs'));

        table.push([
            `${rtt} ms`,
            kind,
            median('ttfbMs'),
            median('smallMs'),
            median('bigMs'),
            Number.isFinite(bigMs) && bigMs > 0 ? (Number(values.mb) / (bigMs / 1000)).toFixed(1) : '-',
            median('upMs'),
            median('ws'),
            `${median('leakedToLocalLoopback')} / ${median('siteAuthStatus')} / ${median('proxyHeadersSeenBySite')}`,
            median('peakMainRssMb'),
            median('peakAllWorkingSetMb')
        ]);
    }
}

const header = [
    'RTT',
    'path',
    'TTFB ms',
    '200 small ms',
    `${values.mb} MiB ms`,
    'MiB/s',
    '2 MiB up ms',
    'ws first msg ms',
    'leaks / site 401 / proxy headers at site',
    'peak main RSS MB',
    'peak all MB'
];

console.log([header, header.map(() => '---'), ...table].map((row) => `| ${row.join(' | ')} |`).join('\n'));
console.log(`\nraw: ${out}`);
