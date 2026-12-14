import { ToolRefusal } from '@adecore/agents/context';
import type { ActionHandlers, ActionName } from '@ruimte/actions';
import { edgeKindCounts, edgeKindOf, isCanvasView, withItemsOnView, type EdgeKindCounts, type ProjectCanvasView } from '@ruimte/contracts';
import { canvasLines, canvasNamed } from '../canvas/canvases.ts';
import { isChatView } from '../canvas/chat-view.ts';
import { nodeLines } from '../canvas/nodes.ts';
import { agentCallOf, type ServerActionContext } from './context.ts';
import { mayColor } from './node-actions.ts';

/* What a cut line takes from an agent, said per kind as the confirmation a person reads says it. */
const LINE_LOSS: Record<keyof EdgeKindCounts, string> = {
    context: 'the agent no longer reads the other end',
    target: 'the agent no longer operates that page or device',
    origin: 'only the drawing goes, the task runs on',
    other: 'the line goes'
};

function itemIds(view: ProjectCanvasView): Set<string> {
    return new Set([...view.nodes, ...view.texts, ...(view.lines ?? [])].map((item) => item.id));
}

/*
 * An agent moves items to another canvas through the one rule a person's Move to runs (`withItemsOnView`),
 * in one write, so every id and session stays. What a person confirms an agent cannot, so it is refused
 * instead: a line that would go, unless `dropLines` says so up front, and a move between the shared and
 * the private file, which only a person's save decides. That refusal never says which of the two canvases
 * is shared: no tool tells an agent that.
 */
export const moveActions: ActionHandlers<ServerActionContext> = {
    'canvas.moveToView': async ({ viewId, ids, targetViewId, newViewName, dropLines }, call) => {
        const { host, place } = call.context;
        const caller = agentCallOf(call);

        if (targetViewId === null || newViewName !== null) {
            throw new ToolRefusal('view-required', 'An agent moves items to a canvas the project has; view_new makes a new one first');
        }

        return host.projects.mutate(place.projectId, (content, { shared }) => {
            const source = canvasNamed(content, viewId);
            const target = canvasNamed(content, targetViewId);
            const present = itemIds(source);
            const missing = [...new Set(ids)].filter((id) => !present.has(id));

            if (missing.length > 0) {
                const elsewhere = missing.flatMap((id) => {
                    const holder = content.views.filter(isCanvasView).find((view) => itemIds(view).has(id));

                    return holder === undefined ? [] : [`on\t${id}\t${holder.id}\tname that canvas with view`];
                });

                throw new ToolRefusal('unknown-node', `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not on ${source.id}`, [
                    ...elsewhere,
                    ...nodeLines(source)
                ]);
            }

            if (target.id === source.id) {
                throw new ToolRefusal(
                    'same-view',
                    `${ids.join(', ')} already ${ids.length === 1 ? 'stands' : 'stand'} on ${source.id}; name another canvas`,
                    canvasLines(content)
                );
            }

            const move = withItemsOnView(content.views, source.id, ids, { viewId: target.id });

            if (move === null) {
                throw new ToolRefusal('not-movable', `${ids.join(', ')} cannot move from ${source.id} to ${target.id}`, canvasLines(content));
            }

            const chatView = isChatView(content, caller.caller);
            const going = new Set([...move.nodeIds, ...move.textIds, ...move.lineIds]);
            const mayMove = (item: { id: string }): boolean => mayColor(source, item, caller, chatView);
            // A text and a drawn line stand under the same rule as a node, so a person's own are not an agent's to take.
            const out = [...source.nodes, ...source.texts, ...(source.lines ?? [])].find((item) => going.has(item.id) && !mayMove(item));

            if (out !== undefined) {
                const isNode = source.nodes.some((node) => node.id === out.id);
                // An id the caller never gave needs saying where it came from.
                const what = ids.includes(out.id) ? out.id : `${out.id}, which a group you named holds,`;

                throw new ToolRefusal(
                    'not-linked',
                    isNode
                        ? `${what} is a node you did not make and no line or # joins you to it, so you cannot move it`
                        : `${what} is a text or a drawn line that no line or # joins you to, so you cannot move it`,
                    [...nodeLines(source, { takes: mayMove }), ...(isNode ? [`see\tlink_new to ${out.id}\tdraws the line this needs`] : [])]
                );
            }

            // After the rights, so the answer says nothing about canvases to a caller that may move none of this.
            if (shared.includes(source.id) !== shared.includes(target.id)) {
                throw new ToolRefusal(
                    'crosses-sharing',
                    `${source.id} and ${target.id} are not in the same project file; only a person moves items between the shared and the private file`
                );
            }

            if (move.droppedEdges.length > 0 && dropLines !== true) {
                throw new ToolRefusal(
                    'drops-lines',
                    `Moving ${ids.join(', ')} cuts ${move.droppedEdges.length} ${move.droppedEdges.length === 1 ? 'line' : 'lines'} to what stays on ${source.id}`,
                    [
                        ...move.droppedEdges.map((edge) => `line\t${edge.id}\t${edge.from}\t${edge.to}\t${edgeKindOf(edge)}\t${LINE_LOSS[edgeKindOf(edge)]}`),
                        'drop_lines\ttrue\tmoves them anyway and removes these lines',
                        'nodes\twith the other ends\tmoves the lines along'
                    ]
                );
            }

            const output = {
                viewId: source.id,
                view: source.name,
                targetViewId: target.id,
                target: target.name,
                created: false,
                movedIds: [...going],
                droppedEdges: edgeKindCounts(move.droppedEdges)
            };

            if (call.dryRun === true) {
                return { content: null, result: { output } };
            }

            return { content: { ...content, views: move.views }, result: { output } };
        });
    }
};

export const movePreviews: readonly ActionName[] = ['canvas.moveToView'];
