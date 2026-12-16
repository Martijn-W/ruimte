import { describe, expect, test } from 'bun:test';
import { loadsOf } from '../../testing/render-stage';
import { SNAPSHOT_MAX_BYTES, SnapshotError, cspFor, snapshot, type SnapshotDeps, type SnapshotFontFace } from './snapshot';

// Detached, so nothing in it loads in the test page; the snapshot reads only the container and what it is handed.
function containerOf(html: string): HTMLElement {
    const container = document.createElement('div');
    container.className = 'file-markdown';
    container.innerHTML = html;
    return container;
}

interface FakeRule {
    cssText: string;
    styleSheet?: FakeSheet;
    media?: { mediaText: string };
}

interface FakeSheet {
    href: string | null;
    cssRules: FakeRule[];
}

function sheetOf(href: string | null, ...rules: (string | FakeRule)[]): CSSStyleSheet {
    const sheet: FakeSheet = { href, cssRules: rules.map((rule) => (typeof rule === 'string' ? { cssText: rule } : rule)) };
    return sheet as unknown as CSSStyleSheet;
}

// A sheet of another origin, whose rules a page may not read.
const foreignSheet = {
    href: 'https://cdn.example/x.css',
    get cssRules(): never {
        throw new DOMException('cross-origin', 'SecurityError');
    }
} as unknown as CSSStyleSheet;

function depsOf(overrides: Partial<SnapshotDeps> = {}): Partial<SnapshotDeps> & { fetched: string[] } {
    const fetched: string[] = [];
    return {
        fetched,
        fetchBlob: async (url) => {
            fetched.push(url);
            return new Blob([new Uint8Array([1, 2, 3])], { type: url.includes('font') ? 'font/woff2' : 'image/png' });
        },
        canvasToDataUrl: () => 'data:image/png;base64,Q0FOVkFT',
        styleSheets: () => [],
        fonts: () => [],
        pageBackground: () => '',
        baseUrl: 'app://ruimte/index.html',
        ...overrides
    };
}

function parsed(html: string): Document {
    return new DOMParser().parseFromString(html, 'text/html');
}

function stylesOf(html: string): string[] {
    return [...parsed(html).querySelectorAll('head style')].map((style) => style.textContent ?? '');
}

describe('a snapshot', () => {
    test('leaves out scripts, handlers, frames, controls, forms and what asks to be skipped', async () => {
        const container = containerOf(`
            <script>window.ran = true</script>
            <p onclick="steal()" onmouseover="steal()">Body text</p>
            <iframe src="https://example.com"></iframe>
            <object data="x.swf"></object>
            <form action="https://example.com/send"><label>Kept label</label><input type="text" name="q"></form>
            <button type="button">Copy</button>
            <div data-render-skip><span>Toolbar</span><img src="blob:skipped"></div>
            <ul><li><input type="checkbox" checked> Done</li></ul>
            <details><summary>More</summary>Hidden on screen</details>
            <noscript>No script</noscript>
            <video src="blob:clip"></video>
        `);
        const deps = depsOf();

        const html = await snapshot(container, { format: 'pdf', theme: 'light' }, deps);
        const root = parsed(html).querySelector('[data-render-root]');

        expect(root).not.toBeNull();
        expect(html).not.toContain('<script');
        expect(html).not.toContain('onclick');
        expect(html).not.toContain('onmouseover');
        expect(root?.querySelector('iframe, object, form, button, video, noscript, [data-render-skip]')).toBeNull();
        expect(root?.textContent).toContain('Body text');
        expect(root?.textContent).toContain('Kept label');
        expect(root?.textContent).not.toContain('Toolbar');
        expect(root?.querySelector('input[type="text"]')).toBeNull();
        expect(root?.querySelector('input[type="checkbox"]')?.hasAttribute('disabled')).toBe(true);
        expect(root?.querySelector('details')?.hasAttribute('open')).toBe(true);
        // What leaves the copy is never fetched.
        expect(deps.fetched).toEqual([]);
        // The container in the page stays as it was.
        expect(container.querySelector('script')).not.toBeNull();
    });

    test('keeps a link to the web, a mail or a place in the document, and drops active and local ones', async () => {
        const container = containerOf(`
            <a id="web" href="https://example.com">Web</a>
            <a id="mail" href="mailto:someone@example.com">Mail</a>
            <a id="anchor" href="#part">Anchor</a>
            <a id="script" href="javascript:alert(1)">Script</a>
            <a id="vb" href=" VBScript:msgbox">VB</a>
            <a id="file" href="file:///Users/someone/secret.md">File</a>
            <a id="relative" href="notes/other.md">Relative</a>
            <svg><a id="svg" href="javascript:alert(1)"><text>Svg</text></a></svg>
        `);

        const root = parsed(await snapshot(container, { format: 'pdf', theme: 'light' }, depsOf()));

        expect(root.getElementById('web')?.getAttribute('href')).toBe('https://example.com');
        expect(root.getElementById('mail')?.getAttribute('href')).toBe('mailto:someone@example.com');
        expect(root.getElementById('anchor')?.getAttribute('href')).toBe('#part');
        for (const id of ['script', 'vb', 'file', 'relative', 'svg']) {
            expect(root.getElementById(id)?.hasAttribute('href')).toBe(false);
        }
    });

    test('leaves no local path behind in an attribute', async () => {
        const container = containerOf(`
            <div id="project" data-path="/work/acme/notes/plan.md" title="Plan">One</div>
            <div id="home" data-source="/Users/someone/notes.md">Two</div>
            <div id="linux" title="Opened from /home/someone/x.md">Three</div>
            <div id="windows" data-file="C:\\Users\\someone\\x.md">Four</div>
            <div id="tilde" data-file="~/notes/x.md">Five</div>
            <div id="plain" data-kind="note" title="A title">Six</div>
        `);

        const root = parsed(await snapshot(container, { format: 'pdf', theme: 'light', privatePaths: ['/work/acme'] }, depsOf()));

        expect(root.getElementById('project')?.hasAttribute('data-path')).toBe(false);
        expect(root.getElementById('project')?.getAttribute('title')).toBe('Plan');
        expect(root.getElementById('home')?.hasAttribute('data-source')).toBe(false);
        expect(root.getElementById('linux')?.hasAttribute('title')).toBe(false);
        expect(root.getElementById('windows')?.hasAttribute('data-file')).toBe(false);
        expect(root.getElementById('tilde')?.hasAttribute('data-file')).toBe(false);
        expect(root.getElementById('plain')?.getAttribute('data-kind')).toBe('note');
        expect(root.getElementById('plain')?.getAttribute('title')).toBe('A title');
    });

    test('embeds pictures and canvases as data URLs', async () => {
        const container = containerOf(`
            <img id="blob" src="blob:http://localhost/1234" srcset="blob:a 2x" loading="lazy" alt="Chart">
            <img id="machine" src="/fs/file?path=diagram.png" alt="Diagram">
            <img id="inline" src="data:image/gif;base64,R0lG" alt="Inline">
            <canvas id="drawn" width="40" height="20" class="sketch" aria-label="Sketch"></canvas>
            <svg><image id="svg-image" href="blob:http://localhost/5678"></image></svg>
        `);
        const deps = depsOf();

        const root = parsed(await snapshot(container, { format: 'pdf', theme: 'light' }, deps));

        const blob = root.getElementById('blob');
        expect(blob?.getAttribute('src')).toBe('data:image/png;base64,AQID');
        expect(blob?.hasAttribute('srcset')).toBe(false);
        expect(blob?.hasAttribute('loading')).toBe(false);
        expect(root.getElementById('machine')?.getAttribute('src')).toBe('data:image/png;base64,AQID');
        expect(root.getElementById('inline')?.getAttribute('src')).toBe('data:image/gif;base64,R0lG');
        expect(root.getElementById('svg-image')?.getAttribute('href')).toBe('data:image/png;base64,AQID');
        expect(root.querySelector('canvas')).toBeNull();
        const canvas = root.querySelector('img.sketch');
        expect(canvas?.getAttribute('src')).toBe('data:image/png;base64,Q0FOVkFT');
        expect(canvas?.getAttribute('width')).toBe('40');
        expect(canvas?.getAttribute('alt')).toBe('Sketch');
        // A picture is fetched at the URL the page resolved it to; a data URL is never fetched.
        expect(deps.fetched.sort()).toEqual(['http://localhost/fs/file?path=diagram.png', 'blob:http://localhost/1234', 'blob:http://localhost/5678'].sort());
    });

    test('fails on a picture that does not come along, naming only its file', async () => {
        const container = containerOf('<img src="/fs/file?x=1#/Users/someone/photo.png">');
        const deps = depsOf({
            fetchBlob: async () => {
                throw new Error('404 Not Found');
            }
        });

        const error = await snapshot(container, { format: 'pdf', theme: 'light' }, deps).catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(SnapshotError);
        expect((error as SnapshotError).code).toBe('failed');
        expect((error as SnapshotError).message).toContain('image-failed');
        expect((error as SnapshotError).message).not.toContain('/Users/someone');
    });

    test('puts the theme, language and title on the document, under a CSP without scripts', async () => {
        const container = containerOf('<p>Dark</p>');

        const html = await snapshot(container, { format: 'pdf', theme: 'dark', lang: 'nl', title: 'Plan <draft>' }, depsOf());
        const doc = parsed(html);

        expect(html.startsWith('<!doctype html>')).toBe(true);
        expect(doc.documentElement.getAttribute('data-theme')).toBe('dark');
        expect(doc.documentElement.getAttribute('lang')).toBe('nl');
        expect(doc.title).toBe('Plan <draft>');
        const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content');
        expect(csp).toBe(cspFor());
        expect(csp).toContain("default-src 'none'");
        expect(csp).not.toContain('script-src');
    });

    test('lets the document load nothing but what it carries, whatever it is for', () => {
        expect(cspFor()).toBe("default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
    });

    test('puts the client styles first, then the print rules and the page, then the extension css', async () => {
        const container = containerOf('<p>Styled</p>');
        const deps = depsOf({
            styleSheets: () => [
                sheetOf('app://ruimte/assets/app.css', '.app-rule { color: red; }', '.bg { background: url(img/dot.png); }'),
                foreignSheet,
                sheetOf(null, '.inline-rule { color: blue; }', {
                    cssText: '@import url("print-only.css") print;',
                    styleSheet: { href: 'app://ruimte/assets/print-only.css', cssRules: [{ cssText: '.imported { color: green; }' }] },
                    media: { mediaText: 'print' }
                })
            ],
            pageBackground: () => 'oklch(0.2 0 0)'
        });

        const html = await snapshot(
            container,
            {
                format: 'pdf',
                theme: 'light',
                page: { size: 'Letter', orientation: 'landscape' },
                css: '.extension { color: purple; } </style><script>x</script>'
            },
            deps
        );
        const [app, print, extension] = stylesOf(html);

        expect(app).toContain('.app-rule { color: red; }');
        expect(app).toContain('url("app://ruimte/assets/img/dot.png")');
        expect(app).toContain('.inline-rule { color: blue; }');
        expect(app).toContain('@media print {\n.imported { color: green; }\n}');
        expect(app).not.toContain('@import');
        expect(app).not.toContain('cdn.example');
        expect(print).toContain('print-color-adjust: exact');
        expect(print).toContain('animation: none !important');
        expect(print).toContain('@page { size: 279.4mm 215.9mm; margin: 15mm; }');
        expect(print).toContain('@page { background: oklch(0.2 0 0); }');
        expect(extension).toContain('.extension { color: purple; }');
        // The extension's css cannot close its style element.
        expect(html).not.toContain('</style><script>');
        expect(parsed(html).querySelector('script')).toBeNull();
        expect(html.indexOf('.app-rule')).toBeLessThan(html.indexOf('print-color-adjust'));
        expect(html.indexOf('print-color-adjust')).toBeLessThan(html.indexOf('.extension'));
    });

    test('leaves the client styles out when asked, and a ground that could break out of its rule', async () => {
        const container = containerOf('<p>Plain</p>');
        const deps = depsOf({ styleSheets: () => [sheetOf(null, '.app-rule { color: red; }')], pageBackground: () => 'red; } body { display: none' });

        const html = await snapshot(container, { format: 'png', theme: 'light', appStyles: false }, deps);

        expect(html).not.toContain('.app-rule');
        expect(html).not.toContain('display: none');
    });

    test('gives a PNG no page, so content wider than a page keeps its own width and place', async () => {
        const wide = containerOf('<div style="width: 3824px">Wide</div>');

        const png = await snapshot(wide, { format: 'png', theme: 'light' }, depsOf());
        const pdf = await snapshot(containerOf('<p>Paged</p>'), { format: 'pdf', theme: 'light' }, depsOf());

        // A page's content width would center the root at 680 pixels and push a wide scene off to the right.
        expect(png).not.toContain('--render-page-content-width:');
        expect(png).not.toContain('@page { size');
        expect(pdf).toContain('@page { size: 210mm 297mm; margin: 15mm; }');
        expect(pdf).toContain('--render-page-content-width: 680px;');
    });

    test('lays the whole document on a ground of its own, its page margins too, and never one that breaks out', async () => {
        const deps = depsOf({ pageBackground: () => 'rgb(9, 9, 9)' });
        const papered = await snapshot(containerOf('<p>Paper</p>'), { format: 'pdf', theme: 'dark', ground: 'rgb(40, 40, 40)' }, deps);
        const broken = await snapshot(containerOf('<p>Paper</p>'), { format: 'pdf', theme: 'dark', ground: 'red; } body { display: none' }, deps);
        const plain = await snapshot(containerOf('<p>Paper</p>'), { format: 'pdf', theme: 'dark', ground: '' }, deps);

        expect(papered).toContain('@page { background: rgb(40, 40, 40); }');
        expect(papered).toContain('html, body { background: rgb(40, 40, 40); }');
        expect(papered).not.toContain('rgb(9, 9, 9)');
        // Without a ground it can use, the pages keep the theme's surface, as a document without one does.
        for (const html of [broken, plain]) {
            expect(html).toContain('@page { background: rgb(9, 9, 9); }');
            expect(html).not.toContain('html, body { background');
            expect(html).not.toContain('display: none');
        }
    });

    test('lays out on the page it is given', async () => {
        const container = containerOf('<p>Wide</p>');

        const html = await snapshot(container, { format: 'pdf', theme: 'light', page: { size: 'A3', margins: 'none' } }, depsOf());

        expect(html).toContain('@page { size: 297mm 420mm; margin: 0mm; }');
        expect(html).toContain('--render-page-content-width: 1122px;');
    });
});

describe('the fonts of a snapshot', () => {
    const regular = "@font-face { font-family: Inter; src: url('/fonts/inter-regular.woff2') format('woff2'); font-weight: 400; font-style: normal; }";
    const bold = "@font-face { font-family: Inter; src: url('/fonts/inter-bold.woff2') format('woff2'); font-weight: 700; font-style: normal; }";
    const loadedRegular: SnapshotFontFace = { family: '"Inter"', style: 'normal', weight: '400', unicodeRange: 'U+0-10FFFF', status: 'loaded' };
    const unusedBold: SnapshotFontFace = { family: 'Inter', style: 'normal', weight: 'bold', status: 'unloaded' };

    function fontsDeps(overrides: Partial<SnapshotDeps> = {}) {
        return depsOf({
            styleSheets: () => [sheetOf('app://ruimte/assets/app.css', regular, bold)],
            fonts: () => [loadedRegular, unusedBold],
            ...overrides
        });
    }

    test('embeds a loaded face as a data URL and leaves out a face nothing used', async () => {
        const deps = fontsDeps();

        const html = await snapshot(containerOf('<p>Text</p>'), { format: 'pdf', theme: 'light' }, deps);
        const [app] = stylesOf(html);

        expect(app).toContain('src: url("data:font/woff2;base64,AQID") format(\'woff2\');');
        expect(app).toContain('font-weight: 400;');
        expect(app).not.toContain('inter-bold');
        expect(app).not.toContain('font-weight: 700');
        expect(deps.fetched).toEqual(['app://ruimte/fonts/inter-regular.woff2']);
    });

    test('does the same for a saved file, so the html format needs no other path', async () => {
        const html = await snapshot(containerOf('<p>Text</p>'), { format: 'html', theme: 'light' }, fontsDeps());

        expect(stylesOf(html)[0]).toContain('url("data:font/woff2;base64,AQID")');
    });

    test('keeps the absolute URL of a face that cannot be fetched for a print, and drops it from a saved file', async () => {
        const failing = {
            fetchBlob: async () => {
                throw new Error('offline');
            }
        };

        const pdf = await snapshot(containerOf('<p>Text</p>'), { format: 'pdf', theme: 'light' }, fontsDeps(failing));
        const html = await snapshot(containerOf('<p>Text</p>'), { format: 'html', theme: 'light' }, fontsDeps(failing));

        expect(stylesOf(pdf)[0]).toContain("url('app://ruimte/fonts/inter-regular.woff2')");
        expect(html).not.toContain('inter-regular');
    });

    test('without a font list keeps absolute URLs for a print and no faces for a saved file', async () => {
        const pdf = await snapshot(containerOf('<p>Text</p>'), { format: 'pdf', theme: 'light' }, fontsDeps({ fonts: () => null }));
        const html = await snapshot(containerOf('<p>Text</p>'), { format: 'html', theme: 'light' }, fontsDeps({ fonts: () => null }));

        expect(stylesOf(pdf)[0]).toContain('app://ruimte/fonts/inter-bold.woff2');
        expect(html).not.toContain('@font-face');
    });
});

describe('a snapshot a person saves', () => {
    const ORIGIN_SHEET = sheetOf(
        'app://ruimte/assets/app.css',
        '.hero { background-image: url(../img/hero.png); }',
        '.mark { mask: url("/icons/mark.svg") no-repeat; }',
        ".gradient { fill: url('#paint'); }",
        "@font-face { font-family: Inter; font-style: normal; font-weight: 400; src: url('../fonts/inter-regular.woff2') format('woff2'), url('../fonts/inter-regular.woff') format('woff'); }"
    );

    function saved() {
        return depsOf({
            styleSheets: () => [ORIGIN_SHEET],
            fonts: () => [{ family: 'Inter', style: 'normal', weight: '400', status: 'loaded' }],
            baseUrl: 'http://localhost:5173/index.html'
        });
    }

    const CONTENT = `
        <p style="background: url(blob:http://localhost:5173/6f1c) no-repeat; color: red">Ground</p>
        <img src="blob:http://localhost:5173/1a2b" alt="Chart">
        <img src="http://localhost:4210/fs/file?path=%2Fwork%2Fa%2Fchart.png" alt="From the machine">
        <svg><use href="/sprite.svg#check"></use><use href="#local"></use><rect fill="url(#paint)"></rect></svg>
        <a href="https://example.com/report">The report</a>
        <a href="#totals">Totals</a>
        <span data-path="/work/a/notes.md">Notes</span>
    `;

    test('loads nothing when it is opened: pictures, fonts and styles all come along or go', async () => {
        const html = await snapshot(containerOf(CONTENT), { format: 'html', theme: 'dark', privatePaths: ['/work/a'] }, saved());

        expect(loadsOf(html)).toEqual([]);
        expect(html).toContain('url("data:font/woff2;base64,AQID")');
        expect(html).toContain("url('#paint')");
        expect(html).toContain('href="#local"');
        expect(html).toContain('color: red');
    });

    test('names no address of the client, the machine or a local path, and keeps a link a reader follows', async () => {
        const html = await snapshot(containerOf(CONTENT), { format: 'html', theme: 'dark', privatePaths: ['/work/a'] }, saved());

        for (const address of ['app://', 'localhost', 'blob:', '4210', '/work/a', '/icons/', '/img/', 'sprite.svg', 'inter-regular']) {
            expect(html).not.toContain(address);
        }
        expect(html).toContain('href="https://example.com/report"');
        expect(html).toContain('href="#totals"');
    });

    test('opens under a CSP that lets nothing run or load from anywhere', async () => {
        const html = await snapshot(containerOf(CONTENT), { format: 'html', theme: 'light' }, saved());
        const csp = parsed(html).querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '';

        expect(csp.split('; ')).toEqual([
            "default-src 'none'",
            'img-src data:',
            'font-src data:',
            "style-src 'unsafe-inline'",
            "base-uri 'none'",
            "form-action 'none'"
        ]);
        expect(html).not.toMatch(/<script|\son[a-z]+=|javascript:/i);
    });

    test('keeps the addresses a print needs, which only the render window loads, and the extension css as given', async () => {
        const pdf = await snapshot(containerOf(CONTENT), { format: 'pdf', theme: 'light' }, saved());
        const html = await snapshot(containerOf(CONTENT), { format: 'html', theme: 'light', css: '.logo { background: url(logo.png); }' }, saved());

        expect(pdf).toContain('app://ruimte/img/hero.png');
        expect(loadsOf(html)).toEqual(['logo.png']);
    });
});

describe('the limit of a snapshot', () => {
    test('stops at a picture that would take the document past 32 MiB, before encoding it', async () => {
        const container = containerOf('<img src="blob:http://localhost/huge">');
        const huge = { size: SNAPSHOT_MAX_BYTES, type: 'image/png', arrayBuffer: () => Promise.reject(new Error('never read')) } as unknown as Blob;

        const error = await snapshot(container, { format: 'pdf', theme: 'light' }, depsOf({ fetchBlob: async () => huge })).catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(SnapshotError);
        expect((error as SnapshotError).code).toBe('limit');
    });

    test('stops at a document over 32 MiB as a whole', async () => {
        const container = containerOf('<p>Small</p>');
        const css = `.x { content: "${'a'.repeat(SNAPSHOT_MAX_BYTES)}"; }`;

        const error = await snapshot(container, { format: 'pdf', theme: 'light', css }, depsOf()).catch((caught: unknown) => caught);

        expect((error as SnapshotError).code).toBe('limit');
    });

    test('lets a document up to the limit through', async () => {
        const container = containerOf('<p>Small</p>');

        const html = await snapshot(container, { format: 'pdf', theme: 'light', css: '.x { color: red; }' }, depsOf());

        expect(new TextEncoder().encode(html).byteLength).toBeLessThan(SNAPSHOT_MAX_BYTES);
    });
});
