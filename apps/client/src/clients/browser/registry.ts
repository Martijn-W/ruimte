import { normalizeUrl, PAGE_TEXT_EXPRESSION } from '@ruimte/contracts';
import { create } from 'zustand';
import {
    feedWheel,
    IDLE_SWIPE,
    settleSwipe,
    SWIPE_GESTURE_GAP_MS,
    type SwipeHistory,
    type SwipeOutcome,
    type SwipeState,
    type WheelSample
} from '@/clients/browser/swipe';
import { useSwipeOverlay } from '@/clients/browser/swipe-overlay';
import { canSwipeBetweenPages, desktop, type DesktopBridge } from '@/desktop/bridge';
import { useEndpointId } from '@/state/current-endpoint';
import { endpointById, LOCAL_ENDPOINT_ID, useEndpoints } from '@/state/endpoints';
import { dropEndpoint, endpointKey, isOfEndpoint, splitKey } from '@/state/keys';
import { useSettings } from '@/state/settings';
import { fireAndForget } from '@/transport-api/transport';
import { machinePages, useMachinePartitions } from './machine-pages';
import { localBrowserRouteAvailable, machinePageRouteAvailable } from './owner-route';
import { prepareGuestPaint, webContentsIdOf } from './preview-guests';

/* A main-frame load that did not arrive, in Chromium's own terms. What to say about it is
   `classifyLoadError`; the registry only reports what happened. */
interface LoadFailure {
    url: string;
    code: number;
    description: string;
    ownerRoute?: boolean;
}

export interface BrowserState {
    url: string;
    title: string;
    loading: boolean;
    canGoBack: boolean;
    canGoForward: boolean;
    /* The page's own icon, kept per node and written to this client's project state, so a row shows
       it again before the page is back. Null while the page has none. */
    favicon: string | null;
    /* The load that failed, until the next one starts. */
    error: LoadFailure | null;
    /* A server-rendered page can fail before Chromium has a Chromium error code. */
    streamError: string | null;
    streamId: string | null;
}

interface BrowserStore {
    /* Keyed with `endpointKey`, so two projects on two machines never share a page. */
    byKey: Record<string, BrowserState>;
    patch(key: string, patch: Partial<BrowserState>): void;
    forget(key: string): void;
    /* The favicons this client remembers for the project, put back before any page has loaded. */
    loadFavicons(endpointId: string, favicons: Record<string, string>): void;
    /* A machine that is forgotten takes its pages with it. */
    clear(endpointId: string): void;
}

export const useBrowser = create<BrowserStore>((set) => ({
    byKey: {},
    patch(key, patch) {
        set((s) => ({ byKey: { ...s.byKey, [key]: { ...(s.byKey[key] ?? EMPTY), ...patch } } }));
    },
    forget(key) {
        set((s) => {
            const next = { ...s.byKey };
            delete next[key];
            return { byKey: next };
        });
    },
    loadFavicons(endpointId, favicons) {
        set((s) => {
            const next = { ...s.byKey };
            for (const [nodeId, favicon] of Object.entries(favicons)) {
                const key = endpointKey(endpointId, nodeId);
                next[key] = { ...(next[key] ?? EMPTY), favicon };
            }
            return { byKey: next };
        });
    },
    clear(endpointId) {
        set((s) => ({ byKey: dropEndpoint(s.byKey, endpointId) }));
    }
}));

export function useBrowserRow<T>(nodeId: string, select: (row: BrowserState | undefined) => T): T {
    const endpointId = useEndpointId();
    return useBrowser((s) => select(s.byKey[endpointKey(endpointId, nodeId)]));
}

export function faviconsOfProject(byKey: Record<string, BrowserState>, endpointId: string): Record<string, string> {
    const favicons: Record<string, string> = {};
    for (const [key, state] of Object.entries(byKey)) {
        if (state.favicon && isOfEndpoint(key, endpointId)) {
            favicons[splitKey(key).id] = state.favicon;
        }
    }
    return favicons;
}

const EMPTY: BrowserState = {
    url: '',
    title: '',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    favicon: null,
    error: null,
    streamError: null,
    streamId: null
};

// Electron's <webview> as far as the registry uses it; the tag has no DOM typings of its own.
interface WebviewElement extends HTMLElement {
    partition: string;
    getURL(): string;
    getTitle(): string;
    canGoBack(): boolean;
    canGoForward(): boolean;
    goBack(): void;
    goForward(): void;
    stop(): void;
    reload(): void;
    reloadIgnoringCache(): void;
    loadURL(url: string): Promise<void>;
    getWebContentsId(): number;
    send(channel: string, ...args: unknown[]): void;
    executeJavaScript(code: string): Promise<unknown>;
}

/* What the guest preload sends to its element (`apps/desktop/src/guest.ts`). */
interface GuestMessage {
    channel: string;
    args: unknown[];
}

function isWheelSample(value: unknown): value is WheelSample {
    const sample = value as Partial<WheelSample> | null;
    return (
        typeof sample === 'object' &&
        sample !== null &&
        typeof sample.deltaX === 'number' &&
        typeof sample.deltaY === 'number' &&
        typeof sample.momentum === 'boolean' &&
        typeof sample.handled === 'boolean' &&
        typeof sample.pinch === 'boolean' &&
        typeof sample.pageTakes === 'boolean'
    );
}

/* From the store, which every navigation event keeps current, so a wheel sample asks the guest nothing. */
export function swipeHistoryOf(key: string): SwipeHistory {
    const page = useBrowser.getState().byKey[key];

    return { canGoBack: page?.canGoBack ?? false, canGoForward: page?.canGoForward ?? false };
}

/* Whether pages report their wheel at all, the setting on the one platform the gesture belongs to. */
function swipesOn(): boolean {
    return canSwipeBetweenPages() && useSettings.getState().browserSwipe;
}

/* The site a page belongs to, or the address itself when it has no host to compare. */
function originOf(url: string): string {
    try {
        return new URL(url).origin;
    } catch {
        return url;
    }
}

/* The session every browser page shares unless it shows another machine's local server (`apps/desktop/src/web-guards.ts`). */
const BROWSER_PARTITION = 'persist:ruimte';

// A load the page itself cancelled (a redirect, a new navigation) is not an error worth a banner.
const ABORTED = -3;

/* Longer than any picture of a drawn page takes, which is tens of milliseconds. */
const CAPTURE_TIMEOUT_MS = 3_000;

/* A png of a guest, taken by the shell: a page cannot photograph itself, and the element has no camera. */
export async function captureGuest(element: HTMLElement): Promise<Uint8Array | null> {
    const shell = desktop();
    const webContentsId = webContentsIdOf(element);

    // Without an id the guest is not attached yet, so there is nothing to photograph.
    if (!shell?.capturePage || webContentsId === null) {
        return null;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
        // Chromium never answers for a guest that is not drawn (a folded node), so the wait has an end.
        const late = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), CAPTURE_TIMEOUT_MS);
        });

        return await Promise.race([shell.capturePage(webContentsId), late]);
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

export function initialStreamUrl(savedUrl: string, observedUrl?: string): string {
    return observedUrl && observedUrl !== 'about:blank' ? observedUrl : savedUrl;
}

/* A webview is a custom element. Before it is connected, assigning its `src` property can shadow
   Electron's property setter; an attribute survives the upgrade and starts the first navigation. */
export function setInitialWebviewUrl(element: Pick<HTMLElement, 'setAttribute'>, initialUrl: string): string {
    const url = normalizeUrl(initialUrl);
    element.setAttribute('src', url);
    return url;
}

/*
 * The webview elements, one per browser node, created once and never re-parented, since Chromium
 * throws the page away when a <webview> leaves the DOM. `WebviewParking` holds and places the
 * hosts they sit in; this registry owns the elements.
 */
class BrowserRegistry {
    /* Keyed with `endpointKey`, the way the store above is, since a page belongs to a node of one machine. */
    private readonly elements = new Map<string, WebviewElement>();
    private readonly owners = new Map<string, string>();
    /* The session each page was made in: the shared one, or that of another machine's local servers. */
    private readonly partitions = new Map<string, string>();
    /* Where a page goes once its new session is ready, after its address moved between the two kinds of session. */
    private readonly wanted = new Map<string, string>();
    private readonly swipes = new Map<string, SwipeState>();
    private readonly settleTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private watchingChanges = false;
    private readonly pendingRoutes = new Map<string, { url: string; started: boolean; cancel: () => void }>();
    private watchingRouteBlocks = false;

    has(key: string): boolean {
        return this.elements.has(key);
    }

    ownerOf(key: string): string | undefined {
        return this.owners.get(key);
    }

    ensure(key: string, initialUrl: string, owner?: string): WebviewElement | null {
        const boundOwner = owner ?? this.owners.get(key);
        if (this.owners.has(key) && boundOwner !== this.owners.get(key)) {
            this.suspend(key);
            return null;
        }
        if (boundOwner !== undefined) {
            this.owners.set(key, boundOwner);
        }
        const endpointId = splitKey(key).endpointId;
        const url = this.wanted.get(key) ?? normalizeUrl(initialUrl);
        if (!localBrowserRouteAvailable(endpointId, url, boundOwner)) {
            this.suspend(key);
            return null;
        }
        const existing = this.elements.get(key);
        if (existing) {
            return existing;
        }
        if (!desktop()) {
            return null;
        }
        // A local server of another machine opens in that machine's session, once the shell made it.
        let partition = BROWSER_PARTITION;
        if (machinePageRouteAvailable(endpointId, url, boundOwner)) {
            const route = machinePages.routeFor(endpointId);
            if (route.kind === 'pending') {
                return null;
            }
            partition = route.partition;
        }
        this.wanted.delete(key);
        const element = document.createElement('webview') as WebviewElement;
        // Only sets attributes that turn something on. An Electron webview attribute counts as set the
        // moment it is there, so `allowpopups="false"` would turn popups on. A page here opens nothing.
        element.setAttribute('partition', partition);
        element.style.width = '100%';
        element.style.height = '100%';
        // What shows until the page paints. A page with a background of its own covers it at once.
        element.style.backgroundColor = 'var(--bg)';
        const shell = desktop()!;
        // A machine's session holds its pages to that machine's loopback from the start, so it has no route to bind.
        const guarded = partition === BROWSER_PARTITION && !!shell.bindBrowserRoute && !!shell.onBrowserRouteBlocked;
        setInitialWebviewUrl(element, guarded ? 'about:blank' : url);
        if (guarded) {
            this.bindRouteOnReady(key, element, url, boundOwner, shell);
        }
        this.watchRouteBlocks();
        this.watchChanges();
        this.listen(key, element);
        this.elements.set(key, element);
        this.partitions.set(key, partition);
        useBrowser.getState().patch(key, { url, loading: true });
        return element;
    }

    /* Holds the page on `about:blank` until the shell bound its route to the project's machine, then loads `url`. */
    private bindRouteOnReady(key: string, element: WebviewElement, url: string, owner: string | undefined, shell: DesktopBridge): void {
        const endpointId = splitKey(key).endpointId;
        const localMachineId = endpointById(LOCAL_ENDPOINT_ID)?.daemonId ?? undefined;
        const pending = { url, started: false, cancel: () => {} };
        this.pendingRoutes.set(key, pending);
        element.addEventListener('dom-ready', () => {
            if (pending.started || this.pendingRoutes.get(key) !== pending || this.elements.get(key) !== element) {
                return;
            }
            pending.started = true;
            const failed = (): void => {
                if (this.pendingRoutes.get(key) === pending) {
                    this.suspend(key);
                    useBrowser.getState().patch(key, { url: pending.url, loading: false, error: routeFailure(pending.url) });
                }
            };
            const deadline = setTimeout(failed, 5_000);
            pending.cancel = () => clearTimeout(deadline);
            void shell.bindBrowserRoute!({ webContentsId: element.getWebContentsId(), endpointId, owner, localMachineId })
                .then((accepted) => {
                    pending.cancel();
                    if (this.pendingRoutes.get(key) !== pending || this.elements.get(key) !== element) {
                        return;
                    }
                    if (!accepted) {
                        failed();
                        return;
                    }
                    this.pendingRoutes.delete(key);
                    if (pending.url === 'about:blank') {
                        element.style.opacity = '';
                        useBrowser.getState().patch(key, { loading: false });
                    } else {
                        this.navigate(key, pending.url);
                    }
                })
                .catch(failed);
        });
    }

    get(key: string): WebviewElement | undefined {
        return this.elements.get(key);
    }

    /* Which node a guest page belongs to, as a key. The shell knows its pages by web contents id only. */
    keyOfContents(webContentsId: number): string | null {
        for (const [key, element] of this.elements) {
            if (webContentsIdOf(element) === webContentsId) {
                return key;
            }
        }
        return null;
    }

    navigate(key: string, input: string): void {
        if (!this.permits(key, input)) {
            return;
        }
        const element = this.elements.get(key);
        if (!element) {
            return;
        }
        const url = normalizeUrl(input);
        if (this.otherSession(key, url)) {
            this.moveSession(key, url);
            return;
        }
        useBrowser.getState().patch(key, { url, error: null });
        const pending = this.pendingRoutes.get(key);
        if (pending) {
            pending.url = url;
            return;
        }
        void fireAndForget('element.loadURL', element.loadURL(url));
    }

    /* Whether `url` belongs in the other kind of session than the page is in now: the shared one or its machine's. */
    private otherSession(key: string, url: string): boolean {
        const partition = this.partitions.get(key);
        if (partition === undefined) {
            return false;
        }
        const machine = machinePageRouteAvailable(splitKey(key).endpointId, url, this.owners.get(key));
        return machine !== (partition !== BROWSER_PARTITION);
    }

    /* A session is fixed when a guest attaches, so the page starts over in the other one, without its history. */
    private moveSession(key: string, url: string): void {
        const owner = this.owners.get(key);
        this.suspend(key);
        this.wanted.set(key, url);
        if (this.ensure(key, url, owner) === null && this.wanted.has(key)) {
            useBrowser.getState().patch(key, { url, loading: true, error: null });
        }
    }

    /* Whether the page has a guest to drive. Electron throws on history, stop and reload before the
       element is in the DOM and its first `dom-ready` came, which an agent's ask can arrive ahead of. */
    attached(key: string): boolean {
        const element = this.elements.get(key);

        return element !== undefined && webContentsIdOf(element) !== null;
    }

    back(key: string): void {
        if (this.pendingRoutes.has(key) || !this.permits(key) || !this.attached(key)) {
            return;
        }
        this.elements.get(key)?.goBack();
    }

    forward(key: string): void {
        if (this.pendingRoutes.has(key) || !this.permits(key) || !this.attached(key)) {
            return;
        }
        this.elements.get(key)?.goForward();
    }

    /* Ends a navigation that is still running. The guest answers with `did-stop-loading`, so the
       bar and the button come back on their own. */
    stop(key: string): void {
        if (!this.attached(key)) {
            return;
        }
        this.elements.get(key)?.stop();
    }

    reload(key: string, ignoreCache: boolean): void {
        if (this.pendingRoutes.has(key) || !this.permits(key) || !this.attached(key)) {
            return;
        }
        const element = this.elements.get(key);
        if (!element) {
            return;
        }
        useBrowser.getState().patch(key, { error: null });
        if (ignoreCache) {
            element.reloadIgnoringCache();
        } else {
            element.reload();
        }
    }

    capture(key: string): Promise<Uint8Array | null> {
        const element = this.elements.get(key);
        return element === undefined ? Promise.resolve(null) : captureGuest(element);
    }

    /* What the page says as a reader sees it, cut where the daemon cuts a page it runs itself; null when the guest cannot answer. */
    async text(key: string): Promise<string | null> {
        const element = this.elements.get(key);
        if (!element) {
            return null;
        }
        try {
            const value = await element.executeJavaScript(PAGE_TEXT_EXPRESSION);
            return typeof value === 'string' ? value.trim() : null;
        } catch {
            // The guest is not attached yet, or the page went away while it was asked.
            return null;
        }
    }

    inspect(key: string): void {
        const element = this.elements.get(key);
        const id = element === undefined ? null : webContentsIdOf(element);
        if (id !== null) {
            desktop()?.openGuestDevTools(id);
        }
    }

    /* Ends the page for good; used when the node is deleted, never when a project switches. */
    destroy(key: string): void {
        this.owners.delete(key);
        this.wanted.delete(key);
        this.suspend(key);
    }

    // An unavailable route closes the guest but cannot erase its machine binding.
    suspend(key: string): void {
        const element = this.elements.get(key);
        if (!element) {
            return;
        }
        this.pendingRoutes.get(key)?.cancel();
        this.pendingRoutes.delete(key);
        this.elements.delete(key);
        element.remove();
        useBrowser.getState().forget(key);
        this.endSwipe(key);
        useSwipeOverlay.getState().forget(key);
        const partition = this.partitions.get(key);
        this.partitions.delete(key);
        // The session of a machine goes with its last page, and with it the proxy and the streams it held.
        if (partition !== undefined && partition !== BROWSER_PARTITION && ![...this.partitions.values()].includes(partition)) {
            machinePages.release(splitKey(key).endpointId);
        }
    }

    private watchRouteBlocks(): void {
        if (this.watchingRouteBlocks) {
            return;
        }
        const subscribe = desktop()?.onBrowserRouteBlocked;
        if (!subscribe) {
            return;
        }
        this.watchingRouteBlocks = true;
        subscribe(({ webContentsId, url }) => {
            const key = this.keyOfContents(webContentsId);
            if (!key) {
                return;
            }
            // A page that left for the other kind of address, a site or the machine's local server, goes on in the session for it.
            if (this.otherSession(key, url) && localBrowserRouteAvailable(splitKey(key).endpointId, url, this.owners.get(key))) {
                this.moveSession(key, url);
                return;
            }
            useBrowser.getState().patch(key, { loading: false, error: routeFailure(url) });
        });
    }

    private listen(key: string, element: WebviewElement): void {
        const reveal = prepareGuestPaint(element);
        let bindingPage = this.pendingRoutes.has(key);
        const patch = (value: Partial<BrowserState>): void => {
            if (this.elements.get(key) === element) {
                useBrowser.getState().patch(key, value);
            }
        };
        const sync = (event: Event): void => {
            if (this.pendingRoutes.has(key) || this.elements.get(key) !== element) {
                return;
            }
            const url = element.getURL();
            const previous = useBrowser.getState().byKey[key]?.url ?? '';
            // The route can be bound before the blank page sends its final load event.
            if (bindingPage && url === 'about:blank' && previous !== url) {
                return;
            }
            bindingPage = false;
            const loaded = event.type === 'did-stop-loading';
            if (loaded) {
                // Empty documents and older shells may never report a paint.
                reveal();
            }
            patch({
                url,
                ...(loaded ? { loading: false } : {}),
                title: element.getTitle(),
                canGoBack: element.canGoBack(),
                canGoForward: element.canGoForward(),
                // Another site is another icon; a site that declares none would keep the last one.
                ...(originOf(url) === originOf(previous) ? {} : { favicon: null })
            });
        };
        // Clear the error at load start; `did-navigate` also fires for Chromium's failure page.
        element.addEventListener('did-start-loading', () => patch({ loading: true, error: null }));
        element.addEventListener('did-stop-loading', sync);
        element.addEventListener('did-navigate', sync);
        element.addEventListener('did-navigate-in-page', sync);
        element.addEventListener('page-title-updated', sync);
        element.addEventListener('page-favicon-updated', (event) => {
            // Chromium lists them smallest first; the last one is the one worth drawing at 16px.
            const detail = event as unknown as { favicons?: string[] };
            const favicon = detail.favicons?.at(-1);
            if (favicon) {
                patch({ favicon });
            }
        });
        element.addEventListener('did-fail-load', (event) => {
            const detail = event as unknown as { errorCode: number; errorDescription: string; validatedURL: string; isMainFrame: boolean };
            if (detail.errorCode === ABORTED || !detail.isMainFrame) {
                return;
            }
            const previous = useBrowser.getState().byKey[key]?.error;
            if (previous?.ownerRoute && previous.url === detail.validatedURL) {
                patch({ loading: false });
                return;
            }
            patch({ loading: false, error: { url: detail.validatedURL, code: detail.errorCode, description: detail.errorDescription } });
        });
        // Every new document runs the preload again, and it starts out not listening to the wheel.
        element.addEventListener('dom-ready', () => this.tellGuest(element));
        element.addEventListener('ipc-message', (event) => {
            const message = event as unknown as GuestMessage;
            const [payload] = message.args;
            if (message.channel === 'ruimte:navigate') {
                if (payload === 'back') {
                    this.back(key);
                } else if (payload === 'forward') {
                    this.forward(key);
                }
            } else if (message.channel === 'ruimte:wheel' && isWheelSample(payload)) {
                this.feedSwipe(key, payload);
            } else if (message.channel === 'ruimte:paint' && !this.pendingRoutes.has(key)) {
                reveal();
            } else if (message.channel === 'ruimte:ground' && typeof payload === 'string') {
                // A page is transparent where it paints nothing, so its own ground goes behind it.
                element.style.backgroundColor = payload;
            }
        });
    }

    /* Tells a page whether to report its wheel. A guest that is not attached yet hears it on `dom-ready`. */
    private tellGuest(element: WebviewElement): void {
        try {
            element.send('ruimte:swipe', swipesOn());
        } catch {
            // Not attached yet; `dom-ready` asks again.
        }
    }

    /*
     * A change to the machines checks every page's route again. The swipe setting reaches every page
     * the moment it changes, so off stops the samples at the source.
     */
    private watchChanges(): void {
        if (this.watchingChanges) {
            return;
        }
        this.watchingChanges = true;
        useEndpoints.subscribe(() => {
            for (const key of this.elements.keys()) {
                this.permits(key);
            }
        });
        // A machine's session that closed with its link takes its pages along; each comes back where it was with the next session.
        useMachinePartitions.subscribe((state) => {
            const open = new Set(Object.values(state.byEndpoint));
            for (const [key, partition] of [...this.partitions]) {
                if (partition !== BROWSER_PARTITION && !open.has(partition)) {
                    const url = useBrowser.getState().byKey[key]?.url;
                    this.suspend(key);
                    if (url) {
                        this.wanted.set(key, url);
                    }
                }
            }
        });
        useSettings.subscribe((state, before) => {
            if (state.browserSwipe === before.browserSwipe) {
                return;
            }
            for (const [key, element] of this.elements) {
                this.tellGuest(element);
                this.endSwipe(key);
                useSwipeOverlay.getState().hide(key);
            }
        });
    }

    private feedSwipe(key: string, sample: WheelSample): void {
        // A sample that was already on its way when the setting went off.
        if (!swipesOn()) {
            return;
        }
        const result = feedWheel(this.swipes.get(key) ?? IDLE_SWIPE, sample, swipeHistoryOf(key), performance.now());
        this.applySwipe(key, result.state, result.outcome);
        clearTimeout(this.settleTimers.get(key));
        this.settleTimers.delete(key);
        if (result.state.phase === 'idle') {
            return;
        }
        // Fingers that stop before they lift send no momentum, so silence is what ends the gesture.
        this.settleTimers.set(
            key,
            setTimeout(() => {
                this.settleTimers.delete(key);
                const settled = settleSwipe(this.swipes.get(key) ?? IDLE_SWIPE, swipeHistoryOf(key), performance.now());
                this.applySwipe(key, settled.state, settled.outcome);
            }, SWIPE_GESTURE_GAP_MS)
        );
    }

    private applySwipe(key: string, state: SwipeState, outcome: SwipeOutcome): void {
        this.swipes.set(key, state);
        const overlay = useSwipeOverlay.getState();
        if (outcome.kind === 'progress') {
            overlay.show(key, outcome.side, outcome.progress);
            return;
        }
        if (outcome.kind === 'navigate') {
            // Fades out from full, so the arrow says it went through.
            overlay.show(key, outcome.side, 1);
            overlay.hide(key);
            if (outcome.side === 'back') {
                this.back(key);
            } else {
                this.forward(key);
            }
            return;
        }
        overlay.hide(key);
    }

    private endSwipe(key: string): void {
        clearTimeout(this.settleTimers.get(key));
        this.settleTimers.delete(key);
        this.swipes.delete(key);
    }

    private permits(key: string, input = 'about:blank'): boolean {
        if (localBrowserRouteAvailable(splitKey(key).endpointId, normalizeUrl(input), this.owners.get(key))) {
            return true;
        }
        this.suspend(key);
        return false;
    }
}

function routeFailure(url: string): LoadFailure {
    return { url, code: -20, description: 'Browser destination has no route to its project machine', ownerRoute: true };
}

export const browserRegistry = new BrowserRegistry();
