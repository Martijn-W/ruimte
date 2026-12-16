/* A file a person picks for the page to read, filtered on these extensions, without a dot; none shows every file. */
export interface OpenFileRequest {
    extensions?: string[];
}

/*
 * What the shell read of the file a person picked: its bytes, or why it read none. Only a regular file is read, never
 * through a link, and only up to the bound the request was made under. `unreadable` is a file the shell may not read,
 * or one that went between the dialog and the read.
 */
export type OpenedFile =
    | { kind: 'file'; name: string; path: string; bytes: Uint8Array }
    | { kind: 'too-large'; name: string; limit: number }
    | { kind: 'not-a-file'; name: string }
    | { kind: 'unreadable'; name: string };
