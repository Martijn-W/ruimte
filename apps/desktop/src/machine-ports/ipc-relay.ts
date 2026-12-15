import {
    MACHINE_PORTS_MAX_STREAMS,
    MACHINE_PORTS_MESSAGE_BYTES,
    MACHINE_PORTS_WINDOW_BYTES,
    type MachinePortsToPage,
    type MachinePortsToShell
} from '@ruimte/desktop-bridge';
import type { MachinePortRelay, MachinePortStream, MachinePortStreamEvents, MachinePortTarget } from './relay';

interface OpenStream {
    events: MachinePortStreamEvents;
    /* Bytes handed to the page, and bytes of them the machine wrote to the service. */
    written: number;
    flushed: number;
    blocked: boolean;
    /* Bytes from the machine that the proxy has not written to its socket yet. */
    unconsumed: number;
    opened: boolean;
    settle: ((stream: MachinePortStream | Error) => void) | null;
}

/*
 * A relay whose streams are messages to and from the page of the window that opened the machine's session. It is
 * the whole of what crosses IPC: open, write, consumed, closeWrite and close from the shell, and opened, data,
 * flushed and end back. Bytes toward the machine wait for the machine to say it wrote the ones before; bytes from it
 * wait for the proxy to say it wrote them to the page, so neither side buffers more than a window.
 */
export class IpcRelay implements MachinePortRelay {
    private readonly id: string;
    private readonly send: (message: MachinePortsToPage) => void;
    private readonly streams = new Map<number, OpenStream>();
    private next = 1;

    constructor(id: string, send: (message: MachinePortsToPage) => void) {
        this.id = id;
        this.send = send;
    }

    get count(): number {
        return this.streams.size;
    }

    get full(): boolean {
        return this.streams.size >= MACHINE_PORTS_MAX_STREAMS;
    }

    open(target: MachinePortTarget, events: MachinePortStreamEvents): Promise<MachinePortStream> {
        if (this.full) {
            return Promise.reject(new Error('Too many connections to the machine are open'));
        }

        const number = this.next++;

        return new Promise<MachinePortStream>((resolve, reject) => {
            const stream: OpenStream = {
                events,
                written: 0,
                flushed: 0,
                blocked: false,
                unconsumed: 0,
                opened: false,
                settle: (outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome))
            };

            this.streams.set(number, stream);
            this.send({ kind: 'open', id: this.id, stream: number, port: target.port, host: target.host });
        });
    }

    /* A message from the page. Anything that does not fit what the shell asked for is dropped, and a stream it breaks is closed. */
    receive(message: MachinePortsToShell): void {
        if (message.id !== this.id) {
            return;
        }

        const stream = this.streams.get(message.stream);

        if (stream === undefined) {
            return;
        }

        switch (message.kind) {
            case 'opened':
                if (stream.opened) {
                    return;
                }

                if (message.error !== null) {
                    this.streams.delete(message.stream);
                    stream.settle?.(new Error(message.error));
                    stream.settle = null;

                    return;
                }

                stream.opened = true;
                stream.settle?.(this.handle(message.stream, stream));
                stream.settle = null;

                return;
            case 'data': {
                const bytes = message.data;

                if (!stream.opened || bytes.byteLength > MACHINE_PORTS_MESSAGE_BYTES) {
                    this.drop(message.stream, 'The machine sent a malformed answer');

                    return;
                }

                stream.unconsumed += bytes.byteLength;

                if (stream.unconsumed > MACHINE_PORTS_WINDOW_BYTES + MACHINE_PORTS_MESSAGE_BYTES) {
                    this.drop(message.stream, 'The machine sent more than the window allowed');

                    return;
                }

                stream.events.data(bytes, () => {
                    if (this.streams.get(message.stream) !== stream) {
                        return;
                    }

                    stream.unconsumed -= bytes.byteLength;
                    this.send({ kind: 'consumed', id: this.id, stream: message.stream, bytes: bytes.byteLength });
                });

                return;
            }
            case 'flushed':
                // Cumulative, so a message that arrives twice or late frees nothing it did not already.
                stream.flushed = Math.min(Math.max(stream.flushed, message.bytes), stream.written);

                if (stream.blocked && stream.written - stream.flushed <= MACHINE_PORTS_WINDOW_BYTES / 2) {
                    stream.blocked = false;
                    stream.events.drain();
                }

                return;
            case 'end':
                this.streams.delete(message.stream);

                if (stream.settle !== null) {
                    stream.settle(new Error(message.reason ?? 'The machine closed the connection'));
                    stream.settle = null;

                    return;
                }

                stream.events.end(message.reason);

                return;
        }
    }

    /* The session closes: every stream ends here and, for the page, is closed. */
    closeAll(reason: string): void {
        for (const [number, stream] of [...this.streams]) {
            this.streams.delete(number);
            this.send({ kind: 'close', id: this.id, stream: number });

            if (stream.settle !== null) {
                stream.settle(new Error(reason));
            } else {
                stream.events.end(reason);
            }
        }
    }

    private handle(number: number, stream: OpenStream): MachinePortStream {
        return {
            write: (bytes) => {
                if (!this.streams.has(number)) {
                    return true;
                }

                for (let at = 0; at < bytes.byteLength; at += MACHINE_PORTS_MESSAGE_BYTES) {
                    const piece = bytes.subarray(at, Math.min(at + MACHINE_PORTS_MESSAGE_BYTES, bytes.byteLength));

                    stream.written += piece.byteLength;
                    this.send({ kind: 'write', id: this.id, stream: number, data: piece });
                }

                if (stream.written - stream.flushed >= MACHINE_PORTS_WINDOW_BYTES) {
                    stream.blocked = true;
                }

                return !stream.blocked;
            },
            closeWrite: () => {
                if (this.streams.has(number)) {
                    this.send({ kind: 'closeWrite', id: this.id, stream: number });
                }
            },
            close: () => {
                if (this.streams.delete(number)) {
                    this.send({ kind: 'close', id: this.id, stream: number });
                }
            }
        };
    }

    private drop(number: number, reason: string): void {
        const stream = this.streams.get(number);

        if (stream === undefined) {
            return;
        }

        this.streams.delete(number);
        this.send({ kind: 'close', id: this.id, stream: number });
        stream.events.end(reason);
    }
}
