import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
    NODE_ACCENT_COLORS,
    notePaperOf,
    pngSize,
    type DiagramDocument,
    type FsReadBytesPayload,
    type DrawingElement,
    type ExtensionManifest,
    type ProjectNode,
    type ProjectSummary,
    type ProjectView
} from '@ruimte/contracts';
import type { RenderDocumentRequest } from '@ruimte/desktop-bridge';
import { createElement } from 'react';
import { base64Of } from '@/base64';
import { notePaperFill } from '@/canvas-model/accents';
import { inTheme } from '@/canvas-model/drawing-palette';
import { paintDrawingSvg } from '@/drawing/export';
import { clientApiFor } from '@/extensions/host/client-api';
import { forgetExtension, registerExtension } from '@/extensions/host/runtime';
import { provideRender, type RenderTarget } from '@/render-port/render-port';
import { exportDocument } from '@/render/export';
import { RenderStage } from '@/render/stage';
import { defaultCanvases } from '@/state/canvas';
import { useDocument } from '@/state/document';
import { defaultDrawings } from '@/state/drawing';
import { useProject } from '@/state/project';
import { TransportError } from '@/transport';
import { mount, type Mounted } from '../../../testing/dom';
import { installDesktop, removeDesktop } from '../../../testing/dom-helpers';
import { connectFakeMachine, FakeMachine } from '../../../testing/fake-machine';
import { fetchableBlobs, outsideAct, TurnClock } from '../../../testing/render-stage';

const PROJECT: ProjectSummary = {
    projectId: 'project-a',
    name: 'A',
    color: '#000',
    folder: '/work/a',
    lastOpenedAt: 0,
    closedAt: null,
    available: true,
    icon: { kind: 'initial', value: 'A' },
    nameSource: 'chosen'
};

const FLOW: DiagramDocument = {
    version: 1,
    rev: 1,
    meta: { title: 'Flow', direction: 'right' },
    nodes: [
        { id: 'ask', label: 'Ask' },
        { id: 'answer', label: 'Answer' }
    ],
    groups: [],
    edges: []
};

const BOX: DrawingElement = { kind: 'rect', id: 'box', x: 0, y: 0, w: 120, h: 60, stroke: 'ink', strokeWidth: 2, roughness: 0, seed: 1 };
const RING: DrawingElement = { kind: 'ellipse', id: 'ring', x: 300, y: 200, w: 80, h: 80, stroke: 'blue', strokeWidth: 2, roughness: 0, seed: 2 };

const NODES: ProjectNode[] = [
    { id: 'plan-file', kind: 'file', title: 'plan.md', x: 0, y: 0, w: 480, h: 320, path: 'plan.md' },
    { id: 'idea', kind: 'note', title: 'Idea', x: 600, y: 0, w: 360, h: 200, body: '# Idea\n\nShip it.' },
    { id: 'gray-note', kind: 'note', title: 'Gray', x: 600, y: 800, w: 360, h: 200, color: 'gray', body: 'On gray paper.' },
    { id: 'chart-note', kind: 'note', title: 'Chart', x: 1000, y: 0, w: 360, h: 200, accent: 'teal', body: '![Chart](img/chart.png)' },
    { id: 'sketch-node', kind: 'drawing', title: 'Sketch', x: 0, y: 400, w: 400, h: 300, viewId: 'sketch' },
    { id: 'shell', kind: 'terminal', title: 'Shell', x: 600, y: 400, w: 400, h: 300 }
];

/* A canvas of vectors alone, left of and above the origin, in a group, with lines between them. */
const VECTOR_NODES: ProjectNode[] = [
    { id: 'frame', kind: 'group', title: 'Frame', x: -900, y: -700, w: 1500, h: 1100 },
    { id: 'left-sketch', kind: 'drawing', title: 'Left', x: -800, y: -600, w: 400, h: 300, viewId: 'sketch' },
    { id: 'right-sketch', kind: 'drawing', title: 'Right', x: 100, y: -600, w: 400, h: 300, viewId: 'sketch' },
    { id: 'flow-node', kind: 'diagram', title: 'Flow', x: -300, y: 0, w: 400, h: 300, viewId: 'flow' }
];

const VECTORS = {
    kind: 'canvas',
    id: 'vectors',
    name: 'Vectors',
    nodes: VECTOR_NODES,
    edges: [
        { id: 'left-right', from: 'left-sketch', to: 'right-sketch' },
        { id: 'right-flow', from: 'right-sketch', to: 'flow-node' }
    ],
    texts: [],
    layouts: []
} as unknown as ProjectView;

/* A canvas a person wrote on: a heading of free text left of and above it all, and a dashed arrow out of the group. */
const ANNOTATED = {
    kind: 'canvas',
    id: 'annotated',
    name: 'Annotated',
    nodes: [
        { id: 'plan-group', kind: 'group', title: 'Plan', x: -100, y: -100, w: 800, h: 500 },
        { id: 'plan-sketch', kind: 'drawing', title: 'Sketch', x: 0, y: 0, w: 300, h: 200, viewId: 'sketch' }
    ],
    edges: [],
    texts: [{ id: 'heading', x: -400, y: -300, text: 'Release plan\nPhase one', size: 24, bold: true }],
    lines: [{ id: 'arrow', x: 350, y: 100, endX: 900, endY: 100, stroke: 'blue', strokeWidth: 2, strokeStyle: 'dashed', arrowEnd: true }],
    layouts: []
} as unknown as ProjectView;

/* A canvas with a file and a chat, each of which reads under a permission of its own. */
const MIXED_NODES: ProjectNode[] = [
    { id: 'readme', kind: 'file', title: 'readme.md', x: 0, y: 0, w: 400, h: 300, path: 'readme.md' },
    { id: 'talk', kind: 'chat', title: 'Talk', x: 500, y: 0, w: 400, h: 600 }
];

/* A canvas of nodes the stage cannot draw beside one it can: each of them is its frame, the note is drawn. */
const ODD_NODES: ProjectNode[] = [
    { id: 'report', kind: 'file', title: 'report.pdf', x: 0, y: 0, w: 300, h: 200, path: 'report.pdf' },
    { id: 'gone', kind: 'file', title: 'gone.md', x: 400, y: 0, w: 300, h: 200, path: 'gone.md' },
    { id: 'outside', kind: 'file', title: 'notes.md', x: 800, y: 0, w: 300, h: 200, path: '/elsewhere/notes.md' },
    { id: 'blob', kind: 'file', title: 'data.bin', x: 0, y: 300, w: 300, h: 200, path: 'data.bin' },
    { id: 'badge', kind: 'note', title: 'Badge', x: 400, y: 300, w: 300, h: 200, body: 'Built.\n\n![Build](https://ci.example/badge.png)' },
    { id: 'kept', kind: 'note', title: 'Kept', x: 800, y: 300, w: 300, h: 200, body: 'Still drawn.' }
];

const VIEWS: ProjectView[] = [
    { kind: 'canvas', id: 'board', name: 'Board', nodes: NODES, edges: [], texts: [], layouts: [] } as unknown as ProjectView,
    { kind: 'diagram', id: 'flow', name: 'Flow' },
    { kind: 'drawing', id: 'sketch', name: 'Sketch' },
    VECTORS,
    ANNOTATED,
    { kind: 'canvas', id: 'mixed', name: 'Mixed', nodes: MIXED_NODES, edges: [], texts: [], layouts: [] } as unknown as ProjectView,
    { kind: 'canvas', id: 'odd', name: 'Odd', nodes: ODD_NODES, edges: [], texts: [], layouts: [] } as unknown as ProjectView,
    {
        kind: 'canvas',
        id: 'wide',
        name: 'Wide',
        nodes: [
            { id: 'west', kind: 'terminal', title: 'West', x: 0, y: 0, w: 100, h: 100 },
            { id: 'east', kind: 'terminal', title: 'East', x: 11900, y: 0, w: 100, h: 100 }
        ],
        edges: [],
        texts: [],
        layouts: []
    } as unknown as ProjectView
];

const FILES: Record<string, string> = { '/work/a/plan.md': '# Plan\n\nThe plan file.', '/work/a/readme.md': '# Readme\n\nThe readme file.' };

function answerFile({ path, offset, length }: FsReadBytesPayload) {
    if (path === '/work/a/gone.md') {
        throw new TransportError('not-found', `${path} is not there`);
    }

    const picture = path.endsWith('.png');
    const binary = path.endsWith('.bin');
    const bytes = picture ? pngOf(10, 10) : binary ? new Uint8Array([0xff, 0xfe, 0x00, 0xc3]) : new TextEncoder().encode(FILES[path] ?? '');

    return {
        mime: picture ? 'image/png' : binary ? 'application/octet-stream' : 'text/markdown',
        size: bytes.byteLength,
        version: 'v1',
        offset,
        data: base64Of(bytes.subarray(offset, offset + length))
    };
}

/* A thread far longer than any view of it holds on screen. */
const THREAD = Array.from({ length: 300 }, (_, index) => `## ${index % 2 === 0 ? 'User' : 'Assistant'}\n\nturn ${index + 1} of the thread.`).join('\n\n');

/* Each theme's ground and ink as plain colors, so a picture says which theme it was read under. */
const THEMES = `
[data-theme='light'] { --canvas-bg: rgb(250, 250, 250); --draw-ink: rgb(20, 20, 20); }
[data-theme='dark'] { --canvas-bg: rgb(16, 16, 16); --draw-ink: rgb(240, 240, 240); --paper-neutral: rgb(40, 40, 40); }
`;

const NATURAL = { width: 400, height: 300 };

/* The bytes of a PNG that is only its header, of this size, as a canvas of the page gives one here. */
function pngOf(width: number, height: number): Uint8Array {
    const bytes = new Uint8Array(33);
    const view = new DataView(bytes.buffer);

    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    view.setUint32(8, 13);
    bytes.set([0x49, 0x48, 0x44, 0x52], 12);
    view.setUint32(16, width);
    view.setUint32(20, height);

    return bytes;
}

/*
 * The page draws no pixel here: a canvas answers a context that draws nothing and a PNG of its own size, and an image
 * decodes at one size. Each is put back after.
 */
function fakeCanvas(): () => void {
    const canvas = HTMLCanvasElement.prototype as unknown as Record<string, unknown>;
    const image = HTMLImageElement.prototype as unknown as Record<string, unknown>;
    const kept = {
        getContext: Object.getOwnPropertyDescriptor(canvas, 'getContext'),
        toBlob: Object.getOwnPropertyDescriptor(canvas, 'toBlob'),
        decode: Object.getOwnPropertyDescriptor(image, 'decode'),
        naturalWidth: Object.getOwnPropertyDescriptor(image, 'naturalWidth'),
        naturalHeight: Object.getOwnPropertyDescriptor(image, 'naturalHeight')
    };
    const ignore = () => {};
    const context = new Proxy({}, { get: () => ignore, set: () => true });

    Object.defineProperty(canvas, 'getContext', { configurable: true, value: () => context });
    Object.defineProperty(canvas, 'toBlob', {
        configurable: true,
        value(this: HTMLCanvasElement, done: (blob: Blob) => void) {
            done(new Blob([pngOf(this.width, this.height) as Uint8Array<ArrayBuffer>], { type: 'image/png' }));
        }
    });
    Object.defineProperty(image, 'decode', { configurable: true, value: () => Promise.resolve() });
    Object.defineProperty(image, 'naturalWidth', { configurable: true, get: () => NATURAL.width });
    Object.defineProperty(image, 'naturalHeight', { configurable: true, get: () => NATURAL.height });

    const page = globalThis as Record<string, unknown>;
    const hadPath = 'Path2D' in page;
    const path = page.Path2D;

    page.Path2D = function Path2D() {
        return context;
    };

    return () => {
        if (hadPath) {
            page.Path2D = path;
        } else {
            delete page.Path2D;
        }
        for (const [name, descriptor] of Object.entries(kept)) {
            const owner = name === 'getContext' || name === 'toBlob' ? canvas : image;

            if (descriptor === undefined) {
                delete owner[name];
            } else {
                Object.defineProperty(owner, name, descriptor);
            }
        }
    };
}

function loaded(permissions: Record<string, string>) {
    const manifest: ExtensionManifest = { id: 'acme.render', name: 'Render', version: '0.1.0', api: 1, permissions };
    const extension = { manifest, base: '/', disposers: [], settings: null };

    registerExtension(extension);

    return clientApiFor(extension);
}

const READS = { 'context.read': 'Reads the canvas', 'files.read': 'Reads notes' };
const text = new TextDecoder();

let machine: FakeMachine;
let disconnect: () => void;
let restoreCanvas: () => void;
let themes: HTMLStyleElement;

beforeEach(() => {
    machine = new FakeMachine();
    machine.answer('diagram.open', () => ({ document: FLOW }));
    machine.answer('drawing.open', () => ({ document: { version: 1 as const, rev: 1, elements: [BOX, RING] } }));
    machine.answer('fs.readBytes', answerFile);
    machine.answer('extension.chatRead', () => ({ text: `> Usage: claude opus, context 0 of 200000 tokens\n\n${THREAD}` }));
    machine.answer('extension.chatDocument', ({ tail }) => ({ text: tail === undefined ? THREAD : THREAD.split('\n').slice(-tail).join('\n') }));
    disconnect = connectFakeMachine(machine);
    useProject.setState({ current: PROJECT });
    useDocument.setState({ views: VIEWS, activeViewId: 'board' });
    themes = document.createElement('style');
    themes.textContent = THEMES;
    document.head.append(themes);
    restoreCanvas = fakeCanvas();
});

afterEach(() => {
    restoreCanvas();
    themes.remove();
    defaultDrawings.release('sketch');
    defaultCanvases.release('vectors');
    forgetExtension('acme.render');
    removeDesktop();
    disconnect();
    useDocument.setState({ views: [], activeViewId: null });
    useProject.setState({ current: null });
});

describe('a render of a diagram or a drawing, which needs no desktop app', () => {
    test('draws a diagram view as an SVG in the theme asked, with nothing it fetches', async () => {
        const api = loaded(READS);
        const light = await api.host.render({ view: { id: 'flow' } }, { format: 'svg', theme: 'light' });
        const dark = await api.host.render({ view: { id: 'flow' } }, { format: 'svg', theme: 'dark' });

        if (!light.ok || !dark.ok) {
            throw new Error('the diagram did not render');
        }

        const [lightSvg, darkSvg] = [text.decode(light.value), text.decode(dark.value)];

        expect(lightSvg).toStartWith('<svg');
        expect(lightSvg).toContain('Answer');
        expect(lightSvg).toContain('rgb(250, 250, 250)');
        expect(darkSvg).toContain('rgb(16, 16, 16)');
        expect(darkSvg).not.toContain('rgb(250, 250, 250)');

        // A namespace names what the markup is, and is never fetched.
        for (const svg of [lightSvg, darkSvg].map((markup) => markup.replace(/ xmlns(:\w+)?="[^"]*"/g, ''))) {
            expect(svg).not.toMatch(/https?:|<image|<script|@import|url\((?!#)/);
        }

        expect(machine.requests('diagram.open')).toEqual([
            { projectId: 'project-a', viewId: 'flow' },
            { projectId: 'project-a', viewId: 'flow' }
        ]);
    });

    test('draws a diagram view as a PNG at the scale asked, 2 by default', async () => {
        const api = loaded(READS);
        const sizes = [];

        for (const scale of [1, 2, undefined]) {
            const png = await api.host.render({ view: { id: 'flow' } }, { format: 'png', ...(scale === undefined ? {} : { scale }) });

            if (!png.ok) {
                throw new Error(png.error.message);
            }

            sizes.push(pngSize(png.value));
        }

        expect(sizes).toEqual([NATURAL, { width: 800, height: 600 }, { width: 800, height: 600 }]);
    });

    test('draws a whole drawing, the one on screen too, whatever is selected in it', async () => {
        const editor = defaultDrawings.of('sketch');

        editor.setState({ viewId: 'sketch', elements: [BOX, RING], selection: ['box'], loading: false });

        const api = loaded(READS);
        const drawn = await api.host.render({ node: { id: 'sketch-node' } }, { format: 'svg', theme: 'dark' });

        if (!drawn.ok) {
            throw new Error(drawn.error.message);
        }

        const whole = inTheme('dark', (scope) => paintDrawingSvg({ elements: [BOX, RING], background: true, scope }));
        const selected = inTheme('dark', (scope) => paintDrawingSvg({ elements: [BOX], background: true, scope }));

        expect(text.decode(drawn.value)).toBe(whole);
        expect(whole).not.toBe(selected);
        expect(machine.requests('drawing.open')).toEqual([]);
    });

    test('reads a drawing nobody has open from the machine, and sizes its PNG by the scale', async () => {
        const api = loaded(READS);
        const one = await api.host.render({ view: { id: 'sketch' } }, { format: 'png', scale: 1 });
        const two = await api.host.render({ view: { id: 'sketch' } }, { format: 'png', scale: 2 });

        if (!one.ok || !two.ok) {
            throw new Error(JSON.stringify([one, two]));
        }

        const [small, large] = [pngSize(one.value)!, pngSize(two.value)!];

        expect(large).toEqual({ width: small.width * 2, height: small.height * 2 });
        expect(machine.requests('drawing.open')).toEqual([
            { projectId: 'project-a', viewId: 'sketch' },
            { projectId: 'project-a', viewId: 'sketch' }
        ]);
    });

    test('answers limit for a PNG past 32 million pixels, before it makes one', async () => {
        const api = loaded(READS);
        const huge = { ...RING, id: 'huge', x: 0, y: 0, w: 4000, h: 3000 };

        machine.answer('drawing.open', () => ({ document: { version: 1 as const, rev: 1, elements: [huge] } }));

        expect(await api.host.render({ view: { id: 'sketch' } }, { format: 'png', scale: 2 })).toMatchObject({ ok: false, error: { code: 'limit' } });
    });
});

describe('the permissions of a render of a node or a view', () => {
    test('asks context.read and what the kind reads, every part before anything is read', async () => {
        const reads = [
            await loaded({ 'files.read': 'Reads notes' }).host.render({ node: { id: 'plan-file' } }, { format: 'pdf' }),
            (forgetExtension('acme.render'), await loaded({ 'context.read': 'Reads the canvas' }).host.render({ node: { id: 'plan-file' } }, { format: 'pdf' }))
        ];

        expect(reads).toEqual([
            { ok: false, error: { code: 'permission-denied', message: 'Render did not ask for the permission context.read in its manifest' } },
            { ok: false, error: { code: 'permission-denied', message: 'Render did not ask for the permission files.read in its manifest' } }
        ]);
        expect(machine.requests('fs.readBytes')).toEqual([]);
    });

    test('asks files.read for a note, whose markdown may show a picture of the project, before it reads one', async () => {
        const api = loaded({ 'context.read': 'Reads the canvas' });

        installDesktop({ renderDocument: async () => ({ ok: true, bytes: new Uint8Array() }), renderFormats: ['pdf', 'png'] });

        expect(await api.host.render({ node: { id: 'chart-note' } }, { format: 'png' })).toEqual({
            ok: false,
            error: { code: 'permission-denied', message: 'Render did not ask for the permission files.read in its manifest' }
        });
        expect(machine.requests('fs.readBytes')).toEqual([]);
    });

    test('renders a drawing or a diagram with context.read alone', async () => {
        const api = loaded({ 'context.read': 'Reads the canvas' });

        expect(await api.host.render({ view: { id: 'flow' } }, { format: 'svg' })).toMatchObject({ ok: true });
    });

    test('names the kind it does not render, and the node or view it does not find', async () => {
        const api = loaded(READS);

        expect(
            await Promise.all([
                api.host.render({ node: { id: 'shell' } }, { format: 'png' }),
                api.host.render({ view: { id: 'board' } }, { format: 'svg' }),
                api.host.render({ view: { id: 'flow' } }, { format: 'pdf' }),
                api.host.render({ node: { id: 'elsewhere' } }, { format: 'png' })
            ])
        ).toEqual([
            { ok: false, error: { code: 'unavailable', message: 'A terminal cannot be rendered' } },
            {
                ok: false,
                error: {
                    code: 'unavailable',
                    message: 'A canvas renders to svg only while every node on it is a drawing, a diagram or a group, and this one holds a file'
                }
            },
            { ok: false, error: { code: 'unavailable', message: 'A diagram cannot be rendered to pdf' } },
            { ok: false, error: { code: 'not-found', message: 'There is no node elsewhere in this project' } }
        ]);
    });
});

/* The ids a node of the outer SVG of a canvas stands under, back to front. */
function nodesIn(svg: string): string[] {
    return [...svg.matchAll(/<g data-node="([^"]+)">/g)].map((match) => match[1]!);
}

function viewBoxOf(svg: string): number[] {
    return (/viewBox="([^"]+)"/.exec(svg)?.[1] ?? '').split(' ').map(Number);
}

/* The routes in the group of lines under the nodes. */
function linesIn(svg: string): number {
    const group = /<g fill="none" stroke="[^"]*" stroke-width="2"[^>]*>(.*?)<\/g>/.exec(svg)?.[1] ?? '';

    return group.match(/<path /g)?.length ?? 0;
}

async function svgOf(rendered: Promise<{ ok: true; value: Uint8Array } | { ok: false; error: { code: string; message: string } }>): Promise<string> {
    const result = await rendered;

    if (!result.ok) {
        throw new Error(result.error.message);
    }

    return text.decode(result.value);
}

describe('a render of a canvas or some nodes of one', () => {
    test('draws every node of a canvas back to front in world units, whatever its camera or selection', async () => {
        const live = defaultCanvases.of('vectors');

        live.getState().loadView(VECTORS as Parameters<ReturnType<typeof live.getState>['loadView']>[0], null);
        live.setState({ selection: ['left-sketch'] });
        live.getState().setCamera({ x: 40000, y: -25000, zoom: 3.5 });

        const svg = await svgOf(loaded(READS).host.render({ view: { id: 'vectors' } }, { format: 'svg', theme: 'light' }));

        expect(svg).toStartWith('<svg xmlns="http://www.w3.org/2000/svg"');
        // The group spans -900..600 by -700..400; the box is that plus a margin of 32, nothing of the camera.
        expect(viewBoxOf(svg)).toEqual([-932, -732, 1564, 1164]);
        expect(nodesIn(svg)).toEqual(['frame', 'left-sketch', 'right-sketch', 'flow-node']);
        expect(linesIn(svg)).toBe(2);
        expect(svg).toContain('rgb(250, 250, 250)');
    });

    test('gives each drawing and diagram an svg of its own, with its own viewBox and ids no other picture shares', async () => {
        const svg = await svgOf(loaded(READS).host.render({ view: { id: 'vectors' } }, { format: 'svg' }));
        const nested = [...svg.matchAll(/<svg [^>]*>/g)].slice(1).map((match) => match[0]);
        const ids = [...svg.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]!);

        expect(nested).toHaveLength(3);
        expect(nested.every((tag) => / viewBox="[^"]+"/.test(tag) && tag.includes('preserveAspectRatio'))).toBe(true);
        expect(nested[0]).toContain('x="-792" y="-572" width="384" height="264"');
        // The painters write no id today; whatever one writes later stays its own (`prefixSvgIds`).
        expect(new Set(ids).size).toBe(ids.length);
        expect(svg).toContain('Answer');
    });

    test('draws only the nodes named, in the order the canvas stacks them, with only the lines between them', async () => {
        const svg = await svgOf(loaded(READS).host.render({ nodes: [{ id: 'flow-node' }, { id: 'right-sketch' }] }, { format: 'svg' }));

        expect(nodesIn(svg)).toEqual(['right-sketch', 'flow-node']);
        expect(linesIn(svg)).toBe(1);
        expect(viewBoxOf(svg).slice(0, 2)).toEqual([-332, -632]);
    });

    test('draws the whole canvas for a view, whatever the person selected on it', async () => {
        const live = defaultCanvases.of('vectors');

        live.getState().loadView(VECTORS as Parameters<ReturnType<typeof live.getState>['loadView']>[0], null);
        live.setState({ selection: ['right-sketch', 'flow-node'] });

        const svg = await svgOf(loaded(READS).host.render({ view: { id: 'vectors' } }, { format: 'svg' }));

        expect(nodesIn(svg)).toEqual(['frame', 'left-sketch', 'right-sketch', 'flow-node']);
    });

    test('draws a node as it stands on the canvas on screen, not as the document had it', async () => {
        const live = defaultCanvases.of('vectors');

        live.getState().loadView(VECTORS as Parameters<ReturnType<typeof live.getState>['loadView']>[0], null);
        live.setState({ nodes: { ...live.getState().nodes, 'left-sketch': { ...live.getState().nodes['left-sketch']!, x: -2000 } } });

        const svg = await svgOf(loaded(READS).host.render({ nodes: [{ id: 'left-sketch' }] }, { format: 'svg' }));

        expect(viewBoxOf(svg).slice(0, 2)).toEqual([-2032, -632]);
    });

    test('draws the texts and lines a person drew on a canvas, between its groups and its other nodes as on the canvas', async () => {
        const svg = await svgOf(loaded(READS).host.render({ view: { id: 'annotated' } }, { format: 'svg', theme: 'dark' }));
        const at = (part: string) => svg.indexOf(part);

        // The heading spans -400..-234 by -300..-236 and the arrow, its head included, ends at 913; the group ends at 400 below.
        expect(viewBoxOf(svg)).toEqual([-432, -332, 1377, 764]);
        expect(svg).toContain('<tspan x="-396" y="-275.2">Release plan</tspan><tspan x="-396" y="-245.2">Phase one</tspan>');
        expect(svg).toMatch(/<text data-text="heading" [^>]*font-weight="700"/);
        expect(svg).toMatch(
            new RegExp(
                `<g data-mark="arrow"><path d="M350,100 L900,100" fill="none" stroke="${NODE_ACCENT_COLORS.blue}" stroke-width="2" stroke-dasharray="8 6"`
            )
        );
        expect(svg.match(/<g data-mark="arrow">(.*?)<\/g>/)?.[1]?.match(/<path /g)).toHaveLength(2);
        expect(at('data-node="plan-group"')).toBeLessThan(at('<g fill="none" stroke='));
        expect(at('<g fill="none" stroke=')).toBeLessThan(at('data-mark="arrow"'));
        expect(at('data-mark="arrow"')).toBeLessThan(at('data-text="heading"'));
        expect(at('data-text="heading"')).toBeLessThan(at('data-node="plan-sketch"'));
    });

    test('leaves the texts and lines of the canvas out of some nodes of it, which name nodes alone', async () => {
        const svg = await svgOf(loaded(READS).host.render({ nodes: [{ id: 'plan-sketch' }] }, { format: 'svg' }));

        expect(svg).not.toContain('data-text');
        expect(svg).not.toContain('data-mark');
        expect(viewBoxOf(svg)).toEqual([-32, -32, 364, 264]);
    });

    test('draws the texts and lines of a canvas on screen as it holds them, and none a collapsed group hides', async () => {
        const live = defaultCanvases.of('annotated');

        live.getState().loadView(ANNOTATED as Parameters<ReturnType<typeof live.getState>['loadView']>[0], null);
        live.setState({ texts: { heading: { ...live.getState().texts.heading!, text: 'Moved on screen' } }, hidden: new Set(['arrow']) });

        const svg = await svgOf(loaded(READS).host.render({ view: { id: 'annotated' } }, { format: 'svg' }));

        defaultCanvases.release('annotated');
        expect(svg).toContain('Moved on screen');
        expect(svg).not.toContain('data-mark');
    });

    test('answers unavailable for an SVG of a canvas that holds more than vectors, and for nodes of two canvases', async () => {
        const api = loaded(READS);

        expect(
            await Promise.all([
                api.host.render({ nodes: [{ id: 'left-sketch' }, { id: 'idea' }] }, { format: 'svg' }),
                api.host.render({ nodes: [{ id: 'idea' }, { id: 'shell' }] }, { format: 'svg' }),
                api.host.render({ nodes: [{ id: 'idea' }, { id: 'nowhere' }] }, { format: 'png' }),
                api.host.render({ view: { id: 'vectors' } }, { format: 'pdf' })
            ])
        ).toEqual([
            { ok: false, error: { code: 'unavailable', message: 'The nodes are not all on one canvas' } },
            {
                ok: false,
                error: {
                    code: 'unavailable',
                    message: 'A canvas renders to svg only while every node on it is a drawing, a diagram or a group, and this one holds a note'
                }
            },
            { ok: false, error: { code: 'not-found', message: 'There is no node nowhere in this project' } },
            { ok: false, error: { code: 'unavailable', message: 'A canvas cannot be rendered to pdf' } }
        ]);
    });

    test('asks what every node on it reads, and refuses the whole canvas before reading any of it', async () => {
        const denied = (permission: string) =>
            ({
                ok: false,
                error: { code: 'permission-denied', message: `Render did not ask for the permission ${permission} in its manifest` }
            }) as const;
        const reads = [
            await loaded({ 'context.read': 'Reads the canvas' }).host.render({ view: { id: 'mixed' } }, { format: 'png' }),
            (forgetExtension('acme.render'), await loaded(READS).host.render({ view: { id: 'mixed' } }, { format: 'png' })),
            (forgetExtension('acme.render'), await loaded(READS).host.render({ nodes: [{ id: 'talk' }] }, { format: 'png' })),
            // A thread is drawn as markdown and may name a picture of the project, so a chat asks files.read as a note does.
            (forgetExtension('acme.render'),
            await loaded({ 'context.read': 'Reads the canvas', 'chats.read': 'Reads chats' }).host.render({ node: { id: 'talk' } }, { format: 'pdf' })),
            (forgetExtension('acme.render'), await loaded({ 'context.read': 'Reads the canvas' }).host.render({ nodes: [{ id: 'shell' }] }, { format: 'png' }))
        ];

        expect(reads).toEqual([
            denied('files.read'),
            denied('chats.read'),
            denied('chats.read'),
            denied('files.read'),
            // A terminal is drawn as its frame alone, so it asks nothing; only the capture is missing here.
            { ok: false, error: { code: 'unavailable', message: 'Rendering to PNG needs the desktop app' } }
        ]);
        expect(machine.requests('fs.readBytes')).toEqual([]);
        expect(machine.requests('extension.chatRead')).toEqual([]);
    });
});

describe('a render of a file or a note, which the desktop app captures', () => {
    let stage: Mounted;
    const PNG = pngOf(10, 10);

    beforeEach(async () => {
        stage = mount();
        await stage.render(createElement(RenderStage));
        provideRender((request) => exportDocument({ ...request, clock: new TurnClock() }));
    });

    afterEach(async () => {
        await stage.unmount();
        provideRender(exportDocument);
    });

    function camera(): RenderDocumentRequest[] {
        const taken: RenderDocumentRequest[] = [];

        installDesktop({
            renderDocument: async (request) => {
                taken.push(request);

                return { ok: true, bytes: PNG };
            },
            renderFormats: ['pdf', 'png']
        });

        return taken;
    }

    /* The root the snapshot copied, with the style the stage gave it. */
    function rootStyle(html: string | undefined): string {
        return /<main data-render-root><div data-theme="[a-z]+" style="([^"]*)"/.exec(html ?? '')?.[1] ?? '';
    }

    test('lays a note out at its own width, or the one asked, and captures it at the scale asked', async () => {
        const taken = camera();
        const api = loaded(READS);

        expect(await outsideAct(() => api.host.render({ node: { id: 'idea' } }, { format: 'png', theme: 'light' }))).toEqual({ ok: true, value: PNG });
        expect(await outsideAct(() => api.host.render({ node: { id: 'idea' } }, { format: 'png', width: 640, scale: 1 }))).toEqual({ ok: true, value: PNG });

        expect(taken.map((request) => (request.format === 'png' ? { width: request.width, scale: request.scale } : request.format))).toEqual([
            { width: 360, scale: 2 },
            { width: 640, scale: 1 }
        ]);
        expect(taken[0]?.html).toContain('Ship it.');
        expect(taken[0]?.html).toContain('data-theme="light"');
    });

    test('gives a PNG of a note its padding and its own paper, in the theme asked', async () => {
        const taken = camera();
        const api = loaded(READS);

        expect(await outsideAct(() => api.host.render({ node: { id: 'idea' } }, { format: 'png', theme: 'dark' }))).toEqual({ ok: true, value: PNG });

        const style = rootStyle(taken[0]?.html);

        expect(style).toContain('width: 360px');
        expect(style).toContain('box-sizing: border-box');
        expect(style).toContain('padding: 10px 12px');
        // A note without a color is yellow, painted the way the canvas paints it, from the raised surface of the dark theme.
        expect(style).toContain(`--render-ground: color-mix(in srgb, ${NODE_ACCENT_COLORS.yellow} 20%, var(--surface-raised))`);
        expect(style).toContain('background-color: var(--render-ground)');
        expect(taken[0]?.html).toContain('data-theme="dark"');
    });

    test('lays a PDF of a note on its paper, its page margins too, in the theme asked', async () => {
        const taken = camera();
        const api = loaded(READS);

        expect(await outsideAct(() => api.host.render({ node: { id: 'gray-note' } }, { format: 'pdf', theme: 'dark' }))).toEqual({ ok: true, value: PNG });

        const html = taken[0]?.html ?? '';
        const style = rootStyle(html);

        expect(html).toContain('On gray paper.');
        expect(style).toContain('--render-ground: var(--paper-neutral)');
        expect(style).toContain('background-color: var(--render-ground)');
        // A PDF keeps the page's margins in place of the node's padding.
        expect(style).not.toContain('padding');
        // The page box reads no custom property, so the paper goes there as the color it is in the dark theme.
        expect(html).toContain('@page { background: rgb(40, 40, 40); }');
        expect(html).toContain('html, body { background: rgb(40, 40, 40); }');
    });

    test('gives a PNG of a file node the padding the node draws its markdown in, on the theme ground', async () => {
        const taken = camera();
        const api = loaded(READS);
        const bytes = new TextEncoder().encode('# Plan\n\nStep one.');

        machine.answer('fs.readBytes', ({ offset, length }) => ({
            mime: 'text/markdown',
            size: bytes.byteLength,
            version: 'v1',
            offset,
            data: base64Of(bytes.subarray(offset, offset + length))
        }));

        expect(await outsideAct(() => api.host.render({ node: { id: 'plan-file' } }, { format: 'png' }))).toEqual({ ok: true, value: PNG });

        const style = rootStyle(taken[0]?.html);

        expect(taken[0]?.html).toContain('Step one.');
        expect(style).toContain('width: 480px');
        expect(style).toContain('padding: 12px 16px');
        expect(style).not.toContain('background');
    });

    test('answers unavailable for a PNG from a desktop app from before PNGs, and still prints its PDF', async () => {
        const taken: RenderDocumentRequest[] = [];
        const api = loaded(READS);

        installDesktop({
            renderDocument: async (request) => {
                taken.push(request);

                return { ok: true, bytes: PNG };
            }
        });

        expect(await outsideAct(() => api.host.render({ html: '<p>Hi</p>' }, { format: 'png' }))).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'This desktop app cannot render to PNG; update Ruimte to render one' }
        });
        expect(await outsideAct(() => api.host.render({ node: { id: 'idea' } }, { format: 'png' }))).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'This desktop app cannot render to PNG; update Ruimte to render one' }
        });
        expect(await outsideAct(() => api.host.render({ node: { id: 'idea' } }, { format: 'pdf' }))).toEqual({ ok: true, value: PNG });
        expect(taken.map((request) => request.format)).toEqual(['pdf']);
    });

    test('captures a canvas of every kind at its own width in world units, each node drawn as Ruimte shows it', async () => {
        const taken = camera();
        const api = loaded({ ...READS, 'chats.read': 'Reads chats' });
        // The board's chart note draws a picture of the project, which the snapshot takes in as a data URL.
        const restore = fetchableBlobs();
        const board = await outsideAct(() => api.host.render({ view: { id: 'board' } }, { format: 'png', theme: 'dark' })).finally(restore);
        const mixed = await outsideAct(() => api.host.render({ view: { id: 'mixed' } }, { format: 'png', scale: 1 }));

        expect([board, mixed]).toEqual([
            { ok: true, value: PNG },
            { ok: true, value: PNG }
        ]);
        // The board spans 0..1360 by 0..700, the mixed canvas 0..900 by 0..600, each with a margin of 32.
        expect(taken.map((request) => (request.format === 'png' ? { width: request.width, scale: request.scale } : request.format))).toEqual([
            { width: 1424, scale: 2 },
            { width: 964, scale: 1 }
        ]);

        const [boardHtml, mixedHtml] = taken.map((request) => request.html);

        expect(boardHtml).toContain('The plan file.');
        expect(boardHtml).toContain('Ship it.');
        expect(boardHtml).toContain('data:image/svg+xml;base64,');
        expect(boardHtml).toContain('data:image/png;base64,');
        // The print rules give every picture `height: auto`, unlayered, so a drawing or a diagram holds its node's box itself.
        const pictures = boardHtml?.match(/<img[^>]*data:image\/svg\+xml[^>]*>/g) ?? [];

        expect(pictures.length).toBeGreaterThan(0);
        for (const picture of pictures) {
            expect(picture).toContain('height: 100%');
        }
        expect(boardHtml).toContain('Shell');
        expect(boardHtml).toContain('data-theme="dark"');
        // Each note lies on its own paper, as on the canvas; happy-dom keeps no `color-mix` in a style, so the neutral one says it here.
        expect(boardHtml).toMatch(/data-scene-node="gray-note" style="[^"]*background-color: var\(--paper-neutral\)/);
        expect(boardHtml).not.toMatch(/data-scene-node="plan-file" style="[^"]*background-color/);
        expect(mixedHtml).toContain('The readme file.');
        // A chat node shows the end of its thread, held to the bottom of its frame as on the canvas, and reads no more.
        expect(machine.requests('extension.chatDocument')).toEqual([{ chatId: 'talk', tail: 47 }]);
        expect(mixedHtml).toContain('turn 300 of the thread.');
        expect(mixedHtml).not.toContain('turn 1 of the thread.');
        expect(mixedHtml).toMatch(/data-scene-node="talk"(?:(?!data-scene-node=).)*class="flex h-full flex-col justify-end/s);
    });

    test('draws a node it cannot draw as its frame, and the rest of the canvas around it', async () => {
        const taken = camera();
        const api = loaded(READS);

        expect(await outsideAct(() => api.host.render({ view: { id: 'odd' } }, { format: 'png', scale: 1 }))).toEqual({ ok: true, value: PNG });

        const html = taken[0]?.html ?? '';
        const omitted = (id: string) => new RegExp(`data-scene-node="${id}"(?:(?!data-scene-node=).)*data-render-omitted="([a-z-]+)"`, 's').exec(html)?.[1];

        expect(['report', 'gone', 'outside', 'blob', 'badge', 'kept'].map(omitted)).toEqual([
            'unavailable',
            'not-found',
            'outside-project',
            'unavailable',
            'outside-project',
            undefined
        ]);
        expect(html).toContain('Still drawn.');
        expect(html).toContain('report.pdf');
        expect(html).not.toContain('/elsewhere');
        // A file the stage never draws is known by its name, so not a byte of it is read.
        expect(machine.requests('fs.readBytes').map((read) => read.path)).not.toContain('/work/a/report.pdf');
    });

    test('draws a chat this machine keeps no thread of as its frame, and the rest of the canvas', async () => {
        const taken = camera();
        machine.answer('extension.chatDocument', () => {
            throw new TransportError('unreadable', 'talk is there, but there is nothing to read in it right now');
        });
        const api = loaded({ ...READS, 'chats.read': 'Reads chats' });

        expect(await outsideAct(() => api.host.render({ view: { id: 'mixed' } }, { format: 'png', scale: 1 }))).toEqual({ ok: true, value: PNG });
        expect(taken[0]?.html).toMatch(/data-scene-node="talk"(?:(?!data-scene-node=).)*data-render-omitted="not-found"/s);
        expect(taken[0]?.html).toContain('The readme file.');
    });

    test('still fails a canvas on a node past the read limit, which no frame stands in for', async () => {
        camera();
        machine.answer('fs.readBytes', (read) => ({ ...answerFile(read), size: 64 * 1024 * 1024 }));
        const api = loaded(READS);
        const answer = await outsideAct(() => api.host.render({ view: { id: 'odd' } }, { format: 'png', scale: 1 }));

        expect(answer.ok ? null : answer.error.code).toBe('limit');
    });

    test('still fails a lone file it cannot draw, which is the whole of what was asked', async () => {
        camera();
        const api = loaded(READS);
        const answer = await outsideAct(() => api.host.render({ node: { id: 'blob' } }, { format: 'png' }));

        expect(answer.ok ? null : answer.error.code).toBe('unavailable');
    });

    test('lays each note of a canvas on its own paper, and every other node on the raised surface', async () => {
        camera();
        const targets: RenderTarget[] = [];
        const api = loaded(READS);

        provideRender((request) => {
            targets.push(request.target);

            return exportDocument({ ...request, clock: new TurnClock() });
        });

        const restore = fetchableBlobs();

        expect(await outsideAct(() => api.host.render({ view: { id: 'board' } }, { format: 'png' })).finally(restore)).toEqual({ ok: true, value: PNG });

        const scene = targets[0];
        const grounds = scene?.kind === 'scene' ? Object.fromEntries(scene.nodes.map((part) => [part.id, part.ground])) : {};

        expect(grounds).toEqual({
            'plan-file': undefined,
            idea: notePaperFill(null),
            'gray-note': notePaperFill('neutral'),
            'chart-note': notePaperFill(notePaperOf(NODES[3] as ProjectNode)),
            'sketch-node': undefined,
            shell: undefined
        });
        expect(grounds['gray-note']).toBe('var(--paper-neutral)');
    });

    test('lays a canvas wider than a page out smaller and captures it at the scale that makes up for it', async () => {
        const taken = camera();
        const api = loaded(READS);

        // 12000 wide with its margins 12064: at scale 0.5 a picture 6032 wide, within every bound of a PNG.
        expect(await outsideAct(() => api.host.render({ view: { id: 'wide' } }, { format: 'png', scale: 0.5 }))).toEqual({ ok: true, value: PNG });
        expect(taken[0]?.format === 'png' ? { width: taken[0].width, scale: taken[0].scale } : null).toEqual({ width: 8192, scale: (0.5 * 12064) / 8192 });
        expect(taken[0]?.html).toMatch(/data-scene-fit="[0-9.]+" class="overflow-hidden" style="width: 8192px; height: 112px;"/);
        expect(taken[0]?.html).toContain('transform: scale(');

        // At scale 2 it would be 24128 pixels wide, past the longest side a PNG has.
        const wider = await outsideAct(() => api.host.render({ view: { id: 'wide' } }, { format: 'png', scale: 2 }));

        expect(wider.ok ? null : wider.error.code).toBe('limit');
        expect(taken).toHaveLength(1);
    });

    test('captures the texts and lines drawn on a canvas, laid out with the box they widen', async () => {
        const taken = camera();
        const api = loaded(READS);

        expect(await outsideAct(() => api.host.render({ view: { id: 'annotated' } }, { format: 'png', scale: 1 }))).toEqual({ ok: true, value: PNG });
        expect(taken[0]?.format === 'png' ? taken[0].width : null).toBe(1377);

        const html = taken[0]?.html ?? '';

        expect(html).toContain('data-scene-text="heading"');
        expect(html).toContain('Release plan\nPhase one');
        expect(html).toMatch(/data-scene-mark="arrow"[^>]*stroke-width="2"/);
        expect(html).toContain('stroke-dasharray="8 6"');
        expect(html.indexOf('data-scene-node="plan-group"')).toBeLessThan(html.indexOf('data-scene-text="heading"'));
        expect(html.indexOf('data-scene-text="heading"')).toBeLessThan(html.indexOf('data-scene-node="plan-sketch"'));
    });

    test('draws a chat as its whole thread, its first turn and its last, never only what a view of it shows', async () => {
        const taken = camera();
        const api = loaded({ ...READS, 'chats.read': 'Reads chats' });

        expect(await outsideAct(() => api.host.render({ node: { id: 'talk' } }, { format: 'pdf' }))).toEqual({ ok: true, value: PNG });
        expect(machine.requests('extension.chatDocument')).toEqual([{ chatId: 'talk' }]);
        expect(machine.requests('extension.chatRead')).toEqual([]);
        expect(taken[0]?.html).toContain('turn 1 of the thread.');
        expect(taken[0]?.html).toContain('turn 150 of the thread.');
        expect(taken[0]?.html).toContain('turn 300 of the thread.');
        // The line of model and context an agent reads first is no part of what a person reads.
        expect(taken[0]?.html).not.toContain('Usage');
    });

    test('draws a picture on the web or outside the project in a chat as a placeholder, where a note fails on one', async () => {
        const taken = camera();
        const api = loaded({ ...READS, 'chats.read': 'Reads chats' });

        machine.answer('extension.chatDocument', () => ({
            text: 'Here.\n\n![Build badge](https://ci.example/badge.png)\n\n![](/home/me/.ruimte/chats/talk.visuals/shot.png)\n\n![Chart](img/chart.png)'
        }));

        const restore = fetchableBlobs();
        const chat = await outsideAct(() => api.host.render({ node: { id: 'talk' } }, { format: 'pdf' })).finally(restore);
        const note = await outsideAct(() => api.host.render({ node: { id: 'badge' } }, { format: 'pdf' }));
        const html = taken[0]?.html ?? '';

        expect(chat).toEqual({ ok: true, value: PNG });
        expect(html.match(/data-render-placeholder=""[^>]*>[^<]*/g)?.map((tag) => tag.replace(/^.*>/, ''))).toEqual([
            'Image not included: Build badge',
            'Image not included'
        ]);
        expect(html).toContain('data:image/png;base64,');
        expect(html).not.toContain('ci.example');
        expect(html).not.toContain('/home/me');
        expect(note.ok ? null : note.error.code).toBe('outside-project');
    });

    test('draws the plans of a chat as lists, a step on a line of its own', async () => {
        const taken = camera();
        const api = loaded({ ...READS, 'chats.read': 'Reads chats' });

        machine.answer('extension.chatDocument', () => ({ text: `# Ship it\n\n- [x] Build\n- [~] Test\n- [ ] Release\n\n${THREAD}` }));

        expect(await outsideAct(() => api.host.render({ node: { id: 'talk' } }, { format: 'pdf' }))).toEqual({ ok: true, value: PNG });

        const steps = /<ul[^>]*>(.*?)<\/ul>/s.exec(taken[0]?.html ?? '')?.[1] ?? '';

        expect(steps.match(/<li/g)?.length).toBe(3);
        expect(steps).toContain('Build');
        expect(steps).toContain('[~] Test');
    });

    test('reads a chat on a machine from before chat documents as an agent reads it, whole', async () => {
        const taken = camera();
        const api = loaded({ ...READS, 'chats.read': 'Reads chats' });

        machine.answersOnly(['extension.chatRead', 'fs.readBytes', 'diagram.open', 'drawing.open']);

        expect(await outsideAct(() => api.host.render({ node: { id: 'talk' } }, { format: 'pdf' }))).toEqual({ ok: true, value: PNG });
        expect(machine.requests('extension.chatDocument')).toEqual([]);
        expect(machine.requests('extension.chatRead')).toEqual([{ chatId: 'talk' }]);
        expect(taken[0]?.html).toContain('turn 300 of the thread.');
    });

    test('answers unavailable for a note in a browser, which cannot capture it', async () => {
        const api = loaded(READS);

        expect(await api.host.render({ node: { id: 'idea' } }, { format: 'png' })).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'Rendering to PNG needs the desktop app' }
        });
    });

    test('makes the HTML document of a note and of a chat in a browser, the note on its paper', async () => {
        const api = loaded({ ...READS, 'chats.read': 'Reads chats' });

        const note = await outsideAct(() => api.host.render({ node: { id: 'gray-note' } }, { format: 'html', theme: 'dark' }));
        const chat = await outsideAct(() => api.host.render({ node: { id: 'talk' } }, { format: 'html' }));
        const noteHtml = note.ok ? text.decode(note.value) : '';
        const chatHtml = chat.ok ? text.decode(chat.value) : '';

        expect(noteHtml).toStartWith('<!doctype html>');
        expect(noteHtml).toContain('On gray paper.');
        expect(noteHtml).toContain('html, body { background: rgb(40, 40, 40); }');
        expect(noteHtml).not.toContain('/work/a');
        expect(chatHtml).toContain('turn 1 of the thread.');
        expect(chatHtml).toContain('turn 300 of the thread.');
        expect(chatHtml).not.toContain('Usage');
    });

    test('answers unavailable for an HTML document of a drawing or a canvas, whose SVG is what they are', async () => {
        const api = loaded(READS);

        expect(await api.host.render({ node: { id: 'sketch-node' } }, { format: 'html' })).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'A drawing cannot be rendered to html' }
        });
        expect(await api.host.render({ view: { id: 'vectors' } }, { format: 'html' })).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'A canvas cannot be rendered to html' }
        });
    });

    test('prints a note on its page through the dialog, and no canvas, nor anything in a browser', async () => {
        const api = loaded(READS);

        expect(await api.host.print({ node: { id: 'idea' } })).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'Printing needs the desktop app' }
        });

        const printed: { html: string }[] = [];

        installDesktop({
            printDocument: async (request) => {
                printed.push(request);

                return { ok: true };
            }
        });

        expect(await outsideAct(() => api.host.print({ node: { id: 'gray-note' } }, { theme: 'dark', page: { size: 'A3' } }))).toEqual({
            ok: true,
            value: undefined
        });
        expect(await api.host.print({ view: { id: 'vectors' } })).toEqual({ ok: false, error: { code: 'unavailable', message: 'A canvas cannot be printed' } });
        expect(printed).toHaveLength(1);
        expect(printed[0]?.html).toContain('On gray paper.');
        expect(printed[0]?.html).toContain('@page { background: rgb(40, 40, 40); }');
    });
});
