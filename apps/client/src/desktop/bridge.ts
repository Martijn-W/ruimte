import { setApplePlatform, setWindowControlsSource } from '@adecore/ui';
import { type DesktopBridge, type MachineMode, windowControlsOf } from '@ruimte/desktop-bridge';

export type {
    BrowserRouteBinding,
    BackgroundServiceBridge,
    BackgroundServiceState,
    BrowserContextAction,
    BrowserContextParams,
    DaemonCrash,
    DesktopBridge,
    EditMenuAction,
    EditMenuParams,
    KeepAwakeRequest,
    MachineMode,
    MachineStopPreview,
    OpenAiCredentialStatus,
    OpenAiLivePreferences,
    OpenedFile,
    Release,
    ReleaseNotesState,
    SaveFileStreamBridge,
    SystemIdleState,
    UpdateState,
    WindowPoint
} from '@ruimte/desktop-bridge';

declare global {
    interface Window {
        ruimteDesktop?: DesktopBridge;
    }
}

export function desktop(): DesktopBridge | null {
    return typeof window === 'undefined' ? null : (window.ruimteDesktop ?? null);
}

export function isDesktop(): boolean {
    return desktop() !== null;
}

export function openInSystemBrowser(url: string): void {
    const bridge = desktop();

    if (bridge) {
        void bridge.openExternal(url);
    } else {
        window.open(url, '_blank', 'noopener,noreferrer');
    }
}

/* Null outside the desktop app. A shell from before the mode ran a machine, so it reads `local`. */
export function machineMode(): MachineMode | null {
    const bridge = desktop();
    return bridge === null ? null : (bridge.machine?.mode ?? 'local');
}

/* The desktop app on macOS for now; a browser is not offered the setting at all. */
export function canKeepAwake(): boolean {
    const bridge = desktop();
    return bridge?.platform === 'darwin' && (typeof bridge.requestKeepAwake === 'function' || typeof bridge.setKeepAwake === 'function');
}

/* A two-finger swipe goes back and forward in a page; elsewhere a mouse's side buttons do that. */
export function canSwipeBetweenPages(): boolean {
    return desktop()?.platform === 'darwin';
}

/* Whether this window can tell active time from time away, which only the desktop app can. */
export function canTellIdle(): boolean {
    return desktop()?.idleState !== undefined;
}

/* The padding a strip starts with where there are no window controls to clear. */
export const STRIP_PADDING_PX = 12;

/* `useWindowControlsInset` of `@adecore/ui` follows the room the shell keeps for the traffic lights, which fullscreen hides. */
export function connectWindowControls(): (() => void) | undefined {
    const bridge = desktop();
    if (!bridge?.windowControls || !bridge.onWindowControls) {
        return;
    }

    let inset = windowControlsOf(bridge.platform).inset;
    const listeners = new Set<() => void>();
    const take = (state: { inset: number | null }) => {
        inset = state.inset;
        listeners.forEach((listener) => listener());
    };

    const stop = bridge.onWindowControls(take);
    void bridge.windowControls().then(take);
    setWindowControlsSource({
        inset: () => inset,
        subscribe: (listener) => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        }
    });

    return stop;
}

/* `isApplePlatform` of `@adecore/ui` answers the desktop app's platform first and a browser tab's after. Shortcuts differ
   there: Ctrl+B is readline's backward-char and tmux's prefix, while Cmd+B is free. */
export function connectPlatform(): void {
    setApplePlatform(() => {
        const bridge = desktop();

        return bridge === null ? undefined : bridge.platform === 'darwin';
    });
}

/* Windows hides its menu bar, so the logo at the top of the sidebar opens the application menu. */
export function hasLogoMenu(): boolean {
    return desktop()?.platform === 'win32';
}

/* Linux draws the window controls over the top right of the window; Windows has its own title bar. */
export function hasOverlayControls(): boolean {
    const bridge = desktop();
    return bridge !== null && bridge.platform === 'linux';
}
