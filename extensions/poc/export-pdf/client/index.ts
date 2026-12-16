import { defineAction, defineOverlay, host } from '@ruimte/extension/client';
import { copiesAsImage, copyAsImage, isMarkdown } from './export';
import type { ExportParams } from './ExportDialog';

const dialog = defineOverlay<ExportParams>({ id: 'export', title: 'Export to PDF', size: 'sm', component: () => import('./ExportDialog') });

// In the menu of a markdown file open in an editor, and of a markdown file on the canvas.
defineAction({
    id: 'export-pdf',
    title: 'Export to PDF…',
    icon: 'file-down',
    slots: {
        editorMenu: ({ file }) => isMarkdown(file.extension),
        nodeMenu: ({ node }) => node.kind === 'file' && isMarkdown(node.path?.split('.').pop())
    },
    run: (context) => {
        const path = 'file' in context ? context.file.path : (context.node.path ?? '');

        void dialog.open({ path, nodes: 'node' in context ? [{ id: context.node.id }] : [] });
    }
});

// In the menu of every node Ruimte renders to PNG: a file, a note, a drawing or a diagram.
defineAction({
    id: 'copy-image',
    title: 'Copy as image',
    icon: 'image',
    slots: {
        nodeMenu: ({ node }) => copiesAsImage(node.kind)
    },
    run: async ({ node }) => {
        const failed = await copyAsImage(node);

        if (failed !== null) {
            host.notify(failed, { tone: 'error' });
        }
    }
});
