import { ToolRefusal } from '@adecore/agents/context';
import type { ActionHandlers, ActionOutput } from '@ruimte/actions';
import {
    canvasContextSources,
    deriveProjectContextSources,
    isCanvasView,
    type BrowserDriveAction,
    type BrowserPageState,
    type ContextSource,
    type ProjectCanvasView,
    type ProjectNode
} from '@ruimte/contracts';
import { field, orNote, referencedBy, type CanvasHost } from '../agent-calls/host.ts';
import type { BrowserDriveHost } from '../browser/agent-host.ts';
import type { DriveOutcome } from '../browser/drive.ts';
import { arrangedCanvas, isChatView, notOnView, viewRequired } from '../canvas/chat-view.ts';
import { checkUrl } from '../canvas/nodes.ts';
import { refuseOtherMachine } from '../canvas/remote-node.ts';
import { hostService, type ServerActionContext } from './context.ts';

/* Where a page is now when somebody holds it, else the address stored on its node. Reading it wakes nobody. */
async function addressOf(host: CanvasHost, id: string, stored: string | undefined): Promise<string | undefined> {
    const outcome = await host.browsers?.drive(id, { kind: 'state' });
    return outcome?.state?.url ? outcome.state.url : stored;
}

/* Every browser node this caller may drive, for a refusal that offers what the next call takes. */
async function browserLines(host: CanvasHost, sources: readonly ContextSource[], empty: string): Promise<string[]> {
    return orNote(
        await Promise.all(
            sources
                .filter((source) => source.kind === 'browser')
                .map(async (source) => `browser\t${source.id}\t${field(source.title)}\t${field((await addressOf(host, source.id, source.text)) ?? '')}`)
        ),
        empty
    );
}

/* What to say when the caller may drive no browser node at all, by where it stands. */
function noBrowserNote(callerCanvas: string | null, chatView: boolean, arranged: ProjectCanvasView | null): string {
    if (arranged !== null) {
        return `${arranged.id} has no browser node; node_new browser url U view ${arranged.id} puts one there`;
    }
    if (chatView) {
        return 'A chat view drives the browser nodes of a canvas it names with view; node_list view <id> lists them';
    }
    return callerCanvas === null
        ? 'No browser node is linked to you, and none can be: you are a view of your own, and a line only runs between two nodes of one canvas'
        : 'No browser node is linked to you; link_new to <id> draws the line to one on your canvas';
}

/*
 * What gets a caller a page it may drive. A line only runs between two nodes of one canvas, so for
 * a page on another canvas that line is no answer, and a page of its own beside it is.
 */
function lineLines(id: string, url: string | undefined, callerCanvas: string | null, pageCanvas: string): string[] {
    if (callerCanvas === null) {
        return [
            `note\t${id} stands on ${pageCanvas}, and you are a view of your own: a line only runs between two nodes of one canvas, so no page can be linked to you`
        ];
    }
    if (callerCanvas === pageCanvas) {
        return [`see\tlink_new to ${id}\tdraws it`];
    }
    return [
        `note\t${id} stands on ${pageCanvas} and you on ${callerCanvas}, and a line only runs between two nodes of one canvas`,
        `see\tnode_new browser url ${url ?? '<url>'}\topens a page of your own on your canvas, with the line to it drawn`
    ];
}

/*
 * The node an action works on. A browser node of this project, with a line between it and the
 * caller: the same line a read takes, since driving a page and reading it are one permission, or a
 * `#` a person pointed the caller at it with. A chat view has no lines, and drives any page of the
 * canvas it names instead.
 */
async function targetOf({ host, place, extension }: ServerActionContext, caller: string, id: string, viewId: string | null | undefined): Promise<ProjectNode> {
    const content = await host.projects.read(place.projectId);
    const chatView = isChatView(content, caller);
    const arranged = arrangedCanvas(content, caller, viewId);
    const sources = arranged === null ? (deriveProjectContextSources(content.views, null).get(caller) ?? []) : canvasContextSources(arranged);
    const lines = (): Promise<string[]> => browserLines(host, sources, noBrowserNote(place.canvasId, chatView, arranged));
    const canvas = content.views.filter(isCanvasView).find((view) => view.nodes.some((candidate) => candidate.id === id));
    const node = canvas?.nodes.find((candidate) => candidate.id === id);
    if (!canvas || !node) {
        throw new ToolRefusal('unknown-node', `${id} is not a node of this project`, await lines());
    }
    refuseOtherMachine(host, id);
    if (arranged !== null && arranged.id !== canvas.id) {
        throw notOnView(id, canvas, arranged, `browser_state ${id}`);
    }
    if (node.kind !== 'browser') {
        throw new ToolRefusal('not-a-browser', `${id} is a ${node.kind} node, and only a browser node has a page to drive`, await lines());
    }
    if (extension !== true && !sources.some((source) => source.id === id) && !referencedBy(host, caller, id)) {
        if (chatView) {
            throw viewRequired(id, canvas, `browser_state ${id}`);
        }
        throw new ToolRefusal('not-linked', `No line runs between you and ${id}, and that line is what lets you drive its page`, [
            ...lineLines(id, await addressOf(host, id, node.url), place.canvasId, canvas.id),
            ...(await lines())
        ]);
    }
    return node;
}

function driverOf(context: ServerActionContext): BrowserDriveHost {
    return hostService(context, 'browsers', 'unavailable', 'This machine cannot drive a page');
}

function pageOf(state: BrowserPageState | null): ActionOutput<'browser.inspect'>['page'] {
    return state === null ? null : { url: state.url, title: state.title, loading: state.loading, canGoBack: state.canGoBack, canGoForward: state.canGoForward };
}

/* Where the page stands after the drive; nobody holding it is an answer, never an error. */
function outcomeOf(nodeId: string, outcome: DriveOutcome | null): ActionOutput<'browser.inspect'> {
    return outcome === null
        ? { nodeId, open: false, page: null, error: null }
        : { nodeId, open: true, page: pageOf(outcome.state), error: outcome.error ?? outcome.state?.error ?? null };
}

/*
 * Only what the page's address and its own history do: a click, a keystroke and a scroll stay a
 * person's, so no action here takes one.
 */
async function drive(context: ServerActionContext, caller: string, nodeId: string, viewId: string | null | undefined, action: BrowserDriveAction) {
    await targetOf(context, caller, nodeId, viewId);
    return { output: outcomeOf(nodeId, await driverOf(context).drive(nodeId, action)) };
}

export const browserActions: ActionHandlers<ServerActionContext> = {
    'browser.inspect': async ({ nodeId, viewId }, { actor, context }) => drive(context, actor.id, nodeId, viewId, { kind: 'state' }),
    'browser.back': async ({ nodeId, viewId }, { actor, context }) => drive(context, actor.id, nodeId, viewId, { kind: 'back' }),
    'browser.forward': async ({ nodeId, viewId }, { actor, context }) => drive(context, actor.id, nodeId, viewId, { kind: 'forward' }),
    'browser.stop': async ({ nodeId, viewId }, { actor, context }) => drive(context, actor.id, nodeId, viewId, { kind: 'stop' }),
    'browser.reload': async ({ nodeId, viewId, hard }, { actor, context }) => drive(context, actor.id, nodeId, viewId, { kind: 'reload', ignoreCache: hard }),
    'browser.navigate': async ({ nodeId, viewId, url }, { actor, context }) => {
        const checked = checkUrl(url);
        const node = await targetOf(context, actor.id, nodeId, viewId);
        if (!node.url) {
            /* The same step a person takes from the splash: an address on an empty node is what makes
               it a page, so it belongs in the project and not only in whatever client is looking. */
            await context.host.projects.mutate(context.place.projectId, (content) => ({
                content: {
                    ...content,
                    views: content.views.map((view) =>
                        isCanvasView(view)
                            ? { ...view, nodes: view.nodes.map((candidate) => (candidate.id === nodeId ? { ...candidate, url: checked } : candidate)) }
                            : view
                    )
                },
                result: undefined
            }));
            return { output: { nodeId, open: false, page: null, error: null, assigned: { url: checked, title: node.title } } };
        }
        const outcome = await driverOf(context).drive(nodeId, { kind: 'go', url: checked });
        return { output: { ...outcomeOf(nodeId, outcome), assigned: null } };
    },
    'browser.screenshot': async ({ nodeId, viewId }, { actor, context }) => {
        await targetOf(context, actor.id, nodeId, viewId);
        const outcome = await driverOf(context).shot(nodeId);
        if (outcome === null) {
            return { output: { nodeId, open: false, page: null, error: null, path: null } };
        }
        if (outcome.path === null) {
            throw new ToolRefusal('shot-failed', outcome.error ?? 'The page could not be photographed');
        }
        return { output: { nodeId, open: true, page: pageOf(outcome.state), error: outcome.state?.error ?? null, path: outcome.path } };
    }
};
