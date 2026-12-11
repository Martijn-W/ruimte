import { expect, test } from 'bun:test';
import { EditorView } from '@codemirror/view';

test('a composer receives the final selection after the editor has finished updating', async () => {
    const view = new EditorView({ parent: document.body });
    const offsets: number[] = [];

    const changed = () => {
        offsets.push(document.getSelection()?.focusOffset ?? -1);
    };

    try {
        view.focus();
        await Promise.resolve();
        document.addEventListener('selectionchange', changed);
        view.dispatch(view.state.replaceSelection('one'));
        view.dispatch(view.state.replaceSelection(' two'));

        expect(offsets).toEqual([]);

        await Promise.resolve();

        expect(offsets).toEqual([7]);
        expect(view.state.selection.main.head).toBe(7);
    } finally {
        document.removeEventListener('selectionchange', changed);
        view.destroy();
        document.getSelection()?.removeAllRanges();
    }
});
