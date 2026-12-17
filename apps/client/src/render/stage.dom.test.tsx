import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { useChatHost } from '@adecore/agents-react';
import { useThemeScope } from '@adecore/ui';
import type { FsReadBytesPayload } from '@ruimte/contracts';
import { act } from 'react';
import { RenderError, type StageRequest, type RenderTarget } from '@/render-port/render-port';
import { renderOnStage } from '@/render/jobs';
import { RenderStage } from '@/render/stage';
import { LOCAL_ENDPOINT_ID } from '@/state/endpoints';
import { useTheme } from '@/state/theme';
import { machineTransport, TransportError } from '@/transport';
import { mount, until, type Mounted } from '../../testing/dom';
import { connectFakeMachine, FakeMachine } from '../../testing/fake-machine';
import { TurnClock } from '../../testing/render-stage';

const WITHIN = '/work/a';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const encoder = new TextEncoder();

type Served = { mime: string; bytes: Uint8Array } | { fails: TransportError } | { held: Promise<{ mime: string; bytes: Uint8Array }> };

let machine: FakeMachine;
let disconnect: () => void;
let stage: Mounted;
let clock: TurnClock;
let files: Record<string, Served>;

function base64Of(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('base64');
}

async function answerFile({ path, offset, length }: FsReadBytesPayload) {
    const served = files[path];

    if (served === undefined) {
        throw new TransportError('not-found', `${path} is not there`);
    }

    if ('fails' in served) {
        throw served.fails;
    }

    const { mime, bytes } = 'held' in served ? await served.held : served;

    return { mime, size: bytes.byteLength, version: 'v1', offset, data: base64Of(bytes.subarray(offset, offset + length)) };
}

function markdown(text: string): { mime: string; bytes: Uint8Array } {
    return { mime: 'text/markdown', bytes: encoder.encode(text) };
}

/* What a render hands on, once it settled: the container as it stood, and whether the stage was still in the page. */
interface Staged {
    html: string;
    text: string;
    theme: string | undefined;
    images: { src: string | null; alt: string }[];
    diagrams: number;
    // What a snapshot copies of the container itself: its own attributes, without what it holds.
    root: string;
    // How the client's own page and the host around the container stood while the render was on the stage.
    page: { background: string; contain: string; color: string | null };
}

async function render(target: RenderTarget, request: Partial<StageRequest> = {}) {
    const seen = { done: false, value: null as Staged | null, error: null as unknown };

    // Started inside act, so React draws the job the stage store gained before the test reads the page.
    await act(async () => {
        void renderOnStage(
            { target, within: WITHIN, link: machineTransport(LOCAL_ENDPOINT_ID), theme: 'light', width: 718, clock, ...request },
            (container) => ({
                html: container.innerHTML,
                text: container.textContent ?? '',
                theme: container.dataset.theme,
                images: [...container.querySelectorAll('img')].map((image) => ({ src: image.getAttribute('src'), alt: image.alt })),
                diagrams: container.querySelectorAll('[data-diagram-state] img').length,
                root: (container.cloneNode(false) as HTMLElement).outerHTML,
                page: {
                    background: getComputedStyle(document.body).backgroundColor,
                    contain: container.parentElement?.style.getPropertyValue('contain') ?? '',
                    color: ((paragraph) => (paragraph === null ? null : getComputedStyle(paragraph).color))(container.querySelector('p'))
                }
            })
        ).then(
            (value) => {
                seen.value = value;
                seen.done = true;
            },
            (e: unknown) => {
                seen.error = e;
                seen.done = true;
            }
        );
    });

    return seen;
}

function stages(): number {
    return document.querySelectorAll('[data-render-stage]').length;
}

beforeEach(async () => {
    machine = new FakeMachine();
    files = {};
    clock = new TurnClock();
    machine.answer('fs.readBytes', answerFile);
    disconnect = connectFakeMachine(machine);
    stage = mount();
    await stage.render(<RenderStage />);
});

afterEach(async () => {
    await stage.unmount();
    disconnect();
});

describe('the render stage', () => {
    test('draws a saved markdown file with its frontmatter, a relative image and a diagram, ready only once all are there', async () => {
        const image = Promise.withResolvers<{ mime: string; bytes: Uint8Array }>();

        files['/work/a/notes/plan.md'] = markdown(
            [
                '---',
                'title: Quarterly notes',
                'owner: Example Team',
                '---',
                '# Plan',
                '',
                '![Logo](img/logo.png)',
                '',
                '```mermaid',
                'flowchart LR',
                '  A --> B',
                '```',
                ''
            ].join('\n')
        );
        files['/work/a/notes/img/logo.png'] = { held: image.promise };

        const staged = await render({ kind: 'file', path: '/work/a/notes/plan.md' });

        await until(() => machine.requests('fs.readBytes').length === 2);

        for (let turn = 0; turn < 20; turn += 1) {
            await until(() => true);
        }

        expect(staged.done).toBe(false);

        image.resolve({ mime: 'image/png', bytes: PNG });
        await until(() => staged.done);

        expect(staged.error).toBeNull();
        expect(staged.value?.text).toContain('Quarterly notes');
        expect(staged.value?.text).toContain('Example Team');
        expect(staged.value?.text).toContain('Plan');
        expect(staged.value?.images.find((each) => each.alt === 'Logo')?.src).toStartWith('blob:');
        expect(staged.value?.diagrams).toBe(1);
        expect(staged.value?.html).not.toContain('data-render-pending');
        expect(machine.requests('fs.readBytes').map(({ path, within }) => ({ path, within }))).toEqual([
            { path: '/work/a/notes/plan.md', within: WITHIN },
            { path: '/work/a/notes/img/logo.png', within: WITHIN }
        ]);
        expect(stages()).toBe(0);
    });

    test('fails with not-found for an image the project does not have', async () => {
        files['/work/a/notes.md'] = markdown('# Notes\n\n![Chart](missing.png)\n');

        const staged = await render({ kind: 'file', path: '/work/a/notes.md' });

        await until(() => staged.done);

        expect(staged.error).toBeInstanceOf(RenderError);
        expect(staged.error).toMatchObject({ code: 'not-found', message: '/work/a/missing.png is not there' });
        expect(stages()).toBe(0);
    });

    test('fails with outside-project for an image outside the project, which it never asks for, and for one on the web', async () => {
        files['/work/a/notes.md'] = markdown('# Notes\n\n![Secret](../other/secret.png)\n');

        const outside = await render({ kind: 'file', path: '/work/a/notes.md' });

        await until(() => outside.done);

        expect(outside.error).toMatchObject({ code: 'outside-project', message: '/work/a/../other/secret.png is outside the project folder' });
        expect(machine.requests('fs.readBytes').map(({ path }) => path)).toEqual(['/work/a/notes.md']);

        files['/work/a/web.md'] = markdown('# Web\n\n![Badge](https://example.com/badge.png)\n');

        const web = await render({ kind: 'file', path: '/work/a/web.md' });

        await until(() => web.done);

        expect(web.error).toMatchObject({
            code: 'outside-project',
            message: 'https://example.com/badge.png is not a file of the project, and an export loads nothing from outside it'
        });
    });

    test('fails for a diagram that cannot be drawn, rather than hand on its source as if it were the diagram', async () => {
        files['/work/a/broken.md'] = markdown('# Broken\n\n```mermaid\nflowchart LR\n  A -->\n  ][ nonsense\n```\n');

        const staged = await render({ kind: 'file', path: '/work/a/broken.md' });

        await until(() => staged.done);

        expect(staged.error).toMatchObject({ code: 'failed', message: 'A diagram could not be drawn' });
        expect(stages()).toBe(0);
    });

    test('draws in the theme asked for, code and all, while the window keeps its own', async () => {
        useTheme.getState().setTheme('light');

        // The side code and diagrams of ADE CORE draw in: the nearest `ThemeScope` before the window's own.
        function CodeMode() {
            const window = useChatHost().code.useMode();

            return <span>{useThemeScope() ?? window}</span>;
        }

        const staged = await render({ kind: 'component', load: async () => ({ default: CodeMode }) }, { theme: 'dark' });

        await until(() => staged.done);

        expect(staged.value?.theme).toBe('dark');
        expect(staged.value?.text).toBe('dark');
        expect(document.documentElement.dataset.theme).toBe('light');
        expect(useTheme.getState().resolved).toBe('light');
    });

    test('hands on a container a copy of which prints where the page is, not where the stage hides it', async () => {
        files['/work/a/doc.md'] = markdown('# Title');

        const staged = await render({ kind: 'file', path: '/work/a/doc.md' }, { width: 718 });

        await until(() => staged.done);

        expect(staged.error).toBeNull();
        expect(staged.value?.root).toBe('<div data-theme="light" style="width: 718px;"></div>');
        expect(stages()).toBe(0);
    });

    test('keeps the styles and fixed layout of foreign HTML to what it draws, never the page of the client', async () => {
        const html = [
            '<style>body { background: rgb(255, 0, 0); } p { color: rgb(0, 0, 255); } @font-face { font-family: Inter; }</style>',
            '<p data-render-pending="forever">Report</p>',
            '<div style="position: fixed; inset: 0">Overlay</div>'
        ].join('');

        const staged = await render({ kind: 'html', html });

        await until(() => staged.done);

        expect(staged.error).toBeNull();
        expect(staged.value?.page.background).not.toBe('rgb(255, 0, 0)');
        expect(staged.value?.page.color).toBe('rgb(0, 0, 255)');
        expect(staged.value?.page.contain).toBe('layout paint');
        expect(staged.value?.html).not.toContain('@font-face');
        expect(staged.value?.html).not.toContain('data-render-pending');
    });

    test('names what it still waits on when the deadline passes, and takes the stage down', async () => {
        const staged = await render({ kind: 'component', load: () => new Promise(() => undefined) });

        await until(() => stages() === 1);

        for (let turn = 0; turn < 10; turn += 1) {
            await until(() => true);
        }

        clock.expire();
        await until(() => staged.done);

        expect(staged.error).toMatchObject({ code: 'timeout', message: 'What was rendered did not settle within 30 s: still waiting on the component' });
        expect(stages()).toBe(0);
    });

    test('fails for a component that throws, with what it threw', async () => {
        function Throws(): never {
            throw new Error('No data');
        }

        const staged = await render({ kind: 'component', load: async () => ({ default: Throws }) });

        await until(() => staged.done);

        expect(staged.error).toMatchObject({ code: 'failed', message: 'No data' });
    });

    test('draws code as a code block and an image as itself, and answers unavailable for a file it cannot draw', async () => {
        files['/work/a/src/main.ts'] = { mime: 'text/plain', bytes: encoder.encode('export const answer = 42;\n') };
        files['/work/a/logo.png'] = { mime: 'image/png', bytes: PNG };
        files['/work/a/data.bin'] = { mime: 'application/octet-stream', bytes: new Uint8Array([0xff, 0xfe, 0x00, 0xc3]) };

        const code = await render({ kind: 'file', path: '/work/a/src/main.ts' });

        await until(() => code.done);

        expect(code.value?.text).toContain('export const answer = 42;');
        expect(code.value?.html).toContain('chat-code');

        const image = await render({ kind: 'file', path: '/work/a/logo.png' });

        await until(() => image.done);

        expect(image.value?.images).toEqual([{ src: expect.stringMatching(/^blob:/) as unknown as string, alt: 'logo.png' }]);

        const binary = await render({ kind: 'file', path: '/work/a/data.bin' });

        await until(() => binary.done);

        expect(binary.error).toMatchObject({ code: 'unavailable' });
    });

    test('answers outside-project for a file outside the project, and unavailable where no stage hangs', async () => {
        const outside = await render({ kind: 'file', path: '/work/other/notes.md' });

        await until(() => outside.done);

        expect(outside.error).toMatchObject({ code: 'outside-project' });
        expect(machine.requests('fs.readBytes')).toEqual([]);

        await stage.unmount();

        const nowhere = await render({ kind: 'file', path: '/work/a/notes.md' });

        await until(() => nowhere.done);

        expect(nowhere.error).toMatchObject({ code: 'unavailable', message: 'Rendering needs an open project in this window' });
        stage = mount();
    });
});
