import type { ComponentType, ReactElement } from 'react';

/**
 * Why a call came back without its answer. `permission-denied`: the manifest does not ask for the permission. `no-project`: no
 * project with a folder is open. `no-canvas`: no canvas is in front. `not-found`: what it names is not there. `outside-project`: a
 * path leaves the project folder. `refused`: the machine or the person said no. `limit`: too many calls in a while. `timeout`: no
 * answer in time. `unavailable`: the machine, or `server/`, cannot answer now. `failed`: anything else, with its message.
 */
export type ExtensionErrorCode =
    | 'permission-denied'
    | 'no-project'
    | 'no-canvas'
    | 'not-found'
    | 'outside-project'
    | 'refused'
    | 'limit'
    | 'timeout'
    | 'unavailable'
    | 'failed';

/**
 * What a call that can fail answers: its value, or why not. Only a wrong argument throws. A call with nothing to answer,
 * a `Result<void>`, answers `{ ok: true, value: undefined }` with the key `value` there.
 */
export type Result<Value, Code extends string = ExtensionErrorCode> = { ok: true; value: Value } | { ok: false; error: { code: Code; message: string } };

/** A value as it crosses to the machine and back. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json | undefined };

/** What a method of `server/` answers once it crossed as JSON: `undefined`, and so a method that returns nothing, arrives as `null`. */
export type Returned<Value> = Value extends undefined | void ? null : Value;

/** A component is always handed over as a lazy import: `() => import('./Panel')`. */
export type LazyComponent<Props = {}> = () => Promise<{ default: ComponentType<Props> }>;
export type Surface<Props = {}> = { component: LazyComponent<Props> } | { frame: string };

export interface PanelHandle<Params = void> {
    open(params: Params): void;
    close(): void;
    setBadge(text: string | null): void;
    setTitle(title: string): void;
}

export interface NodeRef {
    id: string;
}

export interface ViewRef {
    id: string;
}

export interface ProjectRef {
    id: string;
}

/** `icon` names a Lucide icon. Without one, a surface shows the extension's `assets/icon.svg`. */
export function definePanel<Params = void>(
    panel: { id: string; title: string; icon?: string; minWidth?: number } & Surface<{ params: Params | undefined }>
): PanelHandle<Params>;
export function defineSidebarCard(card: { id: string; title: string; component: LazyComponent }): void;
/** `params` is kept with the view in the project, so it is JSON. A view opened without them, as `New <title>` opens it, gets undefined. */
export function defineView<Params = Json>(
    view: { id: string; title: string; icon?: string } & Surface<{ params: Params | undefined }>
): {
    open(params?: Params): void;
};
export function defineNode<Data = Json>(
    node: {
        id: string;
        title: string;
        icon?: string;
        size?: { width: number; height: number };
        initialData?: Data;
        dataVersion?: number;
        /** `stored` is what an older `dataVersion` kept, which only the extension knows the shape of. */
        migrate?: (stored: Json, fromVersion: number) => Data;
        /** Where "Add" shows. By default the Extensions submenu of the canvas menu, at the spot clicked, and the command palette. */
        addFrom?: Partial<Slots>;
    } & Surface
): void;
/**
 * Over the whole canvas, under Ruimte's own controls such as the minimap in the bottom right. It lets clicks through; set
 * `pointer-events: auto` on what takes them. With `space: 'canvas'` it draws in the canvas's own coordinates instead, over
 * every node, panned and zoomed with them, so a node's `bounds` are where it stands. None of them draws while a node is maximized.
 * On screen, Ruimte marks what stands at the bottom of the canvas with `data-canvas-floor`: `ledge` where something may stand
 * on top, such as the dock, and `wall` where it may only walk up to, such as the minimap and a prompt card. Find them from
 * your own element with `closest('[data-canvas-overlay]')`; one that fades away says so in its opacity.
 *
 * With `space: 'node'` it draws once for every node a collapsed group does not hide, in the canvas's own coordinates, at
 * that node's height in the stack: over the node and under every node in front of it. `node` names the node it is drawn
 * for, and it unmounts when that node goes or a group hides it.
 */
export function defineCanvasOverlay(
    overlay: { id: string; component: LazyComponent; space?: 'screen' | 'canvas' } | { id: string; component: LazyComponent<{ node: NodeRef }>; space: 'node' }
): void;
/** Opens every file with these extensions in your component, with Ruimte's own view one click away. */
export function defineFileViewer(viewer: {
    id: string;
    title: string;
    extensions: string[];
    component: LazyComponent<{ file: FileInfo & { text: string | null } }>;
}): void;
/** Draws a fenced block of this language in a chat and in markdown, on this client. Elsewhere it stays code. */
export function defineMarkdownBlock(block: { language: string; component: LazyComponent<{ source: string }> }): void;
/** Your own UI over the app: Ruimte draws the header with `title` and a close button, and animates it; you draw the body. `open` answers what `close` was given, or null when a person dismissed it. */
export function defineOverlay<Params = void, Answer = void>(overlay: {
    id: string;
    title: string;
    size?: 'sm';
    component: LazyComponent<{ params: Params; close(answer?: Answer): void }>;
}): { open(params: Params): Promise<Answer | null>; close(): void };
/** A call of a tool in a chat, as the thread holds it. */
export interface ToolCall {
    name: string;
    input: Json;
    output: string | null;
    state: string;
}

/** Draws these tools' calls in a chat, by their exact name, instead of the thread's own view. */
export function defineToolResult(result: { id: string; tools: string[]; component: LazyComponent<{ call: ToolCall }> }): void;
/** Rows in the command palette for what a person types. It waits for a pause in the typing; a slow or failing one costs only its own rows. */
export function definePaletteSource(source: {
    id: string;
    title: string;
    search(query: string): Promise<{ id: string; title: string; detail?: string; run(): void }[]>;
}): void;
/** After `/` in a chat. It expands into the prompt, and the person still sends it. */
export function defineSlashCommand(command: { name: string; description: string; run(args: string): string | Promise<string> }): void;
/** Things from outside the project for `#` in a chat. Picking one puts what `read` answers in the prompt. */
export function defineReference(reference: {
    id: string;
    title: string;
    list(): Promise<{ id: string; name: string }[]>;
    read(item: { id: string; name: string }): Promise<string>;
}): void;
/** Opens a changed file with these extensions in your component, with Ruimte's own diff one click away. */
export function defineDiffViewer(viewer: { id: string; title: string; extensions: string[]; component: LazyComponent<{ file: FileInfo; diff: string }> }): void;
/** An icon from your pack, by its path, for files with these extensions. */
export function defineFileIcon(icon: { extensions: string[]; path: string }): void;
/** What a person can ask for by voice, through extension.voiceList and extension.voiceRun. It answers in words. Type `Input` after `parameters`, a JSON Schema. */
export function defineVoiceAction<Input extends object = { [key: string]: Json | undefined }>(action: {
    id: string;
    description: string;
    parameters?: object;
    run(input: Input): string | Promise<string>;
}): void;
/** New from a template, under Extensions in the canvas menu. */
export function defineTemplate(template: {
    id: string;
    title: string;
    icon?: string;
    create(context: BaseContext & { at: { x: number; y: number } }): void | Promise<void>;
}): void;
export function defineCommand(command: { id: string; title: string; run: () => void | Promise<void> }): void;
export interface SettingField {
    key: string;
    type: 'boolean' | 'text' | 'select';
    label: string;
    description?: string;
    default: boolean | string;
    options?: { value: string; label: string }[];
}

/** A section of an extension's settings page: a title over a card of fields, like Ruimte's own settings. */
export interface SettingGroup {
    title?: string;
    description?: string;
    fields: SettingField[];
}

/**
 * Settings of your own component as a section of the settings navigation, beside Ruimte's own, instead of a page under
 * Settings, Extensions. Ruimte gives a section only to the extensions it ships itself; any other extension's page stays
 * under Extensions, and `ruimte extension dev` says so once. `label`, `description` and each row's words are keys of your
 * `locales/`. A row of `search` leads to the `SettingsRow` of your page with that `searchId`.
 */
export interface SettingsSection {
    /** The group of the navigation it stands in. */
    group: 'workspace' | 'ai';
    /** The id of the section of Ruimte it follows, such as `views`; at the end of its group without one, or when Ruimte has none of that id. */
    after?: string;
    /** A Lucide icon; your `assets/icon.svg` without one. */
    icon?: string;
    label: string;
    description: string;
    search?: { id: string; label: string; description: string }[];
}

/**
 * Your own component, or `fields` (one card) or `groups` (a card per group) that Ruimte draws. One call takes one of the three:
 * with `fields` or `groups` beside it, `component` is left out. Read a field with `useSetting`; keys are unique across groups.
 */
export function defineExtensionSettings(
    settings: { component: LazyComponent; keywords?: string[]; section?: SettingsSection } | { fields: SettingField[] } | { groups: SettingGroup[] }
): void;
export function useSetting<Value extends boolean | string>(key: string): Value;
export function useMachine(): { id: string };
export function useTheme(): { side: 'light' | 'dark' };
/** The chat of this id on the machine in front, or null when it has none. */
export function useChat(id: string): ChatSummary | null;
/**
 * Needs `agents.start`, since it opens the chat again when it is not running. A chat of the project in front as Ruimte draws it,
 * its thread and its composer, by the id `agents.start` answered without a `folder`.
 */
export function Chat(props: { id: string }): ReactElement;
/**
 * Needs `files.read`. A file of the project drawn as Ruimte shows it in a document, the same as `host.render` draws a
 * `{ file }`: markdown with its frontmatter, pictures and diagrams, code as a code block, or a picture; an HTML file or
 * one that is no text says it cannot be drawn. It reads the file and its pictures as they are saved, inside the project
 * and with this extension's own permission, wherever it stands: in a surface of the extension, where a picture outside
 * the project or on the web is a placeholder that names it by its alt text, or in a component it hands `host.render` or
 * `host.print`, which wait until it and every picture and diagram in it are drawn and answer what it fails with, such as
 * `outside-project` for such a picture. Without `files.read` it throws in a surface, and a render or print with it
 * answers `permission-denied`. Wrap it in `ThemeScope` of `@ruimte/extension/ui` to draw it in one side of the theme.
 */
export function FileDocument(props: { path: string }): ReactElement;

/** What an agent may do without asking, from asking for everything to asking for nothing. */
export type AgentMode = 'supervised' | 'auto-accept-edits' | 'auto' | 'full-access';

/** Where an agent is, the same word everywhere it shows. */
export type AgentStatus = 'idle' | 'running' | 'needsYou' | 'stopped';

/**
 * What an agent works on, as its node shows it: a turn of its own, agents it handed work to, or only commands it left running.
 * Null while it works on nothing, and while it waits on a person.
 */
export type AgentActivity = 'turn' | 'delegating' | 'background' | null;

export interface AgentInfo {
    /** The CLI it runs on, as `useProviders` names it; null until the chat or the terminal's CLI reported which. */
    provider: string | null;
    account: string | null;
    status: AgentStatus;
    activity: AgentActivity;

    /** It waits on a person, who put that off for a while; `status` stays `needsYou`. */
    snoozed: boolean;

    cwd: string | null;
    branch: string | null;
    worktree: string | null;
}

/** A sub-agent at work for a chat. `node` is the node of a task the chat gave, `paused` while that task waits for a limit to lift. */
export interface SubagentInfo {
    status: 'running' | 'paused';
    node: NodeRef | null;
}

/** A chat on the machine, as `chats.list` answers it. Its id is the id of its node. */
export interface ChatSummary {
    id: string;
    provider: string;
    status: AgentStatus;
    model: string | null;
    cwd: string;
}

export interface NodeInfo {
    id: string;
    kind: string;
    title: string;
    color: NodeColor | null;
    bounds: { x: number; y: number; width: number; height: number };
    groupId: string | null;

    /** A collapsed group hides it. It is on the canvas but not drawn. */
    hidden: boolean;

    viewId: string;
    machine: string | null;
    linkedTo: string[];
    agent?: AgentInfo;
    path?: string;
    url?: string;
    extension?: { id: string; type: string };
}

export interface FileInfo {
    path: string;
    name: string;
    extension: string;
}

/** What every slot, action and widget is told. */
export interface BaseContext {
    project: { id: string; name: string; folder: string | null };
    view: { id: string; kind: string; name: string } | null;
    machine: { id: string };
    theme: 'light' | 'dark';
}

/** `false` hides it, `true` shows it, an object also changes what it shows there. */
export type SlotAnswer = boolean | { title?: string; icon?: string; disabled?: boolean | string; badge?: string; order?: number };
export type Slot<Context> = true | ((context: BaseContext & Context) => SlotAnswer);

/** What each place tells. */
export interface SlotContexts {
    selectionBar: { nodes: NodeInfo[] };
    nodeHeader: { node: NodeInfo };
    /** `nodes` is the selection if the node is in it. */
    nodeMenu: { node: NodeInfo; nodes: NodeInfo[] };
    canvasMenu: { at: { x: number; y: number } };
    lineMenu: { from: NodeInfo; to: NodeInfo };
    viewToolbar: {};
    viewMenu: { target: { id: string; kind: string } };
    panelHeader: { panel: string };
    commandPalette: { nodes: NodeInfo[] };
    projectMenu: {};
    sidebarFooter: {};
    editorStatusBar: { file: FileInfo };
    sidebarRow: { node: NodeInfo };
    tabMenu: { target: { id: string } };
    emptyCanvas: {};
    startScreen: {};
    projectBanner: {};
    threadHeader: { chat: { id: string }; node: NodeInfo };
    emptyThread: { chat: { id: string } };
    toolActions: { chat: { id: string }; tool: ToolCall };
    fileRowBadge: { file: FileInfo };
    fileBreadcrumb: { file: FileInfo };
    terminalMenu: { node: NodeInfo };
    browserMenu: {};
    textMenu: { text: { id: string } };
    noteToolbar: { node: NodeInfo };
    routineMenu: { routine: { id: string } };
    composer: { chat: { id: string }; node: NodeInfo };
    messageActions: { chat: { id: string }; message: { id: string; kind: 'user' | 'assistant'; text: string } };
    fileMenu: { file: FileInfo; files: FileInfo[] };
    editorToolbar: { file: FileInfo };
    editorMenu: { file: FileInfo; files: FileInfo[] };
    diffToolbar: { repository: string };
    terminalToolbar: { node: NodeInfo };
    browserToolbar: { node: NodeInfo; url: string };
    /**
     * Beside a chat or a terminal open as a view of its own: over the top edge of a chat's composer, in a terminal's bar. A
     * widget here draws as it is, with nothing around it. `composer` is where the composer's card lies in the widget's box,
     * in whole pixels: its top edge, its right edge from the right of the box, and its width. Null for a terminal, or while
     * the card is not there.
     */
    viewAccessory: { target: { id: string; kind: 'chat' | 'terminal' }; composer: { top: number; right: number; width: number } | null };
}

export type SlotName = keyof SlotContexts;
export type Slots<Place extends SlotName = SlotName> = { [Key in Place]: Slot<SlotContexts[Key]> };
export type ContextOf<Place extends SlotName> = { [Key in Place]: BaseContext & SlotContexts[Key] }[Place];

/** Runs the action from code, with what its `run` reads beside the context of the window in front. */
export interface ActionHandle<Context extends object = object> {
    run(context?: Partial<BaseContext> & Partial<Context>): Promise<void>;
    useRunning(): boolean;
}

/**
 * While `run` is pending, its nodes show a spinner that also stops it through `signal`, and a throw reaches the person.
 * Without `slots` it only shows where a menu puts it, and gets that menu's context. Type it with `defineAction<Context>`.
 */
export function defineAction<Place extends SlotName>(action: {
    id: string;
    title: string;
    icon?: string;
    /** Like mod+shift+k. Needs mod or alt. It gets the context of the command palette. */
    shortcut?: string;
    slots: Slots<Place>;
    run(context: ContextOf<Place> & { slot: Place; signal: AbortSignal }): void | Promise<void>;
}): ActionHandle<SlotContexts[Place]>;
export function defineAction<Context extends object = {}>(action: {
    id: string;
    title: string;
    icon?: string;
    shortcut?: string;
    run(context: BaseContext & Context & { slot: string; signal: AbortSignal }): void | Promise<void>;
}): ActionHandle<Context>;

export type MenuItem = ActionHandle | 'separator' | { title: string; run(): void; checked?: boolean } | { title: string; items: MenuItem[] };

/** A menu of your own: a submenu in a menu, a dropdown in a bar. */
export function defineMenu<Place extends SlotName>(menu: {
    id: string;
    title: string;
    icon?: string;
    slots: Slots<Place>;
    items: MenuItem[] | ((context: ContextOf<Place>) => MenuItem[]);
}): void;

/** Your own React in a slot. */
export function defineWidget<Place extends SlotName>(widget: {
    id: string;
    slots: Slots<Place>;
    component: LazyComponent<{ context: ContextOf<Place> }>;
}): void;

/**
 * Each method calls `server/` on the machine in front and answers a Result: `failed` with the message of what it threw,
 * `not-found` for a method it lacks, `unavailable` while it cannot run. `.use()` suspends until it answers, and keeps that
 * answer for the same arguments until `.reload()` with them drops it, or the connection to the machine comes back. Every
 * surface that read it then asks again. The value crosses as JSON, see {@link Returned}.
 */
export type ServerClient<Server> = {
    [Method in keyof Server]: Server[Method] extends (...args: infer Args) => Promise<infer Value>
        ? ((...args: Args) => Promise<Result<Returned<Value>>>) & { use(...args: Args): Result<Returned<Value>>; reload(...args: Args): void }
        : never;
};

export function useServer<Server>(): ServerClient<Server>;

/** Each method of `server/` as {@link ServerClient} calls it, without `.use()` and `.reload()`, which only a component has. */
export type ServerCalls<Server> = {
    [Method in keyof Server]: Server[Method] extends (...args: infer Args) => Promise<infer Value>
        ? (...args: Args) => Promise<Result<Returned<Value>>>
        : never;
};

/** `server/` outside a component, such as in the `run` of a command or an action. Each call goes to the machine in front when it is made. */
export function getServer<Server>(): ServerCalls<Server>;
/** Hears what `emit` says in `server/`, with the payload it was given. */
export function useServerEvent<Payload>(name: string, listener: (payload: Payload) => void): void;
export function useNodeData<Data>(): [Data, (next: Data) => void];
/** `computer` stays on this computer. `project` and `machine` live on the machine, where `server/` reads `machine` keys too. */
export function useStorage<Value>(key: string, initial: Value, scope?: 'computer' | 'project' | 'machine'): [Value, (next: Value) => void];
/**
 * The `computer` storage of `useStorage` outside a component, which every window of this computer shares. `set` answers
 * `limit` when the computer refused to keep it; `watch` calls back when any window, this one too, changed the key.
 */
export const storage: {
    get<Value extends Json>(key: string): Value | undefined;
    set(key: string, value: Json): Result<void>;
    delete(key: string): Result<void>;
    watch(key: string, listener: () => void): () => void;
};
export function useProject(): ProjectRef & { name: string };
export function useActiveView(): ViewRef;
export function useViews(): { id: string; kind: string; name: string }[];
export function useSelection(): NodeInfo[];
export function useNode(id: string): NodeInfo;
export function useNodes(filter?: (node: NodeInfo) => boolean): NodeInfo[];

/** A part of a canvas, in its own coordinates. */
export interface CanvasArea {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** What a person sees of a canvas: what is on screen, how far it is zoomed, and whether they move something or aim a line. */
export interface CanvasView {
    visible: CanvasArea;
    zoom: number;
    gesture: 'none' | 'move' | 'line';
}

/**
 * The view of the canvas a surface draws on, or of the one in front. It draws again only when what `select` answers changes,
 * compared with `Object.is`, so answer a number or a word, or the view itself, which stays the same object until it changes.
 */
export function useCanvasView<Value>(select: (view: CanvasView) => Value): Value;
/** Whether a node of the canvas a surface draws on is on screen, or close enough to come in at the next move. */
export function useInView(node: NodeRef): boolean;
/** The color an accent of Ruimte is drawn in, as `#rrggbb`. */
export function nodeColorValue(color: NodeColor): string;
/**
 * Words from `locales/<language>.json`, English as the fallback, and every number and date through `format`. A key with dots
 * reads into nested objects, `{{name}}` takes a value, and with a number `count` a key reads `<key>_one` or `<key>_other`,
 * as the language counts.
 */
export function useLocale(): {
    language: string;
    t(key: string, values?: Record<string, string | number>): string;
    format: typeof import('@adecore/ui/format');
};

export interface ClientEvents {
    'node.added': { node: NodeInfo };
    'node.removed': { id: string };
    'node.changed': { node: NodeInfo };
    'selection.changed': { nodes: NodeInfo[] };
    'view.changed': { viewId: string | null };
    'project.opened': { projectId: string };
    'agent.status': { nodeId: string; status: AgentStatus };
    'chat.turnFinished': { chatId: string };
}

export function useEvent<Name extends keyof ClientEvents>(name: Name, listener: (event: ClientEvents[Name]) => void): void;
export function onEvent<Name extends keyof ClientEvents>(name: Name, listener: (event: ClientEvents[Name]) => void): () => void;
/** Needs the permission `agents.status`. */
export function useAgents(): { id: string; title: string; status: AgentStatus }[];
/**
 * Needs the permission `agents.status`. The agent of a node, or of a chat or terminal open as a view of its own, by its id. Null
 * where none runs, such as in a terminal whose command is no agent.
 */
export function useAgent(target: NodeRef | ViewRef): AgentInfo | null;
/** Needs the permission `agents.status`. The sub-agents a chat has at work now, oldest first; none for any other node. */
export function useSubagents(chat: NodeRef | ViewRef): SubagentInfo[];
/**
 * The agents a person can start on the machine in front, by the `provider` that names each, with the name a person reads.
 * Needs no permission, since it holds only the id and name of each CLI the machine offers and nothing of what runs.
 */
export function useProviders(): { id: string; name: string }[];

/** Needs the permission `usage.read`. `used` runs from 0 to 1. */
export function useUsageLimits(): { provider: string; plan: string | null; windows: { label: string; used: number; resetsAt: number | null }[] }[];

/** A file the person picked with `host.pickFile`: its name, its bytes and, where the dialog says, its path. */
export interface PickedFile {
    name: string;
    bytes: Uint8Array;
    path?: string;
}

/**
 * What `host.render` draws. `file` is a file of the project, as it is saved, drawn as Ruimte shows it: markdown with its
 * frontmatter, pictures and diagrams, code as a code block, or a picture; an HTML file or one that is no text is not
 * drawn. Needs `files.read`, which covers every picture the file names, and each of those must be inside the project
 * too, so a picture on the web fails the render. `component` is a component of the extension's own, drawn with `props`;
 * it signals what it still waits on with `data-render-pending` on an element. `html` is markup, cleaned of scripts,
 * handlers, frames and anything it would fetch before it is drawn; its styles hold only for itself, and global rules
 * such as `@font-face` and `@page` are left out.
 *
 * `node` and `view` are a node on any canvas of the open project, or one of its views, drawn whole whatever is selected
 * in it. Both need `context.read`, and then what the kind reads: a file node or view and a note `files.read` too, for
 * the pictures their markdown names, a drawing or a diagram nothing more; a call short of any of them answers
 * `permission-denied` before anything is drawn. A file or a note renders to `pdf`, `png` and `html`, a drawing or a
 * diagram to `png` and `svg`, and a chat, a node or a view of its own, to `pdf`, `png` and `html` with `chats.read` and
 * `files.read`: its
 * whole thread as the machine keeps it, with its plans first as lists of their steps, never only what its view shows,
 * and without the line of model and context use an agent that reads the chat gets first. A picture in a chat on the web
 * or outside the project is a placeholder, "Image not included" with its alt text, where a file or a note answers
 * `outside-project`. Every other kind answers
 * `unavailable`, naming it. A PNG of a file, a note or a chat wears the node's padding, and a PNG or a PDF of a note
 * lies on its own paper in the theme asked, the margins of each page too.
 *
 * A canvas `view` is every node on it, and `nodes` some nodes of one canvas, such as a selection, in its stacking order
 * and where they stand on it, with the lines between them, whatever part of it is in sight or selected. Either needs
 * `context.read` and what each node on it reads, so one file or note needs `files.read` and one chat `chats.read` and
 * `files.read`, asked before anything is drawn. A chat on it shows the end of its thread, as much as its frame holds,
 * as on the canvas. A node of a kind that does not render, such as a terminal, is drawn as
 * its frame and title alone and asks nothing, and so is a node it cannot draw, such as a PDF, a file outside the
 * project or gone, or a note with a picture on the web, with a line that says why, so the rest is drawn; a missing
 * permission, a limit or a timeout still fails the whole call. It renders to `png`, one pixel per unit of the canvas times `scale`, and wider than 8192 units too, within the bounds
 * of a PNG, so lower `scale` for a wide canvas; and to `svg`
 * only while every node is a drawing, a diagram or a group, each in an `<svg>` of its own with its own `viewBox`; any
 * other node answers `unavailable`. A canvas `view` also draws the free texts and lines drawn on it, which `nodes`
 * leaves out, since it names nodes alone.
 */
export type RenderTarget<Props = {}> =
    | { file: string }
    | { component: LazyComponent<Props>; props?: Props }
    | { html: string }
    | { node: NodeRef }
    | { nodes: NodeRef[] }
    | { view: ViewRef };

/** The page a render or print is laid out on: A4 portrait with margins unless it says otherwise. */
export interface RenderPage {
    size?: 'A4' | 'A3' | 'Letter' | 'Legal';
    orientation?: 'portrait' | 'landscape';
    /** `none` prints edge to edge. */
    margins?: 'default' | 'none';
}

/** How `host.print` draws its target: as `host.render` does, with no format to choose. */
export interface PrintOptions {
    /** The theme the document is drawn in, whatever the window's own. The window's by default. */
    theme?: 'light' | 'dark';
    /** For a `pdf`, an `html` document and a print only. */
    page?: RenderPage;
    /**
     * Rules after Ruimte's own print rules, so they win. They go in as given, so a URL in them stays in an HTML document.
     * Not for a drawing or a diagram, which bring their own look.
     */
    css?: string;
    /** The title of the document. The file's name for a file. */
    title?: string;
}

export interface RenderOptions extends PrintOptions {
    /**
     * `pdf` for the bytes of a PDF, `png` for a picture, `svg` only for a drawing or a diagram, which are vectors, and
     * `html` for the document itself as UTF-8. A format this Ruimte does not know answers `unavailable`.
     */
    format: 'pdf' | 'png' | 'svg' | 'html';
    /**
     * For a `png` only: the width a document lays out at, in CSS pixels from 1 to 8192. A node's own width by default,
     * else 800. A drawing, a diagram or a canvas is as large as what it holds.
     */
    width?: number;
    /** For a `png` only: image pixels per CSS pixel, from 0.5 to 4, whatever the screen's density. 2 by default. */
    scale?: number;
}

export const host: {
    /** Marks work that is no action as busy: a spinner on `nodes` until it is done, which also stops it through the signal. */
    busy<Value>(work: { title: string; nodes?: NodeRef[] }, run: (signal: AbortSignal) => Value | Promise<Value>): Promise<Value>;
    notify(text: string, options?: { tone?: 'neutral' | 'error'; action?: { title: string; run(): void } }): void;
    /** Null when the person closed the picker. */
    pickFolder(initial?: string): Promise<string | null>;
    /**
     * Writes `bytes` to a file on this computer, where the person points the save dialog that suggests `name`, and
     * answers its path, or null when they cancelled. The file takes its name only once every byte is written, so a save
     * that breaks off leaves a file that was there as it was. At most 32 MiB, past which it answers `limit`. Only the
     * desktop app has the dialog: in a browser it answers `unavailable`. Throws for a `name` that is a path or longer
     * than 200 bytes in UTF-8.
     */
    saveFile(file: { name: string; bytes: Uint8Array; mime: string }): Promise<Result<string | null>>;
    /**
     * Reads a file the person picks in the open dialog, of these `extensions` (without a dot) or any, once, with no
     * lasting access to it. Null when they cancelled. Only a regular file, never through a link, and at most 32 MiB, past
     * which it answers `limit`. A file it may not read, or one gone before the read, answers `refused`. `path` is where it
     * lies on this computer, for what a person reads only. Only the desktop app has the dialog: in a browser it answers
     * `unavailable`.
     */
    pickFile(options?: { extensions?: string[] }): Promise<Result<PickedFile | null>>;
    /**
     * Draws `target` out of view in this window, waits until it settled (pictures, fonts, diagrams and whatever the
     * component marks `data-render-pending`) and answers the bytes of the PDF, PNG, SVG or HTML document, writing
     * nothing. `html` is one self-contained document in UTF-8: the fonts it uses and every picture come along as data
     * URLs, its CSP lets nothing run or load, and it names no address of Ruimte, the machine or a local path, so it opens
     * offline as it is. A file, a note and a chat render to `html`; a drawing, a diagram and a canvas, whose `svg` is
     * what they are, answer `unavailable`. A file outside the project, or one that names a picture outside it or on the
     * web, answers `outside-project` (in a chat it is a placeholder); a file that is HTML or no text `unavailable`; a node
     * or view not in the open project `not-found`; what does not settle within 30 seconds, or does not print within 30
     * more, `timeout`, so a call takes at most about a minute; content that failed, such as a diagram that cannot be
     * drawn or a component that throws, `failed`; and a document past 32 MiB, or a PNG past 32 million pixels or longer
     * than 16384 pixels on a side (its width or height times `scale`), `limit`, as does a render while this window
     * already prints three, so render a batch one after another. A print whose dialog is open is not one of them: a
     * render runs past it. Only the desktop app prints and captures a document: in a browser, or a desktop app from
     * before it, a PDF, and a PNG of anything but a drawing or a diagram, answer `unavailable`, as does a format this
     * Ruimte does not know; `html` works in a browser too. Throws for a target or options of the wrong shape.
     */
    render<Props = {}>(target: RenderTarget<Props>, options: RenderOptions): Promise<Result<Uint8Array>>;
    /**
     * Draws `target` as `host.render` does and hands the document to the system's print dialog, answering once the
     * person printed it or closed the dialog, which answers `refused`. The time the dialog is open does not count against
     * the 30 seconds to print, and an open dialog holds up no `render`: renders of this window run and count as before
     * while the person takes their time, and only another print waits until the dialog closed. Answers what `render`
     * answers to a `pdf` otherwise, so a node or a view prints when it renders to a `pdf` (a file, a note, a chat) and
     * any other kind answers `unavailable`; so does a browser, where there is no print dialog for a document of its own,
     * and a desktop app from before it. Throws for a target or options of the wrong shape.
     */
    print<Props = {}>(target: RenderTarget<Props>, options?: PrintOptions): Promise<Result<void>>;
    openSettings(): void;
    confirm(options: { title: string; body: string; danger?: boolean }): Promise<boolean>;
    /** Null when the person dismissed it. */
    prompt(options: { title: string; placeholder?: string; initial?: string }): Promise<string | null>;
    /** Null when the person dismissed it. */
    pick<Item>(options: { title: string; items: readonly Item[]; label(item: Item): string }): Promise<Item | null>;
    openUrl(url: string): void;
    copy(text: string): void;
    /**
     * Puts formats of one thing on the clipboard as one entry, so a paste takes the richest its target reads: `text` for
     * a plain field, `html` for a document or a mail, `png` for an image app. Give at least one. `html` is cleaned first
     * as HTML from outside: no scripts, handlers, frames, forms, outside pictures or links other than the web, a mail or
     * a place in the document. Without `text`, the text of the cleaned `html` goes along. `png` is checked from its header:
     * bytes that are no PNG throw, and more than 32 megapixels answers `limit`, as does any format past 32 MiB.
     *
     * Answers `unavailable` where this window cannot copy a format, or for a format this Ruimte does not know, and
     * `refused` when the browser or the system will not let it write, such as from a window without focus. Needs no
     * permission. Throws for content of the wrong shape.
     */
    copy(content: ClipboardContent): Promise<Result<void>>;
};

/** What `host.copy` puts on the clipboard at once, each format optional. */
export interface ClipboardContent {
    text?: string;
    html?: string;
    /** The bytes of a PNG image. */
    png?: Uint8Array;
}

export interface FileEntry {
    path: string;
    name: string;
    kind: 'file' | 'directory' | 'symlink' | 'other';
}

/** The project folder only, so a path outside it answers `outside-project`. Needs `files.read` or `files.write`, except `open`. */
export const files: {
    readText(path: string): Promise<Result<string>>;
    write(path: string, text: string): Promise<Result<void>>;
    /**
     * Every byte of a file, up to 32 MiB (`limit` past it), read the same way on a machine elsewhere. Needs `files.read`. A
     * file that changes while it is read answers `refused`, as do `.git` and `.ruimte`. A machine from before it answers `unavailable`.
     */
    readBytes(path: string): Promise<Result<Uint8Array>>;
    /**
     * Makes a new file of `bytes`, up to 32 MiB (`limit` past it), with the folders it needs. Needs `files.write`. A file
     * that is there answers `refused`, unless `replace` swaps it whole; one that changed while the bytes were on their way
     * still answers `refused` and stays as it was. Only a whole file takes the name. A machine from before it answers `unavailable`.
     * Two writes of a window go at once and the rest wait their turn, so a batch may start them all together.
     */
    writeBytes(path: string, bytes: Uint8Array, options?: { replace?: boolean }): Promise<Result<void>>;
    list(folder: string): Promise<Result<FileEntry[]>>;
    /** Calls back when the file or anything under the folder changes. Answers how to stop. */
    watch(path: string, listener: () => void): Result<() => void>;
    open(path: string): void;
};

export interface GitFileStatus {
    /** Relative to the root of the repository. */
    path: string;
    state: 'staged' | 'unstaged' | 'untracked' | 'conflicted';
    /** The porcelain letter, such as `M`, `A`, `D` or `?`. */
    status: string;
    added: number;
    deleted: number;
    binary: boolean;
}

export interface GitStatus {
    /** False outside a repository, with everything below empty. */
    repository: boolean;
    root: string | null;
    branch: string | null;
    upstream: string | null;
    ahead: number;
    behind: number;
    files: GitFileStatus[];
    /** More files changed than `files` holds. */
    truncated: boolean;
}

export interface GitFileDiff {
    path: string;
    /** The unified diff, empty for a binary file or one too large. */
    diff: string;
    added: number;
    deleted: number;
    binary: boolean;
    kind: 'add' | 'update' | 'delete' | null;
}

export interface GitCommit {
    hash: string;
    shortHash: string;
    subject: string;
    author: string;
    /** Epoch milliseconds of the author date. */
    at: number;
    refs: string[];
}

/** Needs `git.read`. `repository` is a folder in the project, the project folder by default. */
export const git: {
    status(options?: { repository?: string }): Promise<Result<GitStatus>>;
    /** What changed in one file of the working tree, or in the index with `staged`. */
    diff(options: { path: string; repository?: string; staged?: boolean }): Promise<Result<GitFileDiff>>;
    /** The newest commits first, 30 by default. */
    log(options?: { repository?: string; limit?: number }): Promise<Result<GitCommit[]>>;
};

/** `list` and `read` need `chats.read`, `send` needs `chats.send`. */
export const chats: {
    list(): Promise<Result<ChatSummary[]>>;
    /** The thread as text, as an agent reads it. */
    read(chatId: string): Promise<Result<string>>;
    send(chatId: string, text: string): Promise<Result<void>>;
};

export interface LaunchSummary {
    id: string;
    name: string;
    kind: 'service' | 'task' | 'group';
    /** Null when it has not run since the machine started, and for a group. */
    state: 'starting' | 'running' | 'stopping' | 'exited' | null;
    exitCode: number | null;
    /** Whether a person approved it on this machine; only then does it start. */
    approved: boolean;
    port: number | null;
    url: string | null;
    /** The launches a group starts. */
    members: string[];
}

export interface RoutineSummary {
    id: string;
    title: string;
    kind: 'agent' | 'command' | 'launch';
    approved: boolean;
    paused: boolean;
    /** Epoch milliseconds of its next run, or null when none is due. */
    next: number | null;
    lastRun: { state: 'skipped' | 'starting' | 'running' | 'needsYou' | 'limit' | 'done' | 'failed'; at: number } | null;
}

export interface ArtifactFileInfo {
    name: string;
    mime: string;
    size: number;
}

export interface ArtifactInfo {
    id: string;
    title: string;
    kind: string;
    key: string | null;
    /** Epoch milliseconds. */
    createdAt: number;
}

export interface ArtifactSummary extends ArtifactInfo {
    latest: { id: string; number: number; createdAt: number; files: ArtifactFileInfo[] };
    versions: number;
}

export interface BrowserState {
    node: NodeRef;
    /** Whether anyone has the page open; with nobody, `page` is null. */
    open: boolean;
    page: { url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean } | null;
    error: string | null;
}

export interface DeviceInfo {
    name: string;
    platform: 'ios' | 'android';
    kind: 'simulator' | 'physical';
    runtime: string;
}

export interface DeviceState {
    node: NodeRef;
    device: DeviceInfo;
    /** False when this machine has no such device right now. */
    present: boolean;
    state: 'booted' | 'shutdown' | 'transitioning' | null;
    /** The size of the last shot, which `tap` counts its pixels in. */
    screen: { width: number; height: number } | null;
    buttons: string[];
    can: { shot: boolean; input: boolean; type: boolean; launch: boolean };
}

/** Each action of the machine an extension may call, with what it takes and answers. */
export interface MachineActions {
    'launch.list': { input: {}; output: { launches: LaunchSummary[] } };
    /** `launch` is an id, or a name no other launch carries. `tail` keeps the last lines. */
    'launch.read': { input: { launch: string; tail?: number }; output: { id: string; name: string; text: string | null } };
    'launch.start': { input: { launch: string }; output: { id: string; name: string } };
    'launch.restart': { input: { launch: string }; output: { id: string; name: string } };
    'launch.stop': { input: { launch: string }; output: { id: string; name: string; stopping: number } };
    'routine.list': { input: {}; output: { routines: RoutineSummary[] } };
    'routine.run': { input: { routine: string }; output: { id: string; title: string; runId: string } };
    'routine.pause': { input: { routine: string }; output: { id: string; title: string } };
    'routine.resume': { input: { routine: string }; output: { id: string; title: string } };
    'artifact.list': { input: {}; output: { artifacts: ArtifactSummary[] } };
    /** The latest version and its first file unless `version` and `file` say otherwise. `text` is null for a file that is no text. */
    'artifact.read': {
        input: { artifact: string; version?: string; file?: number };
        output: { artifact: ArtifactInfo; version: { id: string; number: number }; file: ArtifactFileInfo; text: string | null; truncated: boolean };
    };
    /**
     * The files themselves, as `text` or as `base64` bytes, up to 2 MB together, in the project in front. The same `key`
     * makes a new version of the same artifact, and the same `requestId` makes a retry land once.
     */
    'artifact.publish': {
        input: {
            files: ({ name: string; text: string } | { name: string; base64: string })[];
            title?: string;
            kind?: 'report' | 'image' | 'build' | 'export' | 'recording' | 'page';
            key?: string;
            requestId?: string;
        };
        output: { artifact: ArtifactInfo; version: { id: string; number: number }; existing: boolean };
    };
    'browser.inspect': { input: { node: NodeRef }; output: BrowserState };
    'browser.navigate': { input: { node: NodeRef; url: string }; output: BrowserState };
    'browser.back': { input: { node: NodeRef }; output: BrowserState };
    'browser.forward': { input: { node: NodeRef }; output: BrowserState };
    'browser.reload': { input: { node: NodeRef; hard?: boolean }; output: BrowserState };
    /** `path` is a png on the machine, or null when nobody has the page open. */
    'browser.screenshot': { input: { node: NodeRef }; output: BrowserState & { path: string | null } };
    'device.list': { input: {}; output: { devices: (DeviceInfo & { id: string; state: 'booted' | 'shutdown' | 'transitioning' })[] } };
    'device.inspect': { input: { node: NodeRef }; output: DeviceState };
    /** A png on the machine, outside the project folder. */
    'device.screenshot': { input: { node: NodeRef }; output: { node: NodeRef; path: string; width: number; height: number } };
    /** A pixel of the last shot, counted from its top-left corner. */
    'device.tap': { input: { node: NodeRef; x: number; y: number }; output: { node: NodeRef } };
    /** `app` is a bundle id on iOS or a package name on Android. */
    'device.launch': { input: { node: NodeRef; app: string }; output: { node: NodeRef } };
}

export type MachineActionName = keyof MachineActions;
export type MachineInput<Name extends MachineActionName> = MachineActions[Name]['input'];
export type MachineOutput<Name extends MachineActionName> = MachineActions[Name]['output'];

/** The machine's own actions, in the project in front: `launches.start({ launch })` is `launch.start`. `list` and `read` need `launches.read`, the rest `launches.run`. */
export const launches: {
    list(): Promise<Result<MachineOutput<'launch.list'>>>;
    read(input: MachineInput<'launch.read'>): Promise<Result<MachineOutput<'launch.read'>>>;
    start(input: MachineInput<'launch.start'>): Promise<Result<MachineOutput<'launch.start'>>>;
    restart(input: MachineInput<'launch.restart'>): Promise<Result<MachineOutput<'launch.restart'>>>;
    stop(input: MachineInput<'launch.stop'>): Promise<Result<MachineOutput<'launch.stop'>>>;
};
/** `list` needs `routines.read`, the rest `routines.run`. */
export const routines: {
    list(): Promise<Result<MachineOutput<'routine.list'>>>;
    run(input: MachineInput<'routine.run'>): Promise<Result<MachineOutput<'routine.run'>>>;
    pause(input: MachineInput<'routine.pause'>): Promise<Result<MachineOutput<'routine.pause'>>>;
    resume(input: MachineInput<'routine.resume'>): Promise<Result<MachineOutput<'routine.resume'>>>;
};
/** `list` and `read` need `artifacts.read`, `publish` `artifacts.write`. */
export const artifacts: {
    list(): Promise<Result<MachineOutput<'artifact.list'>>>;
    read(input: MachineInput<'artifact.read'>): Promise<Result<MachineOutput<'artifact.read'>>>;
    publish(input: MachineInput<'artifact.publish'>): Promise<Result<MachineOutput<'artifact.publish'>>>;
};
/** Needs `browser.control`. */
export const browser: {
    inspect(input: MachineInput<'browser.inspect'>): Promise<Result<MachineOutput<'browser.inspect'>>>;
    navigate(input: MachineInput<'browser.navigate'>): Promise<Result<MachineOutput<'browser.navigate'>>>;
    back(input: MachineInput<'browser.back'>): Promise<Result<MachineOutput<'browser.back'>>>;
    forward(input: MachineInput<'browser.forward'>): Promise<Result<MachineOutput<'browser.forward'>>>;
    reload(input: MachineInput<'browser.reload'>): Promise<Result<MachineOutput<'browser.reload'>>>;
    screenshot(input: MachineInput<'browser.screenshot'>): Promise<Result<MachineOutput<'browser.screenshot'>>>;
};
/** Needs `devices.control`. */
export const devices: {
    list(): Promise<Result<MachineOutput<'device.list'>>>;
    inspect(input: MachineInput<'device.inspect'>): Promise<Result<MachineOutput<'device.inspect'>>>;
    screenshot(input: MachineInput<'device.screenshot'>): Promise<Result<MachineOutput<'device.screenshot'>>>;
    tap(input: MachineInput<'device.tap'>): Promise<Result<MachineOutput<'device.tap'>>>;
    launch(input: MachineInput<'device.launch'>): Promise<Result<MachineOutput<'device.launch'>>>;
};

export const terminals: {
    /** Needs `terminals.read`. What the terminal shows now. */
    read(terminal: NodeRef): Promise<Result<string>>;
    /** Needs `canvas.write`. Opens a shell and types nothing: only a person types in a terminal. */
    open(options?: { title?: string; cwd?: string; near?: NodeRef[] }): Result<NodeRef>;
};

/**
 * A cell as the database gave it: a large number, a decimal or a date as the text the server writes for it. Bytes come
 * as hex, with their whole `length` only when the hex is cut off, and a long text cut off as `preview` with its whole `length`.
 */
export type DatabaseValue =
    | string
    | number
    | boolean
    | null
    | { kind: 'binary'; hex: string; length?: number }
    | { kind: 'longText'; preview: string; length: number };

/** Needs `database.read`. One SELECT or WITH statement on a read-only session, as for an agent. */
export const database: {
    connections(): Promise<Result<{ id: string; name: string }[]>>;
    query(connection: string, sql: string): Promise<Result<{ columns: string[]; rows: DatabaseValue[][]; hasMore: boolean }>>;
};

/** Needs `views.write`, except `open` and `focus`. */
export const views: {
    open(view: ViewRef): void;
    /** Hands the keyboard to a view on screen: a chat's open question, or else its field to write in, or a terminal. */
    focus(view: ViewRef): void;
    createCanvas(name: string): Result<ViewRef>;
    rename(view: ViewRef, name: string): Result<void>;
};

export interface ContextSource {
    id: string;
    /** Such as `text`, `terminal`, `chat`, `browser`, `file` or `extension`; a newer Ruimte may add one. */
    kind: string;
    title: string;
    text: string;
}

/** Needs the permission `context.read`. */
export const context: {
    /** Each node in `nodes` and every node on `view`, each once. Naming neither reads nothing. */
    read(of: { nodes?: NodeRef[]; view?: ViewRef }): Promise<Result<ContextSource[]>>;
};

export const agents: {
    /** Needs `agents.run`. One hidden prompt on a CLI of the person, with the answer whole. */
    run(options: { prompt: string; context?: string[]; provider?: string }): Promise<Result<{ text: string }>>;
    /** Needs `agents.run`. The same, in pieces as the CLI writes them. A failure is the last piece. */
    stream(options: { prompt: string; context?: string[]; provider?: string; signal?: AbortSignal }): AsyncIterable<Result<{ text: string }>>;
    /**
     * Needs `agents.start`. A chat a person sees and can stop: on the canvas in front, or a view of its own in the sidebar with none there.
     * It starts in `mode`, or without one in the mode the person picked for new chats, and the person changes it from there.
     * With `folder` it works in the project this machine knows in that folder, as a view of that project, or answers `not-found`. With `hidden` it stays out of the sidebar, a chat of the project in front you draw yourself with {@link Chat}.
     * While such a chat waits on the person it does stand under "Needs you", and opening it there calls {@link agents.onShow}.
     */
    start(options: {
        prompt?: string;
        provider?: string;
        title?: string;
        mode?: AgentMode;
        near?: NodeRef[];
        folder?: string;
        hidden?: boolean;
    }): Promise<Result<NodeRef>>;
    /**
     * A person asks to see a chat you started with `hidden`, such as from "Needs you": bring the view that draws it in front with
     * {@link views.open} and show that chat. Without a listener, the chat opens as a view of its own. Answers how to stop.
     */
    onShow(listener: (chat: NodeRef) => void): () => void;
};

/** An accent of Ruimte, which follows the theme. */
export type NodeColor =
    | 'red'
    | 'orange'
    | 'amber'
    | 'yellow'
    | 'lime'
    | 'green'
    | 'emerald'
    | 'teal'
    | 'cyan'
    | 'sky'
    | 'blue'
    | 'indigo'
    | 'violet'
    | 'purple'
    | 'fuchsia'
    | 'pink'
    | 'rose';

/** Needs `canvas.write`, except `reveal` and `select`. What makes a node answers `no-canvas` without a canvas in front. */
export const canvas: {
    createNote(note: { title?: string; text: string; near?: NodeRef[]; color?: NodeColor }): Result<NodeRef>;
    arrange(nodes: NodeRef[], layout: 'row' | 'column' | 'grid'): Result<void>;
    /** A person confirms first; `refused` when they did not. */
    remove(nodes: NodeRef[]): Promise<Result<void>>;
    createFile(path: string, options?: { near?: NodeRef[] }): Result<NodeRef>;
    createBrowser(url: string, options?: { near?: NodeRef[] }): Result<NodeRef>;
    /** A node of this extension's own, by the id it gave `defineNode`. */
    createNode<Data>(type: string, options?: { data?: Data; title?: string; near?: NodeRef[] }): Result<NodeRef>;
    update(node: NodeRef, patch: { title?: string; x?: number; y?: number; width?: number; height?: number }): Result<void>;
    writeNote(node: NodeRef, text: string): Result<void>;
    group(nodes: NodeRef[]): Result<NodeRef>;
    link(from: NodeRef, to: NodeRef): Result<void>;
    unlink(from: NodeRef, to: NodeRef): Result<void>;
    select(nodes: NodeRef[]): void;
    reveal(target: NodeRef): void;
};
