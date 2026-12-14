// Only a type from the project schema, so the test host of `@ruimte/extension/testing` takes these without zod.
import type { NodeKind } from './project.ts';
export {
    NODE_ACCENT_COLORS,
    NODE_ACCENT_NAMES,
    type NodeAccent,
    type NotePaper,
    isNodeAccent,
    notePaperOf,
    nodeColorOf,
    nodeColorPatch
} from './node-accents.ts';

export interface NodeSize {
    w: number;
    h: number;
}

/* The sizes a person on a machine chose for a kind, which only holds the kinds they changed. */
export type NodeSizes = Partial<Record<NodeKind, NodeSize>>;

/* What a node of each kind starts out as, also when it comes back from a view of its own. Shared,
   so a node the daemon adds for an agent is the size a person's click would have made. A machine's
   own size for a kind goes first (`nodeSizeOf`); these are what a kind falls back to. */
export const NODE_SIZE: Record<NodeKind, NodeSize> = {
    terminal: { w: 560, h: 360 },
    chat: { w: 480, h: 520 },
    browser: { w: 720, h: 480 },
    device: { w: 360, h: 720 },
    group: { w: 800, h: 600 },
    note: { w: 320, h: 240 },
    drawing: { w: 480, h: 360 },
    diagram: { w: 480, h: 360 },
    file: { w: 520, h: 420 },
    artifact: { w: 440, h: 520 },
    routine: { w: 400, h: 560 },
    design: { w: 480, h: 640 }
};

/* The smallest node a person can drag a frame down to, so a default size never makes one smaller. */
export const NODE_SIZE_MIN: NodeSize = { w: 240, h: 160 };

/* The largest a default size may be on either side; a frame bigger than this stores this. */
export const NODE_SIZE_MAX = 4000;

/* The size a new node of a kind takes on a machine: the person's own, else the built-in one. */
export function nodeSizeOf(sizes: NodeSizes | undefined, kind: NodeKind): NodeSize {
    return sizes?.[kind] ?? NODE_SIZE[kind];
}

/* A frame as a default size: whole pixels, within the bounds a default may have. */
export function fitNodeSize(size: NodeSize): NodeSize {
    const fit = (value: number, min: number): number => Math.min(NODE_SIZE_MAX, Math.max(min, Math.round(value)));
    return { w: fit(size.w, NODE_SIZE_MIN.w), h: fit(size.h, NODE_SIZE_MIN.h) };
}

function isDefaultSize(value: unknown): value is NodeSize {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const { w, h } = value as Record<string, unknown>;
    const within = (side: unknown, min: number): boolean => Number.isInteger(side) && (side as number) >= min && (side as number) <= NODE_SIZE_MAX;
    return within(w, NODE_SIZE_MIN.w) && within(h, NODE_SIZE_MIN.h);
}

/*
 * The sizes of the kinds this version knows, read from a file or a reply. A newer machine may name a
 * kind this one has never seen, and one size that does not read must not take the others with it.
 */
export function knownNodeSizes(raw: unknown): NodeSizes {
    if (typeof raw !== 'object' || raw === null) {
        return {};
    }
    const sizes: NodeSizes = {};
    for (const kind of Object.keys(NODE_SIZE) as NodeKind[]) {
        const size = (raw as Record<string, unknown>)[kind];
        if (isDefaultSize(size)) {
            sizes[kind] = { w: size.w, h: size.h };
        }
    }
    return sizes;
}

/* The room a group keeps around what it holds, and the band its title bar takes. Shared, because a
   node the daemon puts in a group has to land where a person's own grouping would have put it. */
export const GROUP_PADDING = 32;
export const GROUP_HEADER = 40;

/* The pixels a canvas snaps to, the client's own grid, shared for the same reason. */
export const CANVAS_GRID = 8;

export interface NodeRect {
    x: number;
    y: number;
    w: number;
    h: number;
}

function snap(value: number): number {
    return Math.round(value / CANVAS_GRID) * CANVAS_GRID;
}

// The client's grouping and the daemon's `node group` both run this, so an agent's frame lands where a person's would.
export function groupFrame(members: readonly NodeRect[]): NodeRect | null {
    if (members.length === 0) {
        return null;
    }

    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;

    for (const member of members) {
        left = Math.min(left, member.x);
        top = Math.min(top, member.y);
        right = Math.max(right, member.x + member.w);
        bottom = Math.max(bottom, member.y + member.h);
    }

    const width = right - left;
    const height = bottom - top;

    return {
        x: snap(left - GROUP_PADDING),
        y: snap(top - GROUP_PADDING - GROUP_HEADER),
        w: snap(width + GROUP_PADDING * 2),
        h: snap(height + GROUP_PADDING * 2 + GROUP_HEADER)
    };
}

/* What saying which things a group holds needs of it, so a frame that is not a node yet also fits. */
export interface GroupFrame extends NodeRect {
    id: string;
    collapsed?: boolean;
    memberIds?: readonly string[];
    membersListed?: boolean;
    expandedHeight?: number;
}

/* A thing on a canvas a group can hold: a node counts by its center, a text by the point it sits on. */
export interface GroupItem {
    id: string;
    kind?: string;
    x: number;
    y: number;
    w?: number;
    h?: number;
}

// A collapsed group is measured at the height it opens to, since its members keep their places.
export function groupRect(group: Omit<GroupFrame, 'id'>): NodeRect {
    return {
        x: group.x,
        y: group.y,
        w: group.w,
        h: group.collapsed === true ? (group.expandedHeight ?? group.h) : group.h
    };
}

function holds(rect: NodeRect, item: GroupItem): boolean {
    const x = item.x + (item.w ?? 0) / 2;
    const y = item.y + (item.h ?? 0) / 2;
    return x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h;
}

/*
 * Whether a group holds exactly the ids it spells out. 0.29 read an open group off its frame whatever
 * its list said, and its iPhone app wrote `memberIds: []` on open groups, so an empty list on an open
 * group counts only with `membersListed`, which 0.29 never writes.
 */
export function spellsOutMembers(group: Pick<GroupFrame, 'collapsed' | 'memberIds' | 'membersListed'>): boolean {
    if (group.collapsed === true) {
        return true;
    }

    return group.memberIds !== undefined && (group.memberIds.length > 0 || group.membersListed === true);
}

/* The group holding exactly `ids` from now on; an empty list is marked, so it does not read as one 0.29 wrote. */
export function withMemberIds<T extends object>(group: T, ids: readonly string[]): T & { memberIds: string[]; membersListed?: boolean } {
    return ids.length === 0 ? { ...group, memberIds: [], membersListed: true } : { ...group, memberIds: [...ids] };
}

/*
 * A group that spells out its members holds exactly those, open or collapsed. One written before
 * groups did (or by an older Ruimte) reads them off the positions, and of two overlapping groups only
 * the larger holds the other, so no two hold each other. Only ids still present come back.
 */
export function groupMemberIds(group: GroupFrame, items: readonly GroupItem[]): string[] {
    const members: string[] = [];
    const length = items.length;

    if (spellsOutMembers(group)) {
        const ids = new Set(group.memberIds ?? []);

        items.forEach((item) => {
            if (ids.has(item.id)) {
                members.push(item.id);
            }
        });

        return members;
    }

    const rect = groupRect(group);
    const area = rect.w * rect.h;

    for (let index = 0; index < length; index++) {
        if (!(index in items)) {
            continue;
        }

        const item = items[index]!;

        if (item.kind === 'group' && (item.w ?? 0) * (item.h ?? 0) >= area) {
            continue;
        }

        if (item.id !== group.id && holds(rect, item)) {
            members.push(item.id);
        }
    }

    return members;
}

// The room between a node and the one placed next to it; a multiple of the client's 8 px grid.
export const PLACEMENT_GAP = 40;

/* The sides of a frame another one is placed on. */
export const PLACEMENT_SIDES = ['left', 'right', 'above', 'below'] as const;
export type PlacementSide = (typeof PLACEMENT_SIDES)[number];

/* A frame of `size` on that side of the anchor: top edges level beside it, left edges level above and below it. */
export function rectBeside(anchor: NodeRect, size: NodeSize, side: PlacementSide, gap: number = PLACEMENT_GAP): NodeRect {
    const spot = {
        left: { x: anchor.x - gap - size.w, y: anchor.y },
        right: { x: anchor.x + anchor.w + gap, y: anchor.y },
        above: { x: anchor.x, y: anchor.y - gap - size.h },
        below: { x: anchor.x, y: anchor.y + anchor.h + gap }
    }[side];

    return { x: Math.round(spot.x), y: Math.round(spot.y), w: size.w, h: size.h };
}

/* Whether two frames stand within `gap` of each other; with no gap, whether they overlap. */
export function rectsWithin(first: NodeRect, second: NodeRect, gap: number): boolean {
    return (
        first.x < second.x + second.w + gap && second.x < first.x + first.w + gap && first.y < second.y + second.h + gap && second.y < first.y + first.h + gap
    );
}

/* Contracts cannot import the action catalog, so the layouts are named here as well; `node.arrange` takes these and `spread`. */
export type ArrangeLayout = 'grid' | 'row' | 'column';

/* Where a node stands in the cell its column and row give it, on both axes. */
export const ARRANGE_ALIGNS = ['start', 'center', 'end'] as const;
export type ArrangeAlign = (typeof ARRANGE_ALIGNS)[number];

export interface ArrangeOptions {
    readonly gap?: number;
    readonly align?: ArrangeAlign;
}

/* How many columns a grid takes without being told: as square as the count allows. */
export function gridColumns(count: number): number {
    return Math.ceil(Math.sqrt(count));
}

/*
 * The rectangles tidied into a block from the top left of the box they already occupy, so a canvas
 * is straightened where it stands. Columns and rows take their widest and tallest node, so nodes of
 * different sizes never touch and none is resized.
 */
export function arrangeRects(rects: readonly NodeRect[], layout: ArrangeLayout, cols?: number, options: ArrangeOptions = {}): NodeRect[] {
    if (rects.length === 0) {
        return [];
    }
    const gap = options.gap ?? PLACEMENT_GAP;
    const inset = (room: number): number => (options.align === 'center' ? room / 2 : options.align === 'end' ? room : 0);
    const columns = layout === 'row' ? rects.length : layout === 'column' ? 1 : Math.min(cols ?? gridColumns(rects.length), rects.length);
    let minX = Infinity;
    let minY = Infinity;
    const columnOf = (index: number): number => index % columns;
    const rowOf = (index: number): number => Math.floor(index / columns);
    const widths: number[] = [];
    const heights: number[] = [];

    for (const [index, rect] of rects.entries()) {
        minX = Math.min(minX, rect.x);
        minY = Math.min(minY, rect.y);
        widths[columnOf(index)] = Math.max(widths[columnOf(index)] ?? 0, rect.w);
        heights[rowOf(index)] = Math.max(heights[rowOf(index)] ?? 0, rect.h);
    }

    const origin = { x: Math.round(minX), y: Math.round(minY) };

    const offsets = (sizes: readonly number[]): number[] => {
        const places: number[] = [];
        let at = 0;
        for (const size of sizes) {
            places.push(at);
            at += size + gap;
        }
        return places;
    };
    const left = offsets(widths);
    const top = offsets(heights);
    return rects.map((rect, index) => ({
        x: Math.round(origin.x + left[columnOf(index)]! + inset(widths[columnOf(index)]! - rect.w)),
        y: Math.round(origin.y + top[rowOf(index)]! + inset(heights[rowOf(index)]! - rect.h)),
        w: rect.w,
        h: rect.h
    }));
}

/*
 * The rectangles moved apart until none stands within `gap` of another. They are taken from the left,
 * so the first stays put, and each moves only right or down, by the smaller of the two, which is what ends it.
 */
export function spreadRects(rects: readonly NodeRect[], gap: number = PLACEMENT_GAP): NodeRect[] {
    const order = rects.map((_, index) => index).sort((first, second) => rects[first]!.x - rects[second]!.x || rects[first]!.y - rects[second]!.y);
    const placed: NodeRect[] = [];
    const spread = [...rects];

    for (const index of order) {
        const spot = { ...rects[index]! };

        for (;;) {
            const blocking = placed.find((other) => rectsWithin(spot, other, gap));

            if (blocking === undefined) {
                break;
            }

            const right = blocking.x + blocking.w + gap - spot.x;
            const down = blocking.y + blocking.h + gap - spot.y;

            if (right <= down) {
                spot.x += right;
            } else {
                spot.y += down;
            }
        }

        placed.push(spot);
        spread[index] = spot;
    }

    return spread;
}

/*
 * A side an agent gave a node: whole pixels, up to the next step of the grid. Null outside what a
 * person can drag a frame to, which the caller refuses with the range.
 */
export function gridSide(value: number, min: number): number | null {
    const side = Math.ceil(value / CANVAS_GRID) * CANVAS_GRID;

    return side >= min && side <= NODE_SIZE_MAX ? side : null;
}

/* A coordinate an agent gave, on the grid a person's drag lands on. */
export function gridPoint(value: number): number {
    // Rounding a small negative gives -0, which a file and an answer would both carry.
    return snap(value) || 0;
}

/* What a node of each kind is called before anything names it. */
export const DEFAULT_TITLES: Record<NodeKind, string> = {
    terminal: 'Terminal',
    chat: 'New chat',
    browser: 'Browser',
    device: 'Simulator',
    group: 'Group',
    drawing: 'Drawing',
    diagram: 'Diagram',
    note: 'Note',
    file: 'File',
    artifact: 'Output',
    routine: 'Routine',
    design: 'Design'
};
