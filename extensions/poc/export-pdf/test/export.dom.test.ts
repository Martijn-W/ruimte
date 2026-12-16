import { describe, expect, test } from 'bun:test';
import { createTestHost, refusal } from '@ruimte/extension/testing';
import { copyAsImage, exportPdf, pdfPathOf } from '../client/export';

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const FILE = { path: '/work/a/notes/plan.md', name: 'plan.md', extension: 'md' };

describe('POC export PDF', () => {
    test('offers the export only for a markdown file, in the editor and on the canvas', async () => {
        const host = await createTestHost();
        const action = host.action('export-pdf');

        expect(host.slot(action, 'editorMenu', { file: FILE, files: [FILE] })?.title).toBe('Export to PDF…');
        expect(host.slot(action, 'editorMenu', { file: { ...FILE, path: '/work/a/main.ts', name: 'main.ts', extension: 'ts' }, files: [] })).toBeNull();
    });

    test('saves the PDF where the person points the dialog, on A4 in the theme they picked', async () => {
        const asked: unknown[] = [];
        const host = await createTestHost({
            answers: {
                render: (target, options) => {
                    asked.push({ target, options });

                    return PDF;
                },
                saveFile: '/Users/someone/plan.pdf'
            }
        });

        expect(await exportPdf('notes/plan.md', { orientation: 'landscape', theme: 'dark' }, 'dialog')).toEqual({
            kind: 'saved',
            path: '/Users/someone/plan.pdf'
        });
        expect(asked).toEqual([
            { target: { file: 'notes/plan.md' }, options: { format: 'pdf', theme: 'dark', page: { size: 'A4', orientation: 'landscape' }, title: 'plan.md' } }
        ]);
        expect(host.saved).toEqual([{ name: 'plan.pdf', mime: 'application/pdf', bytes: PDF, path: '/Users/someone/plan.pdf' }]);
    });

    test('writes the PDF next to the markdown file, over one that is there', async () => {
        const written: { path: string; replace: boolean }[] = [];

        await createTestHost({
            answers: {
                render: () => PDF,
                'files.writeBytes': (path, _bytes, options) => void written.push({ path, replace: options.replace })
            }
        });

        expect(await exportPdf('notes/plan.md', { orientation: 'portrait', theme: 'light' }, 'beside')).toEqual({ kind: 'saved', path: 'notes/plan.pdf' });
        expect(written).toEqual([{ path: 'notes/plan.pdf', replace: true }]);
    });

    test('stays quiet when the person cancels, and says why when the render fails', async () => {
        await createTestHost({ answers: { render: () => PDF, saveFile: null } });

        expect(await exportPdf('plan.md', { orientation: 'portrait', theme: 'light' }, 'dialog')).toEqual({ kind: 'cancelled' });

        await createTestHost({
            answers: {
                render: () => {
                    throw refusal('failed', 'A diagram could not be drawn');
                }
            }
        });

        expect(await exportPdf('plan.md', { orientation: 'portrait', theme: 'light' }, 'beside')).toEqual({
            kind: 'failed',
            message: 'A diagram could not be drawn'
        });
    });

    test('names the PDF after the markdown file', () => {
        expect(pdfPathOf('notes/plan.md')).toBe('notes/plan.pdf');
        expect(pdfPathOf('README.markdown')).toBe('README.pdf');
    });
});

describe('POC copy as image', () => {
    // A PNG of 2 by 2 pixels as far as its header says, which is what the clipboard checks.
    const PNG = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0, 0, 0, 0, 0
    ]);
    const nodes = [
        { id: 'idea', kind: 'note', title: 'Idea' },
        { id: 'sketch', kind: 'drawing', title: 'Sketch' },
        { id: 'shell', kind: 'terminal', title: 'Shell' }
    ];

    test('offers the copy only for a kind Ruimte renders to PNG', async () => {
        const host = await createTestHost({ project: { nodes } });
        const action = host.action('copy-image');

        expect(host.slot(action, 'nodeMenu', { node: nodes.find((node) => node.id === 'idea') })?.title).toBe('Copy as image');
        expect(host.slot(action, 'nodeMenu', { node: nodes.find((node) => node.id === 'sketch') })?.title).toBe('Copy as image');
        expect(host.slot(action, 'nodeMenu', { node: nodes.find((node) => node.id === 'shell') })).toBeNull();
    });

    test('renders the node whole at twice its size and copies the PNG', async () => {
        const asked: unknown[] = [];
        const host = await createTestHost({
            project: { nodes },
            answers: {
                render: (target, options) => {
                    asked.push({ target, options });

                    return PNG;
                }
            }
        });

        expect(await copyAsImage({ id: 'sketch', title: 'Sketch' })).toBeNull();
        expect(asked).toEqual([{ target: { node: { id: 'sketch' } }, options: { format: 'png', scale: 2 } }]);
        expect(host.clipboard).toEqual([{ png: PNG }]);
    });

    test('says why when the render or the clipboard says no', async () => {
        await createTestHost({ project: { nodes } });

        expect(await copyAsImage({ id: 'idea', title: 'Idea' })).toBe('Rendering to PNG needs the desktop app');

        await createTestHost({
            project: { nodes },
            answers: {
                render: () => PNG,
                copy: () => {
                    throw refusal('refused', 'The window has no focus');
                }
            }
        });

        expect(await copyAsImage({ id: 'idea', title: 'Idea' })).toBe('The window has no focus');
    });
});
