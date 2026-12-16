import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { CodedError } from '@adecore/agents';
import { BYTES_READ_MAX_BYTES, type BytesReadHeader, type FsReadBytesPayload } from '@ruimte/contracts';
import { realOrNull } from '../disk/real-path.ts';
import { assertOpenGround, realRoots, rootOf, type WriteBoundary } from './write.ts';

type ReadBytesErrorCode = 'not-found' | 'not-a-file' | 'too-large' | 'conflict' | 'bad-offset';

class ReadBytesError extends CodedError<ReadBytesErrorCode> {}

/* A file as one state of it: a piece that names another belongs to a file that was swapped or written in between. */
function versionOf(info: { dev: number; ino: number; mtimeMs: number; size: number }): string {
    return `${info.dev}-${info.ino}-${info.mtimeMs}-${info.size}`;
}

function openFailure(e: unknown, path: string): unknown {
    const code = (e as NodeJS.ErrnoException).code;

    if (code === 'ENOENT') {
        return new ReadBytesError('not-found', `${path} is not there`);
    }

    // The real path was a file a moment ago; a link in its place now is a swap, never one to follow.
    if (code === 'ELOOP') {
        return new ReadBytesError('conflict', `${path} changed while it was read`);
    }

    return e;
}

/*
 * One piece of a regular file under `boundary`, judged on its real path, so a symlink inside the project reads only what
 * lies inside it too, and never `.git` or `.ruimte`. The piece reads from the file it opened, without following a link
 * swapped in and without waiting on a pipe, and every piece looks again, so the daemon holds nothing between two.
 */
export async function readBytesWithin(
    payload: FsReadBytesPayload,
    boundary: WriteBoundary,
    noFollow: number = constants.O_NOFOLLOW ?? 0
): Promise<BytesReadHeader & { bytes: Uint8Array }> {
    const real = await realOrNull(payload.path);

    if (real === null) {
        throw new ReadBytesError('not-found', `${payload.path} is not there`);
    }

    assertOpenGround(rootOf(await realRoots(boundary), real, payload.path), real, payload.path, 'read');

    const handle = await open(real, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | noFollow).catch((e: unknown) => {
        throw openFailure(e, payload.path);
    });

    try {
        const info = await handle.stat();

        if (!info.isFile()) {
            throw new ReadBytesError('not-a-file', `${payload.path} is not a file`);
        }

        if (info.size > BYTES_READ_MAX_BYTES) {
            throw new ReadBytesError('too-large', `${payload.path} is larger than ${BYTES_READ_MAX_BYTES} bytes`);
        }

        const version = versionOf(info);

        if (payload.version !== undefined && payload.version !== version) {
            throw new ReadBytesError('conflict', `${payload.path} changed while it was read`);
        }

        if (payload.offset > info.size) {
            throw new ReadBytesError('bad-offset', `Offset ${payload.offset} is past the end of a file of ${info.size} bytes`);
        }

        const bytes = new Uint8Array(Math.min(payload.length, info.size - payload.offset));
        let filled = 0;

        while (filled < bytes.byteLength) {
            const { bytesRead } = await handle.read(bytes, filled, bytes.byteLength - filled, payload.offset + filled);

            if (bytesRead === 0) {
                throw new ReadBytesError('conflict', `${payload.path} changed while it was read`);
            }

            filled += bytesRead;
        }

        return { mime: Bun.file(real).type || 'application/octet-stream', size: info.size, version, offset: payload.offset, bytes };
    } finally {
        await handle.close();
    }
}
