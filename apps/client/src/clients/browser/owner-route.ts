import { terminalLinkTarget } from '@/clients/terminal/links';
import { desktop, isDesktop } from '@/desktop/bridge';
import { endpointById, LOCAL_ENDPOINT_ID } from '@/state/endpoints';
import { isMachinePageUrl, machineLocalServersOff, machinePages } from './machine-pages';

/* A render passes `localDaemonId` from `useLocalDaemonId`, so its answer follows this machine's daemon id once it is known. */
export function browserRouteAvailable(endpointId: string, url: string, owner?: string, localDaemonId = currentLocalDaemonId()): boolean {
    return !isDesktop() && owner === undefined ? true : localBrowserRouteAvailable(endpointId, url, owner, localDaemonId);
}

export function localBrowserRouteAvailable(endpointId: string, url: string, owner?: string, localDaemonId = currentLocalDaemonId()): boolean {
    if (!isDesktop()) {
        return false;
    }
    if (machinePageRouteAvailable(endpointId, url, owner)) {
        return true;
    }
    const shell = desktop();
    if ((endpointId !== LOCAL_ENDPOINT_ID || owner !== undefined) && (!shell?.bindBrowserRoute || !shell.onBrowserRouteBlocked)) {
        return false;
    }
    if (owner !== undefined) {
        return endpointId === LOCAL_ENDPOINT_ID && localDaemonId === owner;
    }
    // Older saved nodes lack an owner. Their project machine still rules out client localhost.
    return terminalLinkTarget(url, endpointId, true) !== 'remote-loopback';
}

/*
 * A local server of another machine opens in the shell's session of that machine, through the link this window has
 * to it, while the machine lets the person's devices open its sites. A node bound to yet another machine has none.
 */
export function machinePageRouteAvailable(endpointId: string, url: string, owner?: string): boolean {
    if (endpointId === LOCAL_ENDPOINT_ID || !isMachinePageUrl(url)) {
        return false;
    }
    if (owner !== undefined && endpointById(endpointId)?.daemonId !== owner) {
        return false;
    }
    return machinePages.supported(endpointId) && !machineLocalServersOff(endpointId);
}

function currentLocalDaemonId(): string | null | undefined {
    return endpointById(LOCAL_ENDPOINT_ID)?.daemonId;
}
