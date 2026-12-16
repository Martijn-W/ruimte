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
    // A file asks `files.read`, which depends on the target, so the call asks it itself (`renderPermission`).
    'host.render',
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

/* The paper, orientation and margins of a page `host.render` prints on: A4 portrait with margins unless it says otherwise. */
export const RENDER_PAPER_SIZES = ['A4', 'A3', 'Letter', 'Legal'] as const;
export const RENDER_ORIENTATIONS = ['portrait', 'landscape'] as const;
export const RENDER_MARGINS = ['default', 'none'] as const;
export const RENDER_FORMATS = ['pdf'] as const;
const RENDER_THEMES = ['light', 'dark'];
const RENDER_TARGET_KEYS = ['file', 'component', 'html'];

export interface ExtensionRenderPage {
    size?: (typeof RENDER_PAPER_SIZES)[number];
    orientation?: (typeof RENDER_ORIENTATIONS)[number];
    margins?: (typeof RENDER_MARGINS)[number];
}

function oneOf(value: unknown, allowed: readonly string[]): boolean {
    return value === undefined || allowed.includes(value as string);
}

/*
 * Why what `host.render` is handed is of the wrong shape, or null when it is right: one target, a file by its path, a
 * lazy component with its props or HTML, and options with a format it makes. Whether the file is inside the project is
 * no question of shape: outside it the call answers `outside-project`.
 */
export function renderProblem(target: unknown, options: unknown): string | null {
    const named = typeof target === 'object' && target !== null ? RENDER_TARGET_KEYS.filter((key) => key in target) : [];

    if (named.length !== 1) {
        return 'render: target is one of { file }, { component } or { html }';
    }

    const { file, component, props, html } = target as { file?: unknown; component?: unknown; props?: unknown; html?: unknown };

    if (named[0] === 'file' && (typeof file !== 'string' || file === '')) {
        return 'render: file is the path of a file of the project';
    }

    if (named[0] === 'component') {
        const lazy = lazyComponentProblem({ component }, 'render');

        if (lazy !== null) {
            return lazy;
        }

        if (props !== undefined && (typeof props !== 'object' || props === null)) {
            return 'render: props must be an object';
        }
    }

    if (named[0] === 'html' && typeof html !== 'string') {
        return 'render: html must be a string';
    }

    if (typeof options !== 'object' || options === null) {
        return `render: options name a format, one of ${RENDER_FORMATS.join(', ')}`;
    }

    const { format, theme, page, css, title } = options as Record<string, unknown>;

    if (format === undefined || !oneOf(format, RENDER_FORMATS)) {
        return `render: format is one of ${RENDER_FORMATS.join(', ')}`;
    }

    if (!oneOf(theme, RENDER_THEMES)) {
        return 'render: theme is light or dark';
    }

    if (page !== undefined) {
        if (typeof page !== 'object' || page === null) {
            return 'render: page must be an object';
        }

        const { size, orientation, margins } = page as Record<string, unknown>;

        if (!oneOf(size, RENDER_PAPER_SIZES)) {
            return `render: page.size is one of ${RENDER_PAPER_SIZES.join(', ')}`;
        }

        if (!oneOf(orientation, RENDER_ORIENTATIONS)) {
            return `render: page.orientation is one of ${RENDER_ORIENTATIONS.join(', ')}`;
        }

        if (!oneOf(margins, RENDER_MARGINS)) {
            return `render: page.margins is one of ${RENDER_MARGINS.join(', ')}`;
        }
    }

    if (css !== undefined && typeof css !== 'string') {
        return 'render: css must be a string';
    }

    if (title !== undefined && typeof title !== 'string') {
        return 'render: title must be a string';
    }

    return null;
}

/* The permission a render of this target needs: a file is read, as `files.readBytes` reads it; a component or HTML needs none. */
export function renderPermission(target: object): string | null {
    return 'file' in target ? 'files.read' : null;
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
