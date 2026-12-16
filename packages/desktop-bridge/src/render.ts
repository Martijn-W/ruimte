/*
 * What a page hands the shell to print in the hidden render window, and what comes back. The page's
 * snapshot is the whole document: one static html string with every image and font inside it. For a
 * PDF it carries its own `@page` rules, and the page options are for a document without them, since
 * its rules win. A PNG is the whole document at a width the page chose, in pixels of that width times `scale`.
 */

export const RENDER_PAPER_SIZES = ['A4', 'A3', 'Letter', 'Legal'] as const;
export type RenderPaperSize = (typeof RENDER_PAPER_SIZES)[number];

export interface RenderPage {
    size: RenderPaperSize;
    landscape: boolean;
    /* `none` prints edge to edge; `default` leaves the margins to the document's `@page`. */
    margins: 'default' | 'none';
}

export interface RenderPdfRequest {
    format: 'pdf';
    html: string;
    page: RenderPage;
}

export interface RenderPngRequest {
    format: 'png';
    html: string;
    /* The width the document lays out at, in CSS pixels: a node's width, or one the extension gave. */
    width: number;
    /* Image pixels per CSS pixel, whatever the screen's density: 1 for the width as is, 2 for twice as sharp. */
    scale: number;
}

export type RenderDocumentRequest = RenderPdfRequest | RenderPngRequest;

/*
 * The bounds of a PNG's width, scale, longest side and area are `RENDER_PNG_*` and `EXTENSION_IMAGE_MAX_PIXELS` in
 * `@ruimte/contracts/extension-client`, one source for the client and the shell; past one the shell answers `limit`.
 */

/* `limit`: the document, the image or the queue is too large. `timeout`: not printed within the deadline. `failed`: anything else, with why. */
export type RenderErrorCode = 'limit' | 'timeout' | 'failed';

export type RenderDocumentResult = { ok: true; bytes: Uint8Array } | { ok: false; code: RenderErrorCode; message: string };

/*
 * The same document handed to the system's print dialog from the hidden render window, on the same queue and
 * under the same checks as a PDF. The person's choices in the dialog win over the page options.
 */
export interface PrintDocumentRequest {
    html: string;
    page: RenderPage;
}

/* `refused`: the person cancelled the dialog. The rest as for a PDF, except that the time the dialog is open never counts. */
export type PrintErrorCode = RenderErrorCode | 'refused';

export type PrintDocumentResult = { ok: true } | { ok: false; code: PrintErrorCode; message: string };

/* Measured in UTF-8 bytes of the html, as the snapshot measures it. */
export const RENDER_DOCUMENT_MAX_BYTES = 32 * 1024 * 1024;
