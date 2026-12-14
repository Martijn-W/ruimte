import { test } from 'bun:test';
import { ChatHostProvider } from '@adecore/agents-react';
import { useChats } from '@adecore/agents-react/state';
import { UIProvider } from '@adecore/ui';
import type { ChatItem, ProjectCanvasView, ProjectNode } from '@ruimte/contracts';
import i18next from 'i18next';
import { Profiler, act } from 'react';
import { createRoot } from 'react-dom/client';
import { Canvas } from '@/canvas/Canvas';
import { farNodeKey } from '@/canvas/culling';
import { WORKSPACE_CHAT_HOST } from '@/chat/workspace-host';
import { canvasOfNode, defaultCanvases } from '@/state/canvas';
import { useDocument } from '@/state/document';
import { visibleNodeIds } from '@/state/node-in-view';
import { useSettings } from '@/state/settings';
import { CellViewContext } from '@/state/workspace-stores';
import { lineRoutes } from '@/surface/canvas/line-routes';
import { installWorkspace } from '@/wiring/workspace';
import { ConnectionProvider } from '@/workspace/ConnectionProvider';
import { windowWorkspace } from '@/workspace/window';
import { chatInfoOf } from '../chat-info';
import { layOut } from '../dom';
import { FakeMachine } from '../fake-machine';
import { claudeProvider } from '../fake-provider';
import { openFakeWorkspace } from '../fake-workspace';
import { median } from './bench';

/*
 * What React renders on a canvas of 60 nodes, 45 edges and 12 texts while a person pans, zooms, drags, clicks and
 * reads a streaming chat. It needs the page and the preloads of the DOM run, so it runs under that runner:
 *
 *     bun --config=dom.bunfig.toml test --conditions=source ./apps/client/testing/performance/canvas-render.tsx
 *
 * `counts` in what it prints are renders per component, the same on every run. `timingsMs` are noise next to
 * them: React's development build in a page that lays nothing out, good for an order of magnitude on one machine.
 * Nothing here is a wall time of the page, since happy-dom spends most of that matching CSS rules. `BENCH_RUNS`
 * sets how many runs a timing is the median of.
 */

const RUNS = Number(process.env.BENCH_RUNS ?? 3);
const MICRO_RUNS = 11;
const VIEW_ID = 'bench-canvas';
const VIEWPORT = { w: 1280, h: 800 };
const CAMERA = { x: 0, y: 0, zoom: 0.65 };
const TARGET_ID = 'chat-01';
const FRAMES = 60;
const CLICKS = 30;

// The ones with an `id` prop are also counted per node, so a scenario tells its target from the nodes beside it.
const TRACKED = [
    'Canvas',
    'NodeFrame',
    'NodeFrameContent',
    'EdgeLayer',
    'EdgeRow',
    'Minimap',
    'NeedsYouDots',
    'TextElementView',
    'DerivedCards',
    'ChatBeside',
    'ChatBody'
] as const;
const COUNTED_BY_ID: ReadonlySet<string> = new Set(['NodeFrame', 'NodeFrameContent', 'ChatBody']);

interface Fiber {
    flags: number;
    type: unknown;
    memoizedProps: { id?: unknown } | null;
    child: Fiber | null;
    sibling: Fiber | null;
    alternate: Fiber | null;
}

interface Renders {
    all: Record<string, number>;
    byId: Record<string, Record<string, number>>;
}

// React's own mark for a component whose function ran in this commit.
const PERFORMED_WORK = 1;
const inTree = new Set<string>();
let committed = new WeakSet<Fiber>();
let renders: Renders | null = null;

function nameOf(fiber: Fiber): string | null {
    // A component is its function, or what `memo` wraps around one.
    const memoized = (fiber.type as { type?: unknown } | null)?.type;
    const component = typeof fiber.type === 'function' ? fiber.type : memoized;
    return typeof component === 'function' ? component.name : null;
}

/*
 * React keeps a fiber it did not render, and everything under it, as the same object from one commit to the next.
 * So only a fiber this walk has not met was built in this commit, and its mark says whether its component ran.
 */
function countCommit(root: Fiber): void {
    const stack = [root];
    while (stack.length > 0) {
        const fiber = stack.pop()!;
        if (committed.has(fiber)) {
            continue;
        }
        committed.add(fiber);
        if (fiber.alternate !== null) {
            committed.delete(fiber.alternate);
        }
        const name = nameOf(fiber);
        if (name !== null && (TRACKED as readonly string[]).includes(name)) {
            inTree.add(name);
            if (renders !== null && (fiber.flags & PERFORMED_WORK) !== 0) {
                renders.all[name]! += 1;
                const id = fiber.memoizedProps?.id;
                if (COUNTED_BY_ID.has(name) && typeof id === 'string') {
                    renders.byId[name]![id] = (renders.byId[name]![id] ?? 0) + 1;
                }
            }
        }
        for (let child = fiber.child; child !== null; child = child.sibling) {
            stack.push(child);
        }
    }
}

/* The tree React committed last under `host`. It has no public door; React DevTools reads the same field. */
function committedTree(host: HTMLElement): Fiber {
    const key = Object.keys(host).find((name) => name.startsWith('__reactContainer$'));
    if (key === undefined) {
        throw new Error('React keeps its root under another name now, so nothing can be counted');
    }
    return (host as unknown as Record<string, { stateNode: { current: Fiber } }>)[key]!.stateNode.current;
}

function startCounting(): void {
    renders = {
        all: Object.fromEntries(TRACKED.map((name) => [name, 0])),
        byId: Object.fromEntries([...COUNTED_BY_ID].map((name) => [name, {}]))
    };
}

/* What rendered since `startCounting`, and with `targetId` how much of it was a node other than that one. */
function stopCounting(targetId?: string): Record<string, unknown> {
    const counted = renders!;
    renders = null;
    if (targetId === undefined) {
        return counted.all;
    }
    const beside = Object.entries(counted.byId).map(([name, byId]) => [name, counted.all[name]! - (byId[targetId] ?? 0)]);
    return { ...counted.all, besideTarget: Object.fromEntries(beside) };
}

interface Fixture {
    view: ProjectCanvasView;
    bodies: string[];
}

function noteBody(index: number): string {
    return [`## Architecture note ${index}`, '', '- Keep the camera off React state.', `- Track the renders of cluster ${(index % 6) + 1}.`].join('\n');
}

function fileText(path: string): string {
    const steps = Array.from({ length: 24 }, (_, index) => `export function step${index}(value: number): number { return value * ${(index % 7) + 1}; }`);
    return [`// ${path}`, ...steps].join('\n');
}

/* 16 chats, 12 terminals, 12 files and 14 notes on a grid six wide, in six groups of nine, with six lines on the node the drag picks up. */
function heavyFixture(): Fixture {
    const columns = 6;
    const size = { w: 420, h: 300 };
    const step = { x: size.w + 60, y: size.h + 60 };
    const left = { chat: 16, terminal: 12, file: 12, note: 14 };
    const made = { chat: 0, terminal: 0, file: 0, note: 0 };
    const bodies: ProjectNode[] = [];
    while (bodies.length < 54) {
        for (const kind of ['chat', 'terminal', 'file', 'note'] as const) {
            if (left[kind] === 0) {
                continue;
            }
            left[kind] -= 1;
            made[kind] += 1;
            const nth = String(made[kind]).padStart(2, '0');
            const at = { x: (bodies.length % columns) * step.x, y: Math.floor(bodies.length / columns) * step.y, ...size };
            if (kind === 'chat') {
                bodies.push({ id: `chat-${nth}`, kind, title: `Chat ${nth}`, provider: 'claude', ...at });
            } else if (kind === 'terminal') {
                bodies.push({ id: `term-${nth}`, kind, title: `Terminal ${nth}`, ...at });
            } else if (kind === 'file') {
                bodies.push({ id: `file-${nth}`, kind, title: `module-${nth}.ts`, path: `src/module-${nth}.ts`, ...at });
            } else {
                bodies.push({ id: `note-${nth}`, kind, title: `Note ${nth}`, body: noteBody(made.note), ...at });
            }
        }
    }
    const ids = bodies.map((node) => node.id);
    const groups: ProjectNode[] = Array.from({ length: 6 }, (_, index) => {
        const firstColumn = (index % 2) * 3;
        const firstRow = Math.floor(index / 2) * 3;
        const members = bodies.filter((_, place) => {
            const column = place % columns;
            const row = Math.floor(place / columns);
            return column >= firstColumn && column < firstColumn + 3 && row >= firstRow && row < firstRow + 3;
        });
        return {
            id: `group-${index + 1}`,
            kind: 'group',
            title: `Cluster ${index + 1}`,
            x: firstColumn * step.x - 24,
            y: firstRow * step.y - 56,
            w: 3 * step.x - 12,
            h: 3 * step.y + 20,
            memberIds: members.map((node) => node.id)
        };
    });
    const edges: ProjectCanvasView['edges'] = [];
    const connect = (from: string, to: string): void => {
        if (from !== to && !edges.some((edge) => edge.from === from && edge.to === to)) {
            edges.push({ id: `edge-${edges.length + 1}`, from, to, ...(edges.length % 9 === 0 ? { label: `link ${edges.length + 1}` } : {}) });
        }
    };
    // Across other nodes, so the routes of the dragged node have something to go around.
    for (const [index, place] of [1, 2, 6, 8, 13, 15].entries()) {
        connect(index % 2 === 0 ? TARGET_ID : ids[place]!, index % 2 === 0 ? ids[place]! : TARGET_ID);
    }
    const reaches = [1, 2, 6, 7, 13];
    for (let place = 1; place < ids.length && edges.length < 45; place++) {
        connect(ids[place]!, ids[(place + reaches[place % reaches.length]!) % ids.length]!);
    }
    const texts: ProjectCanvasView['texts'] = Array.from({ length: 12 }, (_, index) => ({
        id: `text-${index + 1}`,
        text: `Region ${index + 1}`,
        x: (index % 4) * step.x * 1.5 + 12,
        y: Math.floor(index / 4) * step.y * 3 - 96,
        size: index % 3 === 0 ? 20 : 14,
        bold: index % 3 === 0
    }));
    return { view: { kind: 'canvas', id: VIEW_ID, name: 'Benchmark', nodes: [...groups, ...bodies], texts, edges, layouts: [] }, bodies: ids };
}

function benchMachine(): FakeMachine {
    const machine = new FakeMachine();
    machine.answer('project.save', ({ baseRev }) => ({ rev: baseRev + 1 }) as never);
    machine.answer('provider.list', () => ({ providers: [claudeProvider()] }));
    machine.answer('chat.attach', ({ chatId }) => {
        const items: ChatItem[] = [
            { id: `${chatId}-u1`, kind: 'user', createdAt: 1, turnId: 'turn-1', text: 'Summarize the rendering pipeline of this module.' },
            {
                id: `${chatId}-a1`,
                kind: 'assistant',
                createdAt: 2,
                turnId: 'turn-1',
                text: 'It keeps camera transforms apart from layout reads.',
                streaming: false
            }
        ];
        return { info: chatInfoOf(chatId, chatId === TARGET_ID ? { status: 'running', running: true, activeTurnId: 'turn-2' } : {}), items, seq: 1 } as never;
    });
    machine.answer('session.attach', () => ({ screen: '$ bun test\n42 passed\n$ ', cols: 80, rows: 24, exited: false }));
    machine.answer('fs.read', ({ path }) => {
        const text = fileText(path);
        return { kind: 'text' as const, text, encoding: 'utf-8' as const, size: text.length, mtime: 1, language: 'typescript' };
    });
    return machine;
}

async function turns(count: number): Promise<void> {
    for (let turn = 0; turn < count; turn++) {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
    }
}

/*
 * The page's timers on a clock only this file moves. A pan ends 160 ms after its last wheel event, an editor acts
 * on the keyboard 10 ms after it got it and a project is saved a second after it changed, all on the real clock.
 * A slow machine would fire those between other steps than a fast one and count other renders. So a timer waits
 * here until `runTimers` reaches its delay: a frame after every step, a second once a scenario is over. A longer
 * one, such as the ten seconds a body is kept off screen, never runs.
 */
const FRAME_MS = 16;
const SETTLE_MS = 1000;
const waiting = new Map<object, { delay: number; run: () => void }>();

/* Takes the timers over; what it returns puts the real ones back. */
function holdTimers(): () => void {
    const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
    globalThis.setTimeout = ((callback: (...rest: unknown[]) => void, delay?: number, ...rest: unknown[]) => {
        // No delay is how a turn of the event loop is awaited, here and in React.
        if (delay === undefined || delay <= 0) {
            return real.setTimeout(callback, delay, ...rest);
        }
        const handle = {};
        waiting.set(handle, { delay, run: () => callback(...rest) });
        return handle;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((handle?: object) => {
        if (handle === undefined || !waiting.delete(handle)) {
            real.clearTimeout(handle as never);
        }
    }) as unknown as typeof clearTimeout;
    return () => {
        Object.assign(globalThis, real);
        waiting.clear();
    };
}

/* Runs the timers due within `ms` in the order they were set, then the ones those set, a few times over so one that sets itself again ends. */
async function runTimers(ms: number): Promise<void> {
    for (let round = 0; round < 5; round++) {
        const due = [...waiting].filter(([, timer]) => timer.delay <= ms);
        if (due.length === 0) {
            return;
        }
        await act(async () => {
            for (const [handle, timer] of due) {
                if (waiting.delete(handle)) {
                    timer.run();
                }
            }
        });
    }
}

/* The end of a scenario: what it left on the clock and what that asked of the machine lands in it, not in the next one. */
async function settle(): Promise<void> {
    await runTimers(SETTLE_MS);
    await turns(3);
}

interface Bench {
    host: HTMLElement;
    surface: HTMLElement;
    store: NonNullable<ReturnType<typeof canvasOfNode>>;
    machine: FakeMachine;
    /* React's render time since the last call, in milliseconds. */
    takeReactMs(): number;
    close(): Promise<void>;
}

async function openBench(fixture: Fixture): Promise<Bench> {
    const machine = benchMachine();
    const workspace = await openFakeWorkspace(machine, { views: [fixture.view] }, { activeViewId: VIEW_ID, views: {} });
    const store = canvasOfNode(TARGET_ID)!;
    store.getState().setViewport(VIEWPORT);
    store.getState().setCamera(CAMERA);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    let reactMs = 0;
    committed = new WeakSet();
    await act(async () => {
        root.render(
            <UIProvider i18n={i18next}>
                <ChatHostProvider host={WORKSPACE_CHAT_HOST}>
                    <ConnectionProvider connection={windowWorkspace()!.connection}>
                        <CellViewContext value={VIEW_ID}>
                            <Profiler
                                id="canvas"
                                onRender={(_id, _phase, actualDuration) => {
                                    reactMs += actualDuration;
                                    countCommit(committedTree(host));
                                }}
                            >
                                <Canvas />
                            </Profiler>
                        </CellViewContext>
                    </ConnectionProvider>
                </ChatHostProvider>
            </UIProvider>
        );
    });
    const mountMs = reactMs;
    // What the chats, terminals and files asked the machine lands over the next turns.
    await turns(10);
    await settle();
    await act(async () => {
        store.getState().setViewport(VIEWPORT);
        store.getState().setCamera(CAMERA);
    });
    reactMs = mountMs;
    return {
        host,
        surface: host.querySelector<HTMLElement>('[data-canvas-surface]')!,
        store,
        machine,
        takeReactMs() {
            const taken = reactMs;
            reactMs = 0;
            return taken;
        },
        async close() {
            await act(async () => root.unmount());
            waiting.clear();
            host.remove();
            workspace.close();
            // One test opens every bench, so the stores the preload puts back between tests go back here.
            defaultCanvases.focus(null);
            defaultCanvases.keep([]);
            useChats.setState({ byKey: {}, statusByKey: {} });
            useDocument.setState({ activeViewId: null, layout: null });
        }
    };
}

function pointer(type: string, x: number, y: number): PointerEvent {
    return new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: x, clientY: y });
}

/* What a person did, the frame it is drawn in and the timers due by then: a pan and an editor that got the keyboard wait for their frame. */
async function step(input: () => void): Promise<void> {
    await act(async () => {
        input();
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    await runTimers(FRAME_MS);
}

async function wheelFrame(bench: Bench, deltaX: number, deltaY: number, pinch = false): Promise<void> {
    // happy-dom's wheel event keeps its deltas and drops what a mouse event carries, so that is put on it here.
    const mouse = { clientX: VIEWPORT.w / 2, clientY: VIEWPORT.h / 2, ctrlKey: pinch, metaKey: false };
    await step(() => bench.surface.dispatchEvent(Object.assign(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX, deltaY }), mouse)));
}

/* Two fingers across the canvas and back, with a pinch in and out between: 20 frames each. */
async function panAndZoom(bench: Bench): Promise<void> {
    const third = FRAMES / 3;
    for (let frame = 0; frame < FRAMES; frame++) {
        if (frame < third) {
            await wheelFrame(bench, 72, 42);
        } else if (frame < 2 * third) {
            await wheelFrame(bench, 0, frame < 1.5 * third ? -5 : 5, true);
        } else {
            await wheelFrame(bench, -72, -42);
        }
        if (frame === third - 1 && bench.store.getState().camera.x !== -72 * third) {
            throw new Error('The wheel did not pan the canvas');
        }
        if (frame === 1.5 * third - 1 && bench.store.getState().camera.zoom <= CAMERA.zoom) {
            throw new Error('The pinch did not zoom the canvas');
        }
    }
    await settle();
    await act(async () => bench.store.getState().setCamera(CAMERA));
}

/* A node picked up by its header, taken 30 frames away and 30 back, and let go: 16 by 8 a frame, on the grid. */
async function dragNode(bench: Bench): Promise<void> {
    const header = bench.host.querySelector<HTMLElement>(`[data-node-id="${TARGET_ID}"] [data-node-header]`)!;
    const from = { ...bench.store.getState().nodes[TARGET_ID]! };
    await step(() => header.dispatchEvent(pointer('pointerdown', 100, 100)));
    for (let frame = 1; frame <= FRAMES; frame++) {
        const away = Math.min(frame, FRAMES - frame);
        await step(() => bench.surface.dispatchEvent(pointer('pointermove', 100 + away * 16 * CAMERA.zoom, 100 + away * 8 * CAMERA.zoom)));
        const state = bench.store.getState();
        if (!state.gesturing || state.nodes[TARGET_ID]!.x !== from.x + away * 16) {
            throw new Error('The pointer did not drag the node');
        }
    }
    await step(() => bench.surface.dispatchEvent(pointer('pointerup', 100, 100)));
    await settle();
    await act(async () => bench.store.getState().clearSelection());
}

/* A press in the body of one node after another, which selects it, brings it to the front and hands it the keyboard. */
async function clickNodes(bench: Bench, ids: readonly string[]): Promise<void> {
    const order = [...bench.store.getState().order];
    for (const id of ids) {
        const body = bench.host.querySelector<HTMLElement>(`[data-node-id="${id}"] [data-node-body]`);
        if (body === null) {
            throw new Error(`No body to click in ${id}`);
        }
        await step(() => {
            body.dispatchEvent(pointer('pointerdown', 100, 100));
            body.dispatchEvent(pointer('pointerup', 100, 100));
        });
        if (bench.store.getState().selection.join() !== id) {
            throw new Error(`The click did not select ${id}`);
        }
    }
    await settle();
    await act(async () => bench.store.setState({ order, selection: [], bodyFocusId: null, navigationId: null }));
}

/* A turn of one chat arriving in 60 pieces, with its usage every tenth. `turn` keeps the ids of one run apart from the next. */
async function streamChat(bench: Bench, turn: number): Promise<void> {
    const itemId = `stream-${turn}`;
    let seq = turn * 100 + 10;
    const item: ChatItem = { id: itemId, kind: 'assistant', createdAt: seq, turnId: `turn-${turn}`, text: '', streaming: true };
    await act(async () => bench.machine.emit('chat.event', { chatId: TARGET_ID, seq: seq++, event: { type: 'item', item } }));
    bench.takeReactMs();
    for (let tick = 0; tick < FRAMES; tick++) {
        const text = tick % 12 === 0 ? `\n### Step ${tick / 12 + 1}\n- Checking pass ${tick} ` : `Chunk ${tick} of a streamed answer in markdown. `;
        await step(() => {
            bench.machine.emit('chat.event', { chatId: TARGET_ID, seq: seq++, event: { type: 'delta', itemId, text } });
            if (tick % 10 === 9) {
                const usage = { turns: 2, contextTokens: 5_000 + tick * 120, contextWindow: 200_000, costUsd: 0.03 };
                const info = chatInfoOf(TARGET_ID, { status: 'running', running: true, activeTurnId: `turn-${turn}`, usage });
                bench.machine.emit('chat.status', { chatId: TARGET_ID, info });
            }
        });
    }
    await settle();
    const row = Object.entries(useChats.getState().byKey).find(([key]) => key.endsWith(`:${TARGET_ID}`))?.[1];
    const streamed = row?.items[itemId];
    if (streamed?.kind !== 'assistant' || streamed.text.length < 1_000) {
        throw new Error('The chat did not take the streamed text');
    }
}

function timed(work: () => void): number {
    const start = performance.now();
    work();
    return performance.now() - start;
}

/* The routes of every line while one node moves, with no React around it: `lineRoutes` once per frame of the drag. */
function routingMicro(bench: Bench): Record<string, number> {
    const state = bench.store.getState();
    const hidden = new Set(state.hidden);
    // New edge objects each run, since `lineRoutes` remembers its answer by the identity of what it was given.
    const fresh = (): typeof state.edges => state.edges.map((edge) => ({ ...edge }));
    const cold = (): number => timed(() => lineRoutes(fresh(), { ...state.nodes }, state.texts, hidden));
    const burst = (): number[] => {
        const edges = fresh();
        let nodes = { ...state.nodes };
        lineRoutes(edges, nodes, state.texts, hidden);
        return Array.from({ length: FRAMES }, (_, frame) => {
            const node = nodes[TARGET_ID]!;
            const direction = frame < FRAMES / 2 ? 1 : -1;
            nodes = { ...nodes, [TARGET_ID]: { ...node, x: node.x + 16 * direction, y: node.y + 8 * direction } };
            return timed(() => lineRoutes(edges, nodes, state.texts, hidden));
        });
    };
    const cull = (): number =>
        timed(() => {
            for (let frame = 0; frame < FRAMES; frame++) {
                const camera = { ...CAMERA, x: -24 * frame, y: -14 * frame };
                visibleNodeIds(state.nodes, camera, VIEWPORT);
                farNodeKey({ ...state, camera, viewport: VIEWPORT });
            }
        });
    for (let warmup = 0; warmup < 3; warmup++) {
        cold();
        burst();
        cull();
    }
    const bursts = Array.from({ length: MICRO_RUNS }, burst);
    return {
        routes60Frames: median(bursts.map((frames) => frames.reduce((sum, ms) => sum + ms, 0))),
        routesPerFrame: median(bursts.map(median)),
        routesCold: median(Array.from({ length: MICRO_RUNS }, cold)),
        culling60Frames: median(Array.from({ length: MICRO_RUNS }, cull))
    };
}

function rounded(values: Record<string, number>): Record<string, number> {
    return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, Math.round(value * 100) / 100]));
}

test('canvas render benchmark', async () => {
    installWorkspace();
    const fixture = heavyFixture();
    const clicked = fixture.bodies.slice(0, CLICKS);
    const settings = useSettings.getState();
    useSettings.getState().update({ canvasMinimap: true, canvasRenderDistance: 'standard' });
    // happy-dom lays nothing out: without a height a thread and an editor draw no row at all.
    const restoreLayout = layOut((element) => {
        if (element.hasAttribute('data-canvas-surface')) {
            return VIEWPORT.h;
        }
        if (!element.closest('[data-node-id]')) {
            return null;
        }
        return element.hasAttribute('data-file-cwd') || element.classList.contains('chat-scroll') ? 260 : 40;
    });
    // xterm logs every focus it gets, into the JSON this prints.
    const log = console.log;
    console.log = () => {};
    const restoreTimers = holdTimers();
    try {
        // Once unmeasured, so no measured mount pays for a module's first load.
        await (await openBench(fixture)).close();

        startCounting();
        const counted = await openBench(fixture);
        const counts: Record<string, unknown> = { mount: stopCounting() };
        const missing = TRACKED.filter((name) => !inTree.has(name));
        if (missing.length > 0) {
            throw new Error(`Not on the canvas, so they would count as never rendered: ${missing.join(', ')}`);
        }
        const page = {
            elements: counted.host.querySelectorAll('*').length,
            svgPaths: counted.host.querySelectorAll('svg path').length,
            nodes: counted.host.querySelectorAll('[data-node-id]').length
        };
        startCounting();
        await panAndZoom(counted);
        counts.panAndZoom = stopCounting();
        startCounting();
        await dragNode(counted);
        counts.dragNode = stopCounting(TARGET_ID);
        startCounting();
        await clickNodes(counted, clicked);
        const clicks = stopCounting() as Record<string, number>;
        counts.clickNodes = { ...clicks, perClick: rounded({ NodeFrame: clicks.NodeFrame! / CLICKS, NodeFrameContent: clicks.NodeFrameContent! / CLICKS }) };
        startCounting();
        await streamChat(counted, 0);
        counts.streamChat = stopCounting(TARGET_ID);
        const micro = routingMicro(counted);
        await counted.close();

        const mounts: number[] = [];
        for (let run = 0; run < RUNS; run++) {
            const fresh = await openBench(fixture);
            mounts.push(fresh.takeReactMs());
            await fresh.close();
        }
        const samples: Record<string, number[]> = { panAndZoom: [], dragNode: [], clickNodes: [], streamChat: [] };
        const warm = await openBench(fixture);
        for (let run = 0; run < RUNS; run++) {
            warm.takeReactMs();
            await panAndZoom(warm);
            samples.panAndZoom!.push(warm.takeReactMs());
            await dragNode(warm);
            samples.dragNode!.push(warm.takeReactMs());
            await clickNodes(warm, clicked);
            samples.clickNodes!.push(warm.takeReactMs());
            await streamChat(warm, run + 1);
            samples.streamChat!.push(warm.takeReactMs());
        }
        await warm.close();

        const report = {
            benchmark: 'canvas-render',
            fixture: { nodes: fixture.view.nodes.length, edges: fixture.view.edges.length, texts: fixture.view.texts.length, viewport: VIEWPORT },
            scenarios: {
                mount: 'the canvas drawn for the first time',
                panAndZoom: `${FRAMES} wheel events, a frame each: a pan, a pinch in and out, a pan back`,
                dragNode: `a pointer drag of ${TARGET_ID} and its six lines over ${FRAMES} moves, from the press to the release`,
                clickNodes: `a press in the body of ${CLICKS} nodes, one after another`,
                streamChat: `${FRAMES} pieces of an answer in ${TARGET_ID}`
            },
            counts: { about: 'Renders per component. The same on every run; compare these.', ...counts },
            page: { about: 'Elements under the canvas after the mount. The same on every run.', ...page },
            timingsMs: {
                about: `Noise next to the counts. React's render time in its development build, the median of ${RUNS} runs; micro is plain functions outside React, the median of ${MICRO_RUNS}.`,
                react: rounded({ mount: median(mounts), ...Object.fromEntries(Object.entries(samples).map(([name, runs]) => [name, median(runs)])) }),
                micro: rounded(micro)
            }
        };
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } finally {
        restoreTimers();
        console.log = log;
        restoreLayout();
        useSettings.getState().update({ canvasMinimap: settings.canvasMinimap, canvasRenderDistance: settings.canvasRenderDistance });
    }
}, 600_000);
