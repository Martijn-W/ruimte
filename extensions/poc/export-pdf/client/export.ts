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
