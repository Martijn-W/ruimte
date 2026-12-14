import { describe, expect, test } from 'bun:test';
import { keyOf } from '@adecore/editor-react/testing';
import { KEYMAP_IDS, type KeymapId } from '@adecore/editor/keymap';
import { matchesShortcut, shortcut, type Shortcut } from '@adecore/ui';
import { WORKSPACE_SHORTCUTS } from '@/surface/canvas/shortcuts';
import { DEFAULT_KEYS } from '@/surface/default-keys';
import { shortcutFor, RUIMTE_EDITOR_KEYMAP as KEYMAP } from '@/surface/editor-keymap';
import { shellShortcuts } from '@/surface/terminal-keymap';

/* What Ruimte answers from anywhere, a focused editor included: the shortcuts the editor hands back to the page, and the two that act on the surface in front. */
function ownShortcuts(apple: boolean): Shortcut[] {
    return [...shellShortcuts(apple), DEFAULT_KEYS.sidebar, DEFAULT_KEYS.find, DEFAULT_KEYS['find-replace'], shortcut(apple ? 'Alt+Meta+I' : 'Ctrl+Shift+I')];
}

function signature(target: Shortcut, apple: boolean): string {
    const meta = target.meta || (target.mod && apple);
    const ctrl = target.ctrl || (target.mod && !apple);
    return [meta, ctrl, target.alt, target.shift, target.key].join('|');
}

const hasModifier = (target: Shortcut): boolean => target.mod || target.ctrl || target.meta || target.alt || target.shift;

describe('the editor key table', () => {
    for (const apple of [true, false]) {
        const platform = apple ? 'macOS' : 'the other platforms';
        const own = new Set(ownShortcuts(apple).map((candidate) => signature(candidate, apple)));

        test(`parses on ${platform} and takes no key Ruimte answers from anywhere`, () => {
            for (const id of KEYMAP_IDS) {
                const found = shortcutFor(id, apple);
                if (found !== undefined) {
                    expect(own.has(signature(found, apple)), `${id} is ${signature(found, apple)}, which Ruimte holds`).toBe(false);
                    expect(hasModifier(found), `${id} has no modifier`).toBe(true);
                }
            }
        });

        test(`names, on ${platform}, what holds each key the platform has and Ruimte keeps`, () => {
            for (const id of KEYMAP_IDS) {
                const taken = KEYMAP[id as KeymapId]?.[apple ? 'takenMac' : 'takenOther'] as { platform: string; by: string } | undefined;
                if (taken === undefined) {
                    continue;
                }
                const platformKey = shortcut(taken.platform);
                const bare = !platformKey.mod && !platformKey.ctrl && !platformKey.meta && !platformKey.alt;
                const held = ownShortcuts(apple).some((candidate) => matchesShortcut(candidate, keyOf(platformKey, apple), apple)) || bare;
                expect(held, `${id}: ${taken.platform} is not held by anything`).toBe(true);
            }
        });
    }
});

describe('the zoom keys of the code', () => {
    for (const apple of [true, false]) {
        test(`take no key of the canvas or of a command row on ${apple ? 'macOS' : 'the other platforms'}`, () => {
            const taken = [...Object.values(WORKSPACE_SHORTCUTS), ...Object.values(DEFAULT_KEYS)].map((candidate) => signature(candidate, apple));
            for (const id of ['increaseFontSize', 'decreaseFontSize', 'resetFontSize'] as const) {
                expect(taken).not.toContain(signature(shortcutFor(id, apple)!, apple));
            }
        });
    }
});

describe('the key of each editor command', () => {
    for (const apple of [true, false]) {
        const platform = apple ? 'macOS' : 'the other platforms';

        test(`no two editor commands share a key on ${platform}`, () => {
            const seen = new Map<string, string>();
            for (const id of KEYMAP_IDS) {
                const found = shortcutFor(id, apple);
                // Only a diff answers Jump to Source, which no file's editor shows.
                if (found === undefined || id === 'jumpToSource') {
                    continue;
                }
                const key = signature(found, apple);
                expect(seen.get(key), `${id} shares ${key} with ${seen.get(key)}`).toBeUndefined();
                seen.set(key, id);
            }
        });
    }
});
