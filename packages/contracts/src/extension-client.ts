import { EXTENSION_ACTIONS } from './extension-permissions.ts';
import { EXTENSION_SLOT_NAMES } from './extension-vocabularies.generated.ts';

/*
 * What the client host of an extension decides without drawing anything: the places of its slots and the permission
 * of each call. The host refuses with it, and `ruimte extension test` holds an author's code to the same answers. Pure,
 * with no import that needs zod.
 */

/* Every place an extension may put an action, a menu or a widget: the `SlotName` of `@ruimte/extension/client`, read from its `.d.ts`. */
export { EXTENSION_SLOT_NAMES };
export type ExtensionSlotName = (typeof EXTENSION_SLOT_NAMES)[number];

export function isExtensionSlotName(name: string): name is ExtensionSlotName {
    return (EXTENSION_SLOT_NAMES as readonly string[]).includes(name);
}

// The area of the client API that calls the actions of the machine of each prefix: `launches.start` is `launch.start`.
const MACHINE_AREAS: Readonly<Record<string, string>> = {
    launch: 'launches',
    routine: 'routines',
    artifact: 'artifacts',
    browser: 'browser',
    device: 'devices'
};

/* The client API's call of a machine action, by its path. */
export function extensionActionCall(action: string): string {
    const dot = action.indexOf('.');

    return `${MACHINE_AREAS[action.slice(0, dot)] ?? action.slice(0, dot)}${action.slice(dot)}`;
}

/*
 * The permission each call of `@ruimte/extension/client` needs, by its path, checked before anything else. A hook has no
 * Result, so one without its permission fails the surface that draws it. A call that is not here needs none.
 */
export const EXTENSION_CLIENT_PERMISSIONS: Readonly<Record<string, string>> = {
    'files.readText': 'files.read',
    'files.write': 'files.write',
    'files.list': 'files.read',
    'files.watch': 'files.read',
    'files.readBytes': 'files.read',
    'files.writeBytes': 'files.write',
    'git.status': 'git.read',
    'git.diff': 'git.read',
    'git.log': 'git.read',
    'terminals.read': 'terminals.read',
    'terminals.open': 'canvas.write',
    'database.connections': 'database.read',
    'database.query': 'database.read',
    'chats.list': 'chats.read',
    'chats.read': 'chats.read',
    'chats.send': 'chats.send',
    'views.createCanvas': 'views.write',
    'views.rename': 'views.write',
    'context.read': 'context.read',
    'agents.run': 'agents.run',
    'agents.stream': 'agents.run',
    'agents.start': 'agents.start',
    'canvas.createNote': 'canvas.write',
    'canvas.createFile': 'canvas.write',
    'canvas.createBrowser': 'canvas.write',
    'canvas.createNode': 'canvas.write',
    'canvas.update': 'canvas.write',
    'canvas.writeNote': 'canvas.write',
    'canvas.arrange': 'canvas.write',
    'canvas.remove': 'canvas.write',
    'canvas.group': 'canvas.write',
    'canvas.link': 'canvas.write',
    'canvas.unlink': 'canvas.write',
    useAgents: 'agents.status',
    useAgent: 'agents.status',
    useSubagents: 'agents.status',
    useUsageLimits: 'usage.read',
    // It opens the chat when it is not running, so it starts an agent as `agents.start` does.
    Chat: 'agents.start',
    FileDocument: 'files.read',
    ...Object.fromEntries(Object.entries(EXTENSION_ACTIONS).map(([action, permission]) => [extensionActionCall(action), permission]))
};

/*
 * The calls of `@ruimte/extension/client` and `/server` that need no permission, named so that a call in neither list is a
 * failing test (`extension-client.test.ts`) rather than an unguarded one. `machine.run` checks the permission of the action it runs.
 */
export const EXTENSION_CALLS_WITHOUT_PERMISSION: readonly string[] = [
    'host.busy',
    'host.notify',
    'host.pickFolder',
    // The dialog is the person's consent, and it reaches only the file they chose.
    'host.saveFile',
    'host.pickFile',
    // What it asks depends on the target and, for a node or a view, on its kind, so the call asks it itself (`renderPermissions`).
    'host.render',
    // As `host.render`, and the print dialog is the person's consent to what leaves for the printer.
    'host.print',
    'host.openSettings',
    'host.confirm',
    'host.prompt',
    'host.pick',
    'host.openUrl',
    'host.copy',
    'files.open',
    'views.open',
    'views.focus',
    'canvas.select',
    'canvas.reveal',
    // It only hears of chats the extension started hidden, which took `agents.start`.
    'agents.onShow',
    'storage.get',
    'storage.set',
    'storage.delete',
    'storage.watch',
    'secrets.get',
    'secrets.set',
    'machine.run',
    'log.info',
    'log.error'
];

export function extensionCallPermission(call: string): string | null {
    return Object.hasOwn(EXTENSION_CLIENT_PERMISSIONS, call) ? (EXTENSION_CLIENT_PERMISSIONS[call] ?? null) : null;
}

/* Why `files.writeBytes` was handed something other than bytes and its options, or null. A `Uint8Array` of another realm counts. */
export function writeBytesProblem(bytes: unknown, options: unknown): string | null {
    if (Object.prototype.toString.call(bytes) !== '[object Uint8Array]') {
        return 'files.writeBytes: bytes must be a Uint8Array';
    }

    if (options === undefined) {
        return null;
    }

    if (typeof options !== 'object' || options === null) {
        return 'files.writeBytes: options must be an object';
    }

    const { replace } = options as { replace?: unknown };

    return replace === undefined || typeof replace === 'boolean' ? null : 'files.writeBytes: replace must be a boolean';
}

/* What an extension reads when its manifest does not ask for a permission, on the client and on the machine alike. */
export function missingPermissionMessage(extension: string, permission: string): string {
    return `${extension} did not ask for the permission ${permission} in its manifest`;
}

/* Why a surface is no lazy import, such as `() => import('./Panel')`, or null when it is one or a frame. */
export function lazyComponentProblem(surface: { component?: unknown; frame?: unknown }, what: string): string | null {
    const { component } = surface;

    if (surface.frame !== undefined || (typeof component === 'function' && component.length === 0 && !/^(class|function [A-Z])/.test(String(component)))) {
        return null;
    }

    return `${what}: component must be a lazy import, such as () => import('./Panel')`;
}

/* Why a shortcut breaks the rule of every shortcut, a key on its own, or null when it has mod or alt. */
export function shortcutProblem(shortcut: string): string | null {
    const parts = shortcut.toLowerCase().split('+');

    return parts.some((part) => part === 'mod' || part === 'alt') ? null : `${shortcut} has no modifier: a shortcut needs mod or alt`;
}

const WINDOWS_ABSOLUTE = /^([A-Za-z]:[\\/]|[\\/]{2})/;

interface SplitPath {
    // `/`, `C:\`, `\\` of a UNC path or `\` of a drive's own root, so a folder at the root keeps it: `/` and `C:\` stay whole.
    root: string;
    parts: string[];
}

function splitPath(path: string, separator: string): SplitPath {
    const drive = /^([A-Za-z]:)[\\/]/.exec(path)?.[1];
    const root = drive !== undefined ? `${drive}${separator}` : /^[\\/]{2}/.test(path) ? `${separator}${separator}` : /^[\\/]/.test(path) ? separator : '';

    return {
        root,
        parts: path
            .slice(drive === undefined ? 0 : 2)
            .split(/[\\/]/)
            .filter((part) => part !== '' && part !== '.')
    };
}

function joinedPath({ root, parts }: SplitPath, separator: string): string {
    return `${root}${parts.join(separator)}`;
}

/*
 * A path an extension names, inside the project folder: relative to it, or absolute, also with a drive letter or as a
 * UNC path. Written with the separator of the folder. Null for one that leaves it, through either slash, since a
 * Windows machine reads `sub\..\..\x` as two steps up, and compared without case there, as Windows names files.
 */
export function extensionProjectPath(folder: string, path: string): string | null {
    const windows = WINDOWS_ABSOLUTE.test(folder);
    const separator = windows ? '\\' : '/';
    const absolute = path.startsWith('/') || path.startsWith('\\') || WINDOWS_ABSOLUTE.test(path);
    const inFolder = splitPath(folder, separator);
    const named = absolute ? splitPath(path, separator) : { root: inFolder.root, parts: [...inFolder.parts, ...splitPath(path, separator).parts] };
    const root = joinedPath(inFolder, separator);
    const joined = joinedPath(named, separator);
    const same = (text: string): string => (windows ? text.toLowerCase() : text);
    const within = same(root.endsWith(separator) ? root : `${root}${separator}`);

    if (named.parts.includes('..') || (same(joined) !== same(root) && !same(joined).startsWith(within))) {
        return null;
    }

    return joined;
}

/* The most `host.saveFile` and `files.writeBytes` write and `host.pickFile` and `files.readBytes` read, the bound of one read or write of a machine's file. */
export const EXTENSION_FILE_MAX_BYTES = 32 * 1024 * 1024;

/*
 * The longest name `host.saveFile` suggests, in UTF-8 bytes. A file system takes 255 per name: APFS and ext4 count bytes,
 * NTFS counts UTF-16 units, of which a name never has more than it has UTF-8 bytes. The shell first writes beside the
 * target under `.<name>.<uuid>.part`, 43 more (`SaveStreams`), so 200 leaves that hidden name room.
 */
export const SAVE_FILE_NAME_MAX_BYTES = 200;

const FILE_NAME_BYTES = new TextEncoder();
const PICK_EXTENSIONS_MAX = 16;
const PICK_EXTENSION = /^[a-z0-9]{1,10}$/i;
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

/*
 * Why the file `host.saveFile` is handed is of the wrong shape, or null when it is right: a name a save dialog can suggest,
 * never a path and at most `SAVE_FILE_NAME_MAX_BYTES` in UTF-8, a MIME type and bytes. Its size is no question of shape:
 * past the bound the call answers `limit`.
 */
export function saveFileProblem(file: unknown): string | null {
    const { name, bytes, mime } = (typeof file === 'object' && file !== null ? file : {}) as { name?: unknown; bytes?: unknown; mime?: unknown };

    if (typeof name !== 'string' || name.trim() === '' || name === '.' || name === '..' || /[/\\\0]/.test(name)) {
        return 'saveFile: name is a file name, not a path';
    }

    if (FILE_NAME_BYTES.encode(name).length > SAVE_FILE_NAME_MAX_BYTES) {
        return `saveFile: name is at most ${SAVE_FILE_NAME_MAX_BYTES} bytes in UTF-8`;
    }

    if (!(bytes instanceof Uint8Array)) {
        return 'saveFile: bytes is a Uint8Array';
    }

    if (typeof mime !== 'string' || !MIME.test(mime)) {
        return 'saveFile: mime is a MIME type, such as application/pdf';
    }

    return null;
}

/* Why what `host.pickFile` is handed is of the wrong shape, or null when it is right: at most 16 extensions, each without a dot. */
export function pickFileProblem(options: unknown): string | null {
    if (options === undefined) {
        return null;
    }

    const extensions = typeof options === 'object' && options !== null ? (options as { extensions?: unknown }).extensions : null;

    if (
        extensions !== undefined &&
        (!Array.isArray(extensions) ||
            extensions.length > PICK_EXTENSIONS_MAX ||
            !extensions.every((extension) => typeof extension === 'string' && PICK_EXTENSION.test(extension)))
    ) {
        return `pickFile: extensions are at most ${PICK_EXTENSIONS_MAX} of a few letters or digits without a dot, such as md`;
    }

    return null;
}
/* The formats `host.copy` puts on the clipboard in one entry. */
export const EXTENSION_COPY_FORMATS = ['text', 'html', 'png'] as const;
export type ExtensionCopyFormat = (typeof EXTENSION_COPY_FORMATS)[number];

/* The most pixels of a picture `host.copy` decodes onto the clipboard or the render window captures: the one bound for both. */
export const EXTENSION_IMAGE_MAX_PIXELS = 32 * 1000 * 1000;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/*
 * The width and height a PNG says it has, read from its header without decoding a pixel, or null for bytes that are no
 * PNG: the signature, then `IHDR` as the first chunk, of 13 bytes, with a width and height above zero.
 */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
    if (bytes.length < 33 || PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte)) {
        return null;
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const type = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);

    if (view.getUint32(8) !== 13 || type !== 'IHDR') {
        return null;
    }

    const width = view.getUint32(16);
    const height = view.getUint32(20);

    return width > 0 && height > 0 ? { width, height } : null;
}

/*
 * Why what the rich `host.copy` is handed is of the wrong shape, or null when it is right: an object with at least one of
 * `text` and `html` as a string or `png` as the bytes of a PNG. A format this Ruimte does not know is no question of shape
 * but `unavailable` (`copyContentRefusal`), so an extension can copy what a later Ruimte adds and hear it is missing here.
 */
export function copyContentProblem(content: unknown): string | null {
    if (typeof content !== 'object' || content === null || Array.isArray(content)) {
        return 'copy: content is a string or an object with text, html or png';
    }

    const { text, html, png } = content as { text?: unknown; html?: unknown; png?: unknown };

    if (Object.values(content).every((value) => value === undefined)) {
        return 'copy: content has text, html or png';
    }

    if (text !== undefined && typeof text !== 'string') {
        return 'copy: text must be a string';
    }

    if (html !== undefined && typeof html !== 'string') {
        return 'copy: html must be a string';
    }

    if (png !== undefined && (Object.prototype.toString.call(png) !== '[object Uint8Array]' || pngSize(png as Uint8Array) === null)) {
        return 'copy: png must be the bytes of a PNG image as a Uint8Array';
    }

    return null;
}

/*
 * Why the rich `host.copy` answers no before it reaches the clipboard, for content of the right shape: a format this
 * Ruimte does not know is `unavailable`, and a format past 32 MiB or a picture past `EXTENSION_IMAGE_MAX_PIXELS` is `limit`,
 * found before a pixel is decoded. Null when it may go on.
 */
export function copyContentRefusal(content: object): { code: 'unavailable' | 'limit'; message: string } | null {
    const unknown = Object.keys(content).filter(
        (key) => !(EXTENSION_COPY_FORMATS as readonly string[]).includes(key) && (content as Record<string, unknown>)[key] !== undefined
    );

    if (unknown.length > 0) {
        return { code: 'unavailable', message: `This Ruimte cannot copy ${unknown.join(', ')}` };
    }

    const { text, html, png } = content as { text?: string; html?: string; png?: Uint8Array };
    const encoder = new TextEncoder();

    for (const [format, value] of [
        ['text', text],
        ['html', html]
    ] as const) {
        // A UTF-16 unit is at most three bytes of UTF-8, so only a long text is measured.
        if (value !== undefined && value.length * 3 > EXTENSION_FILE_MAX_BYTES && encoder.encode(value).byteLength > EXTENSION_FILE_MAX_BYTES) {
            return { code: 'limit', message: `The ${format} to copy is larger than ${EXTENSION_FILE_MAX_BYTES / 1024 / 1024} MiB` };
        }
    }

    if (png !== undefined) {
        if (png.length > EXTENSION_FILE_MAX_BYTES) {
            return { code: 'limit', message: `The png to copy is larger than ${EXTENSION_FILE_MAX_BYTES / 1024 / 1024} MiB` };
        }

        const size = pngSize(png);

        if (size !== null && size.width * size.height > EXTENSION_IMAGE_MAX_PIXELS) {
            return { code: 'limit', message: `The png to copy is ${size.width} by ${size.height}, more than ${EXTENSION_IMAGE_MAX_PIXELS} pixels` };
        }
    }

    return null;
}

/* The paper, orientation and margins of a page `host.render` and `host.print` lay out on: A4 portrait with margins unless it says otherwise. */
export const RENDER_PAPER_SIZES = ['A4', 'A3', 'Letter', 'Legal'] as const;
export const RENDER_ORIENTATIONS = ['portrait', 'landscape'] as const;
export const RENDER_MARGINS = ['default', 'none'] as const;
export const RENDER_FORMATS = ['pdf', 'png', 'svg', 'html'] as const;
export type ExtensionRenderFormat = (typeof RENDER_FORMATS)[number];
const RENDER_THEMES = ['light', 'dark'];
const RENDER_TARGET_KEYS = ['file', 'component', 'html', 'node', 'nodes', 'view'];
/* The most nodes one render of a selection names. */
export const RENDER_MAX_NODES = 500;
/*
 * The bounds of a PNG, for the client and the shell alike: its layout width in CSS pixels, its scale, and its longest
 * side in pixels of the result, beside `EXTENSION_IMAGE_MAX_PIXELS` for its area. Past the side or the area it is `limit`.
 */
export const RENDER_PNG_MAX_WIDTH = 8192;
export const RENDER_PNG_MIN_SCALE = 0.5;
export const RENDER_PNG_MAX_SCALE = 4;
export const RENDER_PNG_MAX_EDGE = 16384;

/*
 * What a node or a view of each kind renders to, and the permissions it asks beside `context.read`. Every other kind
 * answers `unavailable`. A file, a component or HTML handed in directly renders to `pdf`, `png` and `html`. A canvas,
 * and a selection of nodes on one, also asks what each of its nodes reads (`renderMemberPermissions`); it renders to
 * `svg` only while each of them is a vector (`RENDER_VECTOR_KINDS`). `host.print` prints what renders to `pdf`.
 */
export const RENDER_KINDS: Readonly<Record<string, { formats: readonly ExtensionRenderFormat[]; permissions: readonly string[] }>> = {
    file: { formats: ['pdf', 'png', 'html'], permissions: ['files.read'] },
    note: { formats: ['pdf', 'png', 'html'], permissions: ['files.read'] },
    // A drawing, a diagram and a canvas are pictures: as a document a person keeps, their `svg` is what they are.
    drawing: { formats: ['png', 'svg'], permissions: [] },
    diagram: { formats: ['png', 'svg'], permissions: [] },
    // A thread is drawn as markdown, so a picture of the project it names is read as a note's is.
    chat: { formats: ['pdf', 'png', 'html'], permissions: ['chats.read', 'files.read'] },
    canvas: { formats: ['png', 'svg'], permissions: [] }
};

/* The nodes on a canvas an SVG of it can hold: what is drawn as vectors, and a group, which is only its frame. */
export const RENDER_VECTOR_KINDS: readonly string[] = ['drawing', 'diagram', 'group'];
const DIRECT_RENDER_FORMATS: readonly ExtensionRenderFormat[] = ['pdf', 'png', 'html'];

function isRenderFormat(format: string): format is ExtensionRenderFormat {
    return (RENDER_FORMATS as readonly string[]).includes(format);
}

export interface ExtensionRenderPage {
    size?: (typeof RENDER_PAPER_SIZES)[number];
    orientation?: (typeof RENDER_ORIENTATIONS)[number];
    margins?: (typeof RENDER_MARGINS)[number];
}

function oneOf(value: unknown, allowed: readonly string[]): boolean {
    return value === undefined || allowed.includes(value as string);
}

/*
 * Why what `host.render` is handed is of the wrong shape, or null when it is right: one target (`renderTargetProblem`)
 * and options that name a format. Whether the file is inside the project is no question of shape: outside it the call
 * answers `outside-project`. Nor is a format this Ruimte does not know, which answers `unavailable`
 * (`renderUnavailable`), so an extension can ask for what a later Ruimte adds and hear it is missing.
 */
export function renderProblem(target: unknown, options: unknown): string | null {
    const wrong = renderTargetProblem(target, 'render');

    if (wrong !== null) {
        return wrong;
    }

    if (typeof options !== 'object' || options === null) {
        return `render: options name a format, one of ${RENDER_FORMATS.join(', ')}`;
    }

    const { format, page, width, scale } = options as Record<string, unknown>;

    if (typeof format !== 'string' || format === '') {
        return `render: format is one of ${RENDER_FORMATS.join(', ')}`;
    }

    const known = isRenderFormat(format);

    // An HTML document keeps its page for when a person prints it.
    if (known && page !== undefined && format !== 'pdf' && format !== 'html') {
        return 'render: page is for a pdf or html';
    }

    if (known && (width !== undefined || scale !== undefined) && format !== 'png') {
        return 'render: width and scale are for a png';
    }

    if (width !== undefined && (typeof width !== 'number' || !Number.isInteger(width) || width < 1 || width > RENDER_PNG_MAX_WIDTH)) {
        return `render: width is a whole number of pixels from 1 to ${RENDER_PNG_MAX_WIDTH}`;
    }

    if (scale !== undefined && (typeof scale !== 'number' || !(scale >= RENDER_PNG_MIN_SCALE && scale <= RENDER_PNG_MAX_SCALE))) {
        return `render: scale is a number from ${RENDER_PNG_MIN_SCALE} to ${RENDER_PNG_MAX_SCALE}`;
    }

    return renderLayoutProblem(options, 'render');
}

/* Why what `host.print` is handed is of the wrong shape, or null when it is right: a target as for `render`, and options without a format. */
export function printProblem(target: unknown, options: unknown): string | null {
    const wrong = renderTargetProblem(target, 'print');

    if (wrong !== null) {
        return wrong;
    }

    if (options === undefined) {
        return null;
    }

    if (typeof options !== 'object' || options === null) {
        return 'print: options must be an object';
    }

    return renderLayoutProblem(options, 'print');
}

/* One target: a file by its path, a lazy component with its props, HTML, a node, some nodes of one canvas, or a view. */
function renderTargetProblem(target: unknown, call: string): string | null {
    const named = typeof target === 'object' && target !== null ? RENDER_TARGET_KEYS.filter((key) => key in target) : [];

    if (named.length !== 1) {
        return `${call}: target is one of { file }, { component }, { html }, { node }, { nodes } or { view }`;
    }

    const { file, component, props, html, node, view } = target as Record<string, unknown>;

    if (named[0] === 'file' && (typeof file !== 'string' || file === '')) {
        return `${call}: file is the path of a file of the project`;
    }

    if (named[0] === 'component') {
        const lazy = lazyComponentProblem({ component }, call);

        if (lazy !== null) {
            return lazy;
        }

        if (props !== undefined && (typeof props !== 'object' || props === null)) {
            return `${call}: props must be an object`;
        }
    }

    if (named[0] === 'html' && typeof html !== 'string') {
        return `${call}: html must be a string`;
    }

    if (named[0] === 'nodes') {
        const refs = (target as { nodes?: unknown }).nodes;

        if (
            !Array.isArray(refs) ||
            refs.length === 0 ||
            refs.length > RENDER_MAX_NODES ||
            refs.some((ref) => typeof ref !== 'object' || ref === null || typeof (ref as { id?: unknown }).id !== 'string' || (ref as { id: string }).id === '')
        ) {
            return `${call}: nodes is a list of 1 to ${RENDER_MAX_NODES} NodeRefs, { id }`;
        }

        if (new Set(refs.map((ref: { id: string }) => ref.id)).size !== refs.length) {
            return `${call}: nodes names each node once`;
        }
    }

    for (const [key, ref] of [
        ['node', node],
        ['view', view]
    ] as const) {
        if (
            named[0] === key &&
            (typeof ref !== 'object' || ref === null || typeof (ref as { id?: unknown }).id !== 'string' || (ref as { id: string }).id === '')
        ) {
            return `${call}: ${key} is a ${key === 'node' ? 'NodeRef' : 'ViewRef'}, { id }`;
        }
    }

    return null;
}

/* The theme, page, css and title a render and a print share. */
function renderLayoutProblem(options: object, call: string): string | null {
    const { theme, page, css, title } = options as Record<string, unknown>;

    if (!oneOf(theme, RENDER_THEMES)) {
        return `${call}: theme is light or dark`;
    }

    if (page !== undefined) {
        if (typeof page !== 'object' || page === null) {
            return `${call}: page must be an object`;
        }

        const { size, orientation, margins } = page as Record<string, unknown>;

        if (!oneOf(size, RENDER_PAPER_SIZES)) {
            return `${call}: page.size is one of ${RENDER_PAPER_SIZES.join(', ')}`;
        }

        if (!oneOf(orientation, RENDER_ORIENTATIONS)) {
            return `${call}: page.orientation is one of ${RENDER_ORIENTATIONS.join(', ')}`;
        }

        if (!oneOf(margins, RENDER_MARGINS)) {
            return `${call}: page.margins is one of ${RENDER_MARGINS.join(', ')}`;
        }
    }

    if (css !== undefined && typeof css !== 'string') {
        return `${call}: css must be a string`;
    }

    if (title !== undefined && typeof title !== 'string') {
        return `${call}: title must be a string`;
    }

    return null;
}

/*
 * The permissions a render or a print of this target needs before it is looked at: a file is read, as `files.readBytes`
 * reads it; a node or a view needs `context.read`, and then what its kind asks (`renderKindPermissions`); a component or
 * HTML none.
 */
export function renderPermissions(target: object): readonly string[] {
    if ('file' in target) {
        return ['files.read'];
    }

    return 'node' in target || 'nodes' in target || 'view' in target ? ['context.read'] : [];
}

/*
 * What a canvas or a selection asks for the nodes on it, beside `context.read`: what each kind that renders reads, once.
 * A node of a kind that does not render is drawn as its frame and title alone, so it reads nothing and asks nothing.
 */
export function renderMemberPermissions(kinds: readonly string[]): readonly string[] {
    return [...new Set(kinds.flatMap((kind) => (kind !== 'canvas' && Object.hasOwn(RENDER_KINDS, kind) ? RENDER_KINDS[kind]!.permissions : [])))];
}

/* Why a canvas of nodes of these kinds does not render to SVG, or null when every one is a vector. */
export function renderVectorProblem(kinds: readonly string[]): string | null {
    const other = kinds.find((kind) => !RENDER_VECTOR_KINDS.includes(kind));

    return other === undefined ? null : `A canvas renders to svg only while every node on it is a drawing, a diagram or a group, and this one holds a ${other}`;
}

/* What a node or a view of this kind asks beside `context.read`, or null for a kind that does not render. */
export function renderKindPermissions(kind: string): readonly string[] | null {
    return Object.hasOwn(RENDER_KINDS, kind) ? RENDER_KINDS[kind]!.permissions : null;
}

/*
 * Why a render to `format` is unavailable for what it draws, or null when it renders: a format this Ruimte does not
 * know, or a node or a view by its kind, or null for a file, a component or HTML handed in directly. SVG is only for a
 * drawing or a diagram, which are vectors. A print asks for `pdf`, since the shell prints what it would put in one.
 */
export function renderUnavailable(kind: string | null, format: string): string | null {
    if (!isRenderFormat(format)) {
        return `This Ruimte cannot render to ${format}`;
    }

    if (kind === null) {
        return DIRECT_RENDER_FORMATS.includes(format) ? null : `Only a drawing or a diagram renders to ${format}`;
    }

    if (!Object.hasOwn(RENDER_KINDS, kind)) {
        return `A ${kind} cannot be rendered`;
    }

    return RENDER_KINDS[kind]!.formats.includes(format) ? null : `A ${kind} cannot be rendered to ${format}`;
}

/* What an extension's `locales/<language>.json` holds: words, by key, nested as deep as it likes. */
export interface ExtensionWords {
    readonly [key: string]: string | ExtensionWords;
}

/* A language's words over English, key by key down every nested object, so a word a language lacks stays English. */
export function wordsOver(english: ExtensionWords, own: ExtensionWords): ExtensionWords {
    const merged: Record<string, string | ExtensionWords> = { ...english };

    for (const [key, value] of Object.entries(own)) {
        const under = merged[key];

        merged[key] = typeof value === 'object' && typeof under === 'object' ? wordsOver(under, value) : value;
    }

    return merged;
}

function wordAt(words: ExtensionWords, key: string): string | undefined {
    const flat = words[key];

    if (typeof flat === 'string') {
        return flat;
    }

    let found: string | ExtensionWords | undefined = words;

    for (const part of key.split('.')) {
        found = typeof found === 'object' ? found[part] : undefined;
    }

    return typeof found === 'string' ? found : undefined;
}

/*
 * The words of `t` in `useLocale`, on the client and in a test alike: a key with dots reads into nested objects, and with a
 * number `count` the form of the language for it (`<key>_one`, `<key>_other`) comes first. An unknown key reads as itself.
 */
export function extensionWord(words: ExtensionWords, language: string, key: string, values: Readonly<Record<string, string | number>> = {}): string {
    const count = values.count;
    const plural = typeof count === 'number' ? [`${key}_${new Intl.PluralRules(language).select(count)}`, `${key}_other`] : [];
    const text = [...plural, key].map((each) => wordAt(words, each)).find((each) => each !== undefined) ?? key;

    return Object.entries(values).reduce((written, [name, value]) => written.replaceAll(`{{${name}}}`, String(value)), text);
}
