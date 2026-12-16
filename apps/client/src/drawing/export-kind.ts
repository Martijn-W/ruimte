import type { DrawingElement } from '@ruimte/contracts';
import { inTheme } from '@/canvas-model/drawing-palette';
import { assertImageFits, mirroredViewId, pictureBytes, type ExportKindDefinition, type KindExportRequest } from '@/registry/export-kinds';
import { RenderError } from '@/render-port/render-port';
import { liveDrawing } from '@/state/drawing';

/*
 * Every element of the drawing, never the selection: an editor on screen gives what the person sees, else the machine
 * gives the drawing as it is saved.
 */
async function elementsOf(request: KindExportRequest): Promise<readonly DrawingElement[]> {
    const viewId = mirroredViewId(request.subject);

    if (viewId === null) {
        throw new RenderError('not-found', 'This drawing node shows no drawing');
    }

    const editor = liveDrawing(viewId);

    if (editor !== null && editor.viewId === viewId && !editor.loading) {
        return editor.elements;
    }

    const { document } = await request.link.request('drawing.open', { projectId: request.projectId, viewId });
    return document.elements;
}

/* A drawing as an SVG or a PNG, in the theme and at the scale asked, through the painter its own export uses. */
export const drawingExportKind: ExportKindDefinition = {
    id: 'drawing',
    async export(request) {
        const elements = await elementsOf(request);
        const painters = await import('./export');

        request.between();

        if (elements.length === 0) {
            throw new RenderError('failed', 'The drawing is empty');
        }

        // Each painter reads its colors before its first await, so the scope may go as soon as it returned.
        const picture = inTheme(request.theme, (scope) =>
            request.format === 'svg'
                ? painters.paintDrawingSvg({ elements, background: true, scope })
                : painters.paintDrawingPng({ elements, background: true, scope, scale: request.scale, fits: assertImageFits })
        );

        return pictureBytes(await picture, 'The drawing');
    }
};
