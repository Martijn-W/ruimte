import { GROUP_HEADER, GROUP_PADDING, groupMemberIds, groupRect, spellsOutMembers, withMemberIds, type GroupItem, type NodeRect } from './node-defaults.ts';
import type { ProjectCanvasView, ProjectNode } from './project.ts';

// Explicit lists name only a few items on most canvases. Keep canvas order without scanning all items for each group.
function membersOn(items: readonly GroupItem[]): (group: ProjectNode) => string[] {
    let positions: Map<string, number> | undefined;

    return (group) => {
        if (!spellsOutMembers(group)) {
            return groupMemberIds(group, items);
        }

        if (positions === undefined) {
            const indexById = new Map<string, number>();
            items.forEach((item, index) => indexById.set(item.id, index));
            positions = indexById;
        }

        const order = positions;
        const members = [...new Set(group.memberIds)].filter((id) => order.has(id));

        return members.sort((left, right) => order.get(left)! - order.get(right)!);
    };
}

function descendants(nodes: readonly ProjectNode[], items: readonly GroupItem[], roots: Set<string>, excludeAllRoots: boolean): Set<string> {
    const held = new Set<string>();

    if (roots.size === 0) {
        return held;
    }

    const byId = new Map(nodes.map((node) => [node.id, node]));
    const members = membersOn(items);
    const stack: string[] = [];
    const visited = new Map<string, string | null>();

    for (const root of roots) {
        stack.push(root);

        while (stack.length > 0) {
            const id = stack.pop()!;

            if (id !== root) {
                held.add(id);
            }

            const group = byId.get(id);

            if (group?.kind !== 'group') {
                continue;
            }

            // A collapsed group hides every descendant except itself. A second root can hide that
            // last id through a cycle. After that no walk through this group can add anything.
            const previous = visited.get(id);

            if (previous !== undefined && (excludeAllRoots || previous === root || previous === null)) {
                continue;
            }

            visited.set(id, previous === undefined ? root : null);
            const children = members(group);

            for (let i = children.length - 1; i >= 0; i--) {
                const child = children[i]!;

                if (!excludeAllRoots || !roots.has(child)) {
                    stack.push(child);
                }
            }
        }
    }

    return held;
}

export function heldIds(nodes: readonly ProjectNode[], items: readonly GroupItem[], groupIds: readonly string[]): Set<string> {
    return descendants(nodes, items, new Set(groupIds), true);
}

/* A collapsed group inside another collapsed group is itself hidden. */
export function hiddenIds(nodes: readonly ProjectNode[], items: readonly GroupItem[]): Set<string> {
    const collapsed = new Set<string>();

    for (const group of nodes) {
        if (group.kind === 'group' && group.collapsed === true) {
            collapsed.add(group.id);
        }
    }

    return descendants(nodes, items, collapsed, false);
}

/*
 * The group a thing standing at `point` falls into, as a drop puts it there: the smallest open frame
 * under it, leaving out the ids in `excluded` (itself, what it holds, what is out of sight).
 */
export function groupUnder<T extends NodeRect & Pick<ProjectNode, 'id' | 'kind' | 'collapsed'>>(
    nodes: readonly T[],
    point: { x: number; y: number },
    excluded: ReadonlySet<string>
): T | null {
    let found: T | null = null;

    for (const node of nodes) {
        const inside = point.x >= node.x && point.x <= node.x + node.w && point.y >= node.y && point.y <= node.y + node.h;

        if (node.kind !== 'group' || node.collapsed === true || excluded.has(node.id) || !inside) {
            continue;
        }

        if (found === null || node.w * node.h < found.w * found.h) {
            found = node;
        }
    }

    return found;
}

/*
 * The nodes with `id` written into the group its center stands in and out of any other open group that
 * spells it out, the way a drop on the canvas puts it there. A group that still reads its members off
 * positions holds it, or lets it go, without being written.
 */
export function joinGroupUnder(canvas: Pick<ProjectCanvasView, 'nodes' | 'texts'>, id: string): ProjectNode[] {
    const node = canvas.nodes.find((candidate) => candidate.id === id);

    if (node === undefined) {
        return canvas.nodes;
    }

    const items = [...canvas.nodes, ...canvas.texts];
    const excluded = new Set([id, ...heldIds(canvas.nodes, items, [id]), ...hiddenIds(canvas.nodes, items)]);
    const target = groupUnder(canvas.nodes, { x: node.x + node.w / 2, y: node.y + node.h / 2 }, excluded);

    return inGroup(canvas.nodes, id, target?.id ?? null, excluded);
}

/* The nodes with `id` written into the group `groupId` and out of every other open group that spells it out, wherever it stands. */
export function joinGroup(canvas: Pick<ProjectCanvasView, 'nodes' | 'texts'>, id: string, groupId: string): ProjectNode[] {
    const items = [...canvas.nodes, ...canvas.texts];

    return inGroup(canvas.nodes, id, groupId, new Set([id, ...heldIds(canvas.nodes, items, [id]), ...hiddenIds(canvas.nodes, items)]));
}

function inGroup(nodes: readonly ProjectNode[], id: string, groupId: string | null, excluded: ReadonlySet<string>): ProjectNode[] {
    return nodes.map((candidate) => {
        if (candidate.kind !== 'group' || candidate.collapsed === true || !spellsOutMembers(candidate)) {
            return candidate;
        }

        const members = candidate.memberIds ?? [];
        const holds = members.includes(id);

        if (candidate.id === groupId) {
            return holds ? candidate : withMemberIds(candidate, [...members, id]);
        }

        return holds && !excluded.has(candidate.id)
            ? withMemberIds(
                  candidate,
                  members.filter((member) => member !== id)
              )
            : candidate;
    });
}

/* The frame as it has to be to hold `member` with the room a group keeps around what it holds. */
function frameAround(frame: NodeRect, member: NodeRect): NodeRect {
    const left = Math.min(frame.x, member.x - GROUP_PADDING);
    const top = Math.min(frame.y, member.y - GROUP_PADDING - GROUP_HEADER);
    const right = Math.max(frame.x + frame.w, member.x + member.w + GROUP_PADDING);
    const bottom = Math.max(frame.y + frame.h, member.y + member.h + GROUP_PADDING);

    return { x: left, y: top, w: right - left, h: bottom - top };
}

/* While a group is collapsed its own height is the header, so the height it opens to is what changes. */
function withFrame<Node extends ProjectNode>(group: Node, frame: NodeRect): Node {
    const { h, ...rest } = frame;

    return group.collapsed === true ? { ...group, ...rest, expandedHeight: h } : { ...group, ...frame };
}

/*
 * The group each node stands in, by id. A node in nested frames is in both by geometry, and the
 * smaller one is the one a person would say it is in.
 */
export function containerIds(nodes: readonly ProjectNode[], items: readonly GroupItem[] = nodes): Map<string, string> {
    const containers = new Map<string, ProjectNode>();
    const members = membersOn(items);
    const area = (group: ProjectNode): number => groupRect(group).w * groupRect(group).h;

    for (const group of nodes) {
        if (group.kind !== 'group') {
            continue;
        }

        for (const member of members(group)) {
            const current = containers.get(member);

            if (current === undefined || area(group) < area(current)) {
                containers.set(member, group);
            }
        }
    }

    return new Map([...containers].map(([id, group]) => [id, group.id]));
}

/*
 * The nodes with every group around `ids` grown until it holds them, a group inside a group first. A
 * frame grows on any side and never shrinks. `containers` names the group each node is in, read before
 * the nodes changed, since a node that grew or moved may stand outside a frame that reads positions.
 * Such a frame stays as it is where growing would take in or let go a node that is not one of `ids`.
 */
export function groupsGrownAround<Node extends ProjectNode>(
    canvas: { readonly nodes: readonly Node[]; readonly texts: ProjectCanvasView['texts'] },
    ids: readonly string[],
    containers: ReadonlyMap<string, string>
): Node[] {
    const byId = new Map(canvas.nodes.map((node) => [node.id, node]));
    const named = new Set(ids);

    const othersHeld = (group: ProjectNode, chain: ReadonlySet<string>): string => {
        const items = [...byId.values(), ...canvas.texts];

        return groupMemberIds(group, items)
            .filter((member) => !named.has(member) && !chain.has(member))
            .join('\n');
    };

    for (const id of ids) {
        // A cycle a hand-edited file holds ends at the first repeat.
        const chain = new Set<string>([id]);
        let memberId = id;

        for (;;) {
            const member = byId.get(memberId);
            const group = byId.get(containers.get(memberId) ?? '');

            if (member === undefined || group?.kind !== 'group' || chain.has(group.id)) {
                break;
            }

            const frame = groupRect(group);
            const around = frameAround(frame, member.kind === 'group' ? groupRect(member) : member);
            const grows = around.x !== frame.x || around.y !== frame.y || around.w !== frame.w || around.h !== frame.h;
            const grown = withFrame(group, around);

            if (grows && (spellsOutMembers(group) || othersHeld(group, chain) === othersHeld(grown, chain))) {
                byId.set(group.id, grown);
            }

            chain.add(group.id);
            memberId = group.id;
        }
    }

    return canvas.nodes.map((node) => byId.get(node.id) ?? node);
}

/* Everything on a canvas a group can hold: its nodes, its texts and its free lines, a line by its midpoint. */
export function canvasGroupItems(canvas: Pick<ProjectCanvasView, 'nodes' | 'texts' | 'lines'>): GroupItem[] {
    return [
        ...canvas.nodes,
        ...canvas.texts,
        ...(canvas.lines ?? []).map((line) => ({
            id: line.id,
            x: (line.x + line.endX) / 2,
            y: (line.y + line.endY) / 2
        }))
    ];
}

/*
 * The ids with everything the groups among them hold, nested and collapsed groups included, so a group
 * never goes anywhere without what is in it. An id that is no group stays only itself.
 */
export function withHeldIds(canvas: Pick<ProjectCanvasView, 'nodes' | 'texts' | 'lines'>, ids: Iterable<string>): Set<string> {
    const named = [...ids];

    return new Set([...named, ...heldIds(canvas.nodes, canvasGroupItems(canvas), named)]);
}

/** Finds frames emptied by a deletion, including their empty parent frames. */
export function emptyCanvasGroupIds(canvas: Pick<ProjectCanvasView, 'nodes' | 'texts' | 'lines'>, removed: ReadonlySet<string>): string[] {
    const items = canvasGroupItems(canvas);

    const groups = canvas.nodes.filter((node) => node.kind === 'group');

    if (!groups.length || !removed.size) {
        return [];
    }

    const members = membersOn(items);
    const parents = new Map<string, string[]>();

    for (const group of groups) {
        if (removed.has(group.id)) {
            continue;
        }

        for (const member of members(group)) {
            const frames = parents.get(member) ?? [];
            frames.push(group.id);
            parents.set(member, frames);
        }
    }

    // Only a path to actual content keeps a cycle of frames occupied.
    const ancestors = (ids: Iterable<string>) => {
        const reached = new Set(ids);

        for (const id of reached) {
            for (const parent of parents.get(id) ?? []) {
                reached.add(parent);
            }
        }

        return reached;
    };

    const groupIds = new Set(groups.map((group) => group.id));
    const occupied = ancestors(items.filter((item) => !groupIds.has(item.id) && !removed.has(item.id)).map((item) => item.id));
    const affected = ancestors(removed);

    return groups.filter((group) => !removed.has(group.id) && !occupied.has(group.id) && affected.has(group.id)).map((group) => group.id);
}
