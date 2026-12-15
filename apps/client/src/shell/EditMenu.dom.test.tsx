import { afterEach, expect, test } from 'bun:test';
import type { DesktopBridge, EditMenuAction, EditMenuParams } from '@ruimte/desktop-bridge';
import { act } from 'react';
import { menuItem } from '../../testing/canvas-page';
import { clickOn, mount, until } from '../../testing/dom';
import { EditMenu } from './EditMenu';

const original = window.ruimteDesktop;

const PARAMS: EditMenuParams = {
    x: 20,
    y: 20,
    selectionText: 'wrold',
    suggestions: ['world'],
    can: { undo: true, redo: false, cut: true, copy: true, paste: true, delete: true, selectAll: true },
    lookUp: true
};

interface Shell {
    actions: EditMenuAction[];
    rightClick(params: EditMenuParams): Promise<void>;
}

function installShell(): Shell {
    const actions: EditMenuAction[] = [];
    let listener: ((params: EditMenuParams) => void) | null = null;

    window.ruimteDesktop = {
        platform: 'darwin',
        onEditMenu: (next: (params: EditMenuParams) => void) => {
            listener = next;

            return () => {
                listener = null;
            };
        },
        editAction: (action: EditMenuAction) => {
            actions.push(action);
        }
    } as unknown as DesktopBridge;

    return {
        actions,
        rightClick: async (params) => {
            await act(async () => listener?.(params));
            await until(() => menuItem('Paste') !== null);
        }
    };
}

async function fieldWithMenu(): Promise<{ field: HTMLInputElement; blurs: number[] }> {
    const page = mount();
    const blurs: number[] = [];

    await page.render(
        <>
            <input aria-label="Name" defaultValue="hello wrold" onBlur={() => blurs.push(1)} />
            <EditMenu />
        </>
    );

    const field = page.host.querySelector('input')!;

    field.focus();

    return { field, blurs };
}

afterEach(() => {
    window.ruimteDesktop = original;
});

test('a right-click on a field offers the spelling, the editing rows and a look up, as far as the field can', async () => {
    const shell = installShell();

    await fieldWithMenu();
    await shell.rightClick(PARAMS);

    expect(menuItem('world')).not.toBeNull();
    expect(menuItem('Look up “wrold”')).not.toBeNull();
    expect(menuItem('Undo')?.hasAttribute('data-disabled')).toBe(false);
    expect(menuItem('Redo')?.hasAttribute('data-disabled')).toBe(true);
});

test('a picked row goes to the shell while the field has the focus, and the field never heard it lost it', async () => {
    const shell = installShell();
    const { field, blurs } = await fieldWithMenu();

    await shell.rightClick(PARAMS);
    await clickOn(menuItem('Paste'));

    expect(shell.actions).toEqual([{ kind: 'paste' }]);
    expect(document.activeElement).toBe(field);
    expect(blurs).toEqual([]);

    await shell.rightClick(PARAMS);
    await clickOn(menuItem('world'));

    expect(shell.actions.at(-1)).toEqual({ kind: 'replace-misspelling', word: 'world' });
});

test('a field with nothing selected has no look up and no spelling', async () => {
    const shell = installShell();

    await fieldWithMenu();
    await shell.rightClick({ ...PARAMS, selectionText: '', suggestions: [] });

    expect(menuItem('Look up “”')).toBeNull();
    expect(menuItem('world')).toBeNull();
});
