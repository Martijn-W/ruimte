import {
    groupUnder,
    spellsOutMembers,
    withMemberIds,
    type AgentKind,
    type AgentStatus,
    type DeviceReference,
    type NodeSide,
    type ProjectEdge,
    type ProjectCanvasLine,
    type ProjectLayout,
    type ProjectNode,
    type ProjectText,
    type RuntimeMode,
    type ViewLocks
} from '@ruimte/contracts';
import type { StoreApi } from 'zustand';
import { lineBounds } from '@/canvas-model/line-geometry';
import type { Point, Rect } from '@/canvas-model/math';
import type { CanvasState } from '@/state/canvas';
import { textRect } from '@/state/edge-lines';

/*
 * What one canvas this client has to take in from the other side, in the shape the editor takes it
 * in. Everything in here is already on disk, so the editor applies it as a load and not as an edit.
 */
export interface CanvasPatch {
    /* Whole entries to put in by id: the ones that arrived, and the ones that took a field from the other side. */
    nodes: ProjectNode[];
    texts: ProjectText[];
    lines?: ProjectCanvasLine[];
    edges: ProjectEdge[];
    /* Ids the other side deleted while this client left them as they were. */
    removed: { nodes: string[]; texts: string[]; edges: string[]; lines?: string[] };
    /* The stacking order of the merged canvas, which is this client's unless only the other side moved it. */
    order: string[];
    /* The order of the other kinds, from a writer that knows it: an undone move puts each back where it stood. */
    orderOf?: { texts: string[]; lines: string[]; edges: string[] };
    /* The arrangements, when only the other side changed them; null keeps this client's. */
    layouts: ProjectLayout[] | null;
    /*
     * Where the other side put what this client holds under a gesture, by id. The canvas keeps its own place
     * for those, so only a move that is taken back ends there.
     */
    placedThere?: Record<string, MoveOrigin>;
}

export type CanvasSet = StoreApi<CanvasState>['setState'];
export type CanvasGet = () => CanvasState;

/* A node as stored in the project file, plus a status for kinds without a daemon-side one (browser). */
export interface CanvasNode extends ProjectNode {
    status?: AgentStatus;
}

export interface AddNodeOptions {
    /* The daemon id of the machine the node runs on, when it is not the one the project lives on. */
    machine?: string;
    title?: string;
    /* Browsers only: the page it opens on, instead of the default address. */
    url?: string;
    browserOwner?: string;
    /* Devices only: the portable simulator identity this machine resolves locally. */
    device?: DeviceReference;
    cwd?: string;
    command?: string;
    resume?: string;
    provider?: AgentKind;
    /* The account of that CLI on this machine; absent is its default account. */
    account?: string;
    /* Chats only: the CLI came from a menu, so the composer offers no other one. */
    providerFixed?: boolean;
    // Terminal agents only: the permission mode the CLI starts in.
    runtimeMode?: RuntimeMode;
    // Drawings only: the drawing view this node mirrors.
    viewId?: string;
    // Files only: the file it reads, relative to the project folder or absolute outside it.
    path?: string;
    // Artifacts only: what of this machine's Output it shows.
    artifact?: ProjectNode['artifact'];
    // Routines only: the routine of the project it shows.
    routine?: string;
}

/* A label on the canvas. Style belongs to the whole element; the text itself holds no runs. */
export type TextElement = ProjectText;

/* A line as the project file holds it, extra fields and all, since a shape of its own here would drop
   whatever a newer Ruimte wrote on an edge the moment this store handed the canvas back. */
export type Edge = ProjectEdge;

/* The ports a new line is held to, as far as the drag that drew it named them. */
export type EdgeSides = Pick<Edge, 'fromSide' | 'toSide'>;

/* The same two ports the other way round, so the line back is held where the line out is drawn. */
export function mirroredSides(sides: EdgeSides | undefined): EdgeSides {
    return {
        ...(sides?.toSide === undefined ? {} : { fromSide: sides.toSide }),
        ...(sides?.fromSide === undefined ? {} : { toSide: sides.fromSide })
    };
}

/*
 * An edge being drawn: from a node or text to wherever the pointer is, in world units. Started from
 * a port it lives as long as the drag; started from a menu (`aiming`) it waits for a click on a target.
 */
export interface LinkDraft {
    from: string;
    to: Point;
    aiming?: boolean;
    /* The port the drag started on, which the line it becomes keeps. */
    fromSide?: NodeSide;
    /* What the line would land on if it were let go here, so that node can say so. */
    over?: string;
}

// The height of a node frame's header; a collapsed group is its header only.
export const GROUP_HEADER_PX = 39;
/* A collapsed node other than a group, on the grid: its header between the frame's borders, which takes the place of the header's own line. */
export const COLLAPSED_NODE_PX = GROUP_HEADER_PX + 1;

export type Locks = ViewLocks;

/* What undo and redo restore: the placement of everything, never the camera or the selection. */
export interface Snapshot {
    nodes: Record<string, CanvasNode>;
    order: string[];
    texts: Record<string, TextElement>;
    lines?: Record<string, ProjectCanvasLine>;
    edges: Edge[];
    layouts: ProjectLayout[];
    /*
     * Set on the step of a move between canvases, which both canvases hold under the same id. The step
     * is the canvas as the move left it, so putting it back alone changes nothing: the undo and redo keys
     * run the move's own way back or again on both canvases instead.
     */
    crossMove?: string;
    /*
     * Set on a redo step while a new move between canvases is on its way to the file: the move empties
     * what it found to redo once it lands, and a move that does not land leaves it.
     */
    emptiedBy?: string;
}

export const HISTORY_LIMIT = 100;

export interface GapMove {
    snapshot: Snapshot;
    origins: Record<string, Point>;
    carried: Record<string, string>;
    parents: { id: string; members: string[] }[];
    fixed: string[];
}

/* Where a node or a text stood, for a drawn line both of its ends, and for a node the other side placed its size too. */
export type MoveOrigin = Point & { w?: number; h?: number; endX?: number; endY?: number };

/*
 * A move of the selection from its first step until it settles or is taken back, so that taking it
 * back undoes that move alone. Held in the store: another writer's change goes into it as into the
 * rest of the history (`applyExternal`).
 */
export interface MoveUnderWay {
    /* The step the move put in `past`, the same object while that step is still its own. */
    step: Snapshot;
    /* The redo history the first step emptied. */
    future: Snapshot[];
    /*
     * Where the move picked each thing up, by id: the selection and what its groups carried at the first step,
     * and what a group took in since at the step that first carried it.
     */
    origins: Record<string, MoveOrigin>;
    /* The member lists the first step wrote out, by group, for the groups that read theirs off their frame. */
    wrote: Record<string, readonly string[]>;
}

export function center(rect: Rect): Point {
    return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
}

export function contains(rect: Rect, point: Point): boolean {
    return point.x >= rect.x && point.x <= rect.x + rect.w && point.y >= rect.y && point.y <= rect.y + rect.h;
}

/*
 * What one group holds, by the rule of `groupMemberIds`: the members it spells out, open or collapsed.
 * One that spells out none holds what has its center inside the frame, where of two overlapping
 * groups only the larger holds the other, so no two hold each other.
 */
export function membersOf(
    group: CanvasNode,
    nodes: Record<string, CanvasNode>,
    texts: Record<string, TextElement>,
    lines: Record<string, ProjectCanvasLine> = {}
): string[] {
    if (spellsOutMembers(group)) {
        return group.memberIds ?? [];
    }
    const members: string[] = [];
    const area = group.w * group.h;
    for (const node of Object.values(nodes)) {
        if (node.id !== group.id && contains(group, center(node)) && (node.kind !== 'group' || node.w * node.h < area)) {
            members.push(node.id);
        }
    }
    for (const text of Object.values(texts)) {
        if (contains(group, text)) {
            members.push(text.id);
        }
    }
    for (const line of Object.values(lines)) {
        if (contains(group, center(lineBounds(line)))) {
            members.push(line.id);
        }
    }
    return members;
}

export function carriedByGroups(
    nodes: Record<string, CanvasNode>,
    texts: Record<string, TextElement>,
    selection: string[],
    lines: Record<string, ProjectCanvasLine> = {}
): Set<string> {
    const carried = new Set<string>();
    const visit = (groupId: string): void => {
        const group = nodes[groupId];
        if (!group || group.kind !== 'group') {
            return;
        }
        for (const id of membersOf(group, nodes, texts, lines)) {
            if (selection.includes(id) || carried.has(id)) {
                continue;
            }
            carried.add(id);
            visit(id);
        }
    };
    for (const id of selection) {
        visit(id);
    }
    return carried;
}

export function boundsOfElement(
    id: string,
    nodes: Record<string, CanvasNode>,
    texts: Record<string, TextElement>,
    lines: Record<string, ProjectCanvasLine>
): Rect[] {
    if (nodes[id]) {
        return [nodes[id]];
    }
    if (texts[id]) {
        return [textRect(texts[id])];
    }
    return lines[id] ? [lineBounds(lines[id])] : [];
}

/* What the collapsed groups put out of sight: exactly what each would carry, through the groups inside it. */
export function hiddenIn(
    nodes: Record<string, CanvasNode>,
    texts: Record<string, TextElement> = {},
    lines: Record<string, ProjectCanvasLine> = {}
): Set<string> {
    const hidden = new Set<string>();
    for (const node of Object.values(nodes)) {
        if (node.kind === 'group' && node.collapsed) {
            for (const id of carriedByGroups(nodes, texts, [node.id], lines)) {
                hidden.add(id);
            }
        }
    }
    return hidden;
}

/* What deleting these ids takes along: a collapsed group goes with everything it hides. */
export function goingWithDelete(
    ids: readonly string[],
    nodes: Record<string, CanvasNode>,
    texts: Record<string, TextElement> = {},
    lines: Record<string, ProjectCanvasLine> = {}
): string[] {
    return [...new Set(ids.flatMap((id) => (nodes[id]?.kind === 'group' && nodes[id].collapsed ? [id, ...carriedByGroups(nodes, texts, [id], lines)] : [id])))];
}

type Placement = Pick<CanvasState, 'nodes' | 'texts' | 'lines'>;

/* Where a thing stands for the group it is in: a node and a line by their center, a text by the point it sits on. */
export function anchorOf(id: string, { nodes, texts, lines }: Placement): Point | null {
    if (nodes[id]) {
        return center(nodes[id]);
    }
    if (texts[id]) {
        return texts[id];
    }
    return lines[id] ? center(lineBounds(lines[id])) : null;
}

/* The groups with every member written out, so what they hold stops following where things stand. */
export function withMembersWritten(placement: Placement): Record<string, CanvasNode> {
    const nodes = { ...placement.nodes };
    for (const group of Object.values(placement.nodes)) {
        if (group.kind === 'group' && !spellsOutMembers(group)) {
            nodes[group.id] = withMemberIds(group, membersOf(group, placement.nodes, placement.texts, placement.lines));
        }
    }
    return nodes;
}

/*
 * The groups after a drop, either in the new frame made for the selection or in the smallest open group under each item.
 * The frames stay put. Only the membership changes, so even a large selection needs just one copy of the node table.
 */
export function droppedIntoGroups(placement: Placement, ids: readonly string[], frameId?: string): Record<string, CanvasNode> {
    const groups = Object.values(placement.nodes).filter((node) => node.kind === 'group');
    if (groups.length === 0 || ids.length === 0) {
        return placement.nodes;
    }

    const nodes = { ...placement.nodes };
    const next = { ...placement, nodes };
    const hidden = hiddenIn(nodes, placement.texts, placement.lines);
    for (const id of ids) {
        const at = anchorOf(id, placement);
        if (at === null) {
            continue;
        }
        const carried = carriedByGroups(nodes, placement.texts, [id], placement.lines);
        const excluded = nodes[id]?.kind === 'group' ? new Set([id, ...hidden, ...carried]) : hidden;
        const targetId = frameId ?? groupUnder(groups, at, excluded)?.id;
        moveMember(next, groups, id, carried, targetId);
    }
    return nodes;
}

/*
 * A group that held the member by position writes its members out first.
 * What `id` carries leaves those groups with it: positions, and what 0.29 wrote on a fold, put a nested group's members in the group around it as well.
 */
function moveMember({ nodes, texts, lines }: Placement, groups: CanvasNode[], id: string, carried: Set<string>, targetId: string | undefined): void {
    for (const { id: groupId } of groups) {
        if (groupId === id) {
            continue;
        }
        const group = nodes[groupId]!;
        const members = membersOf(group, nodes, texts, lines);
        const holds = members.includes(id);
        if (group.id === targetId) {
            if (!holds || !spellsOutMembers(group)) {
                nodes[group.id] = withMemberIds(group, holds ? members : [...members, id]);
            }
        } else if (holds) {
            nodes[group.id] = withMemberIds(
                group,
                members.filter((member) => member !== id && !carried.has(member))
            );
        }
    }
}

/* The groups after `id` was resized: an open group lets go of what no longer stands in its frame, and takes in nothing. */
export function withoutMembersOutside(placement: Placement, id: string): Record<string, CanvasNode> {
    const group = placement.nodes[id];
    if (group?.kind !== 'group' || group.collapsed || group.memberIds === undefined || !spellsOutMembers(group)) {
        return placement.nodes;
    }
    const kept = group.memberIds.filter((member) => {
        const at = anchorOf(member, placement);
        return at === null || contains(group, at);
    });
    return kept.length === group.memberIds.length ? placement.nodes : { ...placement.nodes, [id]: withMemberIds(group, kept) };
}

// Ids double as daemon session ids and end up in a shared file, so they must not repeat across machines.
export function nextId(prefix: string): string {
    return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

export function snapshotOf(s: Pick<CanvasState, 'nodes' | 'order' | 'texts' | 'edges' | 'layouts' | 'lines'>): Snapshot {
    return {
        nodes: s.nodes,
        order: s.order,
        texts: s.texts,
        lines: s.lines,
        edges: s.edges,
        layouts: s.layouts
    };
}

/*
 * Takes another writer's additions and deletions into one step of the history, so an undo neither
 * brings back what they deleted nor takes away what they added. The fields of what the step already
 * holds stay as they are: an undo still puts a person's own move back. `patch` names only what is new
 * to this editor, since a node that is merely changed there may be one the step is from before; only
 * what `groups` (the groups as the other writer left them) put the new things in is taken over.
 */
export function patchSnapshot(snapshot: Snapshot, patch: CanvasPatch, groups: readonly ProjectNode[] = []): Snapshot {
    const lines = { ...snapshot.lines };
    for (const id of patch.removed.lines ?? []) {
        delete lines[id];
    }
    for (const line of patch.lines ?? []) {
        lines[line.id] ??= line;
    }
    const nodes = { ...snapshot.nodes };
    for (const id of patch.removed.nodes) {
        delete nodes[id];
    }
    const texts = { ...snapshot.texts };
    for (const id of patch.removed.texts) {
        delete texts[id];
    }
    const order = snapshot.order.filter((id) => nodes[id] !== undefined);
    for (const node of patch.nodes) {
        if (nodes[node.id] === undefined) {
            nodes[node.id] = node;
            order.push(node.id);
        }
    }
    for (const text of patch.texts) {
        texts[text.id] ??= text;
    }
    const arrived = new Set([...patch.nodes, ...patch.texts, ...(patch.lines ?? [])].map((item) => item.id));
    for (const group of groups) {
        const held = nodes[group.id];
        const joined = group.memberIds?.filter((id) => arrived.has(id) && held?.memberIds?.includes(id) === false) ?? [];
        if (held?.memberIds !== undefined && spellsOutMembers(held) && joined.length > 0) {
            nodes[group.id] = { ...held, memberIds: [...held.memberIds, ...joined] };
        }
    }
    const removedEdges = new Set(patch.removed.edges);
    const holds = (id: string): boolean => nodes[id] !== undefined || texts[id] !== undefined;
    const edges = snapshot.edges.filter((edge) => !removedEdges.has(edge.id));
    const present = new Set(edges.map((edge) => edge.id));
    edges.push(...patch.edges.filter((edge) => !present.has(edge.id)));
    return { ...snapshot, nodes, order, texts, lines, edges: edges.filter((edge) => holds(edge.from) && holds(edge.to)) };
}

export function remember(s: CanvasState): Pick<CanvasState, 'past' | 'future'> {
    return { past: [...s.past.slice(-(HISTORY_LIMIT - 1)), snapshotOf(s)], future: [] };
}

/*
 * The history of a canvas once a move between canvases was made, reached the file, was taken back, was
 * made again or was let go of. A canvas holds the step of a move once: in `past` while the move stands,
 * in `future` while it is taken back. A move is `made` right after the canvas took it in, so the step is
 * the canvas as the move left it and an edit made while the move is on its way to the file stands above it.
 */
export function crossMoveHistory(
    s: Pick<CanvasState, 'nodes' | 'order' | 'texts' | 'edges' | 'layouts' | 'lines' | 'past' | 'future' | 'moveUnderWay'>,
    id: string,
    step: 'made' | 'landed' | 'undone' | 'redone' | 'dropped'
): Pick<CanvasState, 'past' | 'future' | 'moveUnderWay'> {
    type Redo = (steps: Snapshot[]) => Snapshot[];
    // A move of the selection under way set the redo history aside and brings it back when it is taken back, so that one is kept the same way.
    const setAside = (redo: Redo): MoveUnderWay | null => (s.moveUnderWay === null ? null : { ...s.moveUnderWay, future: redo(s.moveUnderWay.future) });

    if (step === 'landed') {
        // A new change that is in the file: what it found to redo goes, and what was undone since stays.
        const left: Redo = (steps) => steps.filter((snapshot) => snapshot.emptiedBy !== id);

        return { past: s.past, future: left(s.future), moveUnderWay: setAside(left) };
    }

    const past = s.past.filter((snapshot) => snapshot.crossMove !== id);
    const future = s.future.filter((snapshot) => snapshot.crossMove !== id);
    const held: Snapshot = { ...snapshotOf(s), crossMove: id };
    switch (step) {
        case 'made': {
            // The first move on its way keeps its mark: the file takes one save at a time, so a second one cannot land before it.
            const marked: Redo = (steps) => steps.map((snapshot) => ({ ...snapshot, emptiedBy: snapshot.emptiedBy ?? id }));

            return { past: [...past.slice(-(HISTORY_LIMIT - 1)), held], future: marked(future), moveUnderWay: setAside(marked) };
        }
        case 'redone':
            return { past: [...past.slice(-(HISTORY_LIMIT - 1)), held], future, moveUnderWay: s.moveUnderWay };
        case 'undone':
            return { past, future: [held, ...future], moveUnderWay: s.moveUnderWay };
        case 'dropped': {
            const unmarked: Redo = (steps) => steps.map((snapshot) => (snapshot.emptiedBy === id ? withoutEmptiedBy(snapshot) : snapshot));

            return { past, future: unmarked(future), moveUnderWay: setAside(unmarked) };
        }
    }
}

function withoutEmptiedBy({ emptiedBy: _emptiedBy, ...snapshot }: Snapshot): Snapshot {
    return snapshot;
}

export function maximizedNodeOf(s: Pick<CanvasState, 'maximizedId' | 'nodes' | 'hidden'>): string | null {
    return s.maximizedId !== null && s.nodes[s.maximizedId] !== undefined && !s.hidden.has(s.maximizedId) ? s.maximizedId : null;
}

export function zoomNodeTargetOf(state: Pick<CanvasState, 'nodes' | 'hidden' | 'bodyFocusId' | 'selection'>): string | null {
    const id = state.bodyFocusId ?? (state.selection.length === 1 ? state.selection[0]! : null);
    return id !== null && state.nodes[id] !== undefined && !state.hidden.has(id) ? id : null;
}
