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
 * A whole export: the target drawn on the stage at the width of a page's content, or at `image`'s width for a PNG, in the
 * theme asked for, taken as one self-contained document once it settled, and delivered: printed or captured by the shell
 * in a hidden window of its own, or handed back as the document. Each step throws a `RenderError` under the code an
 * extension reads, and the stage comes down whatever happens.
 */
export async function exportDocument<Result>(request: ExportRequest<Result>): Promise<Result> {
    const layout = pageLayout(request.page);
    const { image, format } = request;
    // A PNG is laid out by its image alone, and every other document by its page.
    if ((format === 'png') !== (image !== undefined)) {
        throw new RenderError('failed', 'A PNG comes with its image size, and only a PNG does');
    }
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
                    format,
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

    const page = { size: layout.size, landscape: layout.orientation === 'landscape', margins: layout.margins };
    // What comes after is `deliver`'s to check: bytes a moved window must not get, but a print that went is a print.
    if (image !== undefined) {
        return await request.deliver({ format: 'png', html, width: image.width, scale: image.scale });
    }
    return await request.deliver({ format: format === 'html' ? 'html' : 'pdf', html, page });
}
