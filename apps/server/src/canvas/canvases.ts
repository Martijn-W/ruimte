import { ToolRefusal } from '@adecore/agents/context';
import { isCanvasView, isHiddenCanvasView, type ProjectCanvasView, type ProjectContent } from '@ruimte/contracts';
import { field, orNote } from '../agent-calls/host.ts';
import type { IndexedPlace } from '../projects/project-index.ts';

export function canvasLines(content: ProjectContent): string[] {
    return orNote(
        content.views
            .filter((view): view is ProjectCanvasView => isCanvasView(view) && !isHiddenCanvasView(view))
            .map((view) => `canvas\t${view.id}\t${field(view.name)}`),
        'This project has no canvas; a node only ever lands on one'
    );
}

export const OFF_CANVAS = 'This session is not on a canvas; name one with view';

/* What `node_new`, `agent_start` and `agent_team` say when the caller is on no canvas: where the node goes is not all that changes. */
export const OPENING_OFF_CANVAS =
    'A node opens on a canvas; name which one with view (view_list lists them). A line only joins two nodes of one canvas, so the edge column shows -';

export function canvasNamed(content: ProjectContent, viewId: string): ProjectCanvasView {
    const named = content.views.find((candidate) => candidate.id === viewId);
    // The canvas of another machine's nodes is that machine's to draw, so it answers as one that does not exist.
    if (!named || !isCanvasView(named) || isHiddenCanvasView(named)) {
        throw new ToolRefusal('not-a-canvas', `${viewId} is not a canvas of this project`, canvasLines(content));
    }
    return named;
}

/*
 * The canvas a tool works on: the one `view` names, else the one the caller is a node on. Ids
 * only, never names, so an agent cannot aim at a canvas by naming something else after it.
 */
export function canvasFor(content: ProjectContent, place: IndexedPlace, view: string | undefined, offCanvas = OFF_CANVAS): ProjectCanvasView {
    if (view !== undefined) {
        return canvasNamed(content, view);
    }
    const own = place.canvasId === null ? undefined : content.views.find((candidate) => candidate.id === place.canvasId);
    if (!own || !isCanvasView(own)) {
        throw new ToolRefusal('view-required', offCanvas, canvasLines(content));
    }
    return own;
}
