import { ContextMenu, EDIT_SHORTCUTS, Icon, Kbd, shortcut } from '@adecore/ui';
import { BookOpen, ClipboardPaste, Copy, Redo2, Scan, Scissors, SpellCheck, Trash, Undo2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { desktop, type EditMenuAction, type EditMenuParams } from '@/desktop/bridge';

/* A field's own history, which the keys of the workspace's undo never reach and no setting moves. */
const UNDO_SHORTCUT = shortcut('Mod+Z');
const REDO_SHORTCUT = shortcut('Mod+Shift+Z');

/* Long enough to name the selection, short enough for a row. */
const LOOK_UP_LENGTH = 24;

function lookUpLabel(text: string): string {
    const line = text.trim().replace(/\s+/g, ' ');

    return line.length > LOOK_UP_LENGTH ? `${line.slice(0, LOOK_UP_LENGTH)}…` : line;
}

/*
 * The menu over a text field of the client's own page. The shell says what the field can do and the
 * client draws it, so it reads as the rest of the app; a password field and a page in a browser node
 * keep the platform's menu, which is the only one AutoFill hangs off.
 */
export function EditMenu() {
    const { t } = useTranslation('common');
    const [params, setParams] = useState<EditMenuParams | null>(null);
    const field = useRef<HTMLElement | null>(null);
    const at = useRef<{ x: number; y: number } | null>(null);
    const trigger = useRef<HTMLDivElement>(null);
    const popup = useRef<HTMLDivElement>(null);
    const unmute = useRef<(() => void) | null>(null);

    useEffect(() => () => unmute.current?.(), []);

    useEffect(
        () =>
            desktop()?.onEditMenu?.((next) => {
                const focused = document.activeElement;

                if (!(focused instanceof HTMLElement)) {
                    return;
                }

                field.current = focused;
                at.current = { x: next.x, y: next.y };
                // A new object each time, since a second click with the same answer has to open the menu again.
                setParams({ ...next });
            }),
        []
    );

    // Base UI anchors a context menu on the event that opened it, so the shell's report becomes one.
    useEffect(() => {
        const point = at.current;

        if (params === null || point === null) {
            return;
        }

        at.current = null;
        trigger.current?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: point.x, clientY: point.y }));
    }, [params]);

    /*
     * The menu takes the focus while it is open. A field that ends on a blur, such as a name being
     * typed, must not hear of that, or the click that asked to paste would close it first.
     */
    const onOpenChange = (open: boolean): void => {
        const held = field.current;

        if (!open || held === null) {
            return;
        }

        const mute = (event: FocusEvent): void => {
            if (event.target === held) {
                event.stopImmediatePropagation();
            }
        };

        unmute.current?.();
        window.addEventListener('focusout', mute, true);
        window.addEventListener('blur', mute, true);
        unmute.current = () => {
            window.removeEventListener('focusout', mute, true);
            window.removeEventListener('blur', mute, true);
        };
    };

    const onOpenChangeComplete = (open: boolean): void => {
        const held = field.current;

        if (open || held === null) {
            return;
        }

        const focused = document.activeElement;

        // Still in the menu that is going, or nowhere: the focus goes back where it was.
        if (held.isConnected && (focused === null || focused === document.body || popup.current?.contains(focused) === true)) {
            held.focus();
        }

        unmute.current?.();
        unmute.current = null;

        // A press elsewhere took the focus while the field could not hear it, so it hears it now.
        if (held.isConnected && document.activeElement !== held) {
            held.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: document.activeElement }));
        }
    };

    const run = (action: EditMenuAction): void => {
        const held = field.current;

        if (held === null || !held.isConnected) {
            return;
        }

        // The shell acts on whatever has the focus, which is the menu until it closed.
        held.focus();
        desktop()?.editAction?.(action);
    };

    const can = params?.can;

    return (
        <ContextMenu.Root onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
            <ContextMenu.Trigger ref={trigger} className="fixed top-0 left-0 h-0 w-0" aria-hidden />
            {params !== null && can !== undefined && (
                <ContextMenu.Popup ref={popup} finalFocus={field}>
                    {params.suggestions.map((word) => (
                        <ContextMenu.Item key={word} onClick={() => run({ kind: 'replace-misspelling', word })}>
                            <Icon icon={SpellCheck} size={14} /> {word}
                        </ContextMenu.Item>
                    ))}
                    {params.suggestions.length > 0 && <ContextMenu.Separator />}
                    <ContextMenu.Item disabled={!can.undo} onClick={() => run({ kind: 'undo' })}>
                        <Icon icon={Undo2} size={14} /> {t('action.undo')} <Kbd shortcut={UNDO_SHORTCUT} />
                    </ContextMenu.Item>
                    <ContextMenu.Item disabled={!can.redo} onClick={() => run({ kind: 'redo' })}>
                        <Icon icon={Redo2} size={14} /> {t('action.redo')} <Kbd shortcut={REDO_SHORTCUT} />
                    </ContextMenu.Item>
                    <ContextMenu.Separator />
                    <ContextMenu.Item disabled={!can.cut} onClick={() => run({ kind: 'cut' })}>
                        <Icon icon={Scissors} size={14} /> {t('action.cut')} <Kbd shortcut={EDIT_SHORTCUTS.cut} />
                    </ContextMenu.Item>
                    <ContextMenu.Item disabled={!can.copy} onClick={() => run({ kind: 'copy' })}>
                        <Icon icon={Copy} size={14} /> {t('action.copy')} <Kbd shortcut={EDIT_SHORTCUTS.copy} />
                    </ContextMenu.Item>
                    <ContextMenu.Item disabled={!can.paste} onClick={() => run({ kind: 'paste' })}>
                        <Icon icon={ClipboardPaste} size={14} /> {t('action.paste')} <Kbd shortcut={EDIT_SHORTCUTS.paste} />
                    </ContextMenu.Item>
                    <ContextMenu.Item disabled={!can.delete} onClick={() => run({ kind: 'delete' })}>
                        <Icon icon={Trash} size={14} /> {t('action.delete')}
                    </ContextMenu.Item>
                    <ContextMenu.Separator />
                    <ContextMenu.Item disabled={!can.selectAll} onClick={() => run({ kind: 'select-all' })}>
                        <Icon icon={Scan} size={14} /> {t('action.selectAll')} <Kbd shortcut={EDIT_SHORTCUTS.selectAll} />
                    </ContextMenu.Item>
                    {params.lookUp && params.selectionText.trim() !== '' && (
                        <>
                            <ContextMenu.Separator />
                            <ContextMenu.Item onClick={() => run({ kind: 'look-up' })}>
                                <Icon icon={BookOpen} size={14} /> {t('action.lookUp', { text: lookUpLabel(params.selectionText) })}
                            </ContextMenu.Item>
                        </>
                    )}
                </ContextMenu.Popup>
            )}
        </ContextMenu.Root>
    );
}
