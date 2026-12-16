import { describe, expect, test } from 'bun:test';
import { createTestHost, refusal } from '@ruimte/extension/testing';
import { exportPdf, pdfPathOf } from '../client/export';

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
