import { describe, expect, test } from 'bun:test';
import {
    canvasGroupItems,
    containerIds,
    heldIds,
    hiddenIds,
    emptyCanvasGroupIds,
    groupsGrownAround,
    joinGroup,
    joinGroupUnder,
    withHeldIds
} from './canvas-groups.ts';
import { GROUP_HEADER, GROUP_PADDING } from './node-defaults.ts';
import type { ProjectCanvasView, ProjectNode } from './project.ts';

const frame: ProjectNode = { id: 'frame', kind: 'group', title: 'Frame', x: 0, y: 0, w: 1000, h: 1000 };
const member: ProjectNode = { id: 'member', kind: 'note', title: 'Member', x: 400, y: 400, w: 100, h: 100 };

function canvas(nodes: ProjectNode[], content: Partial<Pick<ProjectCanvasView, 'texts' | 'lines'>> = {}) {
    return { nodes, texts: [], ...content };
}

describe('empty canvas groups', () => {
    test('deletion removes only affected empty frames, including nested frames that contain each other by their centers', () => {
        const inner = { ...frame, id: 'inner', x: 200, y: 200, w: 600, h: 600 };
        const unrelated = { ...frame, id: 'unrelated', x: 2000 };
        const view = canvas([frame, inner, unrelated, member]);

        expect(emptyCanvasGroupIds(view, new Set(['member']))).toEqual(['frame', 'inner']);
        expect(emptyCanvasGroupIds(view, new Set())).toEqual([]);
    });

    test.each(['text', 'line'] as const)('a frame containing only a %s remains occupied', (kind) => {
        const content: Partial<Pick<ProjectCanvasView, 'texts' | 'lines'>> =
            kind === 'text'
                ? { texts: [{ id: 'text', x: 500, y: 500, text: 'Keep', size: 16 }] }
                : { lines: [{ id: 'line', x: -100, y: 500, endX: 1100, endY: 500, stroke: 'red', strokeWidth: 2, strokeStyle: 'solid' }] };
        const view = canvas([frame, member], content);

        expect(emptyCanvasGroupIds(view, new Set(['member']))).toEqual([]);
        expect(emptyCanvasGroupIds(view, new Set(['member', kind]))).toEqual(['frame']);
    });

    test('collapsed frames use existing remembered members, including ones outside their geometry', () => {
        const collapsed = { ...frame, collapsed: true, h: 40, expandedHeight: 1000, memberIds: ['member', 'missing'] };
        const view = canvas([collapsed, { ...member, x: 2000 }]);

        expect(emptyCanvasGroupIds(view, new Set())).toEqual([]);
        expect(emptyCanvasGroupIds(view, new Set(['member']))).toEqual(['frame']);
    });
});

describe('what goes along with a group', () => {
    const line = { id: 'line', x: 300, y: 300, endX: 500, endY: 300, stroke: 'ink', strokeWidth: 2, strokeStyle: 'solid' } as const;

    test('a line counts by its midpoint, as it does for a frame that reads its members off positions', () => {
        expect(canvasGroupItems(canvas([frame], { lines: [line] }))).toEqual([frame, { id: 'line', x: 400, y: 300 }]);
    });

    test('a named group brings its nested and collapsed groups and all they hold, texts and lines included', () => {
        const inner: ProjectNode = { ...frame, id: 'inner', x: 100, y: 100, w: 600, h: 600 };
        const folded: ProjectNode = { ...frame, id: 'folded', x: 3000, y: 0, w: 400, h: 40, collapsed: true, expandedHeight: 400, memberIds: ['far'] };
        const outer: ProjectNode = { ...frame, id: 'outer', w: 5000, h: 5000, memberIds: ['inner', 'folded'] };
        const view = canvas([outer, inner, folded, member, { ...member, id: 'far', x: 9000 }, { ...member, id: 'loose', x: 20000 }], {
            texts: [{ id: 'text', x: 200, y: 200, text: 'Held', size: 16 }],
            lines: [line]
        });

        expect([...withHeldIds(view, ['outer'])].sort()).toEqual(['far', 'folded', 'inner', 'line', 'member', 'outer', 'text']);
        expect([...withHeldIds(view, ['member', 'loose'])]).toEqual(['member', 'loose']);
    });

    test('a cycle a hand-edited file holds ends at the first repeat', () => {
        const first: ProjectNode = { ...frame, id: 'first', memberIds: ['second'] };
        const second: ProjectNode = { ...frame, id: 'second', memberIds: ['first', 'member'] };
        expect([...withHeldIds(canvas([first, second, member]), ['first'])].sort()).toEqual(['first', 'member', 'second']);
    });
});

describe('joining the group under a new node', () => {
    const inner: ProjectNode = { ...frame, id: 'inner', x: 200, y: 200, w: 600, h: 600, memberIds: [], membersListed: true };
    const outer: ProjectNode = { ...frame, memberIds: ['inner'] };

    test('a node joins the smallest frame its center stands in, and only that one', () => {
        const nodes = joinGroupUnder(canvas([outer, inner, member]), 'member');

        expect(nodes.find((node) => node.id === 'inner')?.memberIds).toEqual(['member']);
        expect(nodes.find((node) => node.id === 'frame')?.memberIds).toEqual(['inner']);
    });

    test('a frame that reads its members off positions is left as it is, and so is a frame out of sight', () => {
        const geometric = { ...inner, memberIds: undefined };
        const folded = { ...frame, collapsed: true, memberIds: ['inner'] };

        expect(joinGroupUnder(canvas([geometric, member]), 'member')).toEqual([geometric, member]);
        expect(joinGroupUnder(canvas([folded, inner, member]), 'member')).toEqual([folded, inner, member]);
    });

    test('a group never joins a group it holds', () => {
        const holder = { ...frame, id: 'holder', x: 300, y: 300, w: 400, h: 400, memberIds: [], membersListed: true };
        const big = { ...frame, id: 'big', memberIds: ['holder'] };

        expect(joinGroupUnder(canvas([holder, big]), 'big')).toEqual([holder, big]);
    });
});

describe('joining a named group', () => {
    test('a node is written into the group it was put with and out of the one that held it, wherever it stands', () => {
        const held: ProjectNode = { ...frame, memberIds: ['member'] };
        const other: ProjectNode = { ...frame, id: 'other', x: 5000, memberIds: [], membersListed: true };
        const nodes = joinGroup(canvas([held, other, member]), 'member', 'other');

        expect(nodes.find((node) => node.id === 'frame')?.memberIds).toEqual([]);
        expect(nodes.find((node) => node.id === 'other')?.memberIds).toEqual(['member']);
    });
});

describe('groups grown around their members', () => {
    const tight: ProjectNode = { ...frame, x: 0, y: 0, w: 400, h: 400, memberIds: ['member'] };
    const containers = new Map([['member', 'frame']]);

    test('a frame grows on the side its member sticks out of, with the room a group keeps, and never shrinks', () => {
        const right = { ...member, x: 100, y: 100, w: 600, h: 100 };
        const above = { ...member, x: 100, y: -200, w: 100, h: 100 };
        const frameOf = (grown: ProjectNode) => groupsGrownAround(canvas([tight, grown]), ['member'], containers)[0];

        expect(frameOf(right)).toMatchObject({ x: 0, y: 0, w: 100 + 600 + GROUP_PADDING, h: 400 });
        expect(frameOf(above)).toMatchObject({ x: 0, y: -200 - GROUP_PADDING - GROUP_HEADER, w: 400, h: 400 + 200 + GROUP_PADDING + GROUP_HEADER });
        expect(frameOf({ ...member, x: 100, y: 100 })).toEqual(tight);
    });

    test('a group inside a group grows first, then the one around it', () => {
        const outer: ProjectNode = { ...frame, id: 'outer', x: -100, y: -100, w: 600, h: 600, memberIds: ['frame'] };
        const wide = { ...member, x: 100, y: 100, w: 900, h: 100 };
        const nodes = groupsGrownAround(canvas([outer, tight, wide]), ['member'], new Map([...containers, ['frame', 'outer']]));
        const inner = nodes.find((node) => node.id === 'frame')!;

        expect(inner.w).toBe(100 + 900 + GROUP_PADDING);
        expect(nodes.find((node) => node.id === 'outer')!.w).toBe(inner.x + inner.w + GROUP_PADDING + 100);
    });

    test('a collapsed group keeps its header and grows the height it opens to', () => {
        const folded: ProjectNode = { ...tight, collapsed: true, h: 40, expandedHeight: 400 };
        const tall = { ...member, x: 100, y: 100, w: 100, h: 900 };

        expect(groupsGrownAround(canvas([folded, tall]), ['member'], containers)[0]).toMatchObject({ h: 40, expandedHeight: 100 + 900 + GROUP_PADDING });
    });

    test('a frame that reads its members off positions grows too, but stays as it is where growing would take in another node', () => {
        const geometric: ProjectNode = { ...tight, memberIds: undefined };
        const wide = { ...member, x: 100, y: 100, w: 900, h: 100 };
        const bystander: ProjectNode = { ...member, id: 'bystander', x: 700, y: 300, w: 100, h: 100 };

        expect(groupsGrownAround(canvas([geometric, wide]), ['member'], containers)[0]!.w).toBe(100 + 900 + GROUP_PADDING);
        expect(groupsGrownAround(canvas([geometric, wide, bystander]), ['member'], containers)[0]).toEqual(geometric);
    });
});

describe('canvas group membership', () => {
    test('deep groups hold their contents and disappear together when the last note leaves', () => {
        const depth = 12_000;

        const groups = Array.from({ length: depth }, (_, index) => ({
            ...frame,
            id: String(index),
            collapsed: index === 0,
            memberIds: [index === depth - 1 ? member.id : String(index + 1)]
        }));

        const nodes = [...groups, member];
        const ids = nodes.map((node) => node.id);

        expect([...heldIds(nodes, nodes, ['0'])]).toEqual(ids.slice(1));
        expect([...hiddenIds(nodes, nodes)]).toEqual(ids.slice(1));
        expect(emptyCanvasGroupIds(canvas(nodes), new Set([member.id]))).toEqual(ids.slice(0, -1));
    });

    test('collapsed groups can hide one another without holding the selection itself', () => {
        const first = { ...frame, collapsed: true, memberIds: ['inner', member.id] };
        const second = { ...frame, id: 'inner', collapsed: true, memberIds: [first.id] };
        const nodes = [first, second, member];

        expect([...hiddenIds(nodes, nodes)]).toEqual([second.id, member.id, first.id]);
        expect([...heldIds(nodes, nodes, [first.id, second.id])]).toEqual([member.id]);
    });

    test('lists follow canvas order and skip duplicates and missing members', () => {
        const other = { ...member, id: 'other' };
        const group = { ...frame, memberIds: [other.id, 'missing', member.id, other.id] };
        const nodes = [group, member, other];

        expect([...heldIds(nodes, nodes, [group.id])]).toEqual([member.id, other.id]);
        expect([...containerIds(nodes)]).toEqual([
            [member.id, group.id],
            [other.id, group.id]
        ]);
    });
});
