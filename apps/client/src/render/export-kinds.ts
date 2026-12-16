import { absoluteOf, notePaperOf, resolveStoredPath } from '@ruimte/contracts';
import { notePaperFill } from '@/canvas-model/accents';
import { basenameOf } from '@/paths/file-path';
import { filePathOf, type ExportKindDefinition, type KindExportRequest } from '@/registry/export-kinds';
import { RENDER_IMAGE_WIDTH, RenderError, renderExport, type ImageFrame, type RenderTarget } from '@/render-port/render-port';

/*
 * The kinds drawn on the stage as a document: a file as it is saved and a note's markdown. Both go the way of a file an
 * extension renders, so a PDF or a PNG of a node is the same as one of its file, and both need the shell.
 */

// A PNG keeps the padding the node draws its text in: a file's markdown (`px-4 py-3`, `MarkdownFile`), a note's (`px-3 py-2.5`, `NoteNode`).
const FILE_PADDING = { x: 16, y: 12 };
const NOTE_PADDING = { x: 12, y: 10 };

async function staged(request: KindExportRequest, target: RenderTarget, title: string | undefined, frame: ImageFrame): Promise<Uint8Array> {
    const print = request.print;

    if (print === null) {
        throw new RenderError('unavailable', `Rendering to ${request.format.toUpperCase()} needs the desktop app`);
    }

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
        print,
        between: request.between,
        ...(request.format === 'png' ? { image: { width, scale: request.scale, frame } } : {}),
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
