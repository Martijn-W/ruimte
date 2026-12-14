import { Button, EmptyState } from '@adecore/ui';
import type { FsReadText } from '@ruimte/contracts';
import { Eye, FileWarning } from 'lucide-react';
import { useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RENDER_DISTANCE_ZOOM } from '@/canvas-model/render-distance';
import { prepareGuestPaint, registerPreviewGuest, revealPage } from '@/clients/browser/preview-guests';
import { isDesktop } from '@/desktop/bridge';
import { CodeFile } from '@/files/CodeFile';
import { useFileActions } from '@/files/file-actions';
import { localFileUrl } from '@/files/file-url';
import { FileToolbar } from '@/files/FileToolbar';
import { htmlPreviewDocument } from '@/files/html-preview';
import { photographPreview } from '@/files/html-snapshots';
import { changeTouchesPage, coalesced, PREVIEW_RELOAD_MS } from '@/files/preview-reload';
import { startCanvasPreview } from '@/files/preview-starts';
import { isPageReady, trackPageReady, usePreviewFind, type FindablePage, type FoundInPage } from '@/files/use-preview-find';
import { useSourceToggle } from '@/files/use-source-toggle';
import { FindBar } from '@/find/FindBar';
import { useFind } from '@/find/use-find';
import { useEndpointId } from '@/state/current-endpoint';
import { useEndpoints } from '@/state/endpoints';
import { endpointKey } from '@/state/keys';
import { useSettings } from '@/state/settings';
import { CellViewContext } from '@/state/workspace-stores';
import { focusCellOfView, watchGuestFocus } from '@/surface/guest-focus';
import { fireAndForget } from '@/transport-api/transport';
import { useTransport } from '@/workspace/context';

const PREVIEW_PARTITION = 'preview';
const ABORTED = -3;
const SCROLL_MESSAGE = 'ruimte:preview-scroll:';
const scrollPositions = new Map<string, { x: number; y: number }>();

function scrollScript(restore: { x: number; y: number } | undefined): string {
    return `(() => {
    ${restore ? `scrollTo(${restore.x}, ${restore.y});` : ''}
    if (window.__ruimteScroll) { return; }
    window.__ruimteScroll = true;
    let timer;
    addEventListener('scroll', () => {
        clearTimeout(timer);
        timer = setTimeout(() => console.debug(${JSON.stringify(SCROLL_MESSAGE)} + Math.round(scrollX) + ',' + Math.round(scrollY)), 50);
    }, { passive: true });
})()`;
}

interface PreviewWebview extends FindablePage {
    reload(): void;
    executeJavaScript(code: string): Promise<unknown>;
}

interface FailedLoad {
    errorCode: number;
    errorDescription: string;
    isMainFrame: boolean;
}

function describeFailure(description: string): string {
    return description.replace(/^ERR_/, '').replaceAll('_', ' ').toLowerCase();
}

/* Scripts cannot satisfy the parent app's CSP in `srcDoc`; the sandbox remains the security boundary if this cleanup misses malformed markup. */
function staticPreviewDocument(html: string): string {
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    parsed.querySelectorAll('script, meta[http-equiv="refresh" i]').forEach((element) => element.remove());
    for (const element of parsed.querySelectorAll('*')) {
        for (const attribute of [...element.attributes]) {
            if (
                /^on/i.test(attribute.name) ||
                (/^(?:href|src|xlink:href|action|formaction)$/i.test(attribute.name) && /^\s*(?:javascript|vbscript):/i.test(attribute.value))
            ) {
                element.removeAttribute(attribute.name);
            }
        }
    }
    return htmlPreviewDocument(`<!doctype html>${parsed.documentElement.outerHTML}`);
}

/* Native clients keep the full file-backed webview; other clients preview the text they already received in an inert iframe. */
export function HtmlFile({ path, name, read }: { path: string; name: string; read: FsReadText }) {
    const { t } = useTranslation('panels');
    const onThisMachine = useEndpoints((state) => state.endpoints.find((endpoint) => endpoint.id === state.activeId)?.reachability === 'loopback');
    const nativePreview = isDesktop() && onThisMachine;
    const { source, toggle } = useSourceToggle(path, Eye, { label: t('file.view.preview'), afterSave: t('file.view.previewAfterSave') });
    const [loading, setLoading] = useState(nativePreview);
    const [error, setError] = useState<string | null>(null);
    const transport = useTransport();
    const host = useRef<HTMLDivElement>(null);
    const page = useRef<PreviewWebview | null>(null);
    const cell = useContext(CellViewContext);
    const url = localFileUrl(path);
    const surface = useRef<HTMLDivElement>(null);
    // The source is the editor's to search.
    const find = useFind(surface, !source);
    const pageFind = usePreviewFind(find, page);
    // Read by the page's own events, so the find's new functions never put a fresh webview in place of the one that is loaded.
    const pageFindRef = useRef(pageFind);
    // The inert iframe is another origin, whose text the client cannot read.
    const findUnavailable = nativePreview ? null : isDesktop() ? t('file.html.findLocalOnly') : t('file.html.findDesktopOnly');
    const onNode = useFileActions()?.on === 'node';
    const distance = useSettings((s) => s.canvasRenderDistance);
    const snapshotKey = endpointKey(useEndpointId(), path);
    // Only a node's plate shows the picture, and under Unlimited no plate is ever in sight.
    const plate = onNode && distance !== 'unlimited' ? { key: snapshotKey, zoom: RENDER_DISTANCE_ZOOM[distance] } : null;
    // Read by the page's own events, like `pageFindRef`, so a change of distance never replaces the webview.
    const plateRef = useRef(plate);

    useEffect(() => {
        pageFindRef.current = pageFind;
        plateRef.current = plate;
    });

    useEffect(() => {
        const parent = host.current;
        if (!nativePreview || !parent) {
            return;
        }
        const element = document.createElement('webview') as PreviewWebview;
        element.setAttribute('partition', PREVIEW_PARTITION);
        element.setAttribute('webpreferences', 'sandbox=yes,contextIsolation=yes');
        element.setAttribute('allowpopups', '');
        element.className = 'file-preview-page';
        const reveal = prepareGuestPaint(element);
        let firstLoad = true;
        element.addEventListener('did-start-loading', () => {
            setLoading(true);
            setError(null);
        });
        element.addEventListener('did-stop-loading', () => {
            reveal();
            const restore = firstLoad ? scrollPositions.get(path) : undefined;
            firstLoad = false;
            setLoading(false);
            void fireAndForget('element.executeJavaScript', element.executeJavaScript(scrollScript(restore)));
            pageFindRef.current.refresh();

            if (plateRef.current !== null) {
                photographPreview(element, plateRef.current.key, plateRef.current.zoom);
            }
        });
        trackPageReady(element);
        element.addEventListener('found-in-page', (event) => pageFindRef.current.found((event as unknown as { result: FoundInPage }).result));
        element.addEventListener('console-message', (event) => {
            const message = (event as unknown as { message: string }).message;
            if (!message.startsWith(SCROLL_MESSAGE)) {
                return;
            }
            const [x, y] = message.slice(SCROLL_MESSAGE.length).split(',').map(Number);
            if (Number.isFinite(x) && Number.isFinite(y)) {
                scrollPositions.set(path, { x, y });
            }
        });
        element.addEventListener('did-fail-load', (event) => {
            const detail = event as unknown as FailedLoad;
            if (detail.errorCode === ABORTED || !detail.isMainFrame) {
                return;
            }
            setLoading(false);
            setError(describeFailure(detail.errorDescription));
        });
        const start = (): void => {
            element.setAttribute('src', url);
            parent.appendChild(element);
            page.current = element;
        };
        const cancel = onNode ? startCanvasPreview(start) : start();
        const offFocus = cell === null ? null : watchGuestFocus(element, () => focusCellOfView(cell));
        const offMenu = registerPreviewGuest(element);
        return () => {
            cancel?.();
            offFocus?.();
            offMenu();
            page.current = null;
            element.remove();
        };
    }, [nativePreview, url, path, cell, onNode]);

    useEffect(() => {
        if (!nativePreview) {
            return;
        }
        const reload = coalesced(() => {
            const element = page.current;

            // A page that is not ready yet is still loading, and so loads the changed file anyway.
            if (element !== null && isPageReady(element)) {
                element.reload();
            }
        }, PREVIEW_RELOAD_MS);

        const off = transport.on('fs.changed', (payload) => {
            if (payload.paths.some((changed) => changeTouchesPage(path, changed))) {
                reload.request();
            }
        });

        return () => {
            off();
            reload.cancel();
        };
    }, [transport, nativePreview, path]);

    const retry = () => {
        setError(null);
        page.current?.reload();
    };

    return (
        <div className="flex min-h-0 min-w-0 grow flex-col">
            {source ? <CodeFile path={path} read={read} toolbarExtra={toggle} /> : <FileToolbar>{toggle}</FileToolbar>}
            <div ref={surface} className={source ? 'hidden' : 'relative flex min-h-0 grow flex-col bg-surface'}>
                {find.open && (
                    <FindBar
                        find={find}
                        total={pageFind.total}
                        current={pageFind.current}
                        onStep={pageFind.step}
                        unsupported={{ wholeWord: t('file.html.findTextOnly'), regex: t('file.html.findTextOnly') }}
                        disabledReason={findUnavailable}
                    />
                )}
                {nativePreview ? (
                    <>
                        {loading && <div className="progress-line absolute inset-x-0 top-0 z-10" role="progressbar" aria-label={t('file.html.loading')} />}
                        {error !== null && (
                            <EmptyState
                                className="absolute inset-0 z-10 bg-surface"
                                icon={FileWarning}
                                action={
                                    <Button variant="secondary" size="sm" onClick={retry}>
                                        {t('common:action.retry')}
                                    </Button>
                                }
                            >
                                {t('file.html.failed', { name, error })}
                            </EmptyState>
                        )}
                        <div ref={host} className="flex min-h-0 grow" />
                    </>
                ) : (
                    <iframe
                        title={t('file.html.previewTitle', { name })}
                        className="file-preview-page min-h-0 grow"
                        style={{ opacity: 0 }}
                        onLoad={(event) => void revealPage(event.currentTarget)}
                        sandbox=""
                        srcDoc={staticPreviewDocument(read.text)}
                        onFocus={() => {
                            if (cell !== null) {
                                focusCellOfView(cell);
                            }
                        }}
                    />
                )}
            </div>
        </div>
    );
}
