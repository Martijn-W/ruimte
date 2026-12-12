import { formatBytes } from '@adecore/ui/format';
import { blobTypeFor, BYTES_CHUNK_MAX, BYTES_READ_MAX_BYTES, CHAT_MODEL_MAX_BYTES, type ByteResource, type BytesReadPayload } from '@ruimte/contracts';
import i18next from 'i18next';
import type { BytesPiece } from '../transport-api/piece';

// A renderer can hold a file as binary data without the editor's text, syntax tree and undo history.
const PREVIEW_MAX_BYTES = 256 * 1024 * 1024;

export function previewByteLimit(resource: ByteResource): number {
    if (resource.kind === 'artifact' || (resource.kind === 'file' && resource.entry === undefined)) {
        return PREVIEW_MAX_BYTES;
    }
    return resource.kind === 'attachment' ? CHAT_MODEL_MAX_BYTES : BYTES_READ_MAX_BYTES;
}

type ReadPiece = (payload: BytesReadPayload) => Promise<BytesPiece>;
type AcceptPiece = (bytes: Uint8Array<ArrayBuffer>, offset: number) => void | Promise<void>;

interface ReadResourceOptions {
    chunkBytes?: number;
    maxBytes?: number;
    signal?: AbortSignal;
    /* How often a file that changed halfway is started over before it counts as a failure. */
    restarts?: number;
    /* One asks for each piece only once the one before arrived. */
    piecesInFlight?: number;
}

export function fileTooLarge(size: number, maxBytes: number): Error {
    return new Error(i18next.t('machines:file.tooLarge', { size: formatBytes(size), max: formatBytes(maxBytes) }));
}

export function readResource(read: ReadPiece, resource: ByteResource, options: ReadResourceOptions = {}): Promise<Blob> {
    return readWhole(read, resource, options, ({ mime }) => {
        const parts: Uint8Array<ArrayBuffer>[] = [];
        return { accept: (bytes) => void parts.push(bytes), finish: () => new Blob(parts, { type: blobTypeFor(mime) }) };
    });
}

// A decoder needs contiguous bytes. Fill its buffer directly so the pieces and a blob never have to coexist with it.
export function readResourceBuffer(read: ReadPiece, resource: ByteResource, options: ReadResourceOptions = {}): Promise<ArrayBuffer> {
    return readWhole(read, resource, options, ({ size }) => {
        const body = new Uint8Array(size);
        return { accept: (bytes, offset) => body.set(bytes, offset), finish: () => body.buffer };
    });
}

/* The first piece says how large the resource is. A restart gets a fresh destination, even when only the version changed. */
async function readWhole<Result>(
    read: ReadPiece,
    resource: ByteResource,
    options: ReadResourceOptions,
    collect: (first: BytesPiece) => { accept: AcceptPiece; finish(): Result }
): Promise<Result> {
    const chunkBytes = Math.min(options.chunkBytes ?? BYTES_CHUNK_MAX, BYTES_CHUNK_MAX);
    const maxBytes = options.maxBytes ?? BYTES_READ_MAX_BYTES;
    let restarts = options.restarts ?? 1;

    for (;;) {
        options.signal?.throwIfAborted();
        const first = await read({ resource, offset: 0, length: chunkBytes });
        options.signal?.throwIfAborted();
        if (first.size > maxBytes) {
            throw fileTooLarge(first.size, maxBytes);
        }
        const target = collect(first);
        if (await readPieces(read, resource, first, chunkBytes, target.accept, options)) {
            return target.finish();
        }
        if (restarts <= 0) {
            throw new Error(i18next.t('machines:file.changed'));
        }
        restarts -= 1;
    }
}

/*
 * A resource's bytes handed on piece by piece, in order, for one too large to hold whole. A change under
 * the read fails it rather than starting over, since the pieces before it were handed on already.
 */
export async function streamResource(
    read: ReadPiece,
    resource: ByteResource,
    accept: AcceptPiece,
    options: Pick<ReadResourceOptions, 'chunkBytes' | 'piecesInFlight'> = {}
): Promise<void> {
    const chunkBytes = Math.min(options.chunkBytes ?? BYTES_CHUNK_MAX, BYTES_CHUNK_MAX);
    const first = await read({ resource, offset: 0, length: chunkBytes });
    if (!(await readPieces(read, resource, first, chunkBytes, accept, options))) {
        throw new Error(i18next.t('machines:file.changed'));
    }
}

/* Hands on every piece from `first` on, in order; false when the resource changed under the read. */
async function readPieces(
    read: ReadPiece,
    resource: ByteResource,
    first: BytesPiece,
    chunkBytes: number,
    accept: AcceptPiece,
    options: ReadResourceOptions
): Promise<boolean> {
    // Three binary replies fit below the daemon's 1 MiB output gate. Base64 leaves room for only two.
    const limit = first.binary ? 3 : 2;
    const inFlight = Math.max(1, Math.min(options.piecesInFlight ?? limit, limit));
    const queue: Array<{ offset: number; piece: Promise<BytesPiece> }> = [];
    let offset = 0;
    let piece = first;
    for (;;) {
        options.signal?.throwIfAborted();
        if (
            piece.version !== first.version ||
            piece.offset !== offset ||
            piece.size !== first.size ||
            piece.mime !== first.mime ||
            piece.bytes.length > first.size - offset
        ) {
            await Promise.allSettled(queue.map((pending) => pending.piece));
            return false;
        }
        await accept(piece.bytes, offset);
        offset += piece.bytes.length;
        if (offset >= first.size) {
            return true;
        }
        if (piece.bytes.length === 0) {
            throw new Error(i18next.t('machines:file.emptyPiece'));
        }
        if (queue[0] !== undefined && queue[0].offset !== offset) {
            // A short piece leaves the ones already asked for at the wrong offsets, so the read goes on from here.
            await Promise.allSettled(queue.map((pending) => pending.piece));
            queue.length = 0;
        }
        options.signal?.throwIfAborted();
        const last = queue.at(-1);
        let next = last === undefined ? offset : last.offset + chunkBytes;
        while (queue.length < inFlight && next < first.size) {
            const pending = read({ resource, offset: next, length: chunkBytes });
            // A piece left behind by a failure or a restart may still reject, and nobody waits on it any more.
            pending.catch(() => undefined);
            queue.push({ offset: next, piece: pending });
            next += chunkBytes;
        }
        piece = await queue.shift()!.piece;
    }
}
