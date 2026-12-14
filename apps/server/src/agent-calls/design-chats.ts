import { ToolRefusal } from '@adecore/agents/context';
import {
    deriveNodeTitle,
    designPlaces,
    isCanvasView,
    isDesignView,
    lineEndOf,
    type DesignChat,
    type DesignPlace,
    type ProjectContent,
    type ProjectView
} from '@ruimte/contracts';

/* The design of this id, a view of its own or a node on a canvas; null for any other id. */
export function designNamed(content: Pick<ProjectContent, 'views'>, id: string): DesignPlace | null {
    return designPlaces(content.views).find((design) => design.id === id) ?? null;
}

/* The views with `chat` as a further chat of the design `designId`, wherever that design stands. */
export function withDesignChat(views: readonly ProjectView[], designId: string, chat: DesignChat): ProjectView[] {
    return views.map((view) => {
        if (view.id === designId && isDesignView(view)) {
            return { ...view, chats: [...(view.chats ?? []), chat] };
        }

        if (!isCanvasView(view)) {
            return view;
        }

        return {
            ...view,
            nodes: view.nodes.map((node) => (node.id === designId && node.kind === 'design' ? { ...node, chats: [...(node.chats ?? []), chat] } : node))
        };
    });
}

/* The views without the further chat of this id, from whichever design holds it. */
export function withoutDesignChat(views: readonly ProjectView[], chatId: string): ProjectView[] {
    const without = (chats: readonly Record<string, unknown>[]): Record<string, unknown>[] => chats.filter((chat) => chat.id !== chatId);

    return views.map((view) => {
        if (isDesignView(view) && view.chats !== undefined) {
            return { ...view, chats: without(view.chats) };
        }

        if (!isCanvasView(view)) {
            return view;
        }

        return {
            ...view,
            nodes: view.nodes.map((node) => (node.kind === 'design' && node.chats !== undefined ? { ...node, chats: without(node.chats) } : node))
        };
    });
}

/*
 * Whether the caller may start a chat in this design: a person pointed it there with `#`, it is a chat of that design
 * itself, or a line runs between it and the design's node. A `#` to the canvas the node stands on is no write in it.
 */
export function reachesDesign(content: Pick<ProjectContent, 'views'>, design: DesignPlace, caller: string, referenced: (id: string) => boolean): boolean {
    if (referenced(design.id) || design.chats.some((chat) => chat.id === caller)) {
        return true;
    }

    const canvas = design.canvasId === null ? undefined : content.views.find((view) => view.id === design.canvasId);

    if (canvas === undefined || !isCanvasView(canvas)) {
        return false;
    }

    const end = lineEndOf(canvas.nodes, caller);

    return canvas.edges.some((edge) => (edge.from === end && edge.to === design.id) || (edge.to === end && edge.from === design.id));
}

/* What of an `agent_start` call decides whether it may start a further chat in a design. */
export interface DesignChatStart {
    /* Whether Voice or an extension starts it, which a design start never takes, as `design` does not. */
    bounded: boolean;
    terminal: boolean;
    chat: boolean;
    /* Whether `project` named another project. */
    elsewhere: boolean;
    /* Every field that places, roots or moves the agent somewhere a design chat never stands. */
    placing: Record<'beside' | 'group' | 'reads' | 'cwd' | 'worktree' | 'branch' | 'base' | 'machine' | 'design', boolean>;
}

export function refuseDesignChatStart(start: DesignChatStart): void {
    if (start.bounded) {
        throw new ToolRefusal('design-needs-chat-opener', 'A further chat of a design is started by a chat; you have none, so a person starts it there');
    }

    if (start.terminal || !start.chat) {
        throw new ToolRefusal('design-needs-chat', 'A design holds only chats; leave out terminal and pick a cli with a chat');
    }

    if (start.elsewhere) {
        throw new ToolRefusal('cross-project-refused', 'A further chat of a design starts only in your own project; leave out project');
    }

    const placing = Object.entries(start.placing)
        .filter(([, given]) => given)
        .map(([field]) => field);

    if (placing.length > 0) {
        throw new ToolRefusal(
            'design-chat-place',
            `A further chat of a design works on its folder and stands in no place of its own; leave out ${placing.join(' and ')}`
        );
    }
}

/*
 * The name a further chat of a design starts with. A name the caller gave stays; one from its prompt is
 * replaced by what its CLI calls the session; without either it goes by its CLI and its place in the design.
 */
export function designChatName(
    design: DesignPlace,
    providerName: string,
    title: string | null,
    prompt: string | null
): Pick<DesignChat, 'name' | 'titleSource'> {
    if (title !== null) {
        return { name: title, titleSource: 'user' };
    }

    const derived = prompt === null ? null : deriveNodeTitle(prompt);

    return derived === null ? { name: `${providerName} ${design.chats.length + 1}` } : { name: derived, titleSource: 'auto' };
}
