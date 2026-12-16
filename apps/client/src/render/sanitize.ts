/*
 * HTML an extension hands in as a source is no content of the client's page: it is parsed in a document without a
 * window, where nothing runs or loads, and only what neither runs nor reaches out comes back. Pictures stay only as data
 * URLs, links only to the web, a mail or a place in the document, and a style only without imports or outside URLs.
 */

// Gone with their content: what runs, loads a page or a resource of its own, sends, or changes an attribute over time.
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
    'video',
    'audio',
    'source',
    'track',
    'dialog',
    'button',
    'select',
    'textarea',
    'animate',
    'animateMotion',
    'animateTransform',
    'set',
    'discard',
    'handler',
    'listener'
].join(', ');

// Attributes that load something whatever their value is, or send a form.
const DROPPED_ATTRIBUTES = new Set([
    'srcset',
    'sizes',
    'ping',
    'action',
    'formaction',
    'background',
    'poster',
    'lowsrc',
    'dynsrc',
    'codebase',
    'archive',
    'data',
    'target',
    'contenteditable',
    'autofocus',
    'form',
    'name',
    'http-equiv'
]);

const SAFE_LINK = /^(https?:|mailto:|#)/i;
const DATA_IMAGE = /^data:image\/[a-z0-9.+-]+[;,]/i;

/*
 * `html` as safe markup: the styles of its head first, then its body. Markup that parses differently the second time
 * could hide what the first pass let through, so it is cleaned again until it stays the same.
 */
export function sanitizeForeignHtml(html: string): string {
    let current = serialized(cleanForeignDocument(html));
    for (let pass = 0; pass < 3; pass++) {
        const next = serialized(cleanForeignDocument(current));
        if (next === current) {
            return current;
        }
        current = next;
    }
    return '';
}

/*
 * The same content as nodes of `target`, for a stage that mounts it: no markup is parsed again in the client's page, so
 * there is no second parse that could read it differently.
 */
export function foreignHtmlFragment(html: string, target: Document): DocumentFragment {
    const parsed = cleanForeignDocument(html);
    const fragment = target.createDocumentFragment();
    for (const node of [...parsed.head.querySelectorAll('style'), ...parsed.body.childNodes]) {
        fragment.append(target.importNode(node, true));
    }
    return fragment;
}

function serialized(parsed: Document): string {
    const headStyles = [...parsed.head.querySelectorAll('style')].map((style) => style.outerHTML);
    return [...headStyles, parsed.body.innerHTML].join('\n');
}

// Parsed by `DOMParser`, whose document has no window: no script runs and no picture loads while it is cleaned.
function cleanForeignDocument(html: string): Document {
    const parsed = new DOMParser().parseFromString(html, 'text/html');

    for (const element of [...parsed.querySelectorAll(REMOVED_ELEMENTS)]) {
        element.remove();
    }
    for (const form of [...parsed.querySelectorAll('form')]) {
        form.replaceWith(...form.childNodes);
    }
    for (const input of [...parsed.querySelectorAll('input')]) {
        const type = (input.getAttribute('type') ?? 'text').toLowerCase();
        if (type === 'checkbox' || type === 'radio') {
            input.setAttribute('disabled', '');
        } else {
            input.remove();
        }
    }
    for (const style of [...parsed.querySelectorAll('style')]) {
        style.textContent = sanitizeForeignCss(style.textContent ?? '');
    }
    for (const element of parsed.querySelectorAll('*')) {
        cleanForeignAttributes(element);
    }
    return parsed;
}

function cleanForeignAttributes(element: Element): void {
    for (const { name, value } of [...element.attributes]) {
        const lower = name.toLowerCase();
        const trimmed = value.trim();

        if (lower.startsWith('on') || DROPPED_ATTRIBUTES.has(lower)) {
            element.removeAttribute(name);
            continue;
        }

        if (lower === 'style') {
            element.setAttribute(name, sanitizeForeignCss(value));
            continue;
        }

        if (lower === 'src') {
            if (!DATA_IMAGE.test(trimmed)) {
                element.removeAttribute(name);
            }
            continue;
        }

        if (lower === 'href' || lower === 'xlink:href') {
            // A link may lead somewhere; anything else with a link (an SVG `use` or `image`) loads it, so only from itself.
            const isLink = element.localName === 'a' || element.localName === 'area';
            const allowed = isLink ? SAFE_LINK.test(trimmed) : trimmed.startsWith('#') || DATA_IMAGE.test(trimmed);
            if (!allowed) {
                element.removeAttribute(name);
            }
        }
    }
}

/*
 * CSS of a foreign source without what reaches out: no `@import`, and every `url()` that is no data URL or fragment
 * becomes `none`. What remains only styles. Escapes are resolved first, so `u\72l(` cannot hide a URL.
 */
export function sanitizeForeignCss(css: string): string {
    const plain = css
        .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16) || 0xfffd))
        .replace(/\\(.)/g, '$1')
        .replace(/\/\*[\s\S]*?\*\//g, '');
    return (
        plain
            .replace(/@import[^;]*;?/gi, '')
            .replace(/url\(\s*(['"]?)(.*?)\1\s*\)/gi, (whole, _quote: string, url: string) =>
                url.startsWith('#') || DATA_IMAGE.test(url) || /^data:font\//i.test(url) ? whole : 'none'
            )
            // Each loads or runs something without a `url()`; made invalid, the declaration is dropped.
            .replace(/(image-set|-webkit-image-set|expression)\s*\(/gi, 'invalid(')
            .replace(/-moz-binding|behavior\s*:/gi, 'invalid:')
            // A `<` has no use in CSS outside a string, and in a style element it could close it.
            .replace(/</g, '\\3c ')
    );
}
