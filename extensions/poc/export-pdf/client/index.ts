import { defineAction, defineOverlay } from '@ruimte/extension/client';
import { isMarkdown } from './export';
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
