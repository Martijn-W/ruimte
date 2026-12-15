import { Button, ButtonGroup, EmptyState, Icon, IconButton, Input, Select, formatShortcut, KEY_SHORTCUTS, isApplePlatform } from '@adecore/ui';
import { normalizeUrl } from '@ruimte/contracts';
import clsx from 'clsx';
import { ArrowLeft, ArrowRight, Code, ExternalLink, Globe, Lock, RotateCw, Unplug, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { BrowserPlate } from '@/browser/BrowserPlate';
import { BrowserSplash } from '@/browser/BrowserSplash';
import { BrowserStream } from '@/browser/BrowserStream';
import { ERROR_ICON } from '@/browser/error-icons';
import { classifyLoadError } from '@/browser/load-error';
import { drivePage, openPage } from '@/browser/open-page';
import { usePageFar } from '@/browser/page-snapshots';
import { prettyUrl } from '@/browser/pretty-url';
import { browserStreamScaleLimit, browserStreamScaleOptions, clampBrowserStreamScale, useBrowserStreamQuality } from '@/browser/stream-quality';
import { isMachinePageUrl } from '@/clients/browser/machine-pages';
import { browserRouteAvailable, machinePageRouteAvailable } from '@/clients/browser/owner-route';
import { browserRegistry, useBrowserRow } from '@/clients/browser/registry';
import { useSwipeOverlay } from '@/clients/browser/swipe-overlay';
import { desktop, isDesktop } from '@/desktop/bridge';
import { nodeInfoOf } from '@/extensions/slots';
import { SlotRow } from '@/extensions/SlotSurfaces';
import { useLocalDaemonId, usePage } from '@/nodes/use-page';
import { useEndpointId } from '@/state/current-endpoint';
import { LOCAL_ENDPOINT_ID, useEndpoints } from '@/state/endpoints';
import { endpointKey } from '@/state/keys';
import { useServers } from '@/state/server';
import { useNodeHost } from '@/surface/nodes/node-host';
import { useMachineAnswers } from '@/transport/features';

export function BrowserToolbar({ id, focused }: { id: string; focused: boolean }) {
    const { t } = useTranslation('canvas');
    const state = useBrowserRow(id, (row) => row);
    const preferredScale = useBrowserStreamQuality((store) => store.scale);
    const setScale = useBrowserStreamQuality((store) => store.setScale);
    const endpointId = useEndpointId();
    const key = endpointKey(endpointId, id);
    const native = isDesktop();
    const command = (action: 'back' | 'forward' | 'reload' | 'stop', ignoreCache?: boolean): void => drivePage(id, action, ignoreCache);
    const [draft, setDraft] = useState<string | null>(null);
    const [editing, setEditing] = useState(false);
    const field = useRef<HTMLInputElement>(null);
    const host = useNodeHost(id);
    const saved = host?.url;
    const localDaemonId = useLocalDaemonId();
    const current = state?.url ?? saved ?? '';
    const url = draft ?? current;
    // A node showing its splash has no page behind the bar, so nothing there is worth pressing.
    const hasPage = current !== '' && browserRouteAvailable(endpointId, current, host?.browserOwner, localDaemonId);
    // A local server of another machine: the address stays localhost, and the bar says whose it is.
    useMachineAnswers(endpointId, 'port.open');
    const onMachine = native && current !== '' && machinePageRouteAvailable(endpointId, current, host?.browserOwner);
    const machine = useEndpoints((store) => store.endpoints.find((endpoint) => endpoint.id === endpointId)?.label ?? '');
    const secure = url.startsWith('https://');
    const scaleLimit = browserStreamScaleLimit();
    const scale = clampBrowserStreamScale(preferredScale, scaleLimit);
    const scaleItems = browserStreamScaleOptions(scaleLimit).map((value) => ({ value: String(value), label: `${value}×` }));

    // The whole address arrives with the render that follows the focus, so it is selected after it.
    useEffect(() => {
        if (editing) {
            field.current?.select();
        }
    }, [editing]);

    return (
        <>
            <ButtonGroup>
                <IconButton icon={ArrowLeft} size="sm" label={t('browser.back')} disabled={!state?.canGoBack} onClick={() => command('back')} />
                <IconButton icon={ArrowRight} size="sm" label={t('browser.forward')} disabled={!state?.canGoForward} onClick={() => command('forward')} />
                {/* While a page is on its way the same square ends it, the way every browser does it. */}
                {state?.loading ? (
                    <IconButton icon={X} size="sm" label={t('browser.stop')} onClick={() => command('stop')} />
                ) : (
                    <IconButton
                        icon={RotateCw}
                        size="sm"
                        label={t('common:action.reload')}
                        kbd={t('browser.reloadHint', { shortcut: formatShortcut(KEY_SHORTCUTS.shift, isApplePlatform()) })}
                        disabled={!hasPage}
                        onClick={(e) => command('reload', e.shiftKey)}
                    />
                )}
            </ButtonGroup>
            <div className="app-no-drag relative mx-[30px] grow overflow-hidden rounded-md">
                {/* Always an icon, so the field keeps one shape and typing `https://` does not remount the input under the caret. */}
                <Input
                    ref={field}
                    size="sm"
                    icon={secure ? Lock : Globe}
                    aria-label={t('browser.address')}
                    placeholder={t('browser.addressPlaceholder')}
                    value={editing ? url : prettyUrl(url)}
                    spellCheck={false}
                    tabIndex={focused ? 0 : -1}
                    onChange={(e) => setDraft(e.target.value)}
                    onFocus={() => setEditing(true)}
                    onBlur={() => {
                        setDraft(null);
                        setEditing(false);
                    }}
                    onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                            return;
                        }
                        e.stopPropagation();
                        if (e.key === 'Enter' && url.trim() !== '') {
                            openPage(id, url);
                            setDraft(null);
                            e.currentTarget.blur();
                        }
                    }}
                />
                {onMachine && !editing && (
                    <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center bg-surface-raised pl-2 text-xs text-text-faint">
                        {t('browser.onMachine', { machine })}
                    </span>
                )}
                {/* A guest reports a start and a stop and nothing in between, so the line sweeps
                    rather than fills: it says the wait is the page's, not how far along it is. */}
                {state?.loading && <div className="progress-line absolute inset-x-0 bottom-0" role="progressbar" aria-label={t('browser.loading')} />}
            </div>
            <ButtonGroup>
                {!native && (
                    <Select
                        value={String(scale)}
                        onValueChange={(value) => setScale(Number(value))}
                        items={scaleItems}
                        label={t('browser.streamDpi')}
                        size="sm"
                        variant="ghost"
                        align="end"
                        truncateValue={false}
                        className="w-[76px] justify-center tabular-nums"
                    />
                )}
                <IconButton
                    icon={ExternalLink}
                    size="sm"
                    label={onMachine ? t('browser.openExternalMachine', { machine }) : t('browser.openExternal')}
                    disabled={!hasPage || onMachine}
                    onClick={() => {
                        const target = state?.url ?? url;
                        // The system browser would open this computer's own localhost.
                        if (
                            !browserRouteAvailable(endpointId, target, host?.browserOwner) ||
                            machinePageRouteAvailable(endpointId, target, host?.browserOwner)
                        ) {
                            return;
                        }
                        if (native) {
                            void desktop()?.openExternal(target);
                        } else {
                            window.open(target, '_blank', 'noopener,noreferrer');
                        }
                    }}
                />
                {native && <IconButton icon={Code} size="sm" label={t('browser.inspect')} disabled={!hasPage} onClick={() => browserRegistry.inspect(key)} />}
            </ButtonGroup>
            <SlotRow place="browserToolbar" context={{ node: nodeInfoOf(id), url: state?.url ?? saved ?? '' }} />
            {/* The bar is the one piece a browser node and a browser view both mount, and the plate
                it draws lands in the parked host either way, never in the bar itself. */}
            <BrowserErrorPlate id={id} />
            <SwipeArrow id={id} />
        </>
    );
}

/*
 * What a page that did not load says, over Chromium's own error page, which has no way back to this
 * app. It goes in the parked host, which the layer puts over a node and a browser view's column alike.
 */
function BrowserErrorPlate({ id }: { id: string }) {
    const { t } = useTranslation('canvas');
    const failure = useBrowserRow(id, (row) => row?.error ?? null);
    const endpointId = useEndpointId();
    const owner = useNodeHost(id)?.browserOwner;
    const key = endpointKey(endpointId, id);
    // The host is the page's parent, adopted by the layer long before any load can fail.
    const host = failure === null ? null : (browserRegistry.get(key)?.parentElement ?? null);
    if (!failure || !host) {
        return null;
    }
    const address = <span className="block break-all text-text-muted">{prettyUrl(failure.url)}</span>;
    const error = failure.ownerRoute ? null : classifyLoadError(failure.code, failure.description);
    return createPortal(
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-bg" role="alert">
            {error === null ? (
                <EmptyState icon={Unplug} title={t('browser.ownerUnavailable')}>
                    {address}
                    <span className="mt-2 block">{t('browser.routeUnavailable')}</span>
                </EmptyState>
            ) : (
                <EmptyState
                    icon={ERROR_ICON[error.kind]}
                    title={error.title}
                    action={
                        <div className="flex items-center gap-2">
                            {error.retryable && (
                                <Button variant="secondary" size="sm" onClick={() => drivePage(id, 'reload', true)}>
                                    {t('common:action.retry')}
                                </Button>
                            )}
                            {!machinePageRouteAvailable(endpointId, failure.url, owner) && (
                                <Button variant="secondary" size="sm" onClick={() => void desktop()?.openExternal(failure.url)}>
                                    {t('browser.error.openExternal')}
                                </Button>
                            )}
                        </div>
                    }
                >
                    {address}
                    {error.hint && <span className="mt-2 block">{error.hint}</span>}
                    {/* Chromium's own name for it: the one part of this that is worth searching for. */}
                    <span className="mt-2 block font-mono text-text-faint">{error.symbol}</span>
                </EmptyState>
            )}
        </div>,
        host
    );
}

/* The shield a swipe slides in from the edge: a circle of this size, at most half of it inside the page. */
const SWIPE_ARROW_PX = 140;

/*
 * The arrow of a swipe, at the edge of the page it goes towards, in the parked host for the same
 * reason the error plate is. It follows the fingers and has no motion of its own until it goes: then
 * it fades, which the reduced motion rule in `styles.css` turns into leaving at once.
 */
function SwipeArrow({ id }: { id: string }) {
    const key = endpointKey(useEndpointId(), id);
    const arrow = useSwipeOverlay((s) => s.byKey[key] ?? null);
    const host = arrow === null ? null : (browserRegistry.get(key)?.parentElement ?? null);
    if (!arrow || !host) {
        return null;
    }
    const back = arrow.side === 'back';
    const reached = arrow.progress >= 1;
    const inset = Math.round((SWIPE_ARROW_PX / 2) * arrow.progress) - SWIPE_ARROW_PX;
    const opacity = !arrow.shown ? 0 : reached ? 0.75 : 0.25 + 0.4 * arrow.progress;
    return createPortal(
        <div
            aria-hidden
            className={clsx(
                'pointer-events-none absolute top-1/2 z-10 flex -translate-y-1/2 items-center rounded-full border border-border bg-surface-raised',
                back ? 'justify-end pr-5' : 'justify-start pl-5',
                reached ? 'text-text' : 'text-text-muted',
                !arrow.shown && 'transition-opacity duration-[400ms]'
            )}
            style={{ width: SWIPE_ARROW_PX, height: SWIPE_ARROW_PX, opacity, ...(back ? { left: inset } : { right: inset }) }}
        >
            <Icon icon={back ? ArrowLeft : ArrowRight} size={24} />
        </div>,
        host
    );
}

/* What a browser draws under its own page: the splash while it has no address, a streamed copy where
   there is no native <webview>, or an empty placeholder where the desktop app's <webview> lands. */
export function BrowserFallback({ id, className }: { id: string; className?: string }) {
    const { t } = useTranslation('canvas');
    const host = useNodeHost(id);
    const saved = host?.url ?? '';
    const routeFailed = useBrowserRow(id, (row) => row?.error?.ownerRoute === true);
    const far = usePageFar(id);
    const endpointId = useEndpointId();
    const localDaemonId = useLocalDaemonId();
    const machine = useEndpoints((store) => store.endpoints.find((endpoint) => endpoint.id === endpointId)?.label ?? '');
    const localServersOff = useServers((store) => store.byEndpoint[endpointId]?.devicesOpenLocalServers === false);
    // The machine said no to every device: that is the person's switch there, not a page that failed.
    if (isDesktop() && localServersOff && endpointId !== LOCAL_ENDPOINT_ID && isMachinePageUrl(normalizeUrl(saved))) {
        return (
            <div className={clsx('flex h-full items-center justify-center bg-surface-sunken', className)}>
                <EmptyState icon={Unplug} title={t('browser.localServersOff.title', { machine })}>
                    {t('browser.localServersOff.hint', { machine })}
                </EmptyState>
            </div>
        );
    }
    if (!browserRouteAvailable(endpointId, saved, host?.browserOwner, localDaemonId) || (routeFailed && !browserRegistry.has(endpointKey(endpointId, id)))) {
        return (
            <div className={clsx('flex h-full items-center justify-center bg-surface-sunken', className)}>
                <EmptyState icon={Unplug} title={t('browser.ownerUnavailable')}>
                    {t('browser.routeUnavailable')}
                </EmptyState>
            </div>
        );
    }
    if (saved === '') {
        return <BrowserSplash id={id} className={className} />;
    }
    if (!isDesktop()) {
        return <BrowserStream id={id} initialUrl={saved} className={className} />;
    }
    // Past the render distance the page is hidden in its layer and still running; its picture stands in.
    if (far) {
        return (
            <div className={clsx('min-h-0', className)}>
                <BrowserPlate id={id} />
            </div>
        );
    }
    return <div className={clsx('h-full bg-surface-sunken', className)} />;
}

/*
 * The body of a browser node: its own bar over the page. The page lives in the parking layer, so
 * this is the frame around a hole; a browser view puts the same bar in the toolbar instead.
 */
export function BrowserBody({ id, focused }: { id: string; focused: boolean }) {
    usePage(id);
    return (
        <div className="flex h-full flex-col bg-surface">
            <div className="flex h-[37px] shrink-0 items-center gap-2 border-b border-border bg-surface-raised px-1">
                <BrowserToolbar id={id} focused={focused} />
            </div>
            <BrowserFallback id={id} className="grow" />
        </div>
    );
}
