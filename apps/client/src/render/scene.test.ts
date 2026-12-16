import { describe, expect, test } from 'bun:test';
import type { ProjectNode } from '@ruimte/contracts';
import { lineRoutes } from '@/surface/canvas/line-routes';
import { markOf, nestedSvg, prefixSvgIds, SCENE_MARGIN, sceneOf, textLines } from './scene';

function node(id: string, x: number, y: number, w = 200, h = 120, kind: ProjectNode['kind'] = 'note'): ProjectNode {
    return { id, kind, title: id, x, y, w, h } as ProjectNode;
}

describe('the scene of a canvas', () => {
    test('takes the box of every node and line plus a margin, also left and above the origin', () => {
        const scene = sceneOf([node('a', -500, -300), node('b', 100, 50)], []);

        expect(scene.x).toBe(-500 - SCENE_MARGIN);
        expect(scene.y).toBe(-300 - SCENE_MARGIN);
        expect(scene.width).toBe(800 + SCENE_MARGIN * 2);
        expect(scene.height).toBe(470 + SCENE_MARGIN * 2);
    });

    test('keeps the nodes in the order given, which is the order the canvas stacks them', () => {
        const scene = sceneOf([node('back', 0, 0), node('front', 50, 50)], []);

        expect(scene.nodes.map((each) => each.id)).toEqual(['back', 'front']);
    });

    test('routes only the lines whose ends it draws, a loop of a node too, in world coordinates', () => {
        const nodes = [node('a', -400, 0), node('b', 400, 0)];
        const scene = sceneOf(nodes, [
            { id: 'ab', from: 'a', to: 'b' },
            { id: 'ac', from: 'a', to: 'c' },
            { id: 'self', from: 'a', to: 'a' }
        ]);

        expect(scene.edges.map((line) => line.id)).toEqual(['ab', 'self']);
        expect(scene.edges[0]!.d).toStartWith('M ');
        // The line runs from the right side of a, left of the origin, to the left side of b.
        expect(scene.edges[0]!.d).toContain('-');
    });

    test('routes as the canvas routes: one line for two edges each way, around nodes and never around a group', () => {
        const nodes = [
            node('frame', -100, -100, 1000, 400, 'group'),
            node('left', 0, 0, 200, 120),
            node('middle', 300, 0, 200, 120),
            node('right', 600, 0, 200, 120),
            node('below', 300, 600, 200, 120)
        ];
        const edges = [
            { id: 'there', from: 'left', to: 'right', fromSide: 'bottom' as const },
            { id: 'back', from: 'right', to: 'left' },
            { id: 'down', from: 'middle', to: 'below' }
        ];
        const scene = sceneOf(nodes, edges);
        const canvas = lineRoutes(edges, Object.fromEntries(nodes.map((each) => [each.id, each])), {}, new Set());

        expect(scene.edges.map((line) => line.id)).toEqual(['there', 'down']);
        expect(scene.edges).toEqual([...canvas.routes].map(([id, route]) => ({ id, d: route.d })));
    });

    test('routes a line to a free text of the canvas, and none to a text it does not draw', () => {
        const nodes = [node('a', 0, 0)];
        const edges = [{ id: 'to-text', from: 'a', to: 'label' }];
        const text = { id: 'label', x: 400, y: 0, text: 'Label', size: 18 };

        expect(sceneOf(nodes, edges, { texts: [text] }).edges.map((line) => line.id)).toEqual(['to-text']);
        expect(sceneOf(nodes, edges).edges).toEqual([]);
    });

    test('grows its box around a line that leaves the nodes', () => {
        const nodes = [node('a', 0, 0, 100, 100), node('b', 0, 300, 100, 100)];
        const held = sceneOf(nodes, [{ id: 'ab', from: 'a', to: 'b', fromSide: 'right', toSide: 'right' }]);

        expect(held.x + held.width).toBeGreaterThan(100 + SCENE_MARGIN);
    });
});

describe('what is drawn on a canvas beside its nodes', () => {
    const line = { id: 'arrow', x: 0, y: 0, endX: 100, endY: 0, stroke: 'blue', strokeWidth: 2, strokeStyle: 'dashed', arrowEnd: true } as const;

    test('takes a free text and a drawn line into the box, an arrowhead and half the stroke too', () => {
        const scene = sceneOf([node('a', 0, 0, 100, 100)], [], {
            texts: [{ id: 'title', x: -300, y: -200, text: 'Plan', size: 20 }],
            lines: [{ ...line, x: 200, endX: 400, y: 50, endY: 50 }]
        });

        expect(scene.x).toBe(-300 - SCENE_MARGIN);
        expect(scene.y).toBe(-200 - SCENE_MARGIN);
        // The arrowhead reaches 8 + 2 * 2 past the end, and half the stroke on top.
        expect(scene.x + scene.width).toBe(400 + 13 + SCENE_MARGIN);
        expect(scene.texts.map((text) => text.id)).toEqual(['title']);
        expect(scene.marks.map((mark) => mark.id)).toEqual(['arrow']);
    });

    test('draws a canvas of texts and lines alone, without a node', () => {
        const scene = sceneOf([], [], { lines: [{ ...line, arrowEnd: false }] });

        expect([scene.x, scene.y, scene.width, scene.height]).toEqual([-1 - SCENE_MARGIN, -1 - SCENE_MARGIN, 102 + SCENE_MARGIN * 2, 2 + SCENE_MARGIN * 2]);
    });

    test('strokes a drawn line with its dash and an arrowhead at each end it has one', () => {
        expect(markOf(line)).toEqual({
            id: 'arrow',
            d: 'M0,0 L100,0',
            arrows: [expect.stringMatching(/ L100,0 /) as unknown as string],
            stroke: 'blue',
            width: 2,
            dash: '8 6'
        });
        expect(markOf({ ...line, strokeStyle: 'solid', arrowStart: true }).arrows).toHaveLength(2);
        expect(markOf({ ...line, strokeStyle: 'solid', arrowEnd: false })).not.toHaveProperty('dash');
    });

    test('breaks a text at its own breaks, and within its width before the word that runs past it', () => {
        expect(textLines({ text: 'One\nTwo three', size: 10 })).toEqual(['One', 'Two three']);
        // 5.5 units a glyph and 8 of padding: 63 holds ten glyphs.
        expect(textLines({ text: 'alpha beta gamma\ndelta', size: 10, maxWidth: 63 })).toEqual(['alpha beta', 'gamma', 'delta']);
        expect(textLines({ text: 'unbreakablewordhere', size: 10, maxWidth: 30 })).toEqual(['unbreakablewordhere']);
    });
});

describe('a picture inside the SVG of a canvas', () => {
    const marker =
        '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><defs><marker id="arrow"/><linearGradient id="g.1"/></defs><path marker-end="url(#arrow)" fill="url(\'#g.1\')"/><use href="#arrow"/><use xlink:href="#arrow"/><style>#arrow { fill: red; }</style></svg>';

    test('names every id it declares, and every reference to one, under a prefix of its own', () => {
        const prefixed = prefixSvgIds(marker, 'n3-');

        expect(prefixed).toContain('id="n3-arrow"');
        expect(prefixed).toContain('id="n3-g.1"');
        expect(prefixed).toContain('url(#n3-arrow)');
        expect(prefixed).toContain("url('#n3-g.1')");
        expect(prefixed).toContain('href="#n3-arrow"');
        expect(prefixed).toContain('xlink:href="#n3-arrow"');
        expect(prefixed).toContain('#n3-arrow { fill');
        expect(prefixed).not.toMatch(/[^-]arrow"/);
    });

    test('sits in the box given with a viewBox of its own, made of its size when it has none', () => {
        const nested = nestedSvg(`<?xml version="1.0"?>${marker}`, { x: -10, y: 20, width: 100, height: 50 });

        expect(nested).toStartWith(
            '<svg xmlns="http://www.w3.org/2000/svg" x="-10" y="20" width="100" height="50" viewBox="0 0 40 20" preserveAspectRatio="xMidYMid meet">'
        );
        expect(nested).not.toContain('<?xml');
        expect(nestedSvg('<svg viewBox="-5 -5 10 10" width="1"></svg>', { x: 0, y: 0, width: 4, height: 4 })).toContain('viewBox="-5 -5 10 10"');
        expect(nestedSvg('no picture', { x: 0, y: 0, width: 4, height: 4 })).toBe('');
    });
});
