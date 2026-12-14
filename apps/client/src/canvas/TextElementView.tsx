import { copyText, Icon, ContextMenu, Kbd } from '@adecore/ui';
import clsx from 'clsx';
import { Copy, Pencil, Trash } from 'lucide-react';
import { memo, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { deleteNodesAction } from '@/action-port/person-actions';
import { accentColor } from '@/canvas-model/accents';
import { MoveToSubmenu } from '@/canvas/MoveToSubmenu';
import { onScreen } from '@/canvas/on-screen';
import { FONT_STACK } from '@/canvas/text-font';
import { loadDrawingFont } from '@/drawing/fonts';
import { SlotMenuItems } from '@/extensions/SlotSurfaces';
import { useCanvas, useCanvasStore } from '@/state/canvas';
import { selectedIds } from '@/state/selection';
import { WORKSPACE_SHORTCUTS } from '@/surface/canvas/shortcuts';

// Kept by hand: a row of a long list.
export const TextElementView = memo(function TextElementView({ id }: { id: string }) {
    const { t } = useTranslation('canvas');
    const canvasStore = useCanvasStore();
    const text = useCanvas((s) => s.texts[id]);
    const selected = useCanvas((s) => selectedIds(s.selection).has(id));
    const editing = useCanvas((s) => s.editingTextId === id);
    const resizeLocked = useCanvas((s) => s.locks.resize);
    const hidden = useCanvas((s) => s.hidden.has(id));
    const ref = useRef<HTMLDivElement>(null);
    const hand = text?.font === 'hand';

    /* Kalam is not in the bundle's first load; a label set in it asks for the face the drawings use. */
    useEffect(() => {
        if (hand) {
            void loadDrawingFont();
        }
    }, [hand]);

    useEffect(() => {
        if (editing && ref.current) {
            ref.current.textContent = canvasStore.getState().texts[id]?.text ?? '';
            ref.current.focus();
            const range = document.createRange();
            range.selectNodeContents(ref.current);
            window.getSelection()?.removeAllRanges();
            window.getSelection()?.addRange(range);
        }
    }, [editing, canvasStore, id]);

    if (!text || hidden) {
        return null;
    }

    const commit = (): void => {
        const value = ref.current?.innerText.trim() ?? '';
        /* The typed text lives in nodes the browser made; React adds its own once editing ends, so they go first. */
        if (ref.current) {
            ref.current.textContent = '';
        }
        canvasStore.getState().updateText(id, value);
        canvasStore.getState().setEditingText(null);
        if (value === '') {
            canvasStore.getState().select([id]);
            canvasStore.getState().deleteSelected();
        }
    };

    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger
                render={<div />}
                ref={ref}
                data-text-id={id}
                data-placeholder={t('text.placeholder')}
                className={clsx(
                    'text-element absolute rounded-sm px-1 py-0.5 leading-tight text-text',
                    text.bold ? 'font-bold' : 'font-medium',
                    text.italic && 'italic',
                    selected && !editing && 'outline-2 outline-accent-on-surface',
                    !editing && 'cursor-default'
                )}
                style={{
                    left: text.x,
                    top: text.y,
                    fontSize: text.size,
                    color: accentColor(text.color),
                    fontFamily: FONT_STACK[text.font ?? 'sans'],
                    width: text.maxWidth,
                    maxWidth: text.maxWidth,
                    whiteSpace: text.maxWidth ? 'pre-wrap' : 'pre',
                    overflowWrap: 'anywhere',
                    textAlign: text.align ?? 'left',
                    textDecorationLine: decorationOf(text)
                }}
                contentEditable={editing ? 'plaintext-only' : false}
                suppressContentEditableWarning
                onDoubleClick={(e) => {
                    e.stopPropagation();
                    canvasStore.getState().setEditingText(id);
                }}
                onBlur={editing ? commit : undefined}
                onKeyDown={(e) => {
                    if (!editing) {
                        return;
                    }
                    e.stopPropagation();
                    if (e.key === 'Escape' || (e.key === 'Enter' && !e.shiftKey)) {
                        e.preventDefault();
                        ref.current?.blur();
                    }
                }}
            >
                {!editing && text.text}
                {!editing &&
                    !resizeLocked &&
                    (['left', 'right'] as const).map((side) => (
                        <span
                            key={side}
                            data-text-resize={side}
                            contentEditable={false}
                            className="absolute inset-y-0 cursor-ew-resize"
                            style={{ [side]: onScreen(-4), width: onScreen(8) }}
                            onDoubleClick={(e) => {
                                e.stopPropagation();
                                canvasStore.getState().styleText(id, { maxWidth: undefined });
                            }}
                        />
                    ))}
            </ContextMenu.Trigger>
            <ContextMenu.Popup>
                <ContextMenu.Item disabled={editing} onClick={() => canvasStore.getState().setEditingText(id)}>
                    <Icon icon={Pencil} size={14} /> {t('common:action.edit')} <ContextMenu.Hint>{t('menu.doubleClick')}</ContextMenu.Hint>
                </ContextMenu.Item>
                <ContextMenu.Item disabled={text.text === ''} onClick={() => copyText(text.text)}>
                    <Icon icon={Copy} size={14} /> {t('text.copy')}
                </ContextMenu.Item>
                <MoveToSubmenu clickedId={id} />
                <ContextMenu.Separator />
                <ContextMenu.Item className="text-status-error" onClick={() => deleteNodesAction(canvasStore, [id])}>
                    <Icon icon={Trash} size={14} /> {t('common:action.delete')} <Kbd shortcut={WORKSPACE_SHORTCUTS.deleteSelection} />
                </ContextMenu.Item>
                <SlotMenuItems place="textMenu" context={{ text: { id } }} />
            </ContextMenu.Popup>
        </ContextMenu.Root>
    );
});

function decorationOf(text: { underline?: boolean; strikethrough?: boolean }): string {
    return [text.underline && 'underline', text.strikethrough && 'line-through'].filter(Boolean).join(' ') || 'none';
}
