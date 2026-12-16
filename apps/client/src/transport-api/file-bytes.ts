import { BYTES_CHUNK_MAX } from '@ruimte/contracts';
import { readFilePiece } from './piece';
import type { Transport } from './transport';

/* Why a whole file did not come: past the bound the reader was given, or a piece the machine answered that does not fit. */
export class FileBytesError extends Error {
    readonly code: 'limit' | 'failed';

    constructor(code: 'limit' | 'failed', message: string) {
        super(message);
        this.code = code;
    }
}

export interface FileBytes {
    bytes: Uint8Array;
    mime: string;
    version: string;
}

/*
 * Every byte of a file inside `within`, over `fs.readBytes`, in pieces that each name the version of the first, so the
 * machine refuses a piece of a file that changed in between rather than hand back a mix of two. The machine holds the
 * real path to the real `within`; past `maxBytes` the read stops after its first piece. `between` runs after every piece.
 */
export async function readFileWithin(
    link: Pick<Transport, 'request' | 'readFileBytes'>,
    read: { path: string; within: string },
    options: { maxBytes: number; between?: () => void }
): Promise<FileBytes> {
    let whole: Uint8Array | null = null;
    let version: string | undefined;
    let mime = '';
    let offset = 0;

    do {
        const piece = await readFilePiece(link, { ...read, offset, length: BYTES_CHUNK_MAX, ...(version === undefined ? {} : { version }) });

        options.between?.();

        if (whole === null) {
            if (piece.size > options.maxBytes) {
                throw new FileBytesError('limit', `${read.path} is larger than ${options.maxBytes} bytes`);
            }

            whole = new Uint8Array(piece.size);
            version = piece.version;
            mime = piece.mime;
        }

        if (piece.offset !== offset || (piece.bytes.byteLength === 0 && offset < whole.byteLength) || offset + piece.bytes.byteLength > whole.byteLength) {
            throw new FileBytesError('failed', `The machine answered a piece of ${read.path} that does not fit`);
        }

        whole.set(piece.bytes, offset);
        offset += piece.bytes.byteLength;
    } while (offset < whole.byteLength);

    return { bytes: whole, mime, version: version ?? '' };
}
