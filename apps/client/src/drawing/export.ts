import { DEFAULT_SVG_MARGIN, approximateMeasure, boundsOfElements, toSvg } from '@adecore/drawing';
import type { DrawingElement } from '@ruimte/contracts';
import type { StoreApi } from 'zustand';
import { measureLineIn } from '@/canvas-model/drawing-measure';
import { readCanvasBackground } from '@/canvas-model/drawing-palette';
import { saveBlob } from '@/download';
import { paintElements, paintOptions } from '@/drawing/paint';
import type { DrawingState } from '@/state/drawing';

/* A PNG is written at twice the size, so it still reads when it is dropped into a document. */
const PNG_SCALE = 2;

/* What the clipboard carries between two drawings of this app; anything else pastes as nothing. */
export const CLIPBOARD_TYPE = 'application/x-ruimte-drawing';

/* The cell's store rather than the focused one: in a split the dock's cell may not have the focus. */
type DrawingSource = StoreApi<DrawingState>;

/*
 * Everything a picture of a drawing depends on, named: which elements, whether the ground is filled, the element whose
 * theme the colors are read under (the window's by default) and the image pixels per drawing unit of a PNG.
 */
export interface DrawingPicture {
    elements: readonly DrawingElement[];
    background: boolean;
    scope?: Element;
    scale?: number;
    /* Hears the size of a PNG in pixels before a canvas of it is made, and throws for one that is too large. */
    fits?: (width: number, height: number) => void;
}

/* The selection if there is one, else the whole drawing: what every export acts on. */
export function exportTargets(store: DrawingSource): DrawingElement[] {
    const { elements, selection } = store.getState();
    const selected = elements.filter((element) => selection.includes(element.id));
    return selected.length > 0 ? selected : elements;
}

/* The theme as the painter reads it, so the file and a PNG of the same drawing wear the same colors. */
export function drawingSvg(store: DrawingSource, elements: readonly DrawingElement[] = exportTargets(store)): string {
    return paintDrawingSvg({ elements, background: store.getState().exportBackground });
}

export function paintDrawingSvg(picture: DrawingPicture): string {
    const { palette, paper, edge, fonts } = paintOptions(picture.scope);
    return toSvg(picture.elements, {
        palette,
        paper,
        edge,
        background: picture.background ? readCanvasBackground(picture.scope) : null,
        // Wrapped where the screen wraps, so the file shows the lines the person saw.
        measure: (element) => measureLineIn(element, fonts) ?? approximateMeasure(element.size, element.font)
    });
}

/* The same painter the screen uses, on a canvas of its own, at the size the file is written in. */
export function drawingPng(store: DrawingSource, elements: readonly DrawingElement[] = exportTargets(store)): Promise<Blob | null> {
    return paintDrawingPng({ elements, background: store.getState().exportBackground });
}

/* Null for a drawing with nothing in it, or a canvas the page would not give. */
export async function paintDrawingPng(picture: DrawingPicture): Promise<Blob | null> {
    const { elements } = picture;
    const scale = picture.scale ?? PNG_SCALE;
    const bounds = boundsOfElements(elements);
    if (!bounds) {
        return null;
    }
    const width = Math.ceil((bounds.w + DEFAULT_SVG_MARGIN * 2) * scale);
    const height = Math.ceil((bounds.h + DEFAULT_SVG_MARGIN * 2) * scale);
    picture.fits?.(width, height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        return null;
    }
    if (picture.background) {
        ctx.fillStyle = readCanvasBackground(picture.scope);
        ctx.fillRect(0, 0, width, height);
    }
    ctx.setTransform(scale, 0, 0, scale, (DEFAULT_SVG_MARGIN - bounds.x) * scale, (DEFAULT_SVG_MARGIN - bounds.y) * scale);
    paintElements(ctx, elements, paintOptions(picture.scope));
    return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/png'));
}

export function download(blob: Blob, name: string, mime: string): Promise<void> {
    return saveBlob(blob, name, mime);
}

/* Where an export lands unless the person names it otherwise: what it is and the day it was made. */
export function exportFileName(prefix: string, extension: string): string {
    return `${prefix}-${new Date().toISOString().slice(0, 10)}.${extension}`;
}

/* Elements as the clipboard carries them, so a paste in another drawing brings the shapes, not a picture. */
export function drawingClipboardText(elements: readonly DrawingElement[]): string {
    return JSON.stringify({ type: CLIPBOARD_TYPE, elements });
}

/* What a paste finds on the clipboard, or null when it is not a drawing of ours. */
export function readDrawingElements(text: string): DrawingElement[] | null {
    try {
        const value = JSON.parse(text) as { type?: string; elements?: DrawingElement[] };
        return value.type === CLIPBOARD_TYPE && Array.isArray(value.elements) ? value.elements : null;
    } catch {
        return null;
    }
}
