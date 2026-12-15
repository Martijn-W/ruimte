import type { BrowserRouteBlocked } from '@ruimte/desktop-bridge';
import { machinePageAllowedFor } from './policy';

/* As much of a guest's web contents as the guards of a machine's page use, so a test hands in a plainer one. */
export interface MachineGuestContents {
    readonly id: number;
    on(event: 'will-frame-navigate' | 'will-redirect', listener: (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => void): unknown;
    setWindowOpenHandler(handler: () => { action: 'deny' }): void;
    setWebRTCIPHandlingPolicy(policy: 'disable_non_proxied_udp'): void;
}

interface MachineGuestOptions {
    /* Whether the guest sits in the window that made the session. */
    owned(): boolean;
    blocked(message: BrowserRouteBlocked): void;
}

/*
 * What a page of another machine's local servers may do before its first load: go only to those servers, open no
 * window, and use no network of its own. WebRTC would otherwise reach STUN, TURN and UDP peers on this computer's
 * network, around the proxy. A main-frame load elsewhere goes back to the window, which opens it in the session
 * every other page uses.
 */
export function guardMachineGuest(guest: MachineGuestContents, options: MachineGuestOptions): void {
    const guard = (event: { url: string; isMainFrame: boolean; preventDefault(): void }): void => {
        if (!machinePageAllowedFor(options.owned(), event.url)) {
            event.preventDefault();

            if (event.isMainFrame) {
                options.blocked({ webContentsId: guest.id, url: event.url });
            }
        }
    };

    guest.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    guest.on('will-frame-navigate', guard);
    guest.on('will-redirect', guard);
    guest.setWindowOpenHandler(() => ({ action: 'deny' }));
}
