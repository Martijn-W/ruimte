import { layoutOf, type DiagramLayout } from '@adecore/diagram';
import type { DiagramContent } from '@ruimte/contracts';
import { inTheme } from '@/canvas-model/drawing-palette';
import { assertImageFits, mirroredViewId, pictureBytes, type ExportKindDefinition, type KindExportRequest } from '@/registry/export-kinds';
import { RenderError } from '@/render-port/render-port';
import { contentOf, liveDiagram } from '@/state/diagram';

/* The graph and its layout: an editor on screen gives what the person sees, else the machine gives it as it is saved. */
async function diagramOf(request: KindExportRequest): Promise<{ content: DiagramContent; layout: DiagramLayout }> {
    const viewId = mirroredViewId(request.subject);

    if (viewId === null) {
        throw new RenderError('not-found', 'This diagram node shows no diagram');
    }

    const editor = liveDiagram(viewId);

    if (editor !== null && editor.viewId === viewId && !editor.loading) {
        return { content: editor.content, layout: editor.layout };
    }

    const { document } = await request.link.request('diagram.open', { projectId: request.projectId, viewId });
    const content = contentOf(document);

    return { content, layout: layoutOf(content) };
}

/* A diagram as an SVG or a PNG, in the theme and at the scale asked, through the painter the daemon uses too. */
export const diagramExportKind: ExportKindDefinition = {
    id: 'diagram',
    async export(request) {
        const diagram = await diagramOf(request);
        const painters = await import('./export');

        request.between();

        // Each painter reads its colors before its first await, so the scope may go as soon as it returned.
        const picture = inTheme(request.theme, (scope) =>
            request.format === 'svg'
                ? painters.paintDiagramSvg({ ...diagram, scope })
                : painters.paintDiagramPng({ ...diagram, scope, scale: request.scale, fits: assertImageFits })
        );

        return pictureBytes(await picture, 'The diagram');
    }
};
