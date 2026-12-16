import type { ProjectCanvasLine, ProjectEdge, ProjectNode, ProjectText } from '@ruimte/contracts';
import { lineArrow, lineDash } from '@/canvas-model/line-geometry';
import type { SceneMark } from '@/render-port/render-port';
import { textRect } from '@/state/edge-lines';
import { routeEdge, type Obstacle } from '@/surface/canvas/edge-route';

/*
 * A canvas, or some nodes of one, laid out for an export: its nodes back to front where they stand in the world, and the
 * lines between them routed the way the canvas routes them, and the texts and lines drawn on it. Its box is what they
 * take up plus a margin, so it does not follow the camera, and a node left or above the origin is drawn as well as any
 * other.
 */

/* Air around what is drawn, in world units. */
export const SCENE_MARGIN = 32;

/* The strip at the top of a node's frame that holds its title, in world units. */
export const SCENE_TITLE_HEIGHT = 28;

export interface SceneLine {
    id: string;
    /* The route in world coordinates, as an SVG path. */
    d: string;
}

export interface Scene {
    /* The top left corner of the box in world coordinates, which may be negative. */
    x: number;
    y: number;
    width: number;
    height: number;
    /* Back to front. */
    nodes: readonly ProjectNode[];
    /* The lines between two of its nodes. */
    edges: readonly SceneLine[];
    /* The lines and texts drawn on the canvas, which belong to no node. */
    marks: readonly SceneMark[];
    texts: readonly ProjectText[];
}

/* What a canvas draws beside its nodes and the lines between them. */
export interface SceneDrawn {
    texts?: readonly ProjectText[];
    lines?: readonly ProjectCanvasLine[];
}

/* A drawn line as the canvas strokes it (`LinePaint`), with an arrowhead at either end it has one. */
export function markOf(line: ProjectCanvasLine): SceneMark {
    const from = { x: line.x, y: line.y };
    const to = { x: line.endX, y: line.endY };
    const dash = lineDash(line);
    const arrows = [...(line.arrowStart ? [lineArrow(from, to, line.strokeWidth)] : []), ...(line.arrowEnd ? [lineArrow(to, from, line.strokeWidth)] : [])];

    return {
        id: line.id,
        d: `M${from.x},${from.y} L${to.x},${to.y}`,
        arrows,
        stroke: line.stroke,
        width: line.strokeWidth,
        ...(dash === undefined ? {} : { dash })
    };
}

/*
 * The lines of a text as the canvas lays it out without a DOM, by the same estimate of a glyph's width as its bounds
 * (`textRect`): its own breaks, and within `maxWidth` a break before the word that would run past it.
 */
export function textLines(text: Pick<ProjectText, 'text' | 'size' | 'maxWidth'>): string[] {
    const paragraphs = text.text.split('\n');

    if (text.maxWidth === undefined) {
        return paragraphs;
    }

    const fits = Math.max(1, Math.floor((text.maxWidth - 8) / (text.size * 0.55)));

    return paragraphs.flatMap((paragraph) => {
        const lines: string[] = [];
        let current = '';

        for (const word of paragraph.split(' ')) {
            const next = current === '' ? word : `${current} ${word}`;

            if (next.length <= fits || current === '') {
                current = next;
            } else {
                lines.push(current);
                current = word;
            }
        }

        return [...lines, current];
    });
}

function obstacleOf(node: ProjectNode): Obstacle {
    return { id: node.id, x: node.x, y: node.y, w: node.w, h: node.h };
}

/* Every point a route goes through: its path holds only `M`, `L` and `Q` with absolute pairs of coordinates. */
function pointsOf(d: string): { x: number; y: number }[] {
    const numbers = d.match(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi)?.map(Number) ?? [];
    const points: { x: number; y: number }[] = [];

    for (let i = 0; i + 1 < numbers.length; i += 2) {
        points.push({ x: numbers[i]!, y: numbers[i + 1]! });
    }

    return points;
}

/* The scene of these nodes, in the order given, with only the lines that run between two of them, and what is drawn. */
export function sceneOf(nodes: readonly ProjectNode[], edges: readonly ProjectEdge[], drawn: SceneDrawn = {}): Scene {
    const texts = drawn.texts ?? [];
    const drawnLines = drawn.lines ?? [];
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const obstacles = nodes.map(obstacleOf);
    const routes: SceneLine[] = [];

    for (const edge of edges) {
        const from = byId.get(edge.from);
        const to = byId.get(edge.to);

        if (from === undefined || to === undefined || from === to) {
            continue;
        }

        const route = routeEdge(
            obstacleOf(from),
            obstacleOf(to),
            obstacles.filter((obstacle) => obstacle.id !== from.id && obstacle.id !== to.id),
            { ...(edge.fromSide === undefined ? {} : { fromSide: edge.fromSide }), ...(edge.toSide === undefined ? {} : { toSide: edge.toSide }) }
        );

        if (route.d !== '') {
            routes.push({ id: edge.id, d: route.d });
        }
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    const take = (x: number, y: number) => {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
    };

    for (const node of nodes) {
        take(node.x, node.y);
        take(node.x + node.w, node.y + node.h);
    }

    for (const route of routes) {
        for (const point of pointsOf(route.d)) {
            take(point.x, point.y);
        }
    }

    for (const text of texts) {
        const rect = textRect(text);

        take(rect.x, rect.y);
        take(rect.x + rect.w, rect.y + rect.h);
    }

    for (const line of drawnLines) {
        // Half the stroke and a whole arrowhead may stand past either end.
        const reach = line.strokeWidth / 2 + (line.arrowStart || line.arrowEnd ? 8 + line.strokeWidth * 2 : 0);

        take(Math.min(line.x, line.endX) - reach, Math.min(line.y, line.endY) - reach);
        take(Math.max(line.x, line.endX) + reach, Math.max(line.y, line.endY) + reach);
    }

    const marks = drawnLines.map(markOf);

    if (minX === Infinity) {
        return { x: 0, y: 0, width: SCENE_MARGIN * 2, height: SCENE_MARGIN * 2, nodes, edges: routes, marks, texts };
    }

    const x = Math.floor(minX) - SCENE_MARGIN;
    const y = Math.floor(minY) - SCENE_MARGIN;

    return { x, y, width: Math.ceil(maxX) + SCENE_MARGIN - x, height: Math.ceil(maxY) + SCENE_MARGIN - y, nodes, edges: routes, marks, texts };
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/*
 * An SVG with every id it declares under `prefix`, and every reference to one of them with it, so two pictures in one
 * document never take each other's gradients, markers or clips.
 */
export function prefixSvgIds(svg: string, prefix: string): string {
    const ids = [...new Set([...svg.matchAll(/\sid\s*=\s*"([^"]+)"/g)].map((match) => match[1]!))];
    let out = svg;

    for (const id of ids) {
        const name = escapeRegExp(id);

        out = out
            .replace(new RegExp(`(\\sid\\s*=\\s*")${name}"`, 'g'), `$1${prefix}${id}"`)
            .replace(new RegExp(`url\\(\\s*(['"]?)#${name}\\1\\s*\\)`, 'g'), `url($1#${prefix}${id}$1)`)
            .replace(new RegExp(`((?:xlink:)?href\\s*=\\s*")#${name}"`, 'g'), `$1#${prefix}${id}"`)
            .replace(new RegExp(`#${name}(?=[\\s,.:{>+~\\[)])`, 'g'), `#${prefix}${id}`);
    }

    return out;
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeXml(text: string): string {
    return text.replace(/[&<>"']/g, (char) => ESCAPES[char]!);
}

function attributesOf(tag: string): [string, string][] {
    return [...tag.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)].map((match) => [match[1]!, match[2]!]);
}

/*
 * A whole SVG document as a picture of its own inside another, in the box given in the outer one's units: its root keeps
 * its own `viewBox`, or one made of its width and height, and is fit into the box whole.
 */
export function nestedSvg(svg: string, box: { x: number; y: number; width: number; height: number }): string {
    const body = svg.replace(/^\s*<\?xml[^>]*\?>/, '').replace(/<!DOCTYPE[^>]*>/i, '');
    const root = /<svg\b[^>]*>/.exec(body);

    if (root === null) {
        return '';
    }

    const attributes = attributesOf(root[0]);
    const own = new Map(attributes);
    const width = Number.parseFloat(own.get('width') ?? '');
    const height = Number.parseFloat(own.get('height') ?? '');
    const viewBox = own.get('viewBox') ?? (Number.isFinite(width) && Number.isFinite(height) ? `0 0 ${width} ${height}` : null);
    const kept = attributes.filter(([name]) => !['x', 'y', 'width', 'height', 'viewBox', 'preserveAspectRatio'].includes(name));
    const opening = [
        '<svg',
        ...kept.map(([name, value]) => `${name}="${value}"`),
        `x="${box.x}"`,
        `y="${box.y}"`,
        `width="${box.width}"`,
        `height="${box.height}"`,
        ...(viewBox === null ? [] : [`viewBox="${viewBox}"`]),
        'preserveAspectRatio="xMidYMid meet"'
    ].join(' ');

    return `${body.slice(0, root.index)}${opening}>${body.slice(root.index + root[0].length)}`.trim();
}
