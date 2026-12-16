import { base64Of } from '@/base64';
import { pageLayout, type PageOptions } from './page';
import printCss from './print.css?raw';

/*
 * A laid-out container in the client's page made into one self-contained HTML document: what a print window prints, a
 * capture photographs or a person saves. Nothing in it runs or reaches out: pictures, canvases and the fonts in use come
 * along as data URLs, the CSP admits no script, and what only works on screen is left out.
 */

export type SnapshotFormat = 'pdf' | 'png' | 'html';
export type SnapshotTheme = 'light' | 'dark';

export interface SnapshotOptions {
    format: SnapshotFormat;
    theme: SnapshotTheme;
    page?: PageOptions;
    // An extension's own rules, after every default so they win. The extension is trusted code, so they go in as given.
    css?: string;
    // The client's own rules from `document.styleSheets`; off for content that brings its own look.
    appStyles?: boolean;
    lang?: string;
    title?: string;
    // A plain color every page lies on, its margins too, such as a note's paper; the theme's surface when empty.
    ground?: string;
    // Folders whose path must not stay behind in an attribute, such as the project folder; home folders always count.
    privatePaths?: readonly string[];
}

// What a font looks like to the snapshot: the faces in `document.fonts`, of which only the loaded ones come along.
export interface SnapshotFontFace {
    family: string;
    style: string;
    weight: string;
    stretch?: string;
    unicodeRange?: string;
    status: string;
}

// Everything the snapshot reaches outside the container, so a test hands in its own.
export interface SnapshotDeps {
    fetchBlob: (url: string) => Promise<Blob>;
    canvasToDataUrl: (canvas: HTMLCanvasElement) => string;
    styleSheets: () => Iterable<CSSStyleSheet>;
    // Null where the page has no font list: then no face is known to be in use.
    fonts: () => Iterable<SnapshotFontFace> | null;
    // The color of the theme's ground, for the margins of a page.
    pageBackground: (container: HTMLElement) => string;
    baseUrl: string;
}

// The most one document may weigh, the same as a file an extension may write.
export const SNAPSHOT_MAX_BYTES = 32 * 1024 * 1024;

export type SnapshotErrorCode = 'limit' | 'failed';

/* A snapshot that could not be made: `limit` over `SNAPSHOT_MAX_BYTES`, `failed` for a picture that would not come along. */
export class SnapshotError extends Error {
    readonly code: SnapshotErrorCode;

    constructor(code: SnapshotErrorCode, message: string) {
        super(message);
        this.name = 'SnapshotError';
        this.code = code;
    }
}

// Gone from the copy: what runs, what loads a page of its own, what only plays on screen and what was a page's head.
const REMOVED_ELEMENTS = [
    'script',
    'noscript',
    'iframe',
    'frame',
    'frameset',
    'object',
    'embed',
    'applet',
    'portal',
    'link',
    'meta',
    'base',
    'template',
    'style',
    'video',
    'audio',
    'source',
    'track',
    'dialog',
    'button',
    'select',
    'textarea',
    '[data-render-skip]'
].join(', ');

// An attribute that sends a form, or that names one.
const FORM_ATTRIBUTES = ['action', 'method', 'formaction', 'formmethod', 'formtarget', 'formenctype', 'form', 'name'];

// An attribute that holds a URL a browser would follow or load.
const URL_ATTRIBUTES = ['href', 'xlink:href', 'src', 'action', 'formaction', 'poster', 'background', 'ping', 'data'];

const ACTIVE_URL = /^\s*(javascript|vbscript|data\s*:\s*text\/html)/i;

// Paths that name a person's own folders on every platform Ruimte runs on.
const HOME_PATH = /(^|[\s"'(=])(file:|~\/|\/Users\/|\/home\/|\/root\/|[A-Za-z]:[\\/](Users|Documents and Settings)[\\/])/;

/*
 * The container as a standalone document. B1's stage hands in a container laid out at the page's content width, in the
 * theme it asks for, once everything in it is ready.
 */
export async function snapshot(container: HTMLElement, options: SnapshotOptions, deps: Partial<SnapshotDeps> = {}): Promise<string> {
    const doc = container.ownerDocument;
    const used: SnapshotDeps = { ...defaultDeps(doc), ...deps };
    const budget = { bytes: 0 };
    const copy = container.cloneNode(true) as HTMLElement;
    const pairs = mediaPairs(container, copy);

    embedCanvases(pairs, used, budget);
    await embedImages(pairs, used, budget);
    cleanOwnDom(copy, options.privatePaths ?? []);
    if (options.format === 'html') {
        keepOnlyCarried(copy);
    }

    const appCss = options.appStyles === false ? '' : await collectCss(used, options.format, budget);
    const layout = pageLayout(options.page);
    const own = safeCssValue(options.ground ?? '');
    const ground = own ?? safeCssValue(used.pageBackground(container));
    // A ground of its own lies under the whole document too, so the content box of a page wears what its margins do.
    const groundCss = ground === null ? '' : `\n@page { background: ${ground}; }${own === null ? '' : `\nhtml, body { background: ${own}; }`}`;
    // A PNG has no page: it is captured at the width the stage laid it out at, and a page's content width would center
    // anything wider at that width and push the rest out of the picture.
    const pageCss = options.format === 'png' ? groundCss : `${layout.css}${groundCss}`;
    const html = documentOf({
        lang: options.lang ?? (doc.documentElement.lang || 'en'),
        theme: options.theme,
        title: options.title ?? '',
        csp: cspFor(),
        styles: [appCss, `${printCss}\n${pageCss}`, options.css ?? ''],
        body: copy.outerHTML
    });

    const bytes = new TextEncoder().encode(html).byteLength;
    if (bytes > SNAPSHOT_MAX_BYTES) {
        throw new SnapshotError('limit', `the document is ${bytes} bytes, more than ${SNAPSHOT_MAX_BYTES}`);
    }
    return html;
}

/*
 * The CSP that travels with the document: it holds only what it carries, for a print, a capture and a saved file alike.
 * The render window loads nothing but data URLs either, so a source anywhere else could never load there.
 */
export function cspFor(): string {
    return ["default-src 'none'", 'img-src data:', 'font-src data:', "style-src 'unsafe-inline'", "base-uri 'none'", "form-action 'none'"].join('; ');
}

function defaultDeps(doc: Document): SnapshotDeps {
    const view = doc.defaultView;
    return {
        fetchBlob: async (url) => {
            const response = await fetch(url);
            if (!response.ok) {
                throw new Error(`${response.status} ${response.statusText}`);
            }
            return await response.blob();
        },
        canvasToDataUrl: (canvas) => canvas.toDataURL('image/png'),
        styleSheets: () => [...doc.styleSheets, ...(doc.adoptedStyleSheets ?? [])],
        fonts: () => (doc.fonts === undefined ? null : (doc.fonts as unknown as Iterable<FontFace>)),
        pageBackground: (container) => view?.getComputedStyle(container).getPropertyValue('--surface').trim() ?? '',
        baseUrl: doc.baseURI
    };
}

function spend(budget: { bytes: number }, added: number): void {
    budget.bytes += added;
    if (budget.bytes > SNAPSHOT_MAX_BYTES) {
        throw new SnapshotError('limit', `what the document embeds is more than ${SNAPSHOT_MAX_BYTES} bytes`);
    }
}

async function dataUrlOf(blob: Blob): Promise<string> {
    const type = blob.type === '' ? 'application/octet-stream' : blob.type;
    return `data:${type};base64,${base64Of(new Uint8Array(await blob.arrayBuffer()))}`;
}

interface MediaPair {
    source: Element;
    copy: Element;
}

/*
 * Each picture and canvas of the copy beside the one it was cloned from, paired while the two trees still match, and
 * without what leaves the copy anyway, so a skipped control's picture is never fetched.
 */
function mediaPairs(original: HTMLElement, copy: HTMLElement): MediaPair[] {
    const selector = 'img, canvas, image';
    const sources = [...original.querySelectorAll(selector)];
    return [...copy.querySelectorAll(selector)]
        .map((element, index) => ({ source: sources[index], copy: element }))
        .filter((pair) => pair.source !== undefined && pair.copy.closest('[data-render-skip]') === null);
}

// A clone has no pixels of a canvas, so each becomes a picture of what the original drew.
function embedCanvases(pairs: MediaPair[], deps: SnapshotDeps, budget: { bytes: number }): void {
    for (const pair of pairs) {
        if (pair.copy.localName !== 'canvas') {
            continue;
        }
        const canvas = pair.copy;
        const source = pair.source as HTMLCanvasElement;
        let url: string;
        try {
            url = deps.canvasToDataUrl(source);
        } catch (error) {
            throw new SnapshotError('failed', `canvas-failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        spend(budget, url.length);

        const picture = canvas.ownerDocument.createElement('img');
        picture.setAttribute('src', url);
        picture.setAttribute('width', String(source.width));
        picture.setAttribute('height', String(source.height));
        for (const name of ['class', 'style', 'role', 'aria-label']) {
            const value = canvas.getAttribute(name);
            if (value !== null) {
                picture.setAttribute(name, value);
            }
        }
        if (!picture.hasAttribute('alt')) {
            picture.setAttribute('alt', canvas.getAttribute('aria-label') ?? '');
        }
        canvas.replaceWith(picture);
    }
}

// Every picture comes along as a data URL: a `blob:` or machine URL means nothing outside the client's page.
async function embedImages(pairs: MediaPair[], deps: SnapshotDeps, budget: { bytes: number }): Promise<void> {
    await Promise.all(
        pairs.map(async ({ source, copy }) => {
            if (copy.localName === 'img') {
                const url = (source as HTMLImageElement).currentSrc || copy.getAttribute('src') || '';
                for (const name of ['srcset', 'sizes', 'loading', 'decoding', 'fetchpriority', 'crossorigin']) {
                    copy.removeAttribute(name);
                }
                if (url !== '' && !url.startsWith('data:')) {
                    copy.setAttribute('src', await fetchAsDataUrl(url, deps, budget, 'image-failed'));
                }
                return;
            }

            // An SVG `<image>`, by either name of its link.
            if (copy.localName === 'image') {
                for (const name of ['href', 'xlink:href']) {
                    const url = copy.getAttribute(name);
                    if (url !== null && url !== '' && !url.startsWith('data:') && !url.startsWith('#')) {
                        copy.setAttribute(name, await fetchAsDataUrl(url, deps, budget, 'image-failed'));
                    }
                }
            }
        })
    );
}

async function fetchAsDataUrl(url: string, deps: SnapshotDeps, budget: { bytes: number }, failure: string): Promise<string> {
    let blob: Blob;
    try {
        blob = await deps.fetchBlob(new URL(url, deps.baseUrl).href);
    } catch (error) {
        throw new SnapshotError('failed', `${failure}: ${nameOf(url)}: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Base64 weighs four bytes for every three, and the bound is checked before the bytes are encoded.
    spend(budget, Math.ceil(blob.size / 3) * 4);
    return await dataUrlOf(blob);
}

// The last segment of a URL, so an error names the picture and never a whole local path.
function nameOf(url: string): string {
    if (url.startsWith('blob:')) {
        return 'blob';
    }
    const path = url.split(/[?#]/)[0];
    return path.slice(path.lastIndexOf('/') + 1) || path;
}

/* What only works on screen leaves the copy, and nothing in it runs, loads, sends or names a local path. */
export function cleanOwnDom(root: HTMLElement, privatePaths: readonly string[]): void {
    for (const element of [...root.querySelectorAll(REMOVED_ELEMENTS)]) {
        element.remove();
    }

    // A form's content stays as content; only the form goes.
    for (const form of [...root.querySelectorAll('form')]) {
        form.replaceWith(...form.childNodes);
    }

    // A checkbox of a task list stays as a mark on paper; any other input has nothing to show there.
    for (const input of [...root.querySelectorAll('input')]) {
        const type = (input.getAttribute('type') ?? 'text').toLowerCase();
        if (type === 'checkbox' || type === 'radio') {
            input.setAttribute('disabled', '');
        } else {
            input.remove();
        }
    }

    // A folded section prints open, or its content would be missing from the page.
    for (const details of [...root.querySelectorAll('details')]) {
        details.setAttribute('open', '');
    }

    const paths = privatePaths.filter((path) => path.trim().length > 1);
    for (const element of [root, ...root.querySelectorAll('*')]) {
        cleanAttributes(element, paths);
    }
}

function cleanAttributes(element: Element, privatePaths: readonly string[]): void {
    for (const { name, value } of [...element.attributes]) {
        const lower = name.toLowerCase();
        if (lower.startsWith('on') || lower === 'contenteditable' || lower === 'autofocus' || FORM_ATTRIBUTES.includes(lower)) {
            element.removeAttribute(name);
            continue;
        }

        if (URL_ATTRIBUTES.includes(lower) && ACTIVE_URL.test(value)) {
            element.removeAttribute(name);
            continue;
        }

        // A link goes only somewhere a reader of the document can follow: the web, a mail or a place in the document.
        if (lower === 'href' && element.localName === 'a' && !/^(https?:|mailto:|#)/i.test(value.trim())) {
            element.removeAttribute(name);
            continue;
        }

        if (lower === 'target') {
            element.removeAttribute(name);
            continue;
        }

        // A data URL is base64, in which a slash is just a character.
        if (!value.startsWith('data:') && (HOME_PATH.test(value) || privatePaths.some((path) => value.includes(path)))) {
            element.removeAttribute(name);
        }
    }
}

/*
 * A saved file names nothing it does not carry: every URL a browser would load, in an attribute or an inline style, is a
 * data URL or a place in the document, or it goes. Whatever else it named is an address of the page that made it, such
 * as the client's origin, a `blob:` of it or the machine. A link stays, since nothing loads until a reader follows it.
 */
function keepOnlyCarried(root: HTMLElement): void {
    for (const element of [root, ...root.querySelectorAll('*')]) {
        for (const { name, value } of [...element.attributes]) {
            const lower = name.toLowerCase();
            if (lower === 'style') {
                element.setAttribute(name, carriedUrls(value));
            } else if (URL_ATTRIBUTES.includes(lower) && !(lower === 'href' && element.localName === 'a') && !isCarried(value)) {
                element.removeAttribute(name);
            }
        }
    }
}

function isCarried(url: string): boolean {
    const trimmed = url.trim();
    return trimmed === '' || trimmed.startsWith('data:') || trimmed.startsWith('#');
}

/*
 * Every `url()` of CSS that is no data URL or fragment made an empty data URL, which loads nothing: what the CSP would
 * block anyway, now without the address in the text. The declaration stays valid, so it falls back as a blocked load does.
 */
function carriedUrls(cssText: string): string {
    return cssText.replace(CSS_URL, (whole, _quote: string, url: string) => (isCarried(url) ? whole : 'url("data:,")'));
}

/*
 * The client's own rules, as one text. A sheet from another origin keeps its rules to itself and is left out, an
 * imported sheet comes in place, and a relative URL becomes absolute against the sheet it came from. Of the fonts only
 * the loaded faces come along, as data URLs, since an absolute URL does not load in a print window under `bun dev`.
 */
async function collectCss(deps: SnapshotDeps, format: SnapshotFormat, budget: { bytes: number }): Promise<string> {
    const loaded = loadedFaces(deps.fonts());
    const parts: string[] = [];
    for (const sheet of deps.styleSheets()) {
        parts.push(await sheetText(sheet, deps.baseUrl, deps, format, loaded, budget));
    }
    return parts.filter((part) => part !== '').join('\n');
}

async function sheetText(
    sheet: CSSStyleSheet,
    fallbackBase: string,
    deps: SnapshotDeps,
    format: SnapshotFormat,
    loaded: LoadedFaces,
    budget: { bytes: number }
): Promise<string> {
    let rules: CSSRuleList;
    try {
        rules = sheet.cssRules;
    } catch {
        return '';
    }

    const base = sheet.href ?? fallbackBase;
    const parts: string[] = [];
    for (const rule of [...rules]) {
        const imported = (rule as Partial<CSSImportRule>).styleSheet;
        if (imported !== undefined && imported !== null) {
            const text = await sheetText(imported, base, deps, format, loaded, budget);
            const media = (rule as CSSImportRule).media?.mediaText ?? '';
            parts.push(media === '' || media === 'all' ? text : `@media ${media} {\n${text}\n}`);
            continue;
        }
        if (rule.cssText.startsWith('@import')) {
            continue;
        }

        const text = absoluteUrls(rule.cssText, base);
        const kept = text.startsWith('@font-face') ? await fontFaceText(text, deps, format, loaded, budget) : text;
        parts.push(format === 'html' ? carriedUrls(kept) : kept);
    }
    return parts.filter((part) => part !== '').join('\n');
}

const CSS_URL = /url\(\s*(['"]?)(.*?)\1\s*\)/g;

/* Every relative `url()` of a rule made absolute against its sheet; a data URL and a fragment (an SVG paint) stay. */
export function absoluteUrls(cssText: string, base: string): string {
    return cssText.replace(CSS_URL, (whole, quote: string, url: string) => {
        if (url === '' || url.startsWith('data:') || url.startsWith('#')) {
            return whole;
        }
        try {
            return `url(${quote || '"'}${new URL(url, base).href}${quote || '"'})`;
        } catch {
            return whole;
        }
    });
}

type LoadedFaces = Set<string> | null;

function faceKey(family: string, style: string, weight: string, unicodeRange: string): string {
    const range = unicodeRange.toLowerCase().replace(/\s+/g, '');
    return [
        family
            .trim()
            .replace(/^['"]|['"]$/g, '')
            .toLowerCase(),
        (style.trim() || 'normal').toLowerCase(),
        normalWeight(weight),
        range === '' || range === 'u+0-10ffff' ? '*' : range
    ].join('|');
}

function normalWeight(weight: string): string {
    const value = weight.trim().toLowerCase();
    if (value === '' || value === 'normal') {
        return '400';
    }
    if (value === 'bold') {
        return '700';
    }
    return value;
}

function loadedFaces(fonts: Iterable<SnapshotFontFace> | null): LoadedFaces {
    if (fonts === null) {
        return null;
    }
    const keys = new Set<string>();
    for (const face of fonts) {
        if (face.status === 'loaded') {
            keys.add(faceKey(face.family, face.style, face.weight, face.unicodeRange ?? ''));
        }
    }
    return keys;
}

/*
 * One `@font-face` of the client's: a loaded face comes along with its first source as a data URL, and a face nothing
 * used is left out. A face that cannot be fetched keeps its absolute URL for a print or a capture: the render window
 * loads only data URLs, so the face fails there and the render answers `failed` instead of printing in a fallback font.
 * A saved file leaves it out. Without a font list nothing is known to be loaded.
 */
async function fontFaceText(ruleText: string, deps: SnapshotDeps, format: SnapshotFormat, loaded: LoadedFaces, budget: { bytes: number }): Promise<string> {
    const descriptors = fontDescriptors(ruleText);
    const get = (name: string) => descriptors.find(([key]) => key === name)?.[1] ?? '';
    const key = faceKey(get('font-family'), get('font-style'), get('font-weight'), get('unicode-range'));

    if (loaded === null) {
        return format === 'html' ? '' : ruleText;
    }
    if (!loaded.has(key)) {
        return '';
    }

    const source = firstSource(get('src'));
    if (source === null) {
        return format === 'html' ? '' : ruleText;
    }
    if (source.url.startsWith('data:')) {
        return ruleText;
    }

    let embedded: string;
    try {
        embedded = await fetchAsDataUrl(source.url, deps, budget, 'font-failed');
    } catch (error) {
        if (error instanceof SnapshotError && error.code === 'limit') {
            throw error;
        }
        return format === 'html' ? '' : ruleText;
    }

    const src = `url("${embedded}")${source.format === '' ? '' : ` ${source.format}`}`;
    const kept = descriptors.map(([name, value]) => `${name}: ${name === 'src' ? src : value};`);
    return `@font-face { ${kept.join(' ')} }`;
}

/* The descriptors of an `@font-face` rule in order, split on the semicolons outside quotes and parentheses. */
export function fontDescriptors(ruleText: string): [string, string][] {
    const open = ruleText.indexOf('{');
    const close = ruleText.lastIndexOf('}');
    const body = open === -1 ? '' : ruleText.slice(open + 1, close === -1 ? undefined : close);
    const parts: string[] = [];
    let depth = 0;
    let quote: string | null = null;
    let start = 0;

    for (let i = 0; i < body.length; i++) {
        const char = body[i];
        if (quote !== null) {
            if (char === '\\') {
                i++;
            } else if (char === quote) {
                quote = null;
            }
        } else if (char === '"' || char === "'") {
            quote = char;
        } else if (char === '(') {
            depth++;
        } else if (char === ')') {
            depth = Math.max(0, depth - 1);
        } else if (char === ';' && depth === 0) {
            parts.push(body.slice(start, i));
            start = i + 1;
        }
    }
    parts.push(body.slice(start));

    return parts
        .map((part) => {
            const colon = part.indexOf(':');
            return colon === -1 ? null : ([part.slice(0, colon).trim().toLowerCase(), part.slice(colon + 1).trim()] as [string, string]);
        })
        .filter((entry): entry is [string, string] => entry !== null && entry[0] !== '');
}

function firstSource(src: string): { url: string; format: string } | null {
    const match = /url\(\s*(['"]?)(.*?)\1\s*\)\s*(format\([^)]*\))?/.exec(src);
    if (match === null || match[2] === '') {
        return null;
    }
    return { url: match[2], format: match[3] ?? '' };
}

/* A color from the page's computed style, or null when it is empty or could break out of its declaration. */
function safeCssValue(value: string): string | null {
    const trimmed = value.trim();
    if (trimmed === '' || /[;{}<>\\]|\/\*/.test(trimmed)) {
        return null;
    }
    return trimmed;
}

function escapeHtml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// A style element ends at the first `</style`, which CSS writes as `<\/style` with the same meaning.
function styleElement(css: string): string {
    return `<style>\n${css.replace(/<\/(style)/gi, '<\\/$1')}\n</style>`;
}

function documentOf(parts: { lang: string; theme: SnapshotTheme; title: string; csp: string; styles: string[]; body: string }): string {
    return [
        '<!doctype html>',
        `<html lang="${escapeHtml(parts.lang)}" data-theme="${parts.theme}">`,
        '<head>',
        '<meta charset="utf-8">',
        `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(parts.csp)}">`,
        `<title>${escapeHtml(parts.title)}</title>`,
        ...parts.styles.filter((css) => css.trim() !== '').map(styleElement),
        '</head>',
        '<body>',
        `<main data-render-root>${parts.body}</main>`,
        '</body>',
        '</html>'
    ].join('\n');
}
