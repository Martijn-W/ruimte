/*
 * The local servers of another machine, opened in the browser nodes of its projects. The shell holds a session
 * per machine and window for those pages and a proxy on loopback that only that session logs in to; the bytes
 * travel to the window's page as the closed set of messages below, and from there to the machine over the
 * connection the page already has (the `port.*` streams).
 */

export interface MachinePortsRequest {
    /* The machine, as the client names it. The shell keeps one session per machine and window and never reads it otherwise. */
    endpointId: string;
}

export interface MachinePortsOpened {
    id: string;

    /* The partition a `<webview>` of this machine names. Only the window that opened it may attach to it. */
    partition: string;
}

/* The loopback address a stream goes to on the machine: `localhost` and `127.0.0.1` are the first, `[::1]` the second. */
export type MachinePortHost = '127.0.0.1' | '::1';

/* Shell to page: what the proxy asks of the machine connection. */
export type MachinePortsToPage =
    | { kind: 'open'; id: string; stream: number; port: number; host: MachinePortHost }
    | { kind: 'write'; id: string; stream: number; data: Uint8Array }
    | { kind: 'consumed'; id: string; stream: number; bytes: number }
    | { kind: 'closeWrite'; id: string; stream: number }
    | { kind: 'close'; id: string; stream: number };

/* Page to shell: what the machine connection answered. `flushed` counts the bytes the machine wrote to the service in all. */
export type MachinePortsToShell =
    | { kind: 'opened'; id: string; stream: number; error: string | null }
    | { kind: 'data'; id: string; stream: number; data: Uint8Array }
    | { kind: 'flushed'; id: string; stream: number; bytes: number }
    | { kind: 'end'; id: string; stream: number; reason: string | null };

/* The most bytes one `write` or `data` message carries, so a message stays small whatever the page sends. */
export const MACHINE_PORTS_MESSAGE_BYTES = 64 * 1024;

/* The bytes toward the machine that may be unanswered, per stream. */
export const MACHINE_PORTS_WINDOW_BYTES = 256 * 1024;

/* As many as the machine opens for one client (`PORT_CLIENT_STREAMS`), so a stream the shell starts is one the machine takes. */
export const MACHINE_PORTS_MAX_STREAMS = 16;
