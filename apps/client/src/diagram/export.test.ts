import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { layoutOf } from '@adecore/diagram';
import type { DiagramContent } from '@ruimte/contracts';
import { paintDiagramSvg } from './export';

describe('a picture of a diagram named in full', () => {
    const scope = globalThis as Record<string, unknown>;
    const content: DiagramContent = {
        meta: { title: 'Flow', direction: 'right' },
        nodes: [
            { id: 'a', label: 'Ask' },
            { id: 'b', label: 'Answer' }
        ],
        groups: [],
        edges: []
    };

    /* A page that says under which theme a token was read: the theme of the element a probe was put in, else `window`. */
    beforeEach(() => {
        const body = { theme: 'window', append: (probe: { holder?: unknown }) => (probe.holder = body) };
        scope.document = { createElement: () => ({ style: { color: '' }, remove: () => {} }), body, documentElement: body };
        scope.getComputedStyle = (element: { style?: { color: string }; holder?: { theme: string } }) => ({
            color: `${element.holder?.theme ?? ''}:${element.style?.color ?? ''}`,
            getPropertyValue: () => ''
        });
    });

    afterEach(() => {
        delete scope.document;
        delete scope.getComputedStyle;
    });

    test('reads its palette and ground under the element it is handed, whatever the window wears', () => {
        const light = { theme: 'light', append: (probe: { holder?: unknown }) => (probe.holder = light) } as unknown as Element;
        const svg = paintDiagramSvg({ content, layout: layoutOf(content), scope: light });

        expect(svg).toContain('light:var(--canvas-bg)');
        expect(svg).not.toContain('window:');
        expect(svg).toContain('Answer');
        expect(paintDiagramSvg({ content, layout: layoutOf(content) })).toContain('window:var(--canvas-bg)');
    });
});
