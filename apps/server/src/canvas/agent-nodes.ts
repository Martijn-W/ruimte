import { ToolRefusal } from '@adecore/agents/context';
import { spellsOutMembers, type AgentKind, type ProjectCanvasView, type ProjectNode, type RuntimeMode } from '@ruimte/contracts';
import { field, orNote } from '../agent-calls/host.ts';
import { MAX_LINKS } from './links.ts';
import type { placeInGroup, Rect } from './placement.ts';

interface AgentNodeSpec {
    id: string;
    chat: boolean;
    kind: AgentKind;
    /* The CLI's name, which titles the node when the agent chose none. */
    kindName: string;
    title: string | undefined;
    rect: Rect;
    cwd: string | undefined;
    /* Terminal only: the mode its CLI starts in, kept on the node so a reload starts it the same way. */
    runtimeMode?: RuntimeMode;
    /* The account of the CLI on this machine, kept on the node so a reload starts it under the same one. */
    account?: string;
}

/* The node a person's own click would have made: titled after the CLI, and a chat fixed to it, so
   its composer shows a badge instead of a model picker (`addAgentNode` in the client). */
export function agentNode(spec: AgentNodeSpec): ProjectNode {
    return {
        id: spec.id,
        kind: spec.chat ? 'chat' : 'terminal',
        title: spec.title ?? spec.kindName,
        // A title the agent chose is not one the session may rename, the rule a person's typing follows.
        ...(spec.title === undefined ? {} : { titleSource: 'user' as const }),
        ...spec.rect,
        provider: spec.kind,
        ...(spec.chat ? { providerFixed: true } : {}),
        ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
        ...(spec.account === undefined ? {} : { account: spec.account }),
        ...(spec.chat || spec.runtimeMode === undefined ? {} : { runtimeMode: spec.runtimeMode })
    };
}

export function groupLines(canvas: ProjectCanvasView): string[] {
    return orNote(
        canvas.nodes.filter((node) => node.kind === 'group').map((node) => `group\t${node.id}\t${field(node.title)}`),
        `${canvas.id} has no groups on it yet; team opens one of its own, and a person groups nodes on the canvas`
    );
}

/* The group as it has to become: big enough for what was put in it, and naming it once it spells out its members. */
export function grownGroup(group: ProjectNode, placement: ReturnType<typeof placeInGroup> | null, memberId: string): ProjectNode {
    if (!placement) {
        return group;
    }
    const collapsed = group.collapsed === true;
    return {
        ...group,
        w: placement.grown.w,
        // While it is collapsed its own height is the header; the height it opens to is what grew.
        ...(collapsed ? { expandedHeight: placement.grown.h } : { h: placement.grown.h }),
        ...(spellsOutMembers(group) ? { memberIds: [...(group.memberIds ?? []), memberId] } : {})
    };
}

export function readsOf(ids: readonly string[] | null): string[] {
    const reads = [...new Set(ids ?? [])];
    if (reads.length > MAX_LINKS) {
        throw new ToolRefusal('too-many-links', `reads names ${reads.length} nodes and at most ${MAX_LINKS} may be linked at once`);
    }
    return reads;
}
