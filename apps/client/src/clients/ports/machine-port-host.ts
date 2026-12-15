import type { MachinePortsToPage, MachinePortsToShell } from '@ruimte/desktop-bridge';
import type { PortStreamClient, PortStreamHub } from './stream-client';

export interface MachinePortsShell {
    onMachinePorts(listener: (message: MachinePortsToPage) => void): () => void;
    machinePortsSend(message: MachinePortsToShell): void;
}

interface Held {
    client: PortStreamClient | null;
    /* What arrived before the shell heard that the stream opened, in order. */
    early: MachinePortsToShell[];
    ready: boolean;
    /* The shell closed it while the machine was still opening it. */
    closed: boolean;
}

/*
 * The page's end of a machine's session in the shell: the shell asks for streams, bytes and closes, and this holds
 * them against the machine link. A stream's answer reaches the shell only after the shell heard the stream opened,
 * since the shell takes nothing from a stream it does not know yet.
 */
export class MachinePortHost {
    private readonly id: string;
    private readonly shell: MachinePortsShell;
    private readonly hub: PortStreamHub;
    private readonly streams = new Map<number, Held>();
    private stop: (() => void) | null = null;

    constructor(options: { id: string; shell: MachinePortsShell; hub: PortStreamHub }) {
        this.id = options.id;
        this.shell = options.shell;
        this.hub = options.hub;
    }

    get count(): number {
        return this.streams.size;
    }

    start(): void {
        this.stop = this.shell.onMachinePorts((message) => {
            if (message.id === this.id) {
                this.handle(message);
            }
        });
    }

    /* The link went: every stream ends, and the shell hears why. */
    abortAll(reason: string): void {
        this.hub.abortAll(reason);
    }

    dispose(reason: string): void {
        this.stop?.();
        this.stop = null;

        for (const held of this.streams.values()) {
            held.closed = true;
            held.client?.close();
        }

        this.streams.clear();
        this.hub.dispose(reason);
    }

    private handle(message: MachinePortsToPage): void {
        switch (message.kind) {
            case 'open':
                this.open(message.stream, message.port, message.host);

                return;
            case 'write':
                this.streams.get(message.stream)?.client?.write(message.data);

                return;
            case 'consumed':
                this.streams.get(message.stream)?.client?.consumed(message.bytes);

                return;
            case 'closeWrite':
                this.streams.get(message.stream)?.client?.closeWrite();

                return;
            case 'close': {
                const held = this.streams.get(message.stream);

                if (held !== undefined) {
                    held.closed = true;
                    held.client?.close();
                    this.streams.delete(message.stream);
                }

                return;
            }
        }
    }

    private open(number: number, port: number, host: '127.0.0.1' | '::1'): void {
        const held: Held = { client: null, early: [], ready: false, closed: false };
        const tell = (message: MachinePortsToShell): void => {
            if (held.ready) {
                this.shell.machinePortsSend(message);
            } else {
                held.early.push(message);
            }
        };

        this.streams.set(number, held);
        this.hub
            .open(
                { port, host },
                {
                    data: (data) => tell({ kind: 'data', id: this.id, stream: number, data }),
                    flushed: (bytes) => tell({ kind: 'flushed', id: this.id, stream: number, bytes }),
                    end: (reason) => {
                        tell({ kind: 'end', id: this.id, stream: number, reason });

                        if (this.streams.get(number) === held) {
                            this.streams.delete(number);
                        }
                    }
                }
            )
            .then(
                (client) => {
                    if (held.closed) {
                        client.close();

                        return;
                    }

                    held.client = client;
                    held.ready = true;
                    this.shell.machinePortsSend({ kind: 'opened', id: this.id, stream: number, error: null });

                    for (const early of held.early.splice(0)) {
                        this.shell.machinePortsSend(early);
                    }
                },
                (e: unknown) => {
                    this.streams.delete(number);
                    this.shell.machinePortsSend({
                        kind: 'opened',
                        id: this.id,
                        stream: number,
                        error: e instanceof Error ? e.message : 'The machine did not open the stream'
                    });
                }
            );
    }
}
