import { describe, expect, test } from 'bun:test';
import type { ProjectNode } from '@ruimte/contracts';
import { nestedSvg, prefixSvgIds, SCENE_MARGIN, sceneOf } from './scene';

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

    test('routes only the lines between two of its nodes, in world coordinates', () => {
        const nodes = [node('a', -400, 0), node('b', 400, 0)];
        const scene = sceneOf(nodes, [
            { id: 'ab', from: 'a', to: 'b' },
            { id: 'ac', from: 'a', to: 'c' },
            { id: 'self', from: 'a', to: 'a' }
        ]);

        expect(scene.lines.map((line) => line.id)).toEqual(['ab']);
        expect(scene.lines[0]!.d).toStartWith('M ');
        // The line runs from the right side of a, left of the origin, to the left side of b.
        expect(scene.lines[0]!.d).toContain('-');
    });

    test('grows its box around a line that leaves the nodes', () => {
        const nodes = [node('a', 0, 0, 100, 100), node('b', 0, 300, 100, 100)];
        const held = sceneOf(nodes, [{ id: 'ab', from: 'a', to: 'b', fromSide: 'right', toSide: 'right' }]);

        expect(held.x + held.width).toBeGreaterThan(100 + SCENE_MARGIN);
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
