import { randomBytes } from 'node:crypto';
import { ToolRefusal } from '@adecore/agents/context';
import { idsInViews, isAgentKind, type ProjectCanvasView, type ProjectContent, type ProjectEdge, type ProjectNode } from '@ruimte/contracts';
import { field, orNote } from '../agent-calls/host.ts';
import { refuseMissingNodes } from './own-view.ts';

// A ceiling, not a budget: it is there to stop an agent in a loop long before a canvas stops drawing.
export const MAX_CANVAS_NODES = 500;

/* What a dry run calls the node it is not making, so the edge it names still has two ends; a team
   puts the role's title in it, since its rows are otherwise the same for two roles of one CLI. */
export function newNode(name = 'new node'): string {
    return `<${name}>`;
}

export const NEW_NODE = newNode();

/* The same sentence wherever a canvas is full: what is on it, what this call needs, and the cap. */
export function canvasFull(canvas: ProjectCanvasView, adding: number): ToolRefusal {
    return new ToolRefusal(
        'canvas-full',
        `${canvas.name} holds ${canvas.nodes.length} nodes and this would add ${adding} more; a canvas holds at most ${MAX_CANVAS_NODES}`
    );
}

// What a caller may pick instead of a beside that is nowhere; a full canvas would bury the refusal, so it says where to look.
const BESIDE_LINES_MAX = 20;

/*
 * What a refusal about a node id may offer instead. `takes` is what the tool that refused would
 * actually accept, since an alternative that is refused a line later is worse than no list at all,
 * and `empty` is what to say when that leaves nothing.
 */
export function nodeLines(canvas: ProjectCanvasView, options: { takes?: (node: ProjectNode) => boolean; empty?: string } = {}): string[] {
    const nodes = options.takes === undefined ? canvas.nodes : canvas.nodes.filter(options.takes);
    if (nodes.length > BESIDE_LINES_MAX) {
        return [`detail\tnode_list\tthe ${canvas.nodes.length} nodes of ${canvas.id}`];
    }
    return orNote(
        nodes.map((node) => `node\t${node.id}\t${node.kind}\t${field(node.title)}`),
        options.empty ?? `${canvas.id} has no nodes on it yet`
    );
}

/* A group is never one of the nodes a frame is drawn around: `node_group` refuses one, so it offers none. */
export const NOT_A_GROUP = {
    takes: (node: ProjectNode): boolean => node.kind !== 'group',
    empty: 'This canvas holds nothing but frames, and a frame is never one of nodes'
};

/*
 * The ids of a comma-separated flag, in the order they were written and without the repeats: naming
 * a node twice is one node, the way a person's selection holds it once.
 */
export function idList(raw: string, flag: string): string[] {
    const ids = [...new Set(raw.split(',').map((id) => id.trim()))];
    if (ids.some((id) => id === '')) {
        throw new ToolRefusal('bad-arguments', `${flag} has an empty id in it; write the ids separated by commas, as a,b,c`);
    }
    return ids;
}

export function nodesNamed(
    content: Pick<ProjectContent, 'views'>,
    canvas: ProjectCanvasView,
    ids: readonly string[],
    options: { takes?: (node: ProjectNode) => boolean; empty?: string; cannot?: string } = {}
): ProjectNode[] {
    const missing = ids.filter((id) => !canvas.nodes.some((node) => node.id === id));
    if (missing.length > 0) {
        throw refuseMissingNodes(content, missing, canvas.id, options.cannot ?? 'there is no node under that id', nodeLines(canvas, options));
    }
    return ids.map((id) => canvas.nodes.find((node) => node.id === id)!);
}

/* A fresh id in the shape the client's `nextId` gives: a prefix, a dash, eight base-36 characters.
   `also` is what the same mutation already handed out and has not written down yet. Every id the
   project uses is taken, a later chat of a design too, since a node id is also a session id. */
export function newId(prefix: string, content: ProjectContent, also: readonly string[] = []): string {
    const taken = idsInViews(content.views);
    for (const id of also) {
        taken.add(id);
    }
    for (;;) {
        const id = `${prefix}-${Array.from(randomBytes(8), (byte) => (byte % 36).toString(36)).join('')}`;
        if (!taken.has(id)) {
            return id;
        }
    }
}

export function checkUrl(url: string): string {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new ToolRefusal('bad-url', `${url} is not a URL; url takes a whole http or https address, scheme and all`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ToolRefusal('bad-url', `${url} is not an http or https address; a browser node opens nothing else`);
    }
    return parsed.href;
}

/*
 * The line `node_new` draws from whoever called it into what it made. A terminal or a chat reads
 * what a line brings it, so it gets the context line `agent` draws, label and all; nothing else
 * reads, so its line carries the role that says who put the node there and nothing more.
 */
export function openingEdge(from: string, node: ProjectNode, content: ProjectContent): ProjectEdge {
    const id = newId('edge', content, [node.id]);
    if (isAgentKind(node.kind)) {
        return { id, from, to: node.id, label: 'context' };
    }
    return { id, from, to: node.id, role: 'origin' };
}
