import { files, host } from '@ruimte/extension/client';

/* What a person picks in the dialog. */
export interface ExportChoice {
    orientation: 'portrait' | 'landscape';
    theme: 'light' | 'dark';
}

/* What came of an export: where the PDF went, nothing for a cancelled save dialog, or why it failed. */
export type ExportOutcome = { kind: 'saved'; path: string } | { kind: 'cancelled' } | { kind: 'failed'; message: string };

export function isMarkdown(extension: string | undefined): boolean {
    return extension === 'md' || extension === 'markdown';
}

/* `notes/plan.md` becomes `notes/plan.pdf`. */
export function pdfPathOf(path: string): string {
    return path.replace(/\.(md|markdown)$/i, '') + '.pdf';
}

function nameOf(path: string): string {
    return path.slice(path.lastIndexOf('/') + 1);
}

/*
 * Draws the markdown file as it is saved into a PDF on A4 and hands it on: to the save dialog of this computer, or into
 * a file next to the markdown file, which also works where no person can answer a dialog. The spinner on `nodes` shows
 * while it works.
 */
export function exportPdf(path: string, choice: ExportChoice, to: 'dialog' | 'beside', nodes: { id: string }[] = []): Promise<ExportOutcome> {
    return host.busy({ title: `Exporting ${nameOf(path)}`, nodes }, async (): Promise<ExportOutcome> => {
        const pdf = await host.render(
            { file: path },
            {
                format: 'pdf',
                theme: choice.theme,
                page: {
                    size: 'A4',
                    orientation: choice.orientation
                },
                title: nameOf(path)
            }
        );

        if (!pdf.ok) {
            return { kind: 'failed', message: pdf.error.message };
        }

        const target = pdfPathOf(path);

        if (to === 'beside') {
            const written = await files.writeBytes(target, pdf.value, { replace: true });

            return written.ok ? { kind: 'saved', path: target } : { kind: 'failed', message: written.error.message };
        }

        const saved = await host.saveFile({ name: nameOf(target), bytes: pdf.value, mime: 'application/pdf' });

        if (!saved.ok) {
            return { kind: 'failed', message: saved.error.message };
        }

        return saved.value === null ? { kind: 'cancelled' } : { kind: 'saved', path: saved.value };
    });
}

/* The kinds of node Ruimte renders to PNG, which "Copy as image" shows for. */
const IMAGE_KINDS = ['file', 'note', 'drawing', 'diagram'];

export function copiesAsImage(kind: string): boolean {
    return IMAGE_KINDS.includes(kind);
}

/*
 * Draws the node whole, in the window's theme at twice its size, and puts the PNG on the clipboard. Answers why when the
 * render or the clipboard said no, such as a terminal or a browser that cannot capture a note.
 */
export function copyAsImage(node: { id: string; title: string }): Promise<string | null> {
    return host.busy({ title: `Copying ${node.title}`, nodes: [{ id: node.id }] }, async (): Promise<string | null> => {
        const png = await host.render({ node: { id: node.id } }, { format: 'png', scale: 2 });

        if (!png.ok) {
            return png.error.message;
        }

        const copied = await host.copy({ png: png.value });

        return copied.ok ? null : copied.error.message;
    });
}
