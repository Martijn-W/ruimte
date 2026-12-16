import {
    EXTENSION_IMAGE_MAX_PIXELS,
    RENDER_PNG_MAX_EDGE,
    type ExtensionRenderFormat,
    type ExtensionRenderPage,
    type ProjectNode,
    type ProjectView
} from '@ruimte/contracts';
import { RenderError, type RenderTheme, type TakenDocument } from '@/render-port/render-port';
import type { Transport } from '@/transport-api/transport';
import { createRegistry } from './create-registry';

/*
 * How a node or a view of one kind becomes the bytes of a PDF, a PNG, an SVG or an HTML document, registered by the feature that owns the
 * kind and named once in `wiring/`. Which kinds and formats an extension may ask, and what each asks permission for,
 * is the contract's (`RENDER_KINDS`); this list holds only how each is drawn.
 */

/* `nodes` is some nodes of one canvas `view`, such as a selection, in the order the canvas stacks them. */
export type ExportSubject =
    | { from: 'node'; node: ProjectNode }
    | { from: 'view'; view: ProjectView }
    | { from: 'nodes'; view: ProjectView; nodes: readonly ProjectNode[] };

export interface KindExportRequest {
    subject: ExportSubject;
    format: ExtensionRenderFormat;
    /* The theme it is drawn in, whatever the window's. */
    theme: RenderTheme;
    /* Image pixels per CSS pixel or drawing unit of a PNG, whatever the screen's density. */
    scale: number;
    /* The width a PNG of a document lays out at, in CSS pixels; a node's own width or a default without it. */
    width?: number;
    page: ExtensionRenderPage;
    css?: string;
    title?: string;
    projectId: string;
    /* The project folder, which every read stays inside. */
    within: string;
    link: Transport;
    privatePaths: readonly string[];
    /*
     * What becomes of a document drawn on the stage: printed or captured by the shell, opened in its print dialog, or
     * handed back as it is. Only what is drawn on the stage needs it. Throws a `RenderError`.
     */
    deliver: (document: TakenDocument) => Promise<Uint8Array>;
    /* Throws `unavailable` when `deliver` could not take a document of this format here, so nothing is drawn for it first. */
    assertDelivers: (format: TakenDocument['format']) => void;
    /* Throws once the call should go no further: the window moved, or the extension went. */
    between: () => void;
}

/* Throws a `RenderError` (`render-port`) under the code an extension reads. */
export interface ExportKindDefinition {
    readonly id: string;
    export(request: KindExportRequest): Promise<Uint8Array>;
}

export const exportKindRegistry = createRegistry<ExportKindDefinition>('export kind');

/* The view a drawing or diagram node mirrors, or the view itself, by the id its content is read under. */
export function mirroredViewId(subject: ExportSubject): string | null {
    if (subject.from === 'nodes') {
        return null;
    }

    return subject.from === 'view' ? subject.view.id : (subject.node.viewId ?? null);
}

/* The kind a subject renders as: a selection of nodes is drawn as the canvas it stands on. */
export function subjectKind(subject: ExportSubject): string {
    if (subject.from === 'nodes') {
        return 'canvas';
    }

    return subject.from === 'node' ? subject.node.kind : subject.view.kind;
}

/* Throws `limit` for a PNG past the bounds of a picture Ruimte renders, a side or its area, before a canvas of it is made. */
export function assertImageFits(width: number, height: number): void {
    if (Math.max(width, height) > RENDER_PNG_MAX_EDGE) {
        throw new RenderError('limit', `The png would be ${width} by ${height}, longer than ${RENDER_PNG_MAX_EDGE} pixels on a side`);
    }

    if (width * height > EXTENSION_IMAGE_MAX_PIXELS) {
        throw new RenderError('limit', `The png would be ${width} by ${height}, more than ${EXTENSION_IMAGE_MAX_PIXELS} pixels`);
    }
}

/* The bytes of what a painter made: an SVG as UTF-8, or a PNG; a painter that gave nothing failed. */
export async function pictureBytes(picture: string | Blob | null, what: string): Promise<Uint8Array> {
    if (picture === null) {
        throw new RenderError('failed', `${what} could not be painted`);
    }

    return typeof picture === 'string' ? new TextEncoder().encode(picture) : new Uint8Array(await picture.arrayBuffer());
}

/* The stored path a file node or a file view shows, or null for a subject without one. */
export function filePathOf(subject: ExportSubject): string | null {
    if (subject.from === 'nodes') {
        return null;
    }

    if (subject.from === 'node') {
        return subject.node.path ?? null;
    }

    return subject.view.kind === 'file' ? subject.view.path : null;
}
