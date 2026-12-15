import { Icon, Menu, PromptDialog } from '@adecore/ui';
import { isCanvasView, type RoutineEntry } from '@ruimte/contracts';
import { LayoutGrid, Pause, Pencil, Play, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SlotMenuItems } from '@/extensions/SlotSurfaces';
import { openRoutineForm } from '@/routines/form-state';
import { runRoutineAndShow, setRoutinePaused, showRoutineOnCanvas } from '@/routines/routine-commands';
import { refreshRoutines } from '@/routines/routine-list';
import { useDocument } from '@/state/document';
import { useProject } from '@/state/project';
import { machineTransport } from '@/transport';

interface RoutineMenuItemsProps {
    endpointId: string;
    entry: RoutineEntry;

    /* Off where a button beside the menu already runs it. */
    run?: boolean;

    onRemove(): void;
}

/* One list for the "…" menu of a routine and a right-click on its row; `ContextMenu` draws a `Menu.Item` as its own. */
export function RoutineMenuItems({ endpointId, entry, run = true, onRemove }: RoutineMenuItemsProps) {
    const { t } = useTranslation('routines');
    const paused = entry.local.pausedAt !== undefined;
    const projectId = useProject((s) => s.current?.projectId ?? null);
    const hasCanvas = useDocument((s) => s.views.some((view) => isCanvasView(view) && view.hidden !== true));

    return (
        <>
            {run && (
                <Menu.Item disabled={!entry.approved} onClick={() => void runRoutineAndShow(endpointId, entry)}>
                    <Icon icon={Play} size={14} /> {t('actions.runNow')}
                </Menu.Item>
            )}
            <Menu.Item onClick={() => openRoutineForm({ projectId: entry.projectId, editing: entry })}>
                <Icon icon={Pencil} size={14} /> {t('actions.edit')}
            </Menu.Item>
            <Menu.Separator />
            <Menu.Item disabled={!entry.approved} onClick={() => setRoutinePaused(endpointId, entry, !paused)}>
                <Icon icon={paused ? Play : Pause} size={14} /> {paused ? t('actions.resume') : t('actions.pause')}
            </Menu.Item>
            {hasCanvas && entry.projectId === projectId && (
                <Menu.Item onClick={() => void showRoutineOnCanvas(entry)}>
                    <Icon icon={LayoutGrid} size={14} /> {t('detail.showOnCanvas')}
                </Menu.Item>
            )}
            <SlotMenuItems kit={Menu} place="routineMenu" context={{ routine: { id: entry.routine.id } }} />
            <Menu.Separator />
            <Menu.Item className="text-status-error" onClick={onRemove}>
                <Icon icon={Trash2} size={14} /> {t('actions.remove')}
            </Menu.Item>
        </>
    );
}

interface RemoveRoutineDialogProps {
    endpointId: string;
    entry: RoutineEntry;

    /* The revision of the routine's project the removal is written against. */
    rev: number;

    open: boolean;
    onClose(): void;
    onRemoved?(): void;
}

export function RemoveRoutineDialog({ endpointId, entry, rev, open, onClose, onRemoved }: RemoveRoutineDialogProps) {
    const { t } = useTranslation('routines');

    const remove = async (): Promise<void> => {
        await machineTransport(endpointId).request('routine.remove', { projectId: entry.projectId, routineId: entry.routine.id, baseRev: rev });
        onRemoved?.();
        refreshRoutines(endpointId);
    };

    return (
        <PromptDialog
            open={open}
            title={t('remove.title', { title: entry.routine.title })}
            description={t('remove.description')}
            confirmLabel={t('remove.confirm')}
            confirmIcon={Trash2}
            danger
            fallbackMessage={t('remove.failed')}
            onConfirm={remove}
            onOpenChange={onClose}
        />
    );
}
