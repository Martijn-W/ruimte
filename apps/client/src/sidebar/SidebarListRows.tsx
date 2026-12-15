import { AgentIcon } from '@adecore/agents-react/providers';
import { cameThroughPortal, Tooltip, Icon, Input, Kbd, KEY_SHORTCUTS, ListRow, ContextMenu, Menu, SectionLabel, isApplePlatform } from '@adecore/ui';
import { MAX_TITLE_LENGTH } from '@ruimte/actions';
import type { AgentKind, AgentStatus, CanvasNodeKind } from '@ruimte/contracts';
import clsx from 'clsx';
import { ChevronRight, Globe, PanelTop, Pencil, PictureInPicture2, Plus, SquareArrowOutUpRight, Trash, TriangleAlert, Users } from 'lucide-react';
import { createContext, useContext, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { renameNodeAction, renameViewAction } from '@/action-port/person-actions';
import { BackgroundMark } from '@/attention/BackgroundMark';
import { UnseenMark } from '@/attention/UnseenMark';
import { WaitingCount } from '@/attention/WaitingCount';
import { ChildWaitLabel, WaitLabel } from '@/attention/WaitLabel';
import { WorkingMark } from '@/attention/WorkingMark';
import { useBrowserDisplayTitle } from '@/browser/title';
import { NodeMenuPopup } from '@/canvas/NodeMenu';
import type { ProjectMenuRow } from '@/clients/project/list';
import { nodeInfoOf } from '@/extensions/slots';
import { SlotRow } from '@/extensions/SlotSurfaces';
import { wantsNewTab } from '@/layout/tab-drop';
import { MachineGlyph } from '@/machines/MachineGlyph';
import { renamingView } from '@/project/dialogs';
import { FlagMark } from '@/project/FlagMark';
import { newChatOn } from '@/project/new-chat';
import { ProjectGlyph } from '@/project/ProjectGlyph';
import { openSidebarTarget, showSidebarProject } from '@/project/sidebar-navigation';
import { separatorKey, useSidebarProjects, type SidebarSeparator } from '@/project/sidebar-projects';
import { ViewGlyph } from '@/project/ViewGlyph';
import { askViewSettings, revealNode, showView } from '@/project/views';
import type { AgentWork } from '@/state/agent-work';
import { useCanvas } from '@/state/canvas';
import { useEndpointId } from '@/state/current-endpoint';
import { useProject } from '@/state/project';
import { useServers } from '@/state/server';
import { CellViewContext } from '@/state/workspace-stores';
import { NODE_KIND_ICONS } from '@/surface/canvas/node-icons';
import { Favicon } from '@/surface/Favicon';
import { resetTitle } from '@/surface/nodes/node-host';
import { useUnsavedStoredPath } from '@/surface/panels/use-unsaved';
import { heaviestWork, snoozeTargetOf, viewNameOf, type SidebarGroup, type SidebarNodeRow, type SidebarRow, type SidebarViewRow } from '@/surface/sidebar-rows';
import { SnoozeButton, SnoozedMark, SnoozeMenuItems } from '@/surface/Snooze';
import { StatusDot } from '@/surface/StatusDot';
import { showsTaskMark } from '@/tasks/task-mark';
import { TaskMark } from '@/tasks/TaskMark';
import { ViewMenuItems } from '@/view-menu/ViewMenuItems';
import { canMoveToNewWindow, moveViewToNewWindow } from '@/view-windows/commands';
import { NewViewItems } from '@/views/NewViewMenu';

const ROW = 'w-full gap-2 text-left text-sm';

/* Every row opens with the same 16px square, so a view and a node under it line up one indent apart. */
const ICON_SLOT = 'grid size-4 shrink-0 place-items-center';
const ROW_PLAIN = 'text-text-muted hover:bg-surface-hover hover:text-text';
/* A row with `selected` gets its background from `ListRow`, so only the text is left to set. */
const ROW_IDLE = 'text-text-muted hover:text-text';
const SEPARATOR = 'focus-ring flex w-full cursor-default';
/* A row a selection dragged off a canvas would land on (`surface/node-drag.ts`). */
const NODE_DROP_LOOK = 'data-[node-drop]:bg-accent/10 data-[node-drop]:text-text';

/* Where every project has a heading, its rows sit one step in under it, as a node sits under its view. */
const ProjectRowsInset = createContext(false);
export const InsetProjectRows = ProjectRowsInset.Provider;

function useInset(nested: boolean): string | false {
    const inset = useContext(ProjectRowsInset);
    return nested ? (inset ? 'pl-10' : 'pl-6') : inset && 'pl-6';
}

/* A line takes back the padding of the list around it, and in under a heading starts where the icons do. */
function useLineInset(): string {
    return useContext(ProjectRowsInset) ? 'ml-6' : '-mx-2';
}

interface RowProps {
    /* The one row Tab reaches: the list is a single stop and the arrows move inside it. */
    tabbable: boolean;
}

/*
 * What a row wears at its left edge: a page its own favicon, an agent the mark of its CLI, and
 * anything else the glyph of its kind. The 16px slot is the same either way, so nothing shifts.
 */
function RowIcon({ id, kind, provider, className }: { id: string; kind: CanvasNodeKind; provider: AgentKind | null; className?: string }) {
    if (kind === 'browser') {
        return <Favicon id={id} />;
    }
    if (provider && (kind === 'chat' || kind === 'terminal')) {
        return <AgentIcon kind={provider} size={14} className={className} />;
    }
    return <Icon icon={NODE_KIND_ICONS[kind]} size={14} className={className} />;
}

function MaybeTooltip({ label, children }: { label: string | null | undefined; children: ReactElement<Record<string, unknown>> }) {
    if (!label) {
        return children;
    }
    return (
        <Tooltip label={label} side="right">
            {children}
        </Tooltip>
    );
}

/*
 * Ends on blur, so a menu that opened it must not give the keyboard back as it closes: its row is gone
 * by then, and Base UI hands the focus to whatever had it before some earlier popup (`finalFocus` on
 * each menu with a Rename).
 */
function RenameField({ value, placeholder, onDone }: { value: string; placeholder?: string; onDone(next: string | null): void }) {
    return (
        <Input
            autoFocus
            defaultValue={value}
            placeholder={placeholder}
            maxLength={MAX_TITLE_LENGTH}
            size="sm"
            className="min-w-0 grow text-sm"
            onFocus={(e) => e.currentTarget.select()}
            onBlur={(e) => onDone(e.currentTarget.value.trim() || null)}
            onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter') {
                    e.currentTarget.blur();
                }
                if (e.key === 'Escape') {
                    e.currentTarget.value = value;
                    e.currentTarget.blur();
                }
            }}
        />
    );
}

/* A row at rest carries no dot. A green one on every idle chat read as news that never went away,
   while a turn that ended unseen has its own mark. */
function RowStatus({
    status,
    work,
    chatId,
    endpointId
}: {
    status: AgentStatus | null | undefined;
    work: AgentWork | null | undefined;
    chatId?: string;
    endpointId?: string;
}) {
    // Another project's rows cannot tell a working agent from a shell at its prompt, so they keep the dot.
    if ((status === 'running' || status === 'idle') && work !== undefined) {
        if (work === 'background') {
            return <BackgroundMark chatId={chatId} endpointId={endpointId} />;
        }
        return work === null ? null : <WorkingMark plain delegating={work === 'delegating'} chatId={chatId} endpointId={endpointId} />;
    }
    return status && status !== 'idle' ? <StatusDot status={status} plain /> : null;
}

function ProcessWarningMark() {
    const { t } = useTranslation('shell');
    return (
        <Tooltip label={t('sidebar.processWarning')}>
            <span className="inline-flex shrink-0 text-status-needs-you">
                <Icon icon={TriangleAlert} size={12} />
            </span>
        </Tooltip>
    );
}

/* What a "Needs you" row keeps at its right edge, and gives up to the snooze while the pointer is on it. */
const SNOOZE_MARKS = 'flex shrink-0 items-center gap-2 group-hover/snooze:invisible group-has-[[data-popup-open]]/snooze:invisible';

function SnoozableRow({ endpointId, nodeId, children }: { endpointId: string; nodeId: string; children: ReactNode }) {
    return (
        <div className="group/snooze relative">
            {children}
            <span className="absolute inset-y-0 right-1 flex items-center opacity-0 group-hover/snooze:opacity-100 has-[[data-popup-open]]:opacity-100">
                <SnoozeButton endpointId={endpointId} nodeId={nodeId} tabIndex={-1} />
            </span>
        </div>
    );
}

export function NodeRow({ row, tabbable, snoozable }: RowProps & { row: SidebarNodeRow; snoozable: boolean }) {
    const { t } = useTranslation('shell');
    const { node } = row;
    const currentEndpointId = useEndpointId();
    const endpointId = row.target?.endpointId ?? currentEndpointId;
    const title = useBrowserDisplayTitle(node.id, node.title, node.titleSource);
    const picked = useCanvas((s) => s.selection.includes(node.id));
    // The selection belongs to the canvas store, so the row pairs on the view that store holds, not
    // on the active one, which flips a tick before the canvas follows.
    const onScreen = useCanvas((s) => s.viewId === row.viewId);
    const selected = picked && onScreen;
    const [renaming, setRenaming] = useState(false);
    // The menu's Rename swaps this row for the field, which then has the keyboard.
    const renamedFromMenu = useRef(false);
    const nestedInset = useInset(true);
    const flatInset = useInset(false);
    if (renaming) {
        return (
            <ListRow variant="inset" className={clsx(ROW, nestedInset)}>
                <span className={ICON_SLOT}>
                    <RowIcon id={node.id} kind={node.kind} provider={node.provider} className="text-text-muted" />
                </span>
                <RenameField
                    value={node.title}
                    onDone={(next) => {
                        if (next) {
                            renameNodeAction(row.viewId, node.id, next);
                        } else {
                            resetTitle(node.id, row.viewId);
                        }
                        setRenaming(false);
                    }}
                />
            </ListRow>
        );
    }
    // A parent whose sub-agent waits can be put aside too, which takes it out of "Needs you" and the count.
    const needsYou = node.status === 'needs-you' || node.childWait?.kind === 'needs-you';
    const snooze = needsYou || node.snoozedUntil ? <SnoozeMenuItems endpointId={endpointId} nodeId={snoozeTargetOf(node)} needsYou={needsYou} /> : undefined;
    const menu = (
        <ContextMenu.Root>
            <ContextMenu.Trigger
                render={<ListRow variant="inset" selected={selected} render={<button />} />}
                data-sidebar-row={row.rowId}
                tabIndex={tabbable ? 0 : -1}
                className={clsx(ROW, row.viewName === null ? nestedInset : flatInset, selected ? 'text-text' : ROW_IDLE)}
                onClick={() => (row.target ? void openSidebarTarget(row.target) : revealNode(node.id))}
                onDoubleClick={() => {
                    if (node.chatOf === undefined) {
                        setRenaming(true);
                    }
                }}
                onKeyDown={(e) => {
                    if (e.key === 'F2' && node.chatOf === undefined) {
                        e.preventDefault();
                        setRenaming(true);
                    }
                }}
            >
                <span className={ICON_SLOT}>
                    <RowIcon id={node.id} kind={node.kind} provider={node.provider} />
                </span>
                <span className="min-w-0 truncate">{node.kind === 'browser' ? title : node.title}</span>
                {viewNameOf(row) && <span className="min-w-0 shrink truncate text-xs text-text-faint">{viewNameOf(row)}</span>}
                <span className="grow" />
                <span className={SNOOZE_MARKS}>
                    {node.draft && (
                        <Tooltip label={t('sidebar.unsentDraft')}>
                            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-text-faint" />
                        </Tooltip>
                    )}
                    {node.task && showsTaskMark(node.task, node.work, node.finished === true) && <TaskMark task={node.task} />}
                    {node.finished && <UnseenMark />}
                    {node.alert && <ProcessWarningMark />}
                    <SlotRow place="sidebarRow" context={{ node: nodeInfoOf(node.id) }} />
                    {node.snoozedUntil && <SnoozedMark until={node.snoozedUntil} />}
                    {node.childWait && node.status !== 'needs-you' && <ChildWaitLabel wait={node.childWait} />}
                    {snoozable && node.status === 'needs-you' ? (
                        <WaitLabel detail={node.wait} snoozed={Boolean(node.snoozedUntil)} />
                    ) : (
                        <RowStatus
                            status={node.status}
                            work={node.work}
                            chatId={node.kind === 'chat' || node.kind === 'design' ? node.id : undefined}
                            endpointId={endpointId}
                        />
                    )}
                </span>
            </ContextMenu.Trigger>
            {node.chatOf !== undefined ? (
                snooze && <ContextMenu.Popup>{snooze}</ContextMenu.Popup>
            ) : (
                <CellViewContext.Provider value={row.viewId}>
                    <NodeMenuPopup
                        id={node.id}
                        viewId={row.viewId}
                        onRename={() => {
                            renamedFromMenu.current = true;
                            setRenaming(true);
                        }}
                        finalFocus={() => {
                            const renamed = renamedFromMenu.current;
                            renamedFromMenu.current = false;
                            return !renamed;
                        }}
                        snooze={snooze}
                    />
                </CellViewContext.Provider>
            )}
        </ContextMenu.Root>
    );
    return snoozable ? (
        <SnoozableRow endpointId={endpointId} nodeId={node.id}>
            {menu}
        </SnoozableRow>
    ) : (
        menu
    );
}

interface ViewRowProps extends RowProps {
    row: SidebarViewRow;
    onToggle(): void;
    onDelete(): void;
    onDrag(id: string | null, transfer?: DataTransfer): void;
}

function DeleteRowMenu({ onDelete }: { onDelete(): void }) {
    const { t } = useTranslation('common');
    return (
        <ContextMenu.Popup>
            <ContextMenu.Item className="text-status-error" onClick={onDelete}>
                <Icon icon={Trash} size={14} /> {t('action.delete')}
            </ContextMenu.Item>
        </ContextMenu.Popup>
    );
}

/*
 * A separator is a line, not a place: it never opens, but drags and reorders like any other row. With
 * a heading right under it the line sits at the bottom of a shorter row, so rule and heading read as one.
 */
export function SeparatorRow({ row, tabbable, onDelete, onDrag }: Omit<ViewRowProps, 'onToggle'>) {
    const { t } = useTranslation(['shell', 'common']);
    const { view } = row;
    const lineInset = useLineInset();
    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger
                render={<div />}
                draggable
                role="separator"
                aria-label={t('viewKinds.separator')}
                data-sidebar-row={row.rowId}
                data-view-index={row.index}
                tabIndex={tabbable ? 0 : -1}
                className={clsx(SEPARATOR, row.headingBelow ? 'h-3 items-end' : 'h-4 items-center')}
                onDragStart={(event) => onDrag(view.id, event.dataTransfer)}
                onDragEnd={() => onDrag(null)}
            >
                <span className={clsx(lineInset, 'h-px grow bg-border-soft')} />
            </ContextMenu.Trigger>
            <DeleteRowMenu onDelete={onDelete} />
        </ContextMenu.Root>
    );
}

/*
 * A heading over the rows under it, which never opens. Its text starts where the marks of the view
 * rows start, and it is as tall as a view row, so a drag lands between the same gaps everywhere.
 */
export function SubheaderRow({ row, tabbable, onDelete, onDrag }: Omit<ViewRowProps, 'onToggle'>) {
    const { t } = useTranslation(['shell', 'common']);
    const { view } = row;
    const renaming = renamingView.useViewId() === view.id;
    const rename = (on: boolean): void => renamingView.set(on ? view.id : null);
    const inset = useInset(false);
    if (renaming) {
        return (
            <div className={clsx('flex h-8 w-full items-center px-2', inset)}>
                <RenameField
                    value={view.name}
                    onDone={(next) => {
                        // An empty field is not a heading, so the one it had stands.
                        if (next) {
                            renameViewAction(view.id, next);
                        }
                        rename(false);
                    }}
                />
            </div>
        );
    }
    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger
                render={<SectionLabel render={<div />} />}
                draggable
                role="heading"
                aria-level={3}
                data-sidebar-row={row.rowId}
                data-view-index={row.index}
                tabIndex={tabbable ? 0 : -1}
                className={clsx('focus-ring flex h-8 w-full cursor-default items-center px-2', inset)}
                onDoubleClick={() => rename(true)}
                onDragStart={(event) => onDrag(view.id, event.dataTransfer)}
                onDragEnd={() => onDrag(null)}
                onKeyDown={(e) => {
                    if (e.key === 'F2') {
                        e.preventDefault();
                        rename(true);
                    }
                }}
            >
                <span className="min-w-0 truncate">{view.name}</span>
            </ContextMenu.Trigger>
            <ContextMenu.Popup finalFocus={() => renamingView.get() !== view.id}>
                <ContextMenu.Item onClick={() => rename(true)}>
                    <Icon icon={Pencil} size={14} /> {t('common:action.rename')} <Kbd shortcut={KEY_SHORTCUTS.rename} />
                </ContextMenu.Item>
                <ContextMenu.Separator />
                <ContextMenu.Item className="text-status-error" onClick={onDelete}>
                    <Icon icon={Trash} size={14} /> {t('common:action.delete')}
                </ContextMenu.Item>
            </ContextMenu.Popup>
        </ContextMenu.Root>
    );
}

/*
 * A view a newer Ruimte made. It is listed so nobody wonders where it went and kept in the file as it
 * is, but this version has nothing to draw it with: it neither opens nor drags into a cell, and a
 * person may still delete it.
 */
export function UnknownViewRow({ row, tabbable, onDelete }: Omit<ViewRowProps, 'onToggle' | 'onDrag'>) {
    const { t } = useTranslation(['shell', 'common']);
    const { view } = row;
    const inset = useInset(false);
    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger
                render={<ListRow variant="inset" />}
                aria-disabled="true"
                data-sidebar-row={row.rowId}
                data-view-index={row.index}
                tabIndex={tabbable ? 0 : -1}
                className={clsx(ROW, inset, 'focus-ring cursor-default text-text-faint')}
            >
                <Tooltip label={t('sidebar.needsNewerRuimte')}>
                    <span className="flex min-w-0 grow items-center gap-2">
                        <span className={ICON_SLOT}>
                            <ViewGlyph id={view.id} kind={view.kind} />
                        </span>
                        <span className="min-w-0 truncate">{view.name}</span>
                    </span>
                </Tooltip>
            </ContextMenu.Trigger>
            <DeleteRowMenu onDelete={onDelete} />
        </ContextMenu.Root>
    );
}

export function ViewRow({ row, tabbable, onToggle, onDrag }: ViewRowProps) {
    const { t } = useTranslation(['shell', 'common']);
    const { view } = row;
    const endpointId = useEndpointId();
    const title = useBrowserDisplayTitle(view.id, view.name, view.titleSource);
    const unsaved = useUnsavedStoredPath(view.kind === 'file' ? view.path : null, row.target);
    const ofThisProject = useProject(
        (state) => row.target === undefined || (row.target.endpointId === state.currentEndpointId && row.target.projectId === state.current?.projectId)
    );
    const { active } = row;
    const [renaming, setRenaming] = useState(false);
    // An open canvas lists its nodes under it, each with its own; a folded one speaks for them.
    const childWait = view.self ? view.self.childWait : row.expanded === true ? null : view.nodes.find((node) => node.childWait)?.childWait;
    const inset = useInset(false);

    if (renaming) {
        return (
            <ListRow variant="inset" className={clsx(ROW, inset)}>
                <span className={ICON_SLOT}>
                    <ViewGlyph
                        id={view.id}
                        kind={view.kind}
                        icon={view.icon}
                        image={view.image}
                        projectId={row.target?.projectId}
                        endpointId={row.target?.endpointId}
                        provider={view.provider}
                        path={view.path}
                        className="text-text-muted"
                    />
                </span>
                <RenameField
                    value={view.name}
                    onDone={(next) => {
                        if (next) {
                            renameViewAction(view.id, next);
                        } else {
                            resetTitle(view.id);
                        }
                        setRenaming(false);
                    }}
                />
            </ListRow>
        );
    }
    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger
                render={<ListRow variant="inset" selected={active} render={<button />} />}
                draggable
                data-sidebar-row={row.rowId}
                data-view-index={row.index}
                // Names its view for a selection dragged off a canvas (`surface/node-drag.ts`); a row of another project names none.
                data-view-id={ofThisProject ? view.id : undefined}
                aria-expanded={row.expandable ? row.expanded : undefined}
                tabIndex={tabbable ? 0 : -1}
                // Standing in a cell beside the focused one, the name is at full strength without the background,
                // so it reads as open without claiming to be the row the keyboard is on.
                className={clsx(ROW, inset, 'group', NODE_DROP_LOOK, active && 'font-medium', active || row.beside ? 'text-text' : ROW_IDLE)}
                onClick={(event) => (row.target ? void openSidebarTarget(row.target) : showView(view.id, { newTab: wantsNewTab(event, isApplePlatform()) }))}
                onDoubleClick={() => setRenaming(true)}
                onDragStart={(event) => onDrag(view.id, event.dataTransfer)}
                onDragEnd={() => onDrag(null)}
                onKeyDown={(e) => {
                    if (e.key === 'F2') {
                        // A double click still renames the row in place; the key goes to the dialog,
                        // where the name and the mark sit together.
                        e.preventDefault();
                        askViewSettings(view.id);
                    }
                    if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && row.expandable && row.expanded !== (e.key === 'ArrowRight')) {
                        e.preventDefault();
                        onToggle();
                    }
                }}
            >
                {/* The view's mark, swapped for the chevron under the pointer, so a folded row and an
                    open one read the same at rest. The padding grows the target to 24 pixels and the
                    negative margin gives the space back. */}
                <span
                    role="presentation"
                    className={clsx(ICON_SLOT, row.expandable && '-m-1 box-content rounded-md p-1 hover:bg-surface-hover')}
                    onClick={(e) => {
                        if (row.expandable) {
                            e.stopPropagation();
                            onToggle();
                        }
                    }}
                >
                    <ViewGlyph
                        id={view.id}
                        kind={view.kind}
                        icon={view.icon}
                        image={view.image}
                        projectId={row.target?.projectId}
                        endpointId={row.target?.endpointId}
                        provider={view.provider}
                        path={view.path}
                        className={clsx('col-start-1 row-start-1', row.expandable && 'group-hover:hidden group-focus-visible:hidden')}
                    />
                    {row.expandable && (
                        <Icon
                            icon={ChevronRight}
                            size={14}
                            className={clsx('col-start-1 row-start-1 hidden group-hover:block group-focus-visible:block', row.expanded && 'rotate-90')}
                        />
                    )}
                </span>
                <span className="min-w-0 truncate">{view.kind === 'browser' ? title : view.name}</span>
                {/* Color alone would say nothing to a screen reader, and a view standing in another
                    cell is not the same as one that is closed. */}
                {row.beside && <span className="sr-only">{t('sidebar.openInAnotherCell')}</span>}
                <span className="grow" />
                <FlagMark color={view.flag} />
                {row.draft && (
                    <Tooltip label={t('sidebar.unsentDraft')}>
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-text-faint" />
                    </Tooltip>
                )}
                {unsaved && (
                    <Tooltip label={t('sidebar.unsavedFile')}>
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-text-muted" />
                    </Tooltip>
                )}
                {(view.self ? view.self.alert : view.nodes.some((node) => node.alert)) && <ProcessWarningMark />}
                {view.self?.finished && <UnseenMark />}
                {view.self?.snoozedUntil && <SnoozedMark until={view.self.snoozedUntil} />}
                {childWait && row.status !== 'needs-you' && <ChildWaitLabel wait={childWait} />}
                {view.self?.wait && row.status === 'needs-you' ? (
                    <WaitLabel detail={view.self.wait} snoozed={Boolean(view.self.snoozedUntil)} />
                ) : (
                    <RowStatus
                        status={row.status}
                        work={view.self ? view.self.work : heaviestWork(view.nodes)}
                        chatId={view.self?.kind === 'chat' || view.self?.kind === 'design' ? view.self.id : undefined}
                        endpointId={row.target?.endpointId ?? endpointId}
                    />
                )}
                {/* Last, after the dots that are the news. Only a shared row is marked, since a view is
                    private until someone says otherwise; never in the accent. */}
                {view.shared && (
                    <Tooltip label={t('sidebar.shared')}>
                        <Icon icon={Users} size={12} className="shrink-0 text-text-faint" />
                    </Tooltip>
                )}
            </ContextMenu.Trigger>
            <ContextMenu.Popup>
                {!row.target && (
                    <>
                        <ContextMenu.Item onClick={() => showView(view.id, { newTab: true })}>
                            <Icon icon={PanelTop} size={14} /> {t('viewMenu.openInNewTab')}
                        </ContextMenu.Item>
                        {canMoveToNewWindow(view.id) && (
                            <ContextMenu.Item onClick={() => moveViewToNewWindow(view.id)}>
                                <Icon icon={PictureInPicture2} size={14} /> {t('viewWindows.openInNewWindow')}
                            </ContextMenu.Item>
                        )}
                        <ContextMenu.Separator />
                    </>
                )}
                {view.self && <SnoozeMenuItems endpointId={endpointId} nodeId={snoozeTargetOf(view.self)} needsYou={view.self.status === 'needs-you'} />}
                <ViewMenuItems viewId={view.id} kind={view.kind} onSidebar />
            </ContextMenu.Popup>
        </ContextMenu.Root>
    );
}

export function ProjectHeading({
    group,
    tabbable,
    menu,
    onDrag
}: RowProps & {
    group: SidebarGroup;
    menu(row: ProjectMenuRow): ReactNode;
    onDrag?(transfer: DataTransfer | null): void;
}) {
    const { t } = useTranslation('shell');
    const machineIcon = useServers((state) => state.byEndpoint[group.endpointId]?.icon ?? null);
    const collapse = (value: boolean) => useSidebarProjects.getState().collapse(group.key, value);
    return (
        <ContextMenu.Root>
            <MaybeTooltip label={`${group.summary.name} · ${group.machineLabel}`}>
                <ContextMenu.Trigger
                    render={<ListRow variant="inset" render={<button type="button" />} />}
                    data-sidebar-row={`project:${group.key}`}
                    draggable={onDrag !== undefined}
                    onDragStart={onDrag === undefined ? undefined : (event) => onDrag(event.dataTransfer)}
                    onDragEnd={onDrag === undefined ? undefined : () => onDrag(null)}
                    tabIndex={tabbable ? 0 : -1}
                    aria-expanded={!group.collapsed}
                    aria-label={`${group.summary.name} · ${group.machineLabel}${group.active ? ` · ${t('sidebar.activeProject')}` : ''}`}
                    onClick={() => collapse(!group.collapsed)}
                    onKeyDown={(event) => {
                        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                            event.preventDefault();
                            collapse(event.key === 'ArrowLeft');
                        }
                    }}
                    className={clsx(ROW, 'group font-medium text-text hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-on-surface')}
                >
                    <span className={ICON_SLOT}>
                        <ProjectGlyph
                            projectId={group.summary.projectId}
                            endpointId={group.endpointId}
                            icon={group.summary.icon}
                            size={14}
                            scratch={group.summary.scratch === true}
                            color={group.summary.color}
                            className="col-start-1 row-start-1 group-hover:hidden group-focus-visible:hidden"
                        />
                        <Icon
                            icon={ChevronRight}
                            size={14}
                            className={clsx('col-start-1 row-start-1 hidden group-hover:block group-focus-visible:block', !group.collapsed && 'rotate-90')}
                        />
                    </span>
                    <span className="min-w-0 grow truncate">{group.summary.name}</span>
                    <Tooltip label={group.machineLabel}>
                        <span className="grid h-8 w-6 shrink-0 place-items-center text-text-faint" aria-label={group.machineLabel}>
                            <MachineGlyph icon={machineIcon} size={14} />
                        </span>
                    </Tooltip>
                    {group.state === 'ready' && <WaitingCount count={group.waitingCount} />}
                </ContextMenu.Trigger>
            </MaybeTooltip>
            <ContextMenu.Popup>
                {menu({ endpointId: group.endpointId, machineLabel: group.machineLabel, connected: group.state !== 'offline', summary: group.summary })}
            </ContextMenu.Popup>
        </ContextMenu.Root>
    );
}

/*
 * A line between projects that a person put there, with its label as a heading on the line. A heading
 * folds away the projects under it, and drags and moves the way a project heading does.
 */
export function ProjectSeparatorRow({
    separator,
    tabbable,
    moveItems,
    onDrag
}: RowProps & {
    separator: SidebarSeparator;
    moveItems: ReactNode;
    onDrag(transfer: DataTransfer | null): void;
}) {
    const { t } = useTranslation(['shell', 'common']);
    const renaming = useSidebarProjects((state) => state.renamingSeparatorId === separator.id);
    const rename = (on: boolean): void => useSidebarProjects.getState().setRenamingSeparator(on ? separator.id : null);
    const folds = separator.label !== '';
    const open = !separator.folded;
    const fold = (folded: boolean): void => useSidebarProjects.getState().foldSeparator(separator.id, folded);
    if (renaming) {
        return (
            <div className="mt-3 mb-1 flex h-8 w-full items-center px-2">
                <RenameField
                    value={separator.label}
                    placeholder={t('sidebar.separatorLabel')}
                    onDone={(next) => {
                        useSidebarProjects.getState().renameSeparator(separator.id, next ?? '');
                        rename(false);
                    }}
                />
            </div>
        );
    }
    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger
                render={<div />}
                draggable
                role="separator"
                aria-label={separator.label || t('sidebar.separator')}
                data-sidebar-row={separatorKey(separator.id)}
                tabIndex={tabbable ? 0 : -1}
                aria-expanded={folds ? open : undefined}
                className={clsx('group focus-ring flex w-full cursor-default items-center', separator.label ? 'mt-3 mb-1 h-8 gap-2 px-2' : 'my-1 h-6')}
                // A click on a heading folds, so only a bare line still opens its field on a double click.
                onClick={folds ? () => fold(open) : undefined}
                onDoubleClick={separator.label === '' ? () => rename(true) : undefined}
                onDragStart={(event) => onDrag(event.dataTransfer)}
                onDragEnd={() => onDrag(null)}
                onKeyDown={(e) => {
                    if (e.key === 'F2') {
                        e.preventDefault();
                        rename(true);
                    }
                    if (folds && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        fold(open);
                    }
                    if (folds && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
                        e.preventDefault();
                        fold(e.key === 'ArrowLeft');
                    }
                }}
            >
                {separator.label ? (
                    <>
                        <SectionLabel render={<span />} className="min-w-0 shrink truncate">
                            {separator.label}
                        </SectionLabel>
                        <span className="h-px grow bg-border-soft" />
                        {folds && <Icon icon={ChevronRight} size={14} className={clsx('shrink-0 text-text-faint', open && 'rotate-90')} />}
                    </>
                ) : (
                    <span className="-mx-2 h-px grow bg-border-soft" />
                )}
            </ContextMenu.Trigger>
            <ContextMenu.Popup finalFocus={() => useSidebarProjects.getState().renamingSeparatorId !== separator.id}>
                <ContextMenu.Item onClick={() => rename(true)}>
                    <Icon icon={Pencil} size={14} /> {t('common:action.rename')} <Kbd shortcut={KEY_SHORTCUTS.rename} />
                </ContextMenu.Item>
                {moveItems}
                <ContextMenu.Separator />
                <ContextMenu.Item className="text-status-error" onClick={() => useSidebarProjects.getState().removeSeparator(separator.id)}>
                    <Icon icon={Trash} size={14} /> {t('common:action.delete')}
                </ContextMenu.Item>
            </ContextMenu.Popup>
        </ContextMenu.Root>
    );
}

/*
 * The plus under a project's views, so it is plain which project a new view lands in. Another project
 * is switched to first, and its menu opens once it is on screen, since every row of it acts on the
 * project the window shows. Without a group it is the plus of the one project on screen.
 */
export function NewViewRow({ group, rowId, tabbable }: RowProps & { group: SidebarGroup; rowId: string }) {
    const { t } = useTranslation('shell');
    const asked = useSidebarProjects((state) => state.newViewFor === group.key);
    const [open, setOpen] = useState(false);
    const inset = useInset(false);
    const common = {
        variant: 'inset' as const,
        'data-sidebar-row': rowId,
        tabIndex: tabbable ? 0 : -1,
        className: clsx(ROW, inset, ROW_PLAIN, 'focus-visible:outline-2 focus-visible:outline-accent-on-surface')
    };
    const label = (text: string): ReactNode => (
        <>
            <span className={ICON_SLOT}>
                <Icon icon={Plus} size={14} />
            </span>
            <span className="min-w-0 truncate">{text}</span>
        </>
    );
    // The views of a Chats project are its chats, so its plus makes one; a canvas or a terminal there still comes from the File menu and the palette.
    if (group.summary.scratch === true) {
        return (
            <ListRow {...common} render={<button type="button" />} onClick={() => void newChatOn(group.endpointId)}>
                {label(t('chats.newChat'))}
            </ListRow>
        );
    }
    if (!group.active) {
        return (
            <ListRow
                {...common}
                render={<button type="button" />}
                onClick={async () => {
                    if (await showSidebarProject(group.endpointId, group.summary.projectId)) {
                        useSidebarProjects.getState().askNewView(group.key);
                    }
                }}
            >
                {label(t('sidebar.newView'))}
            </ListRow>
        );
    }
    return (
        <Menu.Root
            open={open || asked}
            onOpenChange={(next) => {
                if (asked) {
                    useSidebarProjects.getState().askNewView(null);
                }
                setOpen(next);
            }}
        >
            <Menu.Trigger render={<ListRow {...common} render={<button type="button" />} />}>{label(t('sidebar.newView'))}</Menu.Trigger>
            <Menu.Popup side="bottom" align="start" className="min-w-52">
                <NewViewItems />
            </Menu.Popup>
        </Menu.Root>
    );
}

export function BackgroundRow({
    row,
    group,
    tabbable,
    snoozable
}: RowProps & {
    row: SidebarRow;
    group: SidebarGroup;
    snoozable: boolean;
}) {
    const { t } = useTranslation('shell');
    const lineInset = useLineInset();
    const nestedInset = useInset(true);
    const flatInset = useInset(false);
    const view = row.type === 'view' ? row.view : null;
    const item = row.type === 'node' ? row.node : null;
    // Rows are derived again on a status event; closures and children depend on their displayed values.
    const rowId = row.rowId;
    const viewId = view?.id;
    const viewKind = view?.kind;
    const icon = view?.icon ?? null;
    const image = view?.image ?? null;
    const provider = view?.provider ?? null;
    const path = view?.path ?? null;
    const itemId = item?.id;
    const itemKind = item?.kind;
    const itemProvider = item?.provider ?? null;
    const groupKey = group.key;
    const endpointId = group.endpointId;
    const ready = group.state === 'ready';
    const shared = view?.shared;
    const expandable = row.type === 'view' && row.expandable;
    const expanded = row.type === 'view' && row.expanded;
    const extraName = row.type === 'node' ? viewNameOf(row) : null;
    const unindented = row.type === 'node' && row.viewName === null;
    const targetEndpoint = row.target?.endpointId;
    const targetProject = row.target?.projectId;
    const targetView = row.target?.viewId;
    const targetNode = row.target?.nodeId;
    if (row.type === 'view' && viewKind === 'separator') {
        // The same line as in the open project, so a project keeps its height when another one opens.
        return (
            <div
                role="separator"
                aria-label={t('viewKinds.separator')}
                data-sidebar-row={rowId}
                tabIndex={tabbable ? 0 : -1}
                className={clsx(SEPARATOR, row.headingBelow ? 'h-3 items-end' : 'h-4 items-center')}
            >
                <span className={clsx(lineInset, 'h-px grow bg-border-soft')} />
            </div>
        );
    }
    const inert = viewKind === 'subheader' || viewKind === 'unknown' || !group.summary.available;
    const toggle = () => {
        if (viewId !== undefined) {
            useSidebarProjects.getState().expandView(groupKey, viewId, !expanded);
        }
    };
    const label = view?.name ?? item?.title ?? '';
    const status = row.type === 'view' ? row.status : row.node.status;

    const open = (): void => {
        if (!inert && targetEndpoint !== undefined && targetProject !== undefined && targetView !== undefined) {
            void openSidebarTarget({
                endpointId: targetEndpoint,
                projectId: targetProject,
                viewId: targetView,
                ...(targetNode === undefined ? {} : { nodeId: targetNode })
            });
        }
    };

    const opens = !inert && row.target !== undefined && row.target !== null;
    // The node a person is asked about: the row's own, or the one a standalone view is.
    const asked = item ?? view?.self ?? null;
    const askedNeedsYou = asked?.status === 'needs-you' || asked?.childWait?.kind === 'needs-you';
    const snoozes = asked !== null && (askedNeedsYou || Boolean(asked.snoozedUntil));
    const button = (
        <MaybeTooltip label={viewId === undefined ? null : label}>
            <ListRow
                variant="inset"
                render={<button type="button" />}
                data-sidebar-row={rowId}
                tabIndex={tabbable ? 0 : -1}
                aria-disabled={inert || undefined}
                aria-expanded={expandable ? expanded : undefined}
                onClick={open}
                onKeyDown={(event) => {
                    if (expandable && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
                        event.preventDefault();
                        if (expanded !== (event.key === 'ArrowRight')) {
                            toggle();
                        }
                    }
                }}
                className={clsx(
                    ROW,
                    'focus-visible:outline-2 focus-visible:outline-accent-on-surface',
                    inert ? 'cursor-default text-text-faint' : ROW_PLAIN,
                    unindented ? nestedInset : flatInset
                )}
            >
                <span
                    className={ICON_SLOT}
                    onClick={(event) => {
                        if (expandable) {
                            event.stopPropagation();
                            toggle();
                        }
                    }}
                >
                    {expandable ? (
                        <Icon icon={ChevronRight} size={14} className={clsx(expanded && 'rotate-90')} />
                    ) : viewId !== undefined && viewKind !== undefined ? (
                        viewKind === 'browser' && !icon && !image ? (
                            <Icon icon={Globe} size={14} />
                        ) : (
                            <ViewGlyph
                                id={viewId}
                                kind={viewKind}
                                icon={icon}
                                image={image}
                                projectId={targetProject}
                                endpointId={targetEndpoint ?? endpointId}
                                provider={provider}
                                path={path}
                            />
                        )
                    ) : itemKind === 'browser' ? (
                        <Icon icon={Globe} size={14} />
                    ) : itemId !== undefined && itemKind !== undefined ? (
                        <RowIcon id={itemId} kind={itemKind} provider={itemProvider} />
                    ) : null}
                </span>
                <span className="min-w-0 truncate">{label || t('sidebar.noViews')}</span>
                {extraName && <span className="min-w-0 shrink truncate text-xs text-text-faint">{extraName}</span>}
                <span className="grow" />
                <span className={SNOOZE_MARKS}>
                    {ready && <RowStatus status={status} work={undefined} />}
                    {shared && <Icon icon={Users} size={12} className="shrink-0 text-text-faint" />}
                </span>
            </ListRow>
        </MaybeTooltip>
    );
    const shown =
        snoozable && itemId !== undefined ? (
            <SnoozableRow endpointId={endpointId} nodeId={itemId}>
                {button}
            </SnoozableRow>
        ) : (
            button
        );

    if (!opens) {
        return shown;
    }

    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger
                render={<div />}
                onContextMenu={(event) => {
                    // The snooze button's menu is a child here as well, and a right-click in it is not one on the row.
                    if (cameThroughPortal(event)) {
                        event.preventBaseUIHandler();
                    }
                }}
            >
                {shown}
            </ContextMenu.Trigger>
            <ContextMenu.Popup>
                {/* Above the rest as on every other row: it ends in a line of its own. */}
                {snoozes && <SnoozeMenuItems endpointId={endpointId} nodeId={snoozeTargetOf(asked)} needsYou={askedNeedsYou} />}
                <ContextMenu.Item onClick={open}>
                    <Icon icon={SquareArrowOutUpRight} size={14} /> {t('common:action.open')}
                </ContextMenu.Item>
            </ContextMenu.Popup>
        </ContextMenu.Root>
    );
}
