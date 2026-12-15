import { timingSafeEqual } from 'node:crypto';
import {
    ChunkedBody,
    forwardedHead,
    framingOf,
    headerValues,
    parseAbsoluteTarget,
    parseAuthority,
    parseRequestHead,
    sameService,
    statusOfResponse,
    MAX_HEAD_BYTES,
    type Authority,
    type RequestHead
} from './http-head';
import type { MachinePortRelay, MachinePortStream } from './relay';

export const PROXY_REALM = 'ruimte-machine';
export const PROXY_USER = 'ruimte';

/* What the proxy needs of the socket of a page; a `net.Socket` fits it. */
export interface ProxySocket {
    write(bytes: Uint8Array, flushed?: () => void): boolean;
    pause(): void;
    resume(): void;
    end(): void;
    destroy(): void;
}

interface ProxyConnectionOptions {
    socket: ProxySocket;
    relay: MachinePortRelay;
    /* The secret of this session, which every request must carry as the password of the proxy login. */
    secret: string;
    /* Called before a stream is asked for while the relay is full, so the proxy can let an idle connection go. */
    makeRoom?(): void;
    /* Called whenever bytes pass either way, so the proxy knows which connection was used last. */
    touched?(): void;
    /*
     * How long the connection may take to send a whole request head that carries the secret, counted from
     * the connection and not from its first byte, so a process that drips bytes holds its slot no longer
     * than one that sends none. Without it the connection waits as long as the page does.
     */
    headTimeoutMs?: number;
}

type Mode = 'head' | 'length' | 'chunked' | 'upgrading' | 'tunnel' | 'closing';

const REASONS: Record<number, string> = {
    400: 'Bad Request',
    403: 'Forbidden',
    407: 'Proxy Authentication Required',
    431: 'Request Header Fields Too Large',
    501: 'Not Implemented',
    502: 'Bad Gateway'
};

/* What a page outside the machine's local servers gets, in the words the node uses. */
export const REFUSED_TEXT = "This page shows only the local servers of the project's machine, over http and WebSocket. Other addresses do not open here.";

function sameSecret(given: string | undefined, secret: string): boolean {
    if (given === undefined) {
        return false;
    }

    const expected = Buffer.from(`Basic ${Buffer.from(`${PROXY_USER}:${secret}`).toString('base64')}`);
    const actual = Buffer.from(given);

    return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/* A plain page, since the page of a browser node is where a person reads it. */
export function answerPage(title: string, text: string): string {
    return [
        '<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">',
        `<title>${escapeHtml(title)}</title></head>`,
        '<body style="font: 14px/1.5 system-ui, sans-serif; margin: 0; display: grid; place-items: center; min-height: 100vh">',
        `<div style="max-width: 32rem; padding: 2rem"><h1 style="font-size: 16px; margin: 0 0 8px">${escapeHtml(title)}</h1>`,
        `<p style="margin: 0; opacity: 0.75">${escapeHtml(text)}</p></div></body></html>`
    ].join('');
}

/*
 * One connection of a page to the proxy of a machine. Every request head is parsed, authenticated and checked
 * against the loopback spellings before a byte goes toward the machine, and rewritten from absolute-form to
 * origin-form without the headers of the proxy. Bodies pass by their framing. After a CONNECT that was answered,
 * or a WebSocket upgrade the service answered with 101, the rest is opaque.
 *
 * A stream reaches one service. Chromium pools proxy connections across sites and sends the next request on a
 * connection only once it read the whole answer to the last, so a request for another port closes the stream of
 * the last one and opens one for itself.
 */
export class ProxyConnection {
    private readonly options: ProxyConnectionOptions;
    private mode: Mode = 'head';
    private input: Buffer = Buffer.alloc(0);
    private stream: MachinePortStream | null = null;
    private service: Authority | null = null;
    private opening = false;
    private blocked = false;
    private remaining = 0;
    private chunks = new ChunkedBody();
    private responseHead: Buffer = Buffer.alloc(0);
    private over = false;
    private deadline: ReturnType<typeof setTimeout> | null = null;

    constructor(options: ProxyConnectionOptions) {
        this.options = options;

        if (options.headTimeoutMs !== undefined) {
            this.deadline = setTimeout(() => {
                this.deadline = null;
                this.over = true;
                options.socket.destroy();
            }, options.headTimeoutMs);
        }
    }

    /* Between requests with a stream it no longer uses: the one to let go when the machine has no room for another. */
    get idle(): boolean {
        return !this.over && !this.opening && this.mode === 'head' && this.input.length === 0 && this.stream !== null;
    }

    receive(chunk: Uint8Array): void {
        if (this.over || this.mode === 'closing') {
            return;
        }

        this.options.touched?.();
        this.input = Buffer.concat([this.input, chunk]);
        this.run();
    }

    closed(): void {
        this.over = true;
        this.stopDeadline();
        this.stream?.close();
        this.stream = null;
    }

    private stopDeadline(): void {
        if (this.deadline !== null) {
            clearTimeout(this.deadline);
            this.deadline = null;
        }
    }

    private run(): void {
        while (!this.over && !this.opening && this.input.length > 0) {
            switch (this.mode) {
                case 'head':
                    if (!this.readHead()) {
                        return;
                    }

                    break;
                case 'length': {
                    const take = Math.min(this.remaining, this.input.length);

                    this.forward(this.input.subarray(0, take));
                    this.input = this.input.subarray(take);
                    this.remaining -= take;
                    this.mode = this.remaining === 0 ? 'head' : 'length';
                    break;
                }
                case 'chunked': {
                    const used = this.chunks.feed(this.input);

                    if (this.chunks.error !== null) {
                        this.fail(400, 'Bad request', this.chunks.error);

                        return;
                    }

                    this.forward(this.input.subarray(0, used));
                    this.input = this.input.subarray(used);
                    this.mode = this.chunks.done ? 'head' : 'chunked';
                    break;
                }
                case 'tunnel': {
                    this.forward(this.input);
                    this.input = Buffer.alloc(0);
                    break;
                }
                default:
                    // Waiting for the service to answer an upgrade: the page sends nothing before that.
                    this.options.socket.pause();

                    return;
            }
        }
    }

    /* False when the head is not complete yet or the request is being answered or opened. */
    private readHead(): boolean {
        const parsed = parseRequestHead(this.input);

        if (parsed.kind === 'need-more') {
            return false;
        }

        if (parsed.kind === 'bad') {
            this.fail(parsed.status, 'Bad request', parsed.reason);

            return false;
        }

        this.input = parsed.rest;
        const { head } = parsed;

        if (!sameSecret(headerValues(head.headers, 'proxy-authorization')[0], this.options.secret)) {
            this.fail(407, "Not this page's proxy", 'This proxy belongs to one page of Ruimte.', { 'Proxy-Authenticate': `Basic realm="${PROXY_REALM}"` });

            return false;
        }

        // A whole head that carries the secret is a page; from here the page sets the pace.
        this.stopDeadline();

        if (head.method === 'CONNECT') {
            return this.connect(head);
        }

        return this.request(head);
    }

    private connect(head: RequestHead): boolean {
        const authority = this.allowed(head.target);

        if (authority === null) {
            return false;
        }

        this.withStream(authority, () => {
            this.options.socket.write(Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n'));
            this.mode = 'tunnel';
        });

        return false;
    }

    private request(head: RequestHead): boolean {
        const target = parseAbsoluteTarget(head.target);

        if (target === null) {
            if (/^[a-z][a-z0-9+.-]*:/i.test(head.target)) {
                this.fail(403, 'This address does not open here', REFUSED_TEXT);
            } else {
                this.fail(400, 'Bad request', 'A proxy request carries an absolute http address.');
            }

            return false;
        }

        const claimed = headerValues(head.headers, 'host');

        if (claimed.length > 1 || (claimed.length === 1 && claimed[0]!.toLowerCase() !== target.authority.text)) {
            this.fail(400, 'Bad request', 'The Host header names another authority than the address.');

            return false;
        }

        const framing = framingOf(head.headers);

        if (framing.kind === 'bad') {
            this.fail(400, 'Bad request', framing.reason);

            return false;
        }

        const upgrade = headerValues(head.headers, 'upgrade').length > 0 && framing.kind === 'none';
        const bytes = forwardedHead(head, target.authority, target.path);

        this.withStream(target.authority, () => {
            this.forward(bytes);

            if (upgrade) {
                this.mode = 'upgrading';
                this.responseHead = Buffer.alloc(0);
            } else if (framing.kind === 'length') {
                this.mode = 'length';
                this.remaining = framing.bytes;
            } else if (framing.kind === 'chunked') {
                this.mode = 'chunked';
                this.chunks = new ChunkedBody();
            }
        });

        return false;
    }

    /* Null after answering a refusal. */
    private allowed(text: string): Authority | null {
        const authority = parseAuthority(text);

        if (authority === null) {
            this.fail(403, 'This address does not open here', REFUSED_TEXT);

            return null;
        }

        return authority;
    }

    private withStream(authority: Authority, then: () => void): void {
        if (this.stream !== null && this.service !== null && sameService(this.service, authority)) {
            then();
            this.run();

            return;
        }

        this.stream?.close();
        this.stream = null;
        this.opening = true;
        this.options.socket.pause();

        if (this.options.relay.full) {
            this.options.makeRoom?.();
        }

        this.options.relay
            .open(
                { host: authority.address, port: authority.port },
                {
                    data: (bytes, consumed) => this.fromService(bytes, consumed),
                    drain: () => {
                        this.blocked = false;
                        this.options.socket.resume();
                    },
                    end: (reason) => this.serviceEnded(reason)
                }
            )
            .then(
                (stream) => {
                    this.opening = false;

                    if (this.over) {
                        stream.close();

                        return;
                    }

                    this.stream = stream;
                    this.service = authority;
                    this.options.socket.resume();
                    then();
                    this.run();
                },
                (e: unknown) => {
                    this.opening = false;
                    this.fail(502, `${authority.text} did not open`, e instanceof Error ? e.message : 'The machine did not open the connection.');
                }
            );
    }

    private forward(bytes: Uint8Array): void {
        if (bytes.length === 0 || this.stream === null) {
            return;
        }

        if (!this.stream.write(bytes) && !this.blocked) {
            this.blocked = true;
            this.options.socket.pause();
        }
    }

    private fromService(bytes: Uint8Array, consumed: () => void): void {
        if (this.over) {
            consumed();

            return;
        }

        this.options.touched?.();

        if (this.mode === 'upgrading') {
            this.responseHead = Buffer.concat([this.responseHead, bytes]);

            const done = this.responseHead.includes('\r\n\r\n') || this.responseHead.length >= MAX_HEAD_BYTES;

            if (!done) {
                consumed();

                return;
            }

            // Only a service that agreed to the upgrade gets an opaque connection; any other answer is read once and ends this connection.
            const accepted = statusOfResponse(this.responseHead) === 101;
            const held = this.responseHead;

            this.responseHead = Buffer.alloc(0);
            this.mode = accepted ? 'tunnel' : 'closing';
            this.options.socket.write(held, consumed);
            this.options.socket.resume();
            this.run();

            return;
        }

        this.options.socket.write(bytes, consumed);
    }

    private serviceEnded(reason: string | null): void {
        this.stream = null;
        this.service = null;

        if (this.over) {
            return;
        }

        this.over = true;

        if (reason === null) {
            this.options.socket.end();
        } else {
            this.options.socket.destroy();
        }
    }

    /* Answers a request the proxy will not pass on and ends the connection: nothing after it can be trusted to line up. */
    private fail(status: number, title: string, text: string, headers: Record<string, string> = {}): void {
        if (this.over) {
            return;
        }

        this.over = true;
        this.stopDeadline();
        this.stream?.close();
        this.stream = null;

        const body = Buffer.from(answerPage(title, text));
        const lines = [
            `HTTP/1.1 ${status} ${REASONS[status] ?? 'Error'}`,
            'Content-Type: text/html; charset=utf-8',
            `Content-Length: ${body.byteLength}`,
            'Cache-Control: no-store',
            'Connection: close',
            ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)
        ];

        this.options.socket.write(Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'), body]));
        this.options.socket.end();
    }
}
