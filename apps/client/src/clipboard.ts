import { copyText } from '@adecore/ui';
import { ActionRefusal } from '@ruimte/actions';

/*
 * The clipboard of this window, for the content actions and for extensions alike. It sits at the bottom of the module
 * graph so a feature reaches the same writer as an action without importing the actions.
 */

export const NO_CLIPBOARD = 'no-clipboard';

function noClipboard(): ActionRefusal {
    return new ActionRefusal(NO_CLIPBOARD, 'This window has no clipboard to copy to.');
}

/* The clipboard for what is not text, such as a picture; a refusal where the window has none. */
export function clipboardOrRefuse(): Clipboard {
    if (typeof navigator === 'undefined' || !navigator.clipboard) {
        throw noClipboard();
    }
    return navigator.clipboard;
}

export async function copyTextOrRefuse(text: string): Promise<void> {
    if (!(await copyText(text))) {
        throw noClipboard();
    }
}

type ClipboardItemClass = typeof ClipboardItem & { supports?: (type: string) => boolean };

/*
 * The MIME types of `types` this window cannot put on the clipboard. A window without `ClipboardItem` can put none; one
 * without `ClipboardItem.supports` is taken at its word, and the write itself says no.
 */
export function clipboardTypesMissing(types: readonly string[]): string[] {
    const item = (globalThis as { ClipboardItem?: ClipboardItemClass }).ClipboardItem;

    if (item === undefined || typeof navigator === 'undefined' || typeof navigator.clipboard?.write !== 'function') {
        return [...types];
    }
    if (typeof item.supports !== 'function') {
        return [];
    }
    return types.filter((type) => !item.supports?.(type));
}

/* Every format of one thing as one clipboard entry, so a paste takes the richest its target reads. */
export async function writeClipboardItem(entries: Record<string, Blob>): Promise<void> {
    await clipboardOrRefuse().write([new ClipboardItem(entries)]);
}
