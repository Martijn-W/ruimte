import { expect, test } from 'bun:test';
import { EditorView } from '@codemirror/view';

test('idle module loads run after the caller and can still be canceled', async () => {
    const loaded: string[] = [];
    requestIdleCallback(() => loaded.push('first'));
    const canceled = requestIdleCallback(() => loaded.push('canceled'));
    cancelIdleCallback(canceled);
    requestIdleCallback(() => loaded.push('last'));

    expect(loaded).toEqual([]);
    await Promise.resolve();
    expect(loaded).toEqual(['first', 'last']);
});

test('a decompressed highlighter payload can be read as bytes', async () => {
    const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
    const compressed = new Response(Bun.gzipSync(bytes));
    const decoded = new Response(compressed.body!.pipeThrough(new DecompressionStream('gzip')));

    expect(await decoded.bytes()).toEqual(bytes);
    expect(decoded.bodyUsed).toBe(true);
});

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
