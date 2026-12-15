import { PORT_CHUNK_BYTES, type PortEndEvent, type PortHost } from '@ruimte/contracts';
// Relative, so the measurement in `scripts/measure-machine-ports` bundles this without the client's paths.
import { base64Of } from '../../base64';
import { decodeBase64 } from '../../transport-api/piece';
import { fireAndForget, type Transport } from '../../transport-api/transport';

/* As much of a `Transport` as the streams use, so a test or a measurement hands in a plainer one. */
export type PortTransport = Pick<Transport, 'request' | 'on'>;

export interface PortStreamHandlers {
    data(bytes: Uint8Array): void;
    flushed(total: number): void;
    /* `reason` is null for a service that finished, else the sentence to tell a person. */
    end(reason: string | null): void;
}

export interface PortTarget {
    port: number;
    host: PortHost;
}

/* How much of what the page sent may be unanswered in `port.write` at once; the machine says it on open and this is the ceiling until then. */
const DEFAULT_WINDOW = 256 * 1024;

/* The consumed bytes that pile up before the machine hears of them, a sixteenth of its window. */
const CREDIT_STEP = 16 * 1024;

const LOST = 'Bytes of the page were lost on the way';

function randomStreamId(): string {
    return `s-${crypto.randomUUID()}`;
}

/*
 * One stream to a local server of a machine as the page of a client holds it: writes are cut into chunks and
 * pipelined within the window the machine granted, and the bytes that come back are answered with credit only once
 * whoever reads them said they were used. Offsets are checked both ways, so a lost byte ends the stream instead of
 * reaching a page as a hole.
 */
export class PortStreamClient {
    readonly id = randomStreamId();
    private readonly hub: PortStreamHub;
    private readonly handlers: PortStreamHandlers;
    private window = DEFAULT_WINDOW;
    private sent = 0;
    private flushedTotal = 0;
    private queue: Uint8Array[] = [];
    private received = 0;
    private consumedTotal = 0;
    private credited = 0;
    private ended = false;
    private wantsShut = false;
    private shutSent = false;
    private opened = false;

    constructor(hub: PortStreamHub, handlers: PortStreamHandlers) {
        this.hub = hub;
        this.handlers = handlers;
    }

    /** @internal Called by the hub once, to open the stream. */
    async start(target: PortTarget): Promise<void> {
        const { window } = await this.hub.transport.request('port.open', {
            streamId: this.id,
            port: target.port,
            ...(target.host === '::1' ? { host: '::1' as const } : {})
        });

        this.window = window;
        this.opened = true;
        this.pump();
    }

    write(bytes: Uint8Array): void {
        if (this.ended || this.wantsShut || bytes.byteLength === 0) {
            return;
        }

        for (let at = 0; at < bytes.byteLength; at += PORT_CHUNK_BYTES) {
            this.queue.push(bytes.subarray(at, Math.min(at + PORT_CHUNK_BYTES, bytes.byteLength)));
        }

        this.pump();
    }

    consumed(bytes: number): void {
        this.consumedTotal += bytes;

        if (!this.ended && this.consumedTotal - this.credited >= CREDIT_STEP) {
            this.credit();
        }
    }

    closeWrite(): void {
        if (this.ended || this.wantsShut) {
            return;
        }

        this.wantsShut = true;
        this.pump();
    }

    close(): void {
        if (this.ended) {
            return;
        }

        this.ended = true;
        this.hub.forget(this.id);

        if (this.opened) {
            void fireAndForget('port.close', this.hub.transport.request('port.close', { streamId: this.id }));
        }
    }

    /** @internal */
    arrived(offset: number, data: string): void {
        if (this.ended) {
            return;
        }

        if (offset !== this.received) {
            this.fail(LOST);

            return;
        }

        const bytes = decodeBase64(data);

        this.received += bytes.byteLength;
        this.handlers.data(bytes);
    }

    /** @internal A newer machine may name a reason this client does not know, which counts as a failure. */
    finished(event: Omit<PortEndEvent, 'reason'> & { reason: string }): void {
        if (this.ended) {
            return;
        }

        if (event.offset !== this.received) {
            this.fail(LOST);

            return;
        }

        this.ended = true;
        this.hub.forget(this.id);
        this.handlers.end(event.reason === 'eof' || event.reason === 'closed' ? null : (event.message ?? 'The connection to the page ended'));
    }

    /** @internal The link ended under the stream. */
    abort(reason: string): void {
        this.fail(reason, false);
    }

    private credit(): void {
        this.credited = this.consumedTotal;
        void fireAndForget('port.credit', this.hub.transport.request('port.credit', { streamId: this.id, offset: this.credited }));
    }

    private pump(): void {
        while (this.opened && !this.ended && this.queue.length > 0 && this.sent - this.flushedTotal + this.queue[0]!.byteLength <= this.window) {
            const chunk = this.queue.shift()!;
            const offset = this.sent;

            this.sent += chunk.byteLength;
            this.hub.transport.request('port.write', { streamId: this.id, offset, data: base64Of(chunk) }).then(
                ({ flushed }) => {
                    this.flushedTotal = Math.max(this.flushedTotal, flushed);
                    this.handlers.flushed(this.flushedTotal);
                    this.pump();
                },
                (e: unknown) => this.fail(e instanceof Error ? e.message : 'The bytes of the page did not arrive')
            );
        }

        if (this.wantsShut && !this.shutSent && this.opened && !this.ended && this.queue.length === 0 && this.sent === this.flushedTotal) {
            this.shutSent = true;
            void fireAndForget('port.close', this.hub.transport.request('port.close', { streamId: this.id, half: 'write' }));
        }
    }

    private fail(reason: string, tell = true): void {
        if (this.ended) {
            return;
        }

        this.ended = true;
        this.hub.forget(this.id);

        if (tell) {
            void fireAndForget('port.close', this.hub.transport.request('port.close', { streamId: this.id }));
        }

        this.handlers.end(reason);
    }
}

/* The streams of one machine link: the events of the link go to the stream they name. */
export class PortStreamHub {
    readonly transport: PortTransport;
    private readonly streams = new Map<string, PortStreamClient>();
    private readonly stops: Array<() => void>;

    constructor(transport: PortTransport) {
        this.transport = transport;
        this.stops = [
            transport.on('port.data', ({ streamId, offset, data }) => this.streams.get(streamId)?.arrived(offset, data)),
            transport.on('port.end', (event) => this.streams.get(event.streamId)?.finished(event))
        ];
    }

    get count(): number {
        return this.streams.size;
    }

    async open(target: PortTarget, handlers: PortStreamHandlers): Promise<PortStreamClient> {
        const stream = new PortStreamClient(this, handlers);

        // Registered first, so data that comes right behind the answer has a stream to go to.
        this.streams.set(stream.id, stream);

        try {
            await stream.start(target);
        } catch (e) {
            this.streams.delete(stream.id);
            throw e;
        }

        return stream;
    }

    forget(streamId: string): void {
        this.streams.delete(streamId);
    }

    abortAll(reason: string): void {
        for (const stream of [...this.streams.values()]) {
            stream.abort(reason);
        }
    }

    dispose(reason: string): void {
        for (const stop of this.stops) {
            stop();
        }

        this.abortAll(reason);
    }
}
