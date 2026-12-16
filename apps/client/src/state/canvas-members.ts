import { isCanvasView, type ProjectEdge, type ProjectNode, type ProjectView } from '@ruimte/contracts';
import type { ExportSubject } from '@/registry/export-kinds';
import { liveCanvas } from '@/state/canvas';
import { hiddenIn } from '@/state/canvas-model';
import { nodesOfView } from '@/state/view-nodes';

/*
 * The nodes a canvas or a selection draws, back to front: every node of a canvas view as its editor holds it while it
 * is on screen, else as the document has it, whatever is in sight; the members of a collapsed group stay out, as on the
 * canvas. Empty for any other subject.
 */
export function canvasMembers(subject: ExportSubject): readonly ProjectNode[] {
    if (subject.from === 'nodes') {
        return subject.nodes;
    }

    if (subject.from === 'node' || !isCanvasView(subject.view)) {
        return [];
    }

    const nodes = nodesOfView(subject.view);
    const live = liveCanvas(subject.view.id);
    // An editor on screen keeps what its collapsed groups hide; the document is worked out the same way.
    const hidden = live !== null && live.viewId === subject.view.id ? live.hidden : hiddenIn(Object.fromEntries(nodes.map((node) => [node.id, node])));

    return hidden.size === 0 ? nodes : nodes.filter((node) => !hidden.has(node.id));
}

/* The lines of a canvas view, as its editor holds them while it is on screen, else as the document has them. */
export function canvasEdges(view: ProjectView): readonly ProjectEdge[] {
    if (!isCanvasView(view)) {
        return [];
    }

    const canvas = liveCanvas(view.id);

    return canvas === null || canvas.viewId !== view.id ? view.edges : canvas.edges;
}
