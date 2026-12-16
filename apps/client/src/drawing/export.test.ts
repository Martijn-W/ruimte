import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { DrawingElement } from '@ruimte/contracts';
import { CLIPBOARD_TYPE, drawingSvg, paintDrawingPng, paintDrawingSvg, readDrawingElements } from './export';

describe('the clipboard', () => {
    test('elements of this app come back, anything else does not', () => {
        const elements = [{ kind: 'rect', id: 'el-1', x: 0, y: 0, w: 10, h: 10, stroke: 'ink', strokeWidth: 2, seed: 1 }];
        expect(readDrawingElements(JSON.stringify({ type: CLIPBOARD_TYPE, elements }))).toEqual(elements as never);
        expect(readDrawingElements(JSON.stringify({ type: 'text/plain', elements }))).toBeNull();
        expect(readDrawingElements('a line someone copied')).toBeNull();
    });
});

describe('the SVG of a drawing', () => {
    const scope = globalThis as Record<string, unknown>;
    const store = { getState: () => ({ exportBackground: false }) } as unknown as Parameters<typeof drawingSvg>[0];

    /* A page whose every token resolves to its own name, so the SVG says which token it read. */
    beforeEach(() => {
        const probe = { style: { color: '' }, remove: () => {}, getContext: () => null };
        scope.document = { createElement: () => probe, body: { append: () => {} }, documentElement: {} };
        scope.getComputedStyle = (element: typeof probe) => ({ color: element.style?.color ?? '', getPropertyValue: () => '' });
    });

    afterEach(() => {
        delete scope.document;
        delete scope.getComputedStyle;
    });

    test('edges a note with the edge of its paper, as the PNG does', () => {
        const note: DrawingElement = {
            kind: 'note',
            id: 'n',
            x: 0,
            y: 0,
            w: 200,
            h: 120,
            stroke: 'yellow',
            strokeWidth: 1,
            seed: 1,
            text: 'buy milk',
            size: 20
        };
        expect(drawingSvg(store, [note])).toContain('stroke="var(--draw-edge-yellow)"');
    });

    test('rotates a translated element around its own center', () => {
        const element: DrawingElement = {
            kind: 'rect',
            id: 'rotated',
            x: 120,
            y: 80,
            w: 100,
            h: 40,
            angle: Math.PI / 2,
            stroke: 'ink',
            strokeWidth: 2,
            roughness: 0,
            seed: 1
        };
        expect(drawingSvg(store, [element])).toContain('transform="translate(120 80) rotate(90 50 20)"');
    });
});

describe('a picture of a drawing named in full', () => {
    const scope = globalThis as Record<string, unknown>;
    const rect: DrawingElement = { kind: 'rect', id: 'r', x: 0, y: 0, w: 100, h: 40, stroke: 'ink', strokeWidth: 2, roughness: 0, seed: 1 };
    const sizes: { width: number; height: number }[] = [];

    /* A page that says under which theme a token was read: the theme of the element a probe was put in, else `window`. */
    beforeEach(() => {
        sizes.length = 0;
        const body = { theme: 'window', append: (probe: { holder?: unknown }) => (probe.holder = body) };
        const probe = (): object => ({ style: { color: '' }, remove: () => {}, getContext: () => null });
        scope.document = { createElement: probe, body, documentElement: body };
        scope.getComputedStyle = (element: { style?: { color: string }; holder?: { theme: string }; theme?: string }) => ({
            color: `${element.holder?.theme ?? ''}:${element.style?.color ?? ''}`,
            getPropertyValue: () => ''
        });
    });

    afterEach(() => {
        delete scope.document;
        delete scope.getComputedStyle;
    });

    test('reads every color under the element it is handed, the ground too, whatever the window wears', () => {
        const dark = { theme: 'dark', append: (probe: { holder?: unknown }) => (probe.holder = dark) } as unknown as Element;
        const svg = paintDrawingSvg({ elements: [rect], background: true, scope: dark });

        expect(svg).toContain('dark:var(--canvas-bg)');
        expect(svg).not.toContain('window:');
        expect(paintDrawingSvg({ elements: [rect], background: true })).toContain('window:var(--canvas-bg)');
    });

    test('leaves the ground out unless asked', () => {
        expect(paintDrawingSvg({ elements: [rect], background: false })).not.toContain('var(--canvas-bg)');
    });

    test('sizes a PNG by the scale it is handed, before it makes a canvas', async () => {
        const fits = (width: number, height: number) => {
            sizes.push({ width, height });
        };

        await paintDrawingPng({ elements: [rect], background: true, scale: 1, fits });
        await paintDrawingPng({ elements: [rect], background: true, scale: 2, fits });

        const [one, two] = sizes;
        expect(two).toEqual({ width: one!.width * 2, height: one!.height * 2 });
        expect(one!.width).toBeGreaterThan(100);
    });

    test('makes no canvas for a PNG its check refuses', async () => {
        let made = 0;
        const page = scope.document as { createElement: () => object };
        const create = page.createElement;
        page.createElement = () => {
            made += 1;
            return create();
        };

        await expect(
            paintDrawingPng({
                elements: [rect],
                background: false,
                scale: 4,
                fits: () => {
                    throw new Error('too large');
                }
            })
        ).rejects.toThrow('too large');
        expect(made).toBe(0);
    });
});
