import { absoluteOf, RENDER_PNG_MAX_WIDTH, renderVectorProblem, resolveStoredPath, type ProjectNode } from '@ruimte/contracts';
import { base64Of } from '@/base64';
import { inTheme, readCanvasColors, type CanvasColors } from '@/canvas-model/drawing-palette';
import { assertImageFits, exportKindRegistry, type ExportKindDefinition, type KindExportRequest } from '@/registry/export-kinds';
import { RenderError, renderExport, type SceneBody, type SceneNodePart } from '@/render-port/render-port';
import { canvasEdges, canvasMembers } from '@/state/canvas-members';
import { readChatTranscript } from './export-kinds';
import { escapeXml, nestedSvg, prefixSvgIds, SCENE_TITLE_HEIGHT, sceneOf, type Scene } from './scene';

/*
 * A canvas view, or some nodes of one, drawn whole in world units: every node where it stands, back to front, with the
 * lines between them, whatever the camera shows or the person selected. As an SVG it holds only vectors, each drawing
 * or diagram in an `<svg>` of its own; as a PNG each node is drawn on the stage as Ruimte shows its kind, and a kind that
 * does not render is its frame and title alone.
 */

/* What stands between a node's frame and a picture inside it, in world units. */
const INSET = 8;

/* The kinds whose content is a picture of their own, drawn by their own export. */
function isVector(node: ProjectNode): boolean {
    return node.kind === 'drawing' || node.kind === 'diagram';
}

function titleOf(node: ProjectNode): string {
    return node.title || node.kind;
}

/*
 * The SVG of a drawing or a diagram node, or null for one that has nothing to draw: on a canvas an empty drawing is an
 * empty frame, not a failure of the whole canvas. A permission, a limit or a window that moved still fails it.
 */
async function vectorOf(request: KindExportRequest, node: ProjectNode): Promise<string | null> {
    const exporter = exportKindRegistry.find(node.kind);

    if (exporter === undefined) {
        return null;
    }

    try {
        const bytes = await exporter.export({ ...request, subject: { from: 'node', node }, format: 'svg' });

        return new TextDecoder().decode(bytes);
    } catch (e) {
        if (e instanceof RenderError && (e.code === 'failed' || e.code === 'not-found')) {
            return null;
        }

        throw e;
    }
}

function contentBox(node: ProjectNode): { x: number; y: number; width: number; height: number } {
    return {
        x: node.x + INSET,
        y: node.y + SCENE_TITLE_HEIGHT,
        width: Math.max(1, node.w - INSET * 2),
        height: Math.max(1, node.h - SCENE_TITLE_HEIGHT - INSET)
    };
}

function frameSvg(node: ProjectNode, colors: CanvasColors): string {
    const group = node.kind === 'group';
    const frame = [
        `<rect x="${node.x}" y="${node.y}" width="${node.w}" height="${node.h}" rx="8"`,
        `fill="${group ? 'none' : escapeXml(colors.frame)}" stroke="${escapeXml(colors.border)}" stroke-width="1"`,
        `${group ? 'stroke-dasharray="6 4"' : ''}/>`
    ].join(' ');
    const title = `<text x="${node.x + 12}" y="${node.y + SCENE_TITLE_HEIGHT / 2}" dominant-baseline="central" font-family="system-ui, sans-serif" font-size="12" font-weight="500" fill="${escapeXml(colors.text)}">${escapeXml(titleOf(node))}</text>`;

    return `${frame}${title}`;
}

/* The whole scene as one SVG, its `viewBox` in world coordinates, so a node left or above the origin stays where it is. */
async function sceneSvg(request: KindExportRequest, scene: Scene): Promise<string> {
    const colors = inTheme(request.theme, (scope) => readCanvasColors(scope));
    const pictures: string[] = [];

    for (const [index, node] of scene.nodes.entries()) {
        const vector = isVector(node) ? await vectorOf(request, node) : null;

        request.between();

        const nested = vector === null ? '' : nestedSvg(prefixSvgIds(vector, `n${index}-`), contentBox(node));

        pictures.push(`<g data-node="${escapeXml(node.id)}">${frameSvg(node, colors)}${nested}</g>`);
    }

    const lines = scene.lines.map((line) => `<path d="${line.d}"/>`).join('');

    return [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${scene.width}" height="${scene.height}" viewBox="${scene.x} ${scene.y} ${scene.width} ${scene.height}">`,
        `<rect x="${scene.x}" y="${scene.y}" width="${scene.width}" height="${scene.height}" fill="${escapeXml(colors.ground)}"/>`,
        `<g fill="none" stroke="${escapeXml(colors.line)}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${lines}</g>`,
        ...pictures,
        '</svg>'
    ].join('');
}

/* What a node holds on the stage below its title; every read happens here, before anything is drawn. */
async function bodyOf(request: KindExportRequest, node: ProjectNode): Promise<SceneBody> {
    if (isVector(node)) {
        const vector = await vectorOf(request, node);

        return vector === null ? { kind: 'frame' } : { kind: 'picture', url: `data:image/svg+xml;base64,${base64Of(new TextEncoder().encode(vector))}` };
    }

    if (node.kind === 'file') {
        const path = node.path === undefined ? null : resolveStoredPath(request.within, node.path);

        return path === null ? { kind: 'frame' } : { kind: 'document', target: { kind: 'file', path } };
    }

    if (node.kind === 'note') {
        return { kind: 'document', target: { kind: 'markdown', text: node.body ?? '', path: absoluteOf(request.within, 'note.md') } };
    }

    if (node.kind === 'chat') {
        const text = await readChatTranscript(request.link, request.projectId, node.id);

        return { kind: 'document', target: { kind: 'markdown', text, path: absoluteOf(request.within, 'chat.md') } };
    }

    return { kind: 'frame' };
}

async function scenePng(request: KindExportRequest, scene: Scene): Promise<Uint8Array> {
    const print = request.print;

    if (print === null) {
        throw new RenderError('unavailable', 'Rendering to PNG needs the desktop app');
    }

    if (scene.width > RENDER_PNG_MAX_WIDTH) {
        throw new RenderError('limit', `The canvas is ${scene.width} wide, more than ${RENDER_PNG_MAX_WIDTH}`);
    }

    assertImageFits(Math.ceil(scene.width * request.scale), Math.ceil(scene.height * request.scale));

    const nodes: SceneNodePart[] = [];

    for (const node of scene.nodes) {
        const body = await bodyOf(request, node);

        request.between();
        nodes.push({ id: node.id, kind: node.kind, title: titleOf(node), x: node.x, y: node.y, w: node.w, h: node.h, body });
    }

    return renderExport({
        target: { kind: 'scene', x: scene.x, y: scene.y, width: scene.width, height: scene.height, nodes, lines: scene.lines },
        within: request.within,
        link: request.link,
        theme: request.theme,
        page: request.page,
        privatePaths: request.privatePaths,
        print,
        between: request.between,
        image: { width: scene.width, scale: request.scale },
        ...(request.css === undefined ? {} : { css: request.css }),
        ...(request.title === undefined ? {} : { title: request.title })
    });
}

export const canvasExportKind: ExportKindDefinition = {
    id: 'canvas',
    async export(request) {
        const { subject } = request;
        const nodes = canvasMembers(subject);

        if (subject.from === 'node') {
            throw new RenderError('unavailable', 'A node renders as its own kind, never as a canvas');
        }

        if (nodes.length === 0) {
            throw new RenderError('failed', 'The canvas is empty');
        }

        const scene = sceneOf(nodes, canvasEdges(subject.view));

        if (request.format === 'svg') {
            const problem = renderVectorProblem(nodes.map((node) => node.kind));

            if (problem !== null) {
                throw new RenderError('unavailable', problem);
            }

            return new TextEncoder().encode(await sceneSvg(request, scene));
        }

        if (request.format !== 'png') {
            throw new RenderError('unavailable', `A canvas cannot be rendered to ${request.format}`);
        }

        return scenePng(request, scene);
    }
};
