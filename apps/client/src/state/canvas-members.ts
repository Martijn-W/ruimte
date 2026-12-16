import { isCanvasView, type ProjectCanvasLine, type ProjectEdge, type ProjectNode, type ProjectText, type ProjectView } from '@ruimte/contracts';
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

/*
 * The free texts and drawn lines of a canvas view, as its editor holds them while it is on screen, else as the document
 * has them, without what a collapsed group hides. Some nodes of a canvas name nodes alone, so they draw none.
 */
export function canvasMarks(subject: ExportSubject): { texts: readonly ProjectText[]; lines: readonly ProjectCanvasLine[] } {
    if (subject.from !== 'view' || !isCanvasView(subject.view)) {
        return { texts: [], lines: [] };
    }

    const live = liveCanvas(subject.view.id);
    const onScreen = live !== null && live.viewId === subject.view.id;
    const texts = onScreen ? Object.values(live.texts) : subject.view.texts;
    const lines = onScreen ? Object.values(live.lines) : (subject.view.lines ?? []);
    const hidden = onScreen
        ? live.hidden
        : hiddenIn(
              Object.fromEntries(nodesOfView(subject.view).map((node) => [node.id, node])),
              Object.fromEntries(texts.map((text) => [text.id, text])),
              Object.fromEntries(lines.map((line) => [line.id, line]))
          );

    return { texts: texts.filter((text) => !hidden.has(text.id)), lines: lines.filter((line) => !hidden.has(line.id)) };
}
