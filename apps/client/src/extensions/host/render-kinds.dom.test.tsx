import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
    NODE_ACCENT_COLORS,
    pngSize,
    type DiagramDocument,
    type DrawingElement,
    type ExtensionManifest,
    type ProjectNode,
    type ProjectSummary,
    type ProjectView
} from '@ruimte/contracts';
import type { RenderDocumentRequest } from '@ruimte/desktop-bridge';
import { createElement } from 'react';
import { base64Of } from '@/base64';
import { inTheme } from '@/canvas-model/drawing-palette';
import { paintDrawingSvg } from '@/drawing/export';
import { clientApiFor } from '@/extensions/host/client-api';
import { forgetExtension, registerExtension } from '@/extensions/host/runtime';
import { provideRender } from '@/render-port/render-port';
import { exportDocument } from '@/render/export';
import { RenderStage } from '@/render/stage';
import { useDocument } from '@/state/document';
import { defaultDrawings } from '@/state/drawing';
import { useProject } from '@/state/project';
import { mount, type Mounted } from '../../../testing/dom';
import { installDesktop, removeDesktop } from '../../../testing/dom-helpers';
import { connectFakeMachine, FakeMachine } from '../../../testing/fake-machine';
import { outsideAct, TurnClock } from '../../../testing/render-stage';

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
    { id: 'chart-note', kind: 'note', title: 'Chart', x: 1000, y: 0, w: 360, h: 200, accent: 'teal', body: '![Chart](img/chart.png)' },
    { id: 'sketch-node', kind: 'drawing', title: 'Sketch', x: 0, y: 400, w: 400, h: 300, viewId: 'sketch' },
    { id: 'shell', kind: 'terminal', title: 'Shell', x: 600, y: 400, w: 400, h: 300 }
];

const VIEWS: ProjectView[] = [
    { kind: 'canvas', id: 'board', name: 'Board', nodes: NODES, edges: [] } as unknown as ProjectView,
    { kind: 'diagram', id: 'flow', name: 'Flow' },
    { kind: 'drawing', id: 'sketch', name: 'Sketch' }
];

/* Each theme's ground and ink as plain colors, so a picture says which theme it was read under. */
const THEMES = `
[data-theme='light'] { --canvas-bg: rgb(250, 250, 250); --draw-ink: rgb(20, 20, 20); }
[data-theme='dark'] { --canvas-bg: rgb(16, 16, 16); --draw-ink: rgb(240, 240, 240); }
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
                api.host.render({ view: { id: 'board' } }, { format: 'png' }),
                api.host.render({ view: { id: 'flow' } }, { format: 'pdf' }),
                api.host.render({ node: { id: 'elsewhere' } }, { format: 'png' })
            ])
        ).toEqual([
            { ok: false, error: { code: 'unavailable', message: 'A terminal cannot be rendered' } },
            { ok: false, error: { code: 'unavailable', message: 'A canvas cannot be rendered' } },
            { ok: false, error: { code: 'unavailable', message: 'A diagram cannot be rendered to pdf' } },
            { ok: false, error: { code: 'not-found', message: 'There is no node elsewhere in this project' } }
        ]);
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

    test('answers unavailable for a note in a browser, which cannot capture it', async () => {
        const api = loaded(READS);

        expect(await api.host.render({ node: { id: 'idea' } }, { format: 'png' })).toEqual({
            ok: false,
            error: { code: 'unavailable', message: 'Rendering to PNG needs the desktop app' }
        });
    });
});
