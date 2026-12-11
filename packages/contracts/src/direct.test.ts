import { describe, expect, test } from 'bun:test';
import {
    BinaryFrameAssembler,
    channelBinding,
    decodeStreamPayload,
    DeflatedFrameAssembler,
    DIRECT_PIECE_CHARS,
    DIRECT_STREAM_COMPRESSION,
    DIRECT_STREAM_MAX_BYTES,
    DIRECT_STREAM_PAYLOAD_MAX_BYTES,
    DirectProofFrameSchema,
    encodeStreamPayload,
    FrameAssembler,
    isBinaryPiece,
    isDeflatedPiece,
    isStreamPiece,
    sdpFingerprints,
    splitBinaryFrame,
    splitDeflatedFrame,
    splitFrame,
    splitStreamFrame,
    StreamFrameAssembler
} from './direct.ts';

function reassemble(pieces: string[], maxChars = Number.MAX_SAFE_INTEGER): string[] {
    const assembler = new FrameAssembler();
    const frames: string[] = [];
    for (const piece of pieces) {
        const result = assembler.push(piece, maxChars);
        if (result.kind === 'frame') {
            frames.push(result.frame);
        }
    }
    return frames;
}

describe('splitFrame', () => {
    test.each([0, 1, 1.5, NaN])('rejects a piece size of %s before starting a split', (size) => {
        expect(() => splitFrame('💡', size)).toThrow(RangeError);
        expect(() => splitBinaryFrame(Uint8Array.of(42), size)).toThrow(RangeError);
    });

    test('a small frame is one piece', () => {
        expect(splitFrame('{"id":"1"}')).toEqual(['={"id":"1"}']);
    });

    test('a large frame comes back whole, and no piece is longer than the limit plus its mark', () => {
        const data = 'x'.repeat(DIRECT_PIECE_CHARS * 3 + 17);
        const pieces = splitFrame(data);
        expect(pieces).toHaveLength(4);
        expect(pieces.every((piece) => piece.length <= DIRECT_PIECE_CHARS + 1)).toBe(true);
        expect(reassemble(pieces)).toEqual([data]);
    });

    test('a surrogate pair on the edge of a piece stays in one piece', () => {
        const data = `${'a'.repeat(9)}\u{1F600}${'b'.repeat(10)}`;
        const pieces = splitFrame(data, 10);
        for (const piece of pieces) {
            // Encoding each piece on its own must not turn half a pair into a replacement character.
            expect(new TextDecoder().decode(new TextEncoder().encode(piece))).toBe(piece);
        }
        expect(reassemble(pieces)).toEqual([data]);
    });
});

describe('FrameAssembler', () => {
    test('a missing marker discards the unfinished frame', () => {
        const assembler = new FrameAssembler();

        expect(assembler.push('+first', 10).kind).toBe('partial');
        expect(assembler.push('?', 10).kind).toBe('invalid');
        expect(assembler.push('=next', 10)).toEqual({ kind: 'frame', frame: 'next' });
    });

    test('a frame past the limit is invalid and the next one starts clean', () => {
        const assembler = new FrameAssembler();
        expect(assembler.push('+aaaa', 6).kind).toBe('partial');
        expect(assembler.push('+aaaa', 6).kind).toBe('invalid');
        expect(assembler.push('=ok', 6)).toEqual({ kind: 'frame', frame: 'ok' });
    });

    test('a piece without a mark is invalid', () => {
        expect(new FrameAssembler().push('{"id":"1"}', 100).kind).toBe('invalid');
    });
});

describe('channelBinding', () => {
    const offer = 'v=0\r\na=fingerprint:SHA-256 ab:cd\r\nm=application 9\r\na=fingerprint:sha-256 AB:CD\r\n';
    const answer = 'v=0\r\na=fingerprint:sha-256 12:34\r\n';

    test('reads every fingerprint once, whatever its case', () => {
        expect(sdpFingerprints(offer)).toEqual(['sha-256 AB:CD']);
    });

    test('changes when either side announces another certificate', () => {
        const binding = channelBinding(offer, answer);
        expect(channelBinding(offer, answer)).toBe(binding);
        expect(channelBinding(offer.replaceAll('ab:cd', 'ef:01').replaceAll('AB:CD', 'EF:01'), answer)).not.toBe(binding);
        expect(channelBinding(offer, answer.replace('12:34', '56:78'))).not.toBe(binding);
        expect(channelBinding(answer, offer)).not.toBe(binding);
    });
});

test('a proof is either a key signature or a secret proof, nothing else', () => {
    expect(DirectProofFrameSchema.safeParse({ type: 'direct.key', challenge: 'c', publicKey: 'k', signature: 's' }).success).toBe(true);
    expect(DirectProofFrameSchema.safeParse({ type: 'direct.secret', challenge: 'c', proof: 'p' }).success).toBe(true);
    expect(DirectProofFrameSchema.safeParse({ type: 'direct.token', token: 't' }).success).toBe(false);
});

describe('binary pieces', () => {
    test('a wrong marker discards the unfinished frame', () => {
        const assembler = new BinaryFrameAssembler();

        expect(assembler.push(Uint8Array.of(1, 23), 10).kind).toBe('partial');
        expect(assembler.push(Uint8Array.of(3), 10).kind).toBe('invalid');
        expect(assembler.push(Uint8Array.of(2, 45), 10)).toEqual({ kind: 'frame', frame: Uint8Array.of(45) });
    });

    const reassembleBinary = (pieces: Uint8Array[], maxBytes = Number.MAX_SAFE_INTEGER): Uint8Array[] => {
        const assembler = new BinaryFrameAssembler();
        return pieces.flatMap((piece) => {
            const result = assembler.push(piece, maxBytes);
            return result.kind === 'frame' ? [result.frame] : [];
        });
    };

    test('a frame comes back whole, and no piece is longer than the limit', () => {
        const data = Uint8Array.from({ length: 100 }, (_, index) => index);
        const pieces = splitBinaryFrame(data, 16);
        expect(pieces).toHaveLength(7);
        expect(pieces.every((piece) => piece.byteLength <= 16)).toBe(true);
        expect(reassembleBinary(pieces)).toEqual([data]);
    });

    test('an empty frame is one piece', () => {
        expect(reassembleBinary(splitBinaryFrame(new Uint8Array()))).toEqual([new Uint8Array()]);
    });

    test('no binary piece reads as a text piece, and no text piece as a binary one', () => {
        expect(splitBinaryFrame(new Uint8Array([0x2b, 0x3d]), 2).every(isBinaryPiece)).toBe(true);
        expect(splitFrame('+=').map((piece) => isBinaryPiece(new TextEncoder().encode(piece)))).toEqual([false]);
    });

    test('a frame past the limit is invalid, and the next one reads again', () => {
        const assembler = new BinaryFrameAssembler();
        const [first] = splitBinaryFrame(new Uint8Array(20), 64);
        expect(assembler.push(first!, 10).kind).toBe('invalid');
        expect(assembler.push(splitBinaryFrame(new Uint8Array(5))[0]!, 10).kind).toBe('frame');
    });
});

describe('deflated pieces', () => {
    test('a frame comes back whole, and no piece is longer than the limit', () => {
        const data = Uint8Array.from({ length: 100 }, (_, index) => index);
        const pieces = splitDeflatedFrame(data, 16);
        expect(pieces.every((piece) => piece.byteLength <= 16)).toBe(true);
        const assembler = new DeflatedFrameAssembler();
        expect(pieces.map((piece) => assembler.push(piece, Number.MAX_SAFE_INTEGER)).at(-1)).toEqual({ kind: 'frame', frame: data });
    });

    test('a deflated piece is never read as a binary or a text piece, and neither is one of those as deflated', () => {
        const [deflated] = splitDeflatedFrame(new Uint8Array([0x2b]));
        expect(isDeflatedPiece(deflated!)).toBe(true);
        expect(isBinaryPiece(deflated!)).toBe(false);
        expect(new BinaryFrameAssembler().push(deflated!, 10).kind).toBe('invalid');
        expect(new DeflatedFrameAssembler().push(splitBinaryFrame(new Uint8Array([1]))[0]!, 10).kind).toBe('invalid');
        expect(isDeflatedPiece(new TextEncoder().encode(splitFrame('{}')[0]!))).toBe(false);
    });

    test('a proof may name the compression it reads, and one without still parses', () => {
        const proof = { type: 'direct.secret', challenge: 'c', proof: 'p' };
        expect(DirectProofFrameSchema.parse({ ...proof, compression: 'deflate-raw' }).compression).toBe('deflate-raw');
        expect(DirectProofFrameSchema.parse({ ...proof, compression: DIRECT_STREAM_COMPRESSION }).compression).toBe(DIRECT_STREAM_COMPRESSION);
        expect(DirectProofFrameSchema.parse(proof).compression).toBeUndefined();
    });
});

describe('stream pieces', () => {
    test('a stream frame comes back whole, and no piece is longer than the limit', () => {
        const data = Uint8Array.from({ length: 100 }, (_, index) => index);
        const pieces = splitStreamFrame(data, 16);
        expect(pieces.every((piece) => piece.byteLength <= 16)).toBe(true);
        const assembler = new StreamFrameAssembler();
        expect(pieces.map((piece) => assembler.push(piece, Number.MAX_SAFE_INTEGER)).at(-1)).toEqual({ kind: 'frame', frame: data });
    });

    test('a stream piece is disjoint from binary, stateless deflated and text pieces', () => {
        const [stream] = splitStreamFrame(new Uint8Array([0x2b]));
        const [deflated] = splitDeflatedFrame(new Uint8Array([0x2b]));
        const [binary] = splitBinaryFrame(new Uint8Array([0x2b]));
        expect(isStreamPiece(stream!)).toBe(true);
        expect(isBinaryPiece(stream!)).toBe(false);
        expect(isDeflatedPiece(stream!)).toBe(false);
        expect(isStreamPiece(deflated!)).toBe(false);
        expect(isStreamPiece(binary!)).toBe(false);
        expect(isStreamPiece(new TextEncoder().encode(splitFrame('{}')[0]!))).toBe(false);
        expect(new StreamFrameAssembler().push(deflated!, 10).kind).toBe('invalid');
        expect(new DeflatedFrameAssembler().push(stream!, 10).kind).toBe('invalid');
    });

    test('a stream frame carries the length of each text frame it holds and loses the sync-flush tail', () => {
        const body = Uint8Array.of(0x12, 0x34, 0x56);
        const flushed = Uint8Array.of(...body, 0x00, 0x00, 0xff, 0xff);

        for (const frameBytes of [
            [1],
            [127],
            [128],
            [16_383],
            [16_384],
            [DIRECT_STREAM_MAX_BYTES],
            [1, 127, 128, 16_384],
            Array.from({ length: 300 }, () => 200)
        ]) {
            const packed = encodeStreamPayload(flushed, frameBytes);
            expect(packed.byteLength).toBeLessThanOrEqual(DIRECT_STREAM_PAYLOAD_MAX_BYTES);
            expect(decodeStreamPayload(packed)).toEqual({ frameBytes, rawBytes: frameBytes.reduce((sum, bytes) => sum + bytes, 0), deflated: flushed });
        }
    });

    test('encodeStreamPayload refuses a chunk without the sync-flush tail, no frames, an empty frame and more than a stream frame holds', () => {
        const flushed = Uint8Array.of(0, 0, 0xff, 0xff);
        expect(() => encodeStreamPayload(Uint8Array.of(1, 2, 3, 4), [10])).toThrow();
        expect(() => encodeStreamPayload(flushed, [])).toThrow();
        expect(() => encodeStreamPayload(flushed, [0])).toThrow();
        expect(() => encodeStreamPayload(flushed, [-1])).toThrow();
        expect(() => encodeStreamPayload(flushed, [DIRECT_STREAM_MAX_BYTES + 1])).toThrow();
        expect(() => encodeStreamPayload(flushed, [DIRECT_STREAM_MAX_BYTES, 1])).toThrow();
    });

    test('decodeStreamPayload reads nothing from an empty, truncated, oversized or bodyless frame', () => {
        expect(decodeStreamPayload(new Uint8Array())).toBeNull();
        // No frames, and a count with no lengths after it.
        expect(decodeStreamPayload(Uint8Array.of(0x00, 0x03))).toBeNull();
        expect(decodeStreamPayload(Uint8Array.of(0x02, 0x05))).toBeNull();
        // A length that never ends, and one of zero.
        expect(decodeStreamPayload(Uint8Array.of(0x01, 0x80, 0x80, 0x80, 0x01, 0x03))).toBeNull();
        expect(decodeStreamPayload(Uint8Array.of(0x01, 0x00, 0x03))).toBeNull();
        // 65,537 bytes in one frame, and in two that pass the bound together.
        expect(decodeStreamPayload(Uint8Array.of(0x01, 0x81, 0x80, 0x04, 0x03))).toBeNull();
        expect(decodeStreamPayload(Uint8Array.of(0x02, 0x80, 0x80, 0x04, 0x01, 0x03))).toBeNull();
        // Lengths with no deflate bytes after them.
        expect(decodeStreamPayload(Uint8Array.of(0x01, 0x05))).toBeNull();
        expect(decodeStreamPayload(Uint8Array.of(0x01, 0x05, 0x03))).not.toBeNull();
    });
});
