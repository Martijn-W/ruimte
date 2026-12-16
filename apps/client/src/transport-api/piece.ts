import type { BytesReadHeader, BytesReadPayload, FsReadBytesPayload } from '@ruimte/contracts';
import type { Transport } from './transport';

export function decodeBase64(data: string): Uint8Array<ArrayBuffer> {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

export interface BytesPiece extends BytesReadHeader {
    bytes: Uint8Array<ArrayBuffer>;
    /* A binary reply leaves room for more pieces on the same connection than base64 does. */
    binary?: true;
}

/* A piece as a binary reply where the transport reads those, and as base64 in JSON everywhere else. */
export async function readPiece(transport: Pick<Transport, 'request' | 'readBytes'>, payload: BytesReadPayload): Promise<BytesPiece> {
    if (transport.readBytes) {
        return transport.readBytes(payload);
    }

    const { data, ...header } = await transport.request('bytes.read', payload);

    return { ...header, bytes: decodeBase64(data) };
}

/* A piece of a file inside a folder, as `readPiece` reads one of a resource. */
export async function readFilePiece(transport: Pick<Transport, 'request' | 'readFileBytes'>, payload: FsReadBytesPayload): Promise<BytesPiece> {
    if (transport.readFileBytes) {
        return transport.readFileBytes(payload);
    }

    const { data, ...header } = await transport.request('fs.readBytes', payload);

    return { ...header, bytes: decodeBase64(data) };
}
