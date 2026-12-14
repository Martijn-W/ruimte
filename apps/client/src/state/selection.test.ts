import { expect, test } from 'bun:test';
import { mergeSelection, selectedIds } from '@/state/selection';

test('one lookup serves a selection until the canvas replaces it', () => {
    const original = ['a', 'b'];
    const index = selectedIds(original);
    const toggled = mergeSelection(original, ['b', 'c'], 'toggle');

    expect(selectedIds(toggled)).toEqual(new Set(['a', 'c']));
    expect(selectedIds(original)).toBe(index);
    expect(index).toEqual(new Set(['a', 'b']));
});

test('replace forgets what was selected, add never drops anything, and toggle takes out what was already selected', () => {
    expect(mergeSelection(['a', 'b'], ['c'], 'replace')).toEqual(['c']);
    expect(mergeSelection(['a', 'b'], ['b', 'c'], 'add')).toEqual(['a', 'b', 'c']);
    expect(mergeSelection(['a', 'b'], ['b', 'c'], 'toggle')).toEqual(['a', 'c']);
});
