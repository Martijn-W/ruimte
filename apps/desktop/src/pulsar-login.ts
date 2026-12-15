import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { APP_REDIRECT_LOOPBACK_PATH } from '@ruimte/pulsar';
import { SIGN_IN_PORTS } from '@ruimte/service/runtime';

// Long enough to type a password and a second factor at the provider; a login left open past it is given up.
const LOGIN_WAIT_MS = 10 * 60_000;

/* What the address book sent the browser back with. The client checks the state; this only carries it. */
export interface LoginCallback {
    code: string | null;
    state: string | null;
    error: string | null;
}

export interface LoopbackLogin {
    redirectUri: string;
    // Settles with the first callback, rejects when the wait runs out or the login is cancelled.
    callback: Promise<LoginCallback>;
    cancel(): void;
}

function page(response: ServerResponse, status: number, text: string): void {
    response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    response.end(`${text}\n`);
}

/*
 * Loopback rather than `ruimte://`: Electron only claims a scheme for a packaged app, so "Ruimte Dev"
 * beside an installed Ruimte would hand the code to the wrong one. Bound to 127.0.0.1, it takes the
 * first callback request and closes, so the code is read once.
 */
export function listenForLogin(options: { timeoutMs?: number; ports?: readonly number[] } = {}): Promise<LoopbackLogin> {
    return new Promise((resolveListening, rejectListening) => {
        let settle: { resolve(value: LoginCallback): void; reject(reason: Error): void } | null = null;
        const callback = new Promise<LoginCallback>((resolve, reject) => {
            settle = { resolve, reject };
        });
        // Nobody may be waiting yet when a cancel or a timeout rejects it.
        callback.catch(() => undefined);

        const finish = (outcome: { value: LoginCallback } | { error: Error }): void => {
            const pending = settle;
            settle = null;
            clearTimeout(timer);
            server.close();
            server.closeAllConnections();
            if (!pending) {
                return;
            }
            if ('value' in outcome) {
                pending.resolve(outcome.value);
            } else {
                pending.reject(outcome.error);
            }
        };

        const server = createServer((request: IncomingMessage, response: ServerResponse) => {
            const url = new URL(request.url ?? '/', 'http://127.0.0.1');
            if (request.method !== 'GET' || url.pathname !== APP_REDIRECT_LOOPBACK_PATH || settle === null) {
                page(response, 404, 'Not found');
                return;
            }
            const value: LoginCallback = {
                code: url.searchParams.get('code'),
                state: url.searchParams.get('state'),
                error: url.searchParams.get('error')
            };
            page(
                response,
                200,
                value.error === null ? 'Signed in. You can close this tab and go back to Ruimte.' : 'Signing in did not work. Go back to Ruimte to try again.'
            );
            finish({ value });
        });

        const timer = setTimeout(() => finish({ error: new Error('The sign-in took too long') }), options.timeoutMs ?? LOGIN_WAIT_MS);

        // Only the ports a daemon knows, so it never opens this callback on another device; a taken one tries the next.
        const ports = [...(options.ports ?? SIGN_IN_PORTS)];

        const listenNext = (): void => {
            const port = ports.shift();

            if (port === undefined) {
                clearTimeout(timer);
                rejectListening(new Error('Every port Ruimte signs in on is taken. Finish or close the other sign-in and try again.'));

                return;
            }

            server.listen(port, '127.0.0.1');
        };

        server.on('error', (e: NodeJS.ErrnoException) => {
            if (e.code === 'EADDRINUSE') {
                listenNext();

                return;
            }

            clearTimeout(timer);
            rejectListening(e);
        });
        server.on('listening', () => {
            const { port } = server.address() as AddressInfo;
            resolveListening({
                redirectUri: `http://127.0.0.1:${port}${APP_REDIRECT_LOOPBACK_PATH}`,
                callback,
                cancel: () => finish({ error: new Error('The sign-in was cancelled') })
            });
        });
        listenNext();
    });
}
