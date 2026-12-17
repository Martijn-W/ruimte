import type { ExtensionErrorCode, ExtensionRenderPage, ProjectText } from '@ruimte/contracts';
import type { RenderDocumentRequest, RenderPage } from '@ruimte/desktop-bridge';
import type { ComponentType } from 'react';
import type { Transport } from '@/transport-api/transport';

/*
 * The door to rendering for a module below it, which `wiring` fills (`provideRender`): the stage draws with the files,
 * the chat host and the workspace above, which an extension's host may not import.
 */

export type RenderTheme = 'light' | 'dark';

/*
 * What is drawn. A file is read as the machine holds it, never from an open editor, and drawn as a document: markdown,
 * code or an image. Markdown is text such as a note's, drawn as a file at `path` would be, which its links and pictures
 * count from. A component is an extension's own, loaded lazily. HTML is foreign markup, cleaned before it is drawn. A
 * scene is nodes of a canvas where they stand in the world, with the lines between them and the texts and lines drawn on
 * it, in a box of its own.
 */
export type RenderTarget =
    | { kind: 'file'; path: string }
    // `foreign: 'placeholder'` draws a picture on the web or outside the project as a placeholder with its alt text, for a
    // chat whose text an agent wrote, where a file or a note fails on one.
    | { kind: 'markdown'; text: string; path: string; foreign?: 'placeholder' }
    | { kind: 'component'; load: () => Promise<{ default: ComponentType<object> }>; props?: object }
    | { kind: 'html'; html: string }
    | SceneTarget;

/*
 * What a node of a scene holds below its title: a picture as a data URL, such as a drawing's SVG, a document drawn as its
 * own target, held to the bottom of the node with `end` as a chat node holds its last turns, or nothing, for a kind that is drawn as its frame and title alone. `omitted` says why a node that has content
 * is drawn as its frame anyway, known before the stage was asked.
 */
export type SceneBody =
    | { kind: 'picture'; url: string }
    | { kind: 'document'; target: Exclude<RenderTarget, SceneTarget>; end?: true }
    | { kind: 'frame'; omitted?: ExtensionErrorCode };

export interface SceneNodePart {
    id: string;
    kind: string;
    title: string;
    /* Where it stands in the world, and its size, in world units. */
    x: number;
    y: number;
    w: number;
    h: number;
    body: SceneBody;
    /* What the node is painted with in place of the raised surface, such as a note's paper (`notePaperFill`). */
    ground?: string;
}

/* A line drawn on a canvas, in world coordinates: its stroke as the canvas names it (`lineStroke`), and its arrowheads. */
export interface SceneMark {
    id: string;
    d: string;
    arrows: readonly string[];
    stroke: string;
    width: number;
    dash?: string;
}

/*
 * The box is in world coordinates: its corner `x`, `y` may be negative, and one world unit is one CSS pixel. A group lies
 * under the lines, the drawn lines and the texts, and every other node over them, as on the canvas.
 */
export interface SceneTarget {
    kind: 'scene';
    x: number;
    y: number;
    width: number;
    height: number;
    /* Back to front. */
    nodes: readonly SceneNodePart[];
    edges: readonly { id: string; d: string }[];
    marks: readonly SceneMark[];
    texts: readonly ProjectText[];
    /* How much smaller than one CSS pixel per world unit the scene is laid out, below 1 for one wider than a page can be. */
    fit?: number;
}

/* Time as the stage reads it. A frame of the page is optional: a covered window gets none, and a timer stands in. */
export interface RenderClock {
    now(): number;
    setTimeout(run: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
    requestFrame?(run: () => void): unknown;
    cancelFrame?(handle: unknown): void;
}

export interface StageRequest {
    target: RenderTarget;
    /* The project folder. The file and every image it names stay inside it, past any symlink too. */
    within: string;
    /* The link of the machine the call began on, which every read goes over. */
    link: Transport;
    theme: RenderTheme;
    /* The width of what is drawn in CSS pixels, such as the width of a page's content. */
    width: number;
    /* The padding and ground of a PNG of a node, inside `width`. */
    frame?: ImageFrame;
    /* A CSS color, read in the theme of the render, that what is drawn lies on; a frame's ground wins. */
    ground?: string;
    /* How long the stage waits for what it draws to settle; 30 seconds by default. */
    deadlineMs?: number;
    /* The page's own by default. */
    clock?: RenderClock;
}

/* What a PNG lays out at without a width of its own, such as a file or a view, in CSS pixels. */
export const RENDER_IMAGE_WIDTH = 800;

/* A PNG of what is drawn: laid out at `width` CSS pixels and taken at `scale` image pixels for each. */
export interface ImageOutput {
    width: number;
    scale: number;
    frame?: ImageFrame;
}

/* What a PNG of a node wears around what it draws, so it looks like the node: its padding inside the width, and its ground. */
export interface ImageFrame {
    padding: { x: number; y: number };
    /* A CSS color, read in the theme of the render; the theme's surface without it. */
    ground?: string;
}

/*
 * The document a stage took: for the shell, a `pdf` on its page or a `png` at its width and scale, which its render
 * window loads with data URLs alone; or an `html` document a person keeps, which carries nothing it could not open
 * offline.
 */
export type TakenDocument = RenderDocumentRequest | { format: 'html'; html: string; page: RenderPage };

/*
 * A whole export: drawn on the stage, taken as one document and handed on by `deliver`, which the caller chose. A `png`
 * is laid out as its `image` says.
 */
export interface ExportRequest<Result> {
    format: 'pdf' | 'png' | 'html';
    target: RenderTarget;
    within: string;
    link: Transport;
    theme: RenderTheme;
    page: ExtensionRenderPage;
    image?: ImageOutput;
    /*
     * A CSS color, read in the theme of the render, that every page of a PDF lies on, its margins too, such as a note's
     * paper; the theme's surface without it. A PNG takes its ground from `image.frame`.
     */
    ground?: string;
    css?: string;
    title?: string;
    /* Paths no attribute of the document may keep, such as the project folder. */
    privatePaths: readonly string[];
    /* What becomes of the document: the shell prints it, or it is handed back as it is. Throws a `RenderError`. */
    deliver: (document: TakenDocument) => Promise<Result>;
    /* Throws once the call should go no further, between its steps up to `deliver`: the window moved, or the extension went. */
    between: () => void;
    deadlineMs?: number;
    clock?: RenderClock;
}

/* Why a render gave nothing, under the code an extension reads. */
export class RenderError extends Error {
    readonly code: ExtensionErrorCode;

    constructor(code: ExtensionErrorCode, message: string) {
        super(message);
        this.code = code;
    }
}

/* What `deliver` made of the document. It throws a `RenderError` for what went wrong, and takes the stage down either way. */
export type ExportRun = <Result>(request: ExportRequest<Result>) => Promise<Result>;

let run: ExportRun | null = null;

export function provideRender(exporter: ExportRun): void {
    run = exporter;
}

export function renderExport<Result>(request: ExportRequest<Result>): Promise<Result> {
    if (run === null) {
        return Promise.reject(new RenderError('unavailable', 'This window has no render stage'));
    }

    return run(request);
}

/* The bytes of a file of the project and their kind, read for one extension under its own `files.read`. */
export type DocumentFileReader = (path: string) => Promise<{ bytes: Uint8Array; mime: string }>;

/*
 * What an extension's `<FileDocument>` draws, bound to that extension: the file at `path`, read with `read` outside the
 * stage and within the render's own project on it. `denied` is why the extension may not read it, null when it may.
 */
export interface FileDocumentProps {
    path: string;
    read: DocumentFileReader;
    denied: string | null;
}

let fileDocument: ComponentType<FileDocumentProps> | null = null;

/* Handed over from `wiring`, since the document view draws with the files and the render stage above this folder. */
export function provideFileDocument(component: ComponentType<FileDocumentProps>): void {
    fileDocument = component;
}

export function fileDocumentView(): ComponentType<FileDocumentProps> | null {
    return fileDocument;
}
