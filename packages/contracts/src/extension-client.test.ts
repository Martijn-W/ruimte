import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BYTES_READ_MAX_BYTES } from './bytes.ts';
import {
    EXTENSION_IMAGE_MAX_PIXELS,
    copyContentProblem,
    copyContentRefusal,
    pngSize,
    EXTENSION_CALLS_WITHOUT_PERMISSION,
    EXTENSION_CLIENT_PERMISSIONS,
    EXTENSION_FILE_MAX_BYTES,
    extensionCallPermission,
    extensionProjectPath,
    extensionWord,
    pickFileProblem,
    printProblem,
    RENDER_MAX_NODES,
    renderKindPermissions,
    renderMemberPermissions,
    renderPermissions,
    renderUnavailable,
    renderProblem,
    renderVectorProblem,
    SAVE_FILE_NAME_MAX_BYTES,
    saveFileProblem,
    wordsOver,
    writeBytesProblem
} from './extension-client.ts';
import { FS_WRITE_MAX_BYTES } from './fs.ts';

describe('a path an extension names', () => {
    test.each([
        ['/work/app', 'notes.md', '/work/app/notes.md'],
        ['/work/app', '/work/app/src/a.ts', '/work/app/src/a.ts'],
        ['/work/app', '.', '/work/app'],
        ['/work/app', 'src\\a.ts', '/work/app/src/a.ts'],
        ['C:\\work\\app', 'notes.md', 'C:\\work\\app\\notes.md'],
        ['C:\\work\\app', 'C:\\work\\app\\notes.md', 'C:\\work\\app\\notes.md'],
        ['C:\\work\\app', 'c:/work/app/src/a.ts', 'c:\\work\\app\\src\\a.ts'],
        ['C:\\work\\app\\', 'src/a.ts', 'C:\\work\\app\\src\\a.ts'],
        ['\\\\server\\share\\app', '\\\\server\\share\\app\\notes.md', '\\\\server\\share\\app\\notes.md'],
        ['/', '.', '/'],
        ['/', '/src/a.ts', '/src/a.ts'],
        ['C:\\', '.', 'C:\\'],
        ['C:/', 'src/a.ts', 'C:\\src\\a.ts'],
        ['\\\\server\\share', '.', '\\\\server\\share'],
        ['\\\\server\\share\\', 'notes.md', '\\\\server\\share\\notes.md'],
        ['/work/app', './src/./a.ts', '/work/app/src/a.ts']
    ])('in %p, %p is %p', (folder, path, full) => {
        expect(extensionProjectPath(folder, path)).toBe(full);
    });

    test.each([
        ['/work/app', '/work/other/notes.md'],
        ['/work/app', '/work/app-two/notes.md'],
        ['/work/app', 'sub/../../x'],
        ['C:\\work\\app', 'D:\\work\\app\\notes.md'],
        ['C:\\work\\app', 'sub\\..\\..\\x'],
        ['C:\\work\\app', '/work/app/notes.md'],
        ['\\\\server\\share\\app', '\\\\other\\share\\app\\notes.md'],
        ['C:\\', 'D:\\notes.md'],
        ['C:\\', '\\\\server\\share\\notes.md'],
        ['/work/app', '//work/app/notes.md']
    ])('in %p, %p is outside', (folder, path) => {
        expect(extensionProjectPath(folder, path)).toBeNull();
    });
});

interface DeclaredCall {
    readonly call: string;
    /* The permission its doc comment says it needs, if it names one. */
    readonly documented: string | null;
}

/*
 * The calls an `.d.ts` of `@ruimte/extension` declares: the members of its `export const area: {` objects and, when asked,
 * its `export function`s, each with the permission its doc comment names. A doc on the object covers its members.
 */
function declaredCalls(module: 'client' | 'server', options: { functions: boolean }): DeclaredCall[] {
    const calls: DeclaredCall[] = [];
    let area: { name: string; documented: string | null } | null = null;
    let doc = '';
    let inDoc = false;

    for (const line of readFileSync(join(import.meta.dir, '../../extension', `${module}.d.ts`), 'utf8').split('\n')) {
        const trimmed = line.trim();

        if (inDoc || trimmed.startsWith('/**')) {
            doc = inDoc ? `${doc} ${trimmed}` : trimmed;
            inDoc = !trimmed.endsWith('*/');
            continue;
        }

        const documented = /Needs (?:the permission )?`([\w.]+)`/.exec(doc)?.[1] ?? null;
        const objectDocumented = /Needs the permission `([\w.]+)`/.exec(doc)?.[1] ?? null;
        const open = /^export const (\w+): \{$/.exec(line);
        doc = '';

        if (open !== null) {
            area = { name: open[1] as string, documented: objectDocumented };
        } else if (line === '};') {
            area = null;
        } else if (area !== null) {
            const member = /^ {4}(\w+)[(<]/.exec(line)?.[1];

            if (member !== undefined) {
                calls.push({ call: `${area.name}.${member}`, documented: documented ?? area.documented });
            }
        } else if (options.functions) {
            const name = /^export function (\w+)/.exec(line)?.[1];

            if (name !== undefined) {
                calls.push({ call: name, documented });
            }
        }
    }

    return calls;
}

describe('the permission of each call', () => {
    const client = declaredCalls('client', { functions: true });
    const server = declaredCalls('server', { functions: true });
    const members = (calls: DeclaredCall[]) => calls.filter((entry) => entry.call.includes('.')).map((entry) => entry.call);
    const guarded = Object.keys(EXTENSION_CLIENT_PERMISSIONS);

    test('is in the table or in the list of calls that need none, for every call of an area the API declares', () => {
        const accounted = new Set([...guarded, ...EXTENSION_CALLS_WITHOUT_PERMISSION]);

        expect(client.length).toBeGreaterThan(30);
        expect(server.length).toBeGreaterThan(5);
        expect([...members(client), ...members(server)].filter((call) => !accounted.has(call))).toEqual([]);
    });

    test('is asked for only calls the API declares, and no call is in both lists', () => {
        const declared = new Set([...client, ...server].map((entry) => entry.call));

        expect([...guarded, ...EXTENSION_CALLS_WITHOUT_PERMISSION].filter((call) => !declared.has(call))).toEqual([]);
        expect(guarded.filter((call) => EXTENSION_CALLS_WITHOUT_PERMISSION.includes(call))).toEqual([]);
    });

    test('is the one the docs of a call name', () => {
        const documented = [...client, ...server].filter((entry) => entry.documented !== null && entry.call in EXTENSION_CLIENT_PERMISSIONS);

        expect(documented.length).toBeGreaterThan(5);
        expect(documented.filter((entry) => extensionCallPermission(entry.call) !== entry.documented)).toEqual([]);
    });
});

describe('a file an extension saves or picks', () => {
    const bytes = new Uint8Array([1, 2, 3]);

    test('saves under a file name with a MIME type, bytes of any size', () => {
        expect(saveFileProblem({ name: 'report.pdf', bytes, mime: 'application/pdf' })).toBeNull();
        expect(saveFileProblem({ name: 'image (1).svg', bytes: new Uint8Array(), mime: 'image/svg+xml' })).toBeNull();
    });

    test('takes a name of up to 200 bytes in UTF-8, counted in bytes and not in characters', () => {
        const file = (name: string) => ({ name, bytes, mime: 'text/plain' });

        expect(SAVE_FILE_NAME_MAX_BYTES).toBe(200);
        expect(saveFileProblem(file(`${'a'.repeat(196)}.txt`))).toBeNull();
        expect(saveFileProblem(file(`${'a'.repeat(197)}.txt`))).toBe('saveFile: name is at most 200 bytes in UTF-8');
        // Two bytes each: 98 of them and `.txt` make 200, one more makes 202 in 103 characters.
        expect(saveFileProblem(file(`${'é'.repeat(98)}.txt`))).toBeNull();
        expect(saveFileProblem(file(`${'é'.repeat(99)}.txt`))).toStartWith('saveFile: name ');
        // Four bytes and two UTF-16 units each: 49 make 196 bytes in 98 units.
        expect(saveFileProblem(file(`${'😀'.repeat(49)}.txt`))).toBeNull();
        expect(saveFileProblem(file(`${'😀'.repeat(50)}.txt`))).toStartWith('saveFile: name ');
    });

    test.each([
        [{ name: 'out/report.pdf', bytes, mime: 'application/pdf' }, 'name'],
        [{ name: '..\\report.pdf', bytes, mime: 'application/pdf' }, 'name'],
        [{ name: '..', bytes, mime: 'application/pdf' }, 'name'],
        [{ name: ' ', bytes, mime: 'application/pdf' }, 'name'],
        [{ name: 'a'.repeat(201), bytes, mime: 'application/pdf' }, 'name'],
        [{ name: `${'é'.repeat(99)}.pdf`, bytes, mime: 'application/pdf' }, 'name'],
        [{ name: 'report.pdf', bytes: [1, 2, 3], mime: 'application/pdf' }, 'bytes'],
        [{ name: 'report.pdf', bytes: 'abc', mime: 'application/pdf' }, 'bytes'],
        [{ name: 'report.pdf', bytes, mime: 'pdf' }, 'mime'],
        [{ name: 'report.pdf', bytes }, 'mime'],
        [null, 'name']
    ])('refuses %p for its %s', (file, part) => {
        expect(saveFileProblem(file)).toStartWith(`saveFile: ${part} `);
    });

    test('picks from extensions without a dot, or from any file', () => {
        expect(pickFileProblem(undefined)).toBeNull();
        expect(pickFileProblem({})).toBeNull();
        expect(pickFileProblem({ extensions: ['md', 'PNG', 'tar7'] })).toBeNull();
    });

    test.each([
        [null],
        ['md'],
        [{ extensions: 'md' }],
        [{ extensions: ['.md'] }],
        [{ extensions: ['m/d'] }],
        [{ extensions: Array.from({ length: 17 }, () => 'md') }]
    ])('refuses to pick with %p', (options) => {
        expect(pickFileProblem(options)).toStartWith('pickFile: ');
    });
});

describe('what an extension renders', () => {
    const lazy = async () => ({ default: () => null });

    test('takes one target and options with a format', () => {
        expect(renderProblem({ file: 'notes.md' }, { format: 'pdf' })).toBeNull();
        expect(renderProblem({ component: lazy, props: { total: 3 } }, { format: 'pdf', theme: 'dark', title: 'Total' })).toBeNull();
        expect(
            renderProblem(
                { html: '<p>Hi</p>' },
                { format: 'pdf', page: { size: 'Letter', orientation: 'landscape', margins: 'none' }, css: 'p { color: red }' }
            )
        ).toBeNull();
    });

    test.each([
        [{}, { format: 'pdf' }, 'target'],
        [{ file: 'a.md', html: '<p>' }, { format: 'pdf' }, 'target'],
        [null, { format: 'pdf' }, 'target'],
        [{ file: '' }, { format: 'pdf' }, 'file'],
        [{ component: (props: object) => props }, { format: 'pdf' }, 'component'],
        [{ component: lazy, props: 3 }, { format: 'pdf' }, 'props'],
        [{ html: 3 }, { format: 'pdf' }, 'html'],
        [{ html: '<p>' }, undefined, 'options'],
        [{ html: '<p>' }, {}, 'format'],
        [{ html: '<p>' }, { format: 3 }, 'format'],
        [{ html: '<p>' }, { format: '' }, 'format'],
        [{ node: 'a' }, { format: 'png' }, 'node'],
        [{ view: {} }, { format: 'png' }, 'view'],
        [{ node: { id: 'a' }, view: { id: 'b' } }, { format: 'png' }, 'target'],
        [{ html: '<p>' }, { format: 'png', page: { size: 'A4' } }, 'page'],
        [{ html: '<p>' }, { format: 'html', scale: 2 }, 'scale'],
        [{ html: '<p>' }, { format: 'svg', scale: 2 }, 'scale'],
        [{ html: '<p>' }, { format: 'png', width: 0 }, 'width'],
        [{ html: '<p>' }, { format: 'png', width: 8193 }, 'width'],
        [{ html: '<p>' }, { format: 'png', width: 10.5 }, 'width'],
        [{ html: '<p>' }, { format: 'png', scale: 5 }, 'scale'],
        [{ html: '<p>' }, { format: 'png', scale: Number.NaN }, 'scale'],
        [{ html: '<p>' }, { format: 'pdf', theme: 'sepia' }, 'theme'],
        [{ html: '<p>' }, { format: 'pdf', page: { size: 'A5' } }, 'page.size'],
        [{ html: '<p>' }, { format: 'pdf', page: { orientation: 'upright' } }, 'page.orientation'],
        [{ html: '<p>' }, { format: 'pdf', page: { margins: 'wide' } }, 'page.margins'],
        [{ html: '<p>' }, { format: 'pdf', css: 3 }, 'css'],
        [{ html: '<p>' }, { format: 'pdf', title: 3 }, 'title']
    ])('refuses %p with %p for its %s', (target, options, part) => {
        expect(renderProblem(target, options)).toStartWith('render: ');
        expect(renderProblem(target, options)).toContain(part === 'component' ? 'lazy import' : part);
    });

    test('takes a node or a view by its id, and a png at a width and scale', () => {
        expect(renderProblem({ node: { id: 'note-1' } }, { format: 'png', width: 640, scale: 2 })).toBeNull();
        expect(renderProblem({ view: { id: 'diagram-1' } }, { format: 'svg', theme: 'dark' })).toBeNull();
        expect(renderProblem({ view: { id: 'diagram-1' } }, { format: 'png', scale: 0.5 })).toBeNull();
    });

    test('takes a format this Ruimte does not know as a shape, and answers it unavailable', () => {
        expect(renderProblem({ html: '<p>' }, { format: 'jpeg', scale: 2, page: { size: 'A4' } })).toBeNull();
        expect(renderProblem({ html: '<p>' }, { format: 'jpeg', scale: 9 })).toContain('scale');
        expect(renderUnavailable(null, 'jpeg')).toBe('This Ruimte cannot render to jpeg');
        expect(renderUnavailable('drawing', 'jpeg')).toBe('This Ruimte cannot render to jpeg');
    });

    test('asks files.read for a file, context.read for a node or a view and nothing for a component or HTML', () => {
        expect(renderPermissions({ file: 'notes.md' })).toEqual(['files.read']);
        expect(renderPermissions({ node: { id: 'a' } })).toEqual(['context.read']);
        expect(renderPermissions({ view: { id: 'a' } })).toEqual(['context.read']);
        expect(renderPermissions({ component: lazy })).toEqual([]);
        expect(renderPermissions({ html: '<p>' })).toEqual([]);
    });

    test('asks what the kind reads on top, and says which kinds and formats render', () => {
        expect(renderKindPermissions('file')).toEqual(['files.read']);
        expect(renderKindPermissions('note')).toEqual(['files.read']);
        expect(renderKindPermissions('drawing')).toEqual([]);
        expect(renderKindPermissions('terminal')).toBeNull();
        expect(renderKindPermissions('toString')).toBeNull();
        expect(renderUnavailable('diagram', 'svg')).toBeNull();
        expect(renderUnavailable('note', 'png')).toBeNull();
        expect(renderUnavailable('note', 'svg')).toBe('A note cannot be rendered to svg');
        expect(renderUnavailable('drawing', 'pdf')).toBe('A drawing cannot be rendered to pdf');
        expect(renderUnavailable('terminal', 'png')).toBe('A terminal cannot be rendered');
        expect(renderUnavailable(null, 'png')).toBeNull();
        expect(renderUnavailable(null, 'svg')).toBe('Only a drawing or a diagram renders to svg');
        expect(renderKindPermissions('chat')).toEqual(['chats.read', 'files.read']);
        expect(renderUnavailable('chat', 'pdf')).toBeNull();
        expect(renderUnavailable('chat', 'svg')).toBe('A chat cannot be rendered to svg');
        expect(renderUnavailable('canvas', 'svg')).toBeNull();
        expect(renderUnavailable('canvas', 'pdf')).toBe('A canvas cannot be rendered to pdf');
    });

    test('takes some nodes of one canvas, each named once', () => {
        const many = Array.from({ length: RENDER_MAX_NODES + 1 }, (_, index) => ({ id: `n${index}` }));

        expect(renderProblem({ nodes: [{ id: 'a' }, { id: 'b' }] }, { format: 'svg' })).toBeNull();
        expect(renderPermissions({ nodes: [{ id: 'a' }] })).toEqual(['context.read']);
        expect(renderProblem({ nodes: [] }, { format: 'png' })).toContain('nodes is a list');
        expect(renderProblem({ nodes: many }, { format: 'png' })).toContain('nodes is a list');
        expect(renderProblem({ nodes: [{ id: '' }] }, { format: 'png' })).toContain('nodes is a list');
        expect(renderProblem({ nodes: 'a' }, { format: 'png' })).toContain('nodes is a list');
        expect(renderProblem({ nodes: [{ id: 'a' }, { id: 'a' }] }, { format: 'png' })).toBe('render: nodes names each node once');
        expect(renderProblem({ nodes: [{ id: 'a' }], node: { id: 'a' } }, { format: 'png' })).toContain('target is one of');
    });

    test('asks for a canvas what each node on it reads, once, and holds an SVG to vectors', () => {
        expect(renderMemberPermissions(['file', 'chat', 'file', 'note', 'terminal'])).toEqual(['files.read', 'chats.read']);
        expect(renderMemberPermissions(['chat'])).toEqual(['chats.read', 'files.read']);
        expect(renderMemberPermissions(['terminal', 'group', 'canvas', 'toString'])).toEqual([]);
        expect(renderVectorProblem(['drawing', 'diagram', 'group'])).toBeNull();
        expect(renderVectorProblem([])).toBeNull();
        expect(renderVectorProblem(['drawing', 'note'])).toContain('this one holds a note');
    });

    test('makes the HTML document itself of a file, a note and a chat, and no other kind', () => {
        expect(renderUnavailable(null, 'html')).toBeNull();
        expect(renderUnavailable('file', 'html')).toBeNull();
        expect(renderUnavailable('note', 'html')).toBeNull();
        expect(renderUnavailable('chat', 'html')).toBeNull();
        expect(renderUnavailable('drawing', 'html')).toBe('A drawing cannot be rendered to html');
        expect(renderUnavailable('canvas', 'html')).toBe('A canvas cannot be rendered to html');
        expect(renderProblem({ html: '<p>Hi</p>' }, { format: 'html', theme: 'dark', title: 'Hi' })).toBeNull();
        expect(renderProblem({ file: 'notes.md' }, { format: 'html', page: { size: 'Letter' } })).toBeNull();
    });

    test('prints the same targets, with or without options and never with a format to choose', () => {
        expect(printProblem({ file: 'notes.md' }, undefined)).toBeNull();
        expect(printProblem({ component: lazy, props: { total: 3 } }, { theme: 'light', page: { orientation: 'landscape' }, title: 'Total' })).toBeNull();
        expect(printProblem({ html: '<p>' }, {})).toBeNull();
        expect(printProblem({ node: { id: 'note-1' } }, undefined)).toBeNull();
        expect(printProblem({ nodes: [{ id: 'a' }] }, { page: { size: 'A3' } })).toBeNull();
        expect(printProblem({ view: { id: '' } }, undefined)).toBe('print: view is a ViewRef, { id }');
    });

    test.each([
        [{}, undefined, 'target'],
        [{ file: '' }, undefined, 'file'],
        [{ component: (props: object) => props }, undefined, 'component'],
        [{ html: '<p>' }, null, 'options'],
        [{ html: '<p>' }, { theme: 'sepia' }, 'theme'],
        [{ html: '<p>' }, { page: { size: 'A5' } }, 'page.size'],
        [{ html: '<p>' }, { css: 3 }, 'css'],
        [{ html: '<p>' }, { title: 3 }, 'title']
    ])('refuses to print %p with %p for its %s', (target, options, part) => {
        expect(printProblem(target, options)).toStartWith('print: ');
        expect(printProblem(target, options)).toContain(part === 'component' ? 'lazy import' : part);
    });
});

describe('the words of an extension', () => {
    const english = { pets: { title: 'Pets', frames_one: '{{count}} frame', frames_other: '{{count}} frames', use: 'Use {{name}}' }, flat: 'Flat' };
    const dutch = wordsOver(english, { pets: { title: 'Huisdieren' } });

    test('read a key with dots into nested objects, and a flat key as it is', () => {
        expect(extensionWord(english, 'en', 'pets.title')).toBe('Pets');
        expect(extensionWord(english, 'en', 'flat')).toBe('Flat');
    });

    test('count in the forms of the language, with each value in its place', () => {
        expect(extensionWord(english, 'en', 'pets.frames', { count: 1 })).toBe('1 frame');
        expect(extensionWord(english, 'en', 'pets.frames', { count: 4 })).toBe('4 frames');
        expect(extensionWord(english, 'en', 'pets.use', { name: 'Nox' })).toBe('Use Nox');
    });

    test('keep the English of a word another language lacks, and read an unknown key as itself', () => {
        expect(extensionWord(dutch, 'nl', 'pets.title')).toBe('Huisdieren');
        expect(extensionWord(dutch, 'nl', 'pets.use', { name: 'Nox' })).toBe('Use Nox');
        expect(extensionWord(dutch, 'nl', 'pets.missing')).toBe('pets.missing');
    });
});

describe('bytes of a project file', () => {
    test('are held to what the machine reads and takes in one go', () => {
        expect(EXTENSION_FILE_MAX_BYTES).toBe(BYTES_READ_MAX_BYTES);
        expect(EXTENSION_FILE_MAX_BYTES).toBe(FS_WRITE_MAX_BYTES);
    });

    test('are a Uint8Array, with replace a boolean when it is there', () => {
        expect(writeBytesProblem(new Uint8Array(), undefined)).toBeNull();
        expect(writeBytesProblem(Uint8Array.from([1]), { replace: true })).toBeNull();
        expect(writeBytesProblem(Uint8Array.from([1]), {})).toBeNull();
        expect(writeBytesProblem('text', undefined)).toContain('Uint8Array');
        expect(writeBytesProblem(new ArrayBuffer(1), undefined)).toContain('Uint8Array');
        expect(writeBytesProblem(Buffer.from([1]), undefined)).toBeNull();
        expect(writeBytesProblem(Uint8Array.from([1]), null)).toContain('options');
        expect(writeBytesProblem(Uint8Array.from([1]), { replace: 'yes' })).toContain('replace');
    });
});

/* The header of a PNG of this size, which is all `host.copy` reads before the clipboard decodes it. */
function pngOf(width: number, height: number): Uint8Array {
    const bytes = new Uint8Array(33);
    const view = new DataView(bytes.buffer);

    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    view.setUint32(8, 13);
    bytes.set([0x49, 0x48, 0x44, 0x52], 12);
    view.setUint32(16, width);
    view.setUint32(20, height);

    return bytes;
}

describe('what an extension copies', () => {
    test('reads the size of a PNG from its header', () => {
        expect(pngSize(pngOf(640, 480))).toEqual({ width: 640, height: 480 });
        expect(pngSize(pngOf(640, 480).subarray(0, 32))).toBeNull();
        expect(pngSize(pngOf(0, 480))).toBeNull();
        expect(pngSize(new TextEncoder().encode('GIF89a and then some more bytes to be long enough'))).toBeNull();

        const noHeader = pngOf(640, 480);
        noHeader[12] = 0x49 + 1;
        expect(pngSize(noHeader)).toBeNull();
    });

    test.each([[{ text: 'Hi' }], [{ html: '<b>Hi</b>' }], [{ png: pngOf(1, 1) }], [{ text: 'Hi', html: '<b>Hi</b>', png: pngOf(2, 2) }], [{ svg: '<svg/>' }]])(
        'takes %p',
        (content) => {
            expect(copyContentProblem(content)).toBeNull();
        }
    );

    test.each([
        [null],
        [[]],
        [{}],
        [{ text: undefined }],
        [{ text: 1 }],
        [{ html: ['<b>'] }],
        [{ png: [0x89] }],
        [{ png: new Uint8Array([1, 2, 3]) }],
        [{ text: 'Hi', png: new TextEncoder().encode('not a png at all, only text bytes here') }]
    ])('throws for %p', (content) => {
        expect(copyContentProblem(content)).toStartWith('copy: ');
    });

    test('answers unavailable for a format this Ruimte does not know, and limit past what one copy holds', () => {
        expect(copyContentRefusal({ text: 'Hi', html: '<b>Hi</b>', png: pngOf(4000, 3000) })).toBeNull();
        expect(copyContentRefusal({ text: 'Hi', svg: '<svg/>' })).toEqual({ code: 'unavailable', message: 'This Ruimte cannot copy svg' });
        expect(copyContentRefusal({ png: pngOf(8000, 4001) })).toMatchObject({ code: 'limit' });
        expect(copyContentRefusal({ png: pngOf(EXTENSION_IMAGE_MAX_PIXELS, 1) })).toBeNull();
        expect(copyContentRefusal({ text: 'x'.repeat(EXTENSION_FILE_MAX_BYTES + 1) })).toMatchObject({ code: 'limit' });
        expect(copyContentRefusal({ html: 'é'.repeat(EXTENSION_FILE_MAX_BYTES / 2 + 1) })).toMatchObject({ code: 'limit' });
        expect(copyContentRefusal({ text: 'é'.repeat(EXTENSION_FILE_MAX_BYTES / 2) })).toBeNull();
    });
});
