import { FS_WRITE_PIECE_BYTES } from '@ruimte/contracts';
import { base64Of } from '@/base64';
import { fireAndForget, type Transport } from '@/transport-api/transport';

// As many as `bytes.read` has on their way: enough to fill a slow line, and never a queue a terminal waits behind.
const PIECES_IN_FLIGHT = 2;

/*
 * Sends the bytes of an upload the machine started, and aborts it on the machine when a piece fails or `between`, asked
 * before each piece, throws, so a write that stops halfway leaves the machine holding nothing for it.
 */
export async function uploadPieces(
    transport: Pick<Transport, 'request'>,
    uploadId: string,
    bytes: Uint8Array,
    between: () => void = () => undefined
): Promise<void> {
    let next = 0;

    const sendPieces = async (): Promise<void> => {
        while (next < bytes.byteLength) {
            between();

            const offset = next;

            next += FS_WRITE_PIECE_BYTES;
            await transport.request('fs.writePiece', { uploadId, offset, data: base64Of(bytes.subarray(offset, offset + FS_WRITE_PIECE_BYTES)) });
        }
    };

    try {
        await Promise.all(Array.from({ length: PIECES_IN_FLIGHT }, sendPieces));
    } catch (error) {
        void fireAndForget('fs.writeAbort', transport.request('fs.writeAbort', { uploadId }));

        throw error;
    }
}
