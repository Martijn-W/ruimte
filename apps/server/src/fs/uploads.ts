import { randomUUID } from 'node:crypto';
import { CodedError } from '@adecore/agents';
import { FS_WRITE_MAX_BYTES, FS_WRITE_PIECE_BYTES } from '@ruimte/contracts';
import type { Timers } from '../timers.ts';

type UploadErrorCode = 'upload-gone' | 'upload-invalid' | 'upload-incomplete' | 'not-text';

class UploadError extends CodedError<UploadErrorCode> {}

/*
 * A client holds at most this many uploads per pool, and a new one pushes out its oldest of that pool past it. Pushing out
 * is for an upload a client left behind; pools keep a batch of one kind from pushing out another, such as a save in the
 * editor while an extension writes bytes.
 */
const MAX_UPLOADS_PER_CLIENT = 4;

/* What one client's unfinished uploads of one pool may hold in memory together; a new one pushes out its oldest until it fits. */
export const MAX_UPLOAD_BYTES_PER_CLIENT = 2 * FS_WRITE_MAX_BYTES;

/* An upload that heard nothing for this long is gone, so a client that stopped halfway costs nothing for long. */
export const UPLOAD_IDLE_MS = 2 * 60_000;

interface Upload<Target> {
    readonly clientId: string;
    readonly pool: string;
    readonly target: Target;
    readonly bytes: Uint8Array;
    readonly pieces: Map<number, number>;
    stopTimer: () => void;
}

/*
 * Bytes on their way in pieces, held in memory so a save that never finishes leaves the file and the disk alone. The store
 * hands back the bytes as they came; whether they are text is for the commit of a text upload to say, so a byte upload is
 * never decoded. The target says where they go, and its owner checks it again at the commit.
 */
export class Uploads<Target> {
    private readonly uploads = new Map<string, Upload<Target>>();
    private readonly timers: Timers;
    private readonly poolOf: (target: Target) => string;

    constructor(timers: Timers, poolOf: (target: Target) => string) {
        this.timers = timers;
        this.poolOf = poolOf;
    }

    start(clientId: string, size: number, target: Target): string {
        const uploadId = randomUUID();
        const pool = this.poolOf(target);
        const upload: Upload<Target> = { clientId, pool, target, bytes: new Uint8Array(size), pieces: new Map(), stopTimer: () => undefined };

        this.makeRoom(clientId, pool, size);
        this.uploads.set(uploadId, upload);
        this.keepAlive(uploadId, upload);

        return uploadId;
    }

    /* The target a piece belongs to is checked at the start and at the commit; this holds only the bytes. */
    piece(clientId: string, uploadId: string, offset: number, data: string): void {
        const upload = this.ownUpload(clientId, uploadId);
        const piece = Buffer.from(data, 'base64');

        if (
            !Number.isSafeInteger(offset) ||
            offset < 0 ||
            piece.byteLength === 0 ||
            piece.byteLength > FS_WRITE_PIECE_BYTES ||
            offset + piece.byteLength > upload.bytes.byteLength
        ) {
            throw new UploadError('upload-invalid', 'That piece does not fit the upload');
        }

        for (const [start, length] of upload.pieces) {
            if (offset === start && piece.byteLength === length && piece.equals(upload.bytes.subarray(start, start + length))) {
                this.keepAlive(uploadId, upload);
                return;
            }

            if (offset < start + length && start < offset + piece.byteLength) {
                throw new UploadError('upload-invalid', 'That piece overlaps bytes already received');
            }
        }

        upload.bytes.set(piece, offset);
        upload.pieces.set(offset, piece.byteLength);
        this.keepAlive(uploadId, upload);
    }

    /* Ends the upload whatever comes of it: a commit that fails starts over from the start. */
    finish(clientId: string, uploadId: string): { target: Target; bytes: Uint8Array } {
        const upload = this.ownUpload(clientId, uploadId);

        this.forget(uploadId);

        const received = [...upload.pieces.values()].reduce((total, length) => total + length, 0);

        if (received !== upload.bytes.byteLength) {
            throw new UploadError('upload-incomplete', 'Part of that upload did not arrive');
        }

        return { target: upload.target, bytes: upload.bytes };
    }

    abort(clientId: string, uploadId: string): void {
        if (this.uploads.get(uploadId)?.clientId === clientId) {
            this.forget(uploadId);
        }
    }

    /* The client went, and nobody else may finish what it started. */
    drop(clientId: string): void {
        for (const [uploadId, upload] of this.uploads) {
            if (upload.clientId === clientId) {
                this.forget(uploadId);
            }
        }
    }

    /* The bytes a client's unfinished uploads hold. */
    heldBy(clientId: string): number {
        let held = 0;

        for (const upload of this.uploads.values()) {
            if (upload.clientId === clientId) {
                held += upload.bytes.byteLength;
            }
        }

        return held;
    }

    private makeRoom(clientId: string, pool: string, size: number): void {
        // The map keeps the order of the starts, so a client's own come oldest first.
        const own = [...this.uploads].filter(([, upload]) => upload.clientId === clientId && upload.pool === pool);
        let count = own.length;
        let held = own.reduce((total, [, upload]) => total + upload.bytes.byteLength, 0);

        for (const [uploadId, upload] of own) {
            if (count < MAX_UPLOADS_PER_CLIENT && held + size <= MAX_UPLOAD_BYTES_PER_CLIENT) {
                break;
            }

            this.forget(uploadId);
            count -= 1;
            held -= upload.bytes.byteLength;
        }
    }

    private keepAlive(uploadId: string, upload: Upload<Target>): void {
        upload.stopTimer();
        upload.stopTimer = this.timers.set(() => this.forget(uploadId), UPLOAD_IDLE_MS);
    }

    private forget(uploadId: string): void {
        this.uploads.get(uploadId)?.stopTimer();
        this.uploads.delete(uploadId);
    }

    private ownUpload(clientId: string, uploadId: string): Upload<Target> {
        const upload = this.uploads.get(uploadId);

        if (upload === undefined || upload.clientId !== clientId) {
            throw new UploadError('upload-gone', 'That upload is no longer here. Save again.');
        }

        return upload;
    }
}

/* The bytes of a text upload as the text they have to be. */
export function uploadedText(bytes: Uint8Array): string {
    try {
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        throw new UploadError('not-text', 'That upload is not UTF-8 text');
    }
}
