import { Icon, Menu } from '@adecore/ui';
import { ArrowLeft, ArrowRight, ArrowRightToLine, Columns3, ListX, PanelRight, Pin, PinOff, SquareX, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { closeTabAction, closeTabsAction } from '@/action-port/person-actions';
import { SlotMenuItems } from '@/extensions/SlotSurfaces';
import { canSplit, cellAt, locateView } from '@/layout/split';
import { useDocument } from '@/state/document';
import { useFiles } from '@/state/files';
import { setTabPinned, tabsToClose } from '@/state/tab-close';
import { useCurrentProjectKey, useViewPins } from '@/state/view-pins';
import { RowKbd } from '@/surface/RowKbd';
import { SplitItems } from '@/view-menu/ViewMenuItems';
import { WindowMoveItems } from '@/view-windows/WindowMoveItems';

function usePinnedOf(): (id: string) => boolean {
    const loose = useFiles((s) => s.tabs);
    const pins = useViewPins((s) => s.pins);
    const key = useCurrentProjectKey();
    return (id) => {
        const tab = loose.find((entry) => entry.key === id);
        return tab === undefined ? key !== null && (pins[key]?.includes(id) ?? false) : tab.pinned;
    };
}

/*
 * What every tab of a host offers above what it holds: its pin, the ways to close tabs, its place in the
 * strip and the cell it stands in. A file and a chat say the same here. Nothing for a view that is no tab of a host.
 */
export function TabMenuItems({ viewId }: { viewId: string }) {
    const { t } = useTranslation(['shell', 'panels']);
    const layout = useDocument((s) => s.layout);
    const pinnedOf = usePinnedOf();
    const at = layout === null ? null : locateView(layout, viewId);
    const tabs = layout === null || at === null ? undefined : cellAt(layout, at)?.tabs;
    if (layout === null || at === null || tabs === undefined) {
        return null;
    }
    const splittable = canSplit(layout, at, 'right', viewId);
    const index = tabs.indexOf(viewId);
    const pinned = pinnedOf(viewId);
    return (
        <>
            <Menu.Item onClick={() => setTabPinned(viewId, !pinned)}>
                <Icon icon={pinned ? PinOff : Pin} size={14} /> {pinned ? t('panels:file.tab.unpin') : t('panels:file.tab.pin')}
            </Menu.Item>
            <Menu.Item onClick={() => closeTabAction(viewId)}>
                <Icon icon={X} size={14} /> {t('panels:file.tab.close')} <RowKbd row="close-cell" />
            </Menu.Item>
            <Menu.Item disabled={tabsToClose(tabs, viewId, 'others', pinnedOf).length === 0} onClick={() => closeTabsAction(viewId, 'others')}>
                <Icon icon={ListX} size={14} /> {t('panels:file.tab.closeOthers')}
            </Menu.Item>
            <Menu.Item disabled={tabsToClose(tabs, viewId, 'right', pinnedOf).length === 0} onClick={() => closeTabsAction(viewId, 'right')}>
                <Icon icon={ArrowRightToLine} size={14} /> {t('panels:file.tab.closeToRight')}
            </Menu.Item>
            <Menu.Item disabled={tabsToClose(tabs, viewId, 'all', pinnedOf).length === 0} onClick={() => closeTabsAction(viewId, 'all')}>
                <Icon icon={SquareX} size={14} /> {t('panels:file.tab.closeAll')}
            </Menu.Item>
            <Menu.Separator />
            <Menu.SubmenuRoot>
                <Menu.SubmenuTrigger>
                    <Icon icon={ArrowRight} size={14} /> {t('viewMenu.moveTab')}
                </Menu.SubmenuTrigger>
                <Menu.Popup>
                    <Menu.Item closeOnClick={false} disabled={index < 1} onClick={() => useDocument.getState().moveTab(viewId, -1)}>
                        <Icon icon={ArrowLeft} size={14} /> {t('viewMenu.moveTabLeft')} <RowKbd row="tab-move-left" />
                    </Menu.Item>
                    <Menu.Item closeOnClick={false} disabled={index === tabs.length - 1} onClick={() => useDocument.getState().moveTab(viewId, 1)}>
                        <Icon icon={ArrowRight} size={14} /> {t('viewMenu.moveTabRight')} <RowKbd row="tab-move-right" />
                    </Menu.Item>
                    <Menu.Item disabled={tabs.length < 2 || !splittable} onClick={() => useDocument.getState().splitTabOff(viewId)}>
                        <Icon icon={PanelRight} size={14} /> {t('viewMenu.moveTabToNewCell')}
                    </Menu.Item>
                    <WindowMoveItems viewId={viewId} />
                </Menu.Popup>
            </Menu.SubmenuRoot>
            <Menu.SubmenuRoot>
                <Menu.SubmenuTrigger>
                    <Icon icon={Columns3} size={14} /> {t('viewMenu.cell')}
                </Menu.SubmenuTrigger>
                <Menu.Popup>
                    <SplitItems at={at} />
                </Menu.Popup>
            </Menu.SubmenuRoot>
            <SlotMenuItems kit={Menu} place="tabMenu" context={{ target: { id: viewId } }} />
        </>
    );
}
