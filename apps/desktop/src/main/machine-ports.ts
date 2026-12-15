import { randomBytes, randomUUID } from 'node:crypto';
import type { BrowserRouteBlocked, MachinePortsOpened } from '@ruimte/desktop-bridge';
import { electron } from '../electron';
import { guardMachineGuest } from '../machine-ports/guest';
import { IpcRelay } from '../machine-ports/ipc-relay';
import { parseMachinePortsRequest, parseToShell } from '../machine-ports/messages';
import { machinePageAllowedFor } from '../machine-ports/policy';
import { PROXY_REALM, PROXY_USER } from '../machine-ports/proxy-connection';
import { startProxyListener, type ProxyListener } from '../machine-ports/proxy-listener';
import { markMachineSession } from '../machine-ports/sessions';
import { allowGuestPermission, MACHINE_PARTITION_PREFIX } from '../web-guards';
import type { DesktopIpc } from './ipc';

const { app, session } = electron;

/* A window with pages of this many machines open is not a person at work. */
const MAX_MACHINES_PER_WINDOW = 8;

interface MachineSession {
    readonly id: string;
    readonly endpointId: string;
    readonly partition: string;
    readonly host: Electron.WebContents;
    readonly session: Electron.Session;
    readonly relay: IpcRelay;
    readonly listener: ProxyListener;
}

export interface MachinePorts {
    /* Whether the window made this partition itself, which is all that lets one of its `<webview>` elements name it. */
    owns(host: Electron.WebContents, partition: string): boolean;
}

/*
 * The pages of other machines' local servers. Per machine and window there is a session that exists only in
 * memory, a proxy on loopback that only this session logs in to, and the messages of `IpcRelay` to the window that
 * made it, whose page carries them over its connection to the machine. Every guard of the session is in place before
 * the partition is told to the page, so the first load of a guest is already held to the machine's loopback.
 */
export function installMachinePorts(ipc: DesktopIpc, guestPreload: string): MachinePorts {
    const sessions = new Map<string, MachineSession>();
    const bySession = new Map<Electron.Session, MachineSession>();

    const close = (machine: MachineSession, reason: string): void => {
        if (!sessions.delete(machine.id)) {
            return;
        }

        bySession.delete(machine.session);
        machine.relay.closeAll(reason);
        machine.listener.stop();
        void machine.session.closeAllConnections().catch(() => undefined);
        void machine.session.clearStorageData().catch(() => undefined);
        void machine.session.clearCache().catch(() => undefined);
    };

    const blocked = (host: Electron.WebContents, message: BrowserRouteBlocked): void => {
        if (!host.isDestroyed()) {
            host.send('browser:route-blocked', message);
        }
    };

    // The proxy asks for a login once per realm; only a guest of the session this proxy belongs to is answered, and a site's own 401 never is.
    app.on('login', (event, contents, _request, authInfo, callback) => {
        const machine = contents === null ? undefined : bySession.get(contents.session);

        if (
            machine === undefined ||
            !authInfo.isProxy ||
            authInfo.host !== '127.0.0.1' ||
            authInfo.port !== machine.listener.port ||
            authInfo.realm !== PROXY_REALM
        ) {
            return;
        }

        event.preventDefault();
        callback(PROXY_USER, machine.listener.secret);
    });

    app.on('web-contents-created', (_event, guest) => {
        const machine = bySession.get(guest.session);

        if (machine === undefined || guest.getType() !== 'webview') {
            return;
        }

        guardMachineGuest(guest, {
            owned: () => guest.hostWebContents === machine.host,
            blocked: (message) => blocked(machine.host, message)
        });
    });

    const open = async (host: Electron.WebContents, endpointId: string): Promise<MachinePortsOpened | null> => {
        const mine = [...sessions.values()].filter((machine) => machine.host === host);
        const existing = mine.find((machine) => machine.endpointId === endpointId);

        if (existing !== undefined) {
            return { id: existing.id, partition: existing.partition };
        }

        if (mine.length >= MAX_MACHINES_PER_WINDOW) {
            return null;
        }

        const id = randomUUID();
        const partition = `${MACHINE_PARTITION_PREFIX}${randomBytes(16).toString('hex')}`;
        const relay = new IpcRelay(id, (message) => {
            if (!host.isDestroyed()) {
                host.send('machine-ports:message', message);
            }
        });
        const listener = await startProxyListener(relay);
        const ses = session.fromPartition(partition);
        const machine: MachineSession = { id, endpointId, partition, host, session: ses, relay, listener };

        markMachineSession(ses);
        bySession.set(ses, machine);
        sessions.set(id, machine);

        ses.registerPreloadScript({ type: 'frame', id: 'ruimte-guest', filePath: guestPreload });
        ses.setPermissionRequestHandler((_contents, permission, callback) => callback(allowGuestPermission(permission)));
        ses.setPermissionCheckHandler((_contents, permission) => allowGuestPermission(permission));
        ses.setDevicePermissionHandler(() => false);

        // Covers loadURL, history, cached answers and subresources, which the navigation events alone miss.
        ses.webRequest.onBeforeRequest((details, callback) => {
            const guest = details.webContents;
            const allowed = machinePageAllowedFor(guest !== undefined && guest.hostWebContents === host, details.url);

            if (!allowed && guest !== undefined && details.resourceType === 'mainFrame') {
                blocked(host, { webContentsId: guest.id, url: details.url });
            }

            callback({ cancel: !allowed });
        });

        try {
            // Chromium leaves loopback out of a proxy unless told otherwise, and the page must not reach this computer's own.
            await ses.setProxy({ mode: 'fixed_servers', proxyRules: `http://127.0.0.1:${listener.port}`, proxyBypassRules: '<-loopback>' });
        } catch {
            close(machine, 'The page could not be sent through the proxy');

            return null;
        }

        host.once('destroyed', () => close(machine, 'The window closed'));
        host.on('render-process-gone', () => close(machine, 'The window stopped'));
        // A reload of the app's page forgets the streams it held, so the sessions it made go with it.
        host.on('did-start-navigation', (details) => {
            if (details.isMainFrame && !details.isSameDocument) {
                close(machine, 'The window reloaded');
            }
        });

        return { id, partition };
    };

    ipc.handle('machine-ports:open', async (event, value: unknown) => {
        const request = parseMachinePortsRequest(value);

        if (event.senderFrame !== event.sender.mainFrame || request === null) {
            return null;
        }

        return open(event.sender, request.endpointId);
    });

    ipc.on('machine-ports:send', (event, value: unknown) => {
        const message = parseToShell(value);
        const machine = message === null ? undefined : sessions.get(message.id);

        if (message === null || machine === undefined || machine.host !== event.sender || event.senderFrame !== event.sender.mainFrame) {
            return;
        }

        machine.relay.receive(message);
    });

    ipc.on('machine-ports:close', (event, id: unknown) => {
        const machine = typeof id === 'string' ? sessions.get(id) : undefined;

        if (machine !== undefined && machine.host === event.sender) {
            close(machine, 'The page closed it');
        }
    });

    return {
        owns: (host, partition) => [...sessions.values()].some((machine) => machine.host === host && machine.partition === partition)
    };
}
