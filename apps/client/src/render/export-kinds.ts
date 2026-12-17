import { absoluteOf, notePaperOf, resolveStoredPath } from '@ruimte/contracts';
import { notePaperFill } from '@/canvas-model/accents';
import { basenameOf } from '@/paths/file-path';
import { filePathOf, type ExportKindDefinition, type KindExportRequest } from '@/registry/export-kinds';
import { RENDER_IMAGE_WIDTH, RenderError, renderExport, type ImageFrame, type RenderTarget } from '@/render-port/render-port';
import type { Transport } from '@/transport-api/transport';
import { machineAnswers } from '@/transport/features';

/*
 * The kinds drawn on the stage as a document: a file as it is saved, a note's markdown and a chat's thread. Each goes the
 * way of a file an extension renders, so a PDF, a PNG or an HTML document of a node is the same as one of its file, and a
 * PDF or a PNG needs the shell.
 */

// A PNG keeps the padding the node draws its text in: a file's markdown (`px-4 py-3`, `MarkdownFile`), a note's (`px-3 py-2.5`, `NoteNode`).
const FILE_PADDING = { x: 16, y: 12 };
const NOTE_PADDING = { x: 12, y: 10 };

export async function staged(request: KindExportRequest, target: RenderTarget, title: string | undefined, frame: ImageFrame): Promise<Uint8Array> {
    const { format } = request;

    // A document on the stage is never a vector; `RENDER_KINDS` gives none of these kinds an SVG.
    if (format === 'svg') {
        throw new RenderError('unavailable', `A ${request.subject.from} of this kind cannot be rendered to svg`);
    }

    request.assertDelivers(format);

    const nodeWidth = request.subject.from === 'node' ? Math.round(request.subject.node.w) : null;
    const width = request.width ?? nodeWidth ?? RENDER_IMAGE_WIDTH;
    const named = request.title ?? title;

    return renderExport({
        target,
        within: request.within,
        link: request.link,
        theme: request.theme,
        page: request.page,
        privatePaths: request.privatePaths,
        format,
        deliver: request.deliver,
        between: request.between,
        ...(format === 'png' ? { image: { width, scale: request.scale, frame } } : {}),
        // A PDF or an HTML document keeps the page's margins in place of the padding, but lies on the same ground, a note on its paper.
        ...(format !== 'png' && frame.ground !== undefined ? { ground: frame.ground } : {}),
        ...(request.css === undefined ? {} : { css: request.css }),
        ...(named === undefined ? {} : { title: named })
    });
}

export const fileExportKind: ExportKindDefinition = {
    id: 'file',
    async export(request) {
        const stored = filePathOf(request.subject);
        const path = stored === null ? null : resolveStoredPath(request.within, stored);

        if (path === null) {
            throw new RenderError('not-found', 'This file node shows no file');
        }

        return staged(request, { kind: 'file', path }, basenameOf(path), { padding: FILE_PADDING });
    }
};

export const noteExportKind: ExportKindDefinition = {
    id: 'note',
    async export(request) {
        if (request.subject.from !== 'node') {
            throw new RenderError('unavailable', 'A note is a node, never a view');
        }

        const { node } = request.subject;
        // Its links and pictures count from the project folder, where a note's markdown is written for.
        const path = absoluteOf(request.within, 'note.md');

        return staged(request, { kind: 'markdown', text: node.body ?? '', path }, node.title || undefined, {
            padding: NOTE_PADDING,
            ground: notePaperFill(notePaperOf(node))
        });
    }
};

/*
 * A chat's whole thread as the machine keeps it, its plans first as task lists and without the usage line an agent reads
 * (`extension.chatDocument`), never what a view of it has drawn: a thread on screen holds only the turns in sight. With
 * `tail`, the last lines of the thread alone. A machine from before that request gives the text an agent reads, whole,
 * and one from before `extension.chatRead` reads only a chat on a canvas.
 */
export async function readChatTranscript(link: Pick<Transport, 'request' | 'connection'>, projectId: string, chatId: string, tail?: number): Promise<string> {
    if (machineAnswers(link.connection, 'extension.chatDocument')) {
        return (await link.request('extension.chatDocument', { chatId, ...(tail === undefined ? {} : { tail }) })).text;
    }

    if (machineAnswers(link.connection, 'extension.chatRead')) {
        return (await link.request('extension.chatRead', { chatId })).text;
    }

    if (!machineAnswers(link.connection, 'extension.contextRead')) {
        throw new RenderError('unavailable', 'This machine cannot read a chat for a render');
    }

    const { sources } = await link.request('extension.contextRead', { projectId, nodeIds: [chatId], kind: 'chat' });
    const source = sources[0];

    if (source?.kind !== 'chat') {
        throw new RenderError('not-found', `There is no chat ${chatId} in this project`);
    }

    return source.text;
}

/* A chat node or a chat view of its own, drawn as the markdown of its thread. */
export const chatExportKind: ExportKindDefinition = {
    id: 'chat',
    async export(request) {
        const { subject } = request;

        if (subject.from === 'nodes') {
            throw new RenderError('unavailable', 'Some nodes render as a canvas, never as a chat');
        }

        const chatId = subject.from === 'node' ? subject.node.id : subject.view.id;
        const title = subject.from === 'node' ? subject.node.title : subject.view.name;
        const text = await readChatTranscript(request.link, request.projectId, chatId);

        request.between();

        // Its links count from the project folder, where the chat works.
        return staged(request, { kind: 'markdown', text, path: absoluteOf(request.within, 'chat.md'), foreign: 'placeholder' }, title || undefined, {
            padding: FILE_PADDING
        });
    }
};

/*
 * A canvas view, or some nodes of one, drawn whole (`canvas-export.ts`). Only this stands in the start screen's chunks:
 * the scene, its lines and its reads come with the first canvas rendered, as the stage does.
 */
export const canvasExportKind: ExportKindDefinition = {
    id: 'canvas',
    async export(request) {
        return (await import('./canvas-export')).exportCanvas(request);
    }
};
