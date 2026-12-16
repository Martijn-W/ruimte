import { RenderError, type ExportRequest } from '@/render-port/render-port';
import { renderOnStage } from './jobs';
import { pageLayout, rowsTallerThanPage } from './page';
import { snapshot, SnapshotError } from './snapshot';

/*
 * The ground as the theme of the render paints it, which the page box needs as a plain color: a custom property does not
 * reach it. Empty where the page cannot work one out, and then the pages keep the theme's surface.
 */
function resolvedGround(container: HTMLElement): string {
    return container.ownerDocument.defaultView?.getComputedStyle(container).backgroundColor ?? '';
}

/*
 * A whole export to PDF: the target drawn on the stage at the width of a page's content, in the theme asked for, taken as
 * one self-contained document once it settled, and printed by the shell in a hidden window of its own. With `image` it is
 * a PNG instead, drawn at that width and captured whole. Each step throws a `RenderError` under the code an extension
 * reads, and the stage comes down whatever happens.
 */
export async function exportDocument(request: ExportRequest): Promise<Uint8Array> {
    const layout = pageLayout(request.page);
    const { image } = request;
    const html = await renderOnStage(
        {
            target: request.target,
            within: request.within,
            link: request.link,
            theme: request.theme,
            width: image?.width ?? layout.contentWidthPx,
            ...(image?.frame === undefined ? {} : { frame: image.frame }),
            ...(image === undefined && request.ground !== undefined ? { ground: request.ground } : {}),
            ...(request.deadlineMs === undefined ? {} : { deadlineMs: request.deadlineMs }),
            ...(request.clock === undefined ? {} : { clock: request.clock })
        },
        async (container) => {
            request.between();

            // A row never breaks across pages and does not shrink, so one taller than a page would lose its end.
            if (image === undefined && rowsTallerThanPage(container, layout).length > 0) {
                throw new RenderError('failed', `A table row is taller than a ${layout.size} page and would be cut off`);
            }

            try {
                return await snapshot(container, {
                    format: image === undefined ? 'pdf' : 'png',
                    theme: request.theme,
                    ...(image === undefined ? { page: request.page } : {}),
                    ...(image === undefined && request.ground !== undefined ? { ground: resolvedGround(container) } : {}),
                    privatePaths: request.privatePaths,
                    ...(request.css === undefined ? {} : { css: request.css }),
                    ...(request.title === undefined ? {} : { title: request.title })
                });
            } catch (e) {
                throw e instanceof SnapshotError ? new RenderError(e.code, e.message) : e;
            }
        }
    );

    request.between();

    const printed = await request.print(
        image === undefined
            ? { format: 'pdf', html, page: { size: layout.size, landscape: layout.orientation === 'landscape', margins: layout.margins } }
            : { format: 'png', html, width: image.width, scale: image.scale }
    );

    request.between();

    if (!printed.ok) {
        throw new RenderError(printed.code, printed.message);
    }

    return printed.bytes;
}
