import {
    absoluteOf,
    EXTENSION_CHAT_DOCUMENT_MAX_TAIL,
    notePaperOf,
    RENDER_PNG_MAX_WIDTH,
    renderVectorProblem,
    resolveStoredPath,
    type DrawingFont,
    type ProjectNode,
    type ProjectText
} from '@ruimte/contracts';
import { base64Of } from '@/base64';
import { accentColor, notePaperFill } from '@/canvas-model/accents';
import { inTheme, readCanvasColors, readFontStacks, type CanvasColors } from '@/canvas-model/drawing-palette';
import { basenameOf } from '@/paths/file-path';
import { assertImageFits, exportKindRegistry, type ExportKindDefinition, type KindExportRequest } from '@/registry/export-kinds';
import { RenderError, renderExport, type SceneBody, type SceneMark, type SceneNodePart } from '@/render-port/render-port';
import { canvasEdges, canvasMarks, canvasMembers } from '@/state/canvas-members';
import { textRect } from '@/state/edge-lines';
import { extensionOf, isHtmlName } from '@/surface/panels/file-kind';
import { readChatTranscript } from './export-kinds';
import { omitsMember } from './member-failure';
import { escapeXml, nestedSvg, prefixSvgIds, SCENE_TITLE_HEIGHT, sceneOf, textLines, type Scene } from './scene';
import { failureOf } from './sources';

/*
 * A canvas view, or some nodes of one, drawn whole in world units: every node where it stands, back to front, with the
 * lines between them, and for a view the texts and lines drawn on it, whatever the camera shows or the person selected. As an SVG it holds only vectors, each drawing
 * or diagram in an `<svg>` of its own; as a PNG each node is drawn on the stage as Ruimte shows its kind, and a kind that
 * does not render is its frame and title alone.
 */

/* What stands between a node's frame and a picture inside it, in world units. */
const INSET = 8;

/*
 * Files the stage never draws, known by their name: a page, a PDF, an archive, sound, video or a model. Their bytes are
 * not read for a frame, which could also run a large one into the read limit and fail the canvas around it.
 */
const UNDRAWN_EXTENSIONS = new Set(['pdf', 'zip', 'tar', 'gz', 'tgz', 'jar', 'mp3', 'wav', 'm4a', 'mp4', 'mov', 'webm', 'stl', 'usdz', 'glb']);

function drawsFile(path: string): boolean {
    const name = basenameOf(path);

    return !isHtmlName(name) && !UNDRAWN_EXTENSIONS.has(extensionOf(name));
}

/*
 * How many lines of its thread a chat node shows at most: a line of markdown, a blank one between blocks too, never
 * draws lower than this, so the tail holds what fits and the stage cuts the rest off above the last turn.
 */
const CHAT_LINE_HEIGHT = 12;

function chatTail(node: ProjectNode): number {
    return Math.min(EXTENSION_CHAT_DOCUMENT_MAX_TAIL, Math.max(1, Math.ceil(contentBox(node).height / CHAT_LINE_HEIGHT)));
}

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

function markColor(stroke: string, colors: CanvasColors): string {
    return accentColor(stroke) ?? (stroke === 'accent' ? colors.accent : stroke === 'muted' ? colors.muted : colors.text);
}

/* A drawn line as `LinePaint` strokes it, in the colors of the theme asked. */
function markSvg(mark: SceneMark, colors: CanvasColors): string {
    const stroke = escapeXml(markColor(mark.stroke, colors));
    const line = `<path d="${mark.d}" fill="none" stroke="${stroke}" stroke-width="${mark.width}"${mark.dash === undefined ? '' : ` stroke-dasharray="${mark.dash}"`} stroke-linecap="round"/>`;
    const arrows = mark.arrows.map(
        (d) => `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${mark.width}" stroke-linecap="round" stroke-linejoin="round"/>`
    );

    return `<g data-mark="${escapeXml(mark.id)}">${line}${arrows.join('')}</g>`;
}

/*
 * A free text as the canvas sets it: in its box (`textRect`), with its padding, line height and alignment, one `<tspan>`
 * per line, since an SVG wraps nothing of itself.
 */
function textSvg(text: ProjectText, colors: CanvasColors, fonts: Record<DrawingFont, string>): string {
    const box = textRect(text);
    const align = text.align ?? 'left';
    const x = align === 'center' ? box.x + box.w / 2 : align === 'right' ? box.x + box.w - 4 : box.x + 4;
    const decoration = [text.underline === true ? 'underline' : null, text.strikethrough === true ? 'line-through' : null]
        .filter((part) => part !== null)
        .join(' ');
    const spans = textLines(text).map((line, i) => `<tspan x="${x}" y="${text.y + 2 + text.size * (1.25 * i + 0.95)}">${escapeXml(line)}</tspan>`);
    const attributes = [
        `font-family="${escapeXml(fonts[text.font ?? 'sans'])}"`,
        `font-size="${text.size}"`,
        `font-weight="${text.bold === true ? 700 : 500}"`,
        ...(text.italic === true ? ['font-style="italic"'] : []),
        ...(decoration === '' ? [] : [`text-decoration="${decoration}"`]),
        `text-anchor="${align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start'}"`,
        `fill="${escapeXml(accentColor(text.color) ?? colors.text)}"`
    ];

    return `<text data-text="${escapeXml(text.id)}" ${attributes.join(' ')} xml:space="preserve">${spans.join('')}</text>`;
}

/*
 * The whole scene as one SVG, its `viewBox` in world coordinates, so a node left or above the origin stays where it is.
 * Groups lie under the lines and texts and every other node over them, as on the canvas.
 */
async function sceneSvg(request: KindExportRequest, scene: Scene): Promise<string> {
    const { colors, fonts } = inTheme(request.theme, (scope) => ({ colors: readCanvasColors(scope), fonts: readFontStacks(scope) }));
    const groups: string[] = [];
    const others: string[] = [];

    for (const [index, node] of scene.nodes.entries()) {
        const vector = isVector(node) ? await vectorOf(request, node) : null;

        request.between();

        const nested = vector === null ? '' : nestedSvg(prefixSvgIds(vector, `n${index}-`), contentBox(node));

        (node.kind === 'group' ? groups : others).push(`<g data-node="${escapeXml(node.id)}">${frameSvg(node, colors)}${nested}</g>`);
    }

    const edges = scene.edges.map((edge) => `<path d="${edge.d}"/>`).join('');

    return [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${scene.width}" height="${scene.height}" viewBox="${scene.x} ${scene.y} ${scene.width} ${scene.height}">`,
        `<rect x="${scene.x}" y="${scene.y}" width="${scene.width}" height="${scene.height}" fill="${escapeXml(colors.ground)}"/>`,
        ...groups,
        `<g fill="none" stroke="${escapeXml(colors.line)}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${edges}</g>`,
        ...scene.marks.map((mark) => markSvg(mark, colors)),
        ...scene.texts.map((text) => textSvg(text, colors, fonts)),
        ...others,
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

        if (path === null) {
            return { kind: 'frame' };
        }

        return drawsFile(path) ? { kind: 'document', target: { kind: 'file', path } } : { kind: 'frame', omitted: 'unavailable' };
    }

    if (node.kind === 'note') {
        return { kind: 'document', target: { kind: 'markdown', text: node.body ?? '', path: absoluteOf(request.within, 'note.md') } };
    }

    if (node.kind === 'chat') {
        try {
            // The end of the thread, as the chat node shows it on the canvas, never the whole of it for one frame.
            const text = await readChatTranscript(request.link, request.projectId, node.id, chatTail(node));

            return { kind: 'document', target: { kind: 'markdown', text, path: absoluteOf(request.within, 'chat.md'), foreign: 'placeholder' }, end: true };
        } catch (e) {
            // A chat this machine keeps no thread of, such as one that ran on another machine, is its frame like any node it cannot draw.
            const { code } = failureOf(e);

            if (omitsMember(code)) {
                return { kind: 'frame', omitted: code };
            }

            throw e;
        }
    }

    return { kind: 'frame' };
}

async function scenePng(request: KindExportRequest, scene: Scene): Promise<Uint8Array> {
    const print = request.print;

    if (print === null) {
        throw new RenderError('unavailable', 'Rendering to PNG needs the desktop app');
    }

    assertImageFits(Math.ceil(scene.width * request.scale), Math.ceil(scene.height * request.scale));

    // A canvas wider than the widest page the shell lays out is laid out smaller by `fit` and captured at a scale that
    // makes up for it, so only the bounds of the picture hold; within them the shell's scale stays below 2.
    const fit = Math.min(1, RENDER_PNG_MAX_WIDTH / scene.width);

    const nodes: SceneNodePart[] = [];

    for (const node of scene.nodes) {
        const body = await bodyOf(request, node);

        request.between();
        nodes.push({
            id: node.id,
            kind: node.kind,
            title: titleOf(node),
            x: node.x,
            y: node.y,
            w: node.w,
            h: node.h,
            body,
            // A note lies on its paper, as on the canvas and in an export of its own.
            ...(node.kind === 'note' ? { ground: notePaperFill(notePaperOf(node)) } : {})
        });
    }

    return renderExport({
        target: {
            kind: 'scene',
            x: scene.x,
            y: scene.y,
            width: scene.width,
            height: scene.height,
            nodes,
            edges: scene.edges,
            marks: scene.marks,
            texts: scene.texts,
            fit
        },
        within: request.within,
        link: request.link,
        theme: request.theme,
        page: request.page,
        privatePaths: request.privatePaths,
        print,
        between: request.between,
        image: fit < 1 ? { width: RENDER_PNG_MAX_WIDTH, scale: request.scale / fit } : { width: scene.width, scale: request.scale },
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

        const marks = canvasMarks(subject);

        if (nodes.length === 0 && marks.texts.length === 0 && marks.lines.length === 0) {
            throw new RenderError('failed', 'The canvas is empty');
        }

        const scene = sceneOf(nodes, canvasEdges(subject.view), marks);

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
