import { toSvg, type DiagramLayout } from '@adecore/diagram';
import { absoluteOf, type DiagramContent } from '@ruimte/contracts';
import type { StoreApi } from 'zustand';
import { readCanvasBackground, readFontStacks, readPalette, readPaper } from '@/canvas-model/drawing-palette';
import type { DiagramState } from '@/state/diagram';
import { useProject } from '@/state/project';

type DiagramSource = Pick<StoreApi<DiagramState>, 'getState'>;

const PNG_SCALE = 2;

/*
 * Everything a picture of a diagram depends on, named: the graph and its layout, the element whose theme the colors are
 * read under (the window's by default) and the image pixels per diagram unit of a PNG.
 */
export interface DiagramPicture {
    content: DiagramContent;
    layout: DiagramLayout;
    scope?: Element;
    scale?: number;
    /* Hears the size of a PNG in pixels before a canvas of it is made, and throws for one that is too large. */
    fits?: (width: number, height: number) => void;
}

/* The diagram in the colors of the theme it is exported from, through the painter the daemon uses too. */
export function diagramSvg(store: DiagramSource): string {
    const { content, layout } = store.getState();
    return paintDiagramSvg({ content, layout });
}

export function paintDiagramSvg({ content, layout, scope }: DiagramPicture): string {
    return toSvg(content, {
        layout,
        palette: readPalette(scope),
        paper: readPaper(scope),
        background: readCanvasBackground(scope),
        font: readFontStacks(scope).sans
    });
}

/* The SVG drawn onto a canvas: one painter for both formats, so a PNG never differs from the SVG. */
export function diagramPng(store: DiagramSource): Promise<Blob | null> {
    const { content, layout } = store.getState();
    return paintDiagramPng({ content, layout });
}

export async function paintDiagramPng(picture: DiagramPicture): Promise<Blob | null> {
    const scale = picture.scale ?? PNG_SCALE;
    const url = URL.createObjectURL(new Blob([paintDiagramSvg(picture)], { type: 'image/svg+xml' }));
    try {
        const image = new Image();
        image.src = url;
        await image.decode();
        const width = Math.ceil(image.naturalWidth * scale);
        const height = Math.ceil(image.naturalHeight * scale);
        picture.fits?.(width, height);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return null;
        }
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        return await new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), 'image/png'));
    } finally {
        URL.revokeObjectURL(url);
    }
}

export function diagramJsonPath(viewId: string): string | null {
    const folder = useProject.getState().current?.folder ?? null;
    return folder === null ? null : absoluteOf(folder, `.ruimte/diagrams/${encodeURIComponent(viewId)}.json`);
}
