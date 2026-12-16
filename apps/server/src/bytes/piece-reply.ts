import { promisify } from 'node:util';
import { deflateRaw } from 'node:zlib';
import {
    BYTES_COMPRESS_MIN_BYTES,
    encodeBytesReply,
    isCompressibleMime,
    type BytesEncoding,
    type BytesReadHeader,
    type BytesReadResult
} from '@ruimte/contracts';
import { BinaryReply } from '../dispatcher.ts';
import type { ClientConnection } from '../wire.ts';

const compressRaw = promisify(deflateRaw);

/*
 * A piece as `bytes.read` answers it, for every request that hands out pieces that way: one binary frame for a request that
 * set `binary` on a channel that carries one, deflated only over a network and only when that makes it smaller, and base64
 * in JSON otherwise.
 */
export async function pieceReply(
    asked: { binary?: boolean; acceptEncoding?: BytesEncoding },
    client: ClientConnection,
    header: BytesReadHeader,
    bytes: Uint8Array
): Promise<BytesReadResult | BinaryReply> {
    if (asked.binary === true && client.sendBinary) {
        // A client on this machine gains nothing from fewer bytes, so deflating for it only costs CPU on both ends.
        const overNetwork = (client.access?.reachability ?? 'loopback') !== 'loopback';

        if (overNetwork && asked.acceptEncoding === 'deflate-raw' && bytes.byteLength >= BYTES_COMPRESS_MIN_BYTES && isCompressibleMime(header.mime)) {
            const compressed = await compressRaw(bytes);

            if (compressed.byteLength < bytes.byteLength) {
                return new BinaryReply((id) => encodeBytesReply(id, { ...header, encoding: 'deflate-raw' }, compressed));
            }
        }

        return new BinaryReply((id) => encodeBytesReply(id, header, bytes));
    }

    return { ...header, data: Buffer.from(bytes).toString('base64') };
}
