import { describe, expect, test } from 'bun:test';
import {
    LIVE_STREAM_FRAME_HEADER_BYTES,
    LIVE_STREAM_MAGIC,
    LIVE_STREAM_MAX_FRAME_BYTES,
    LiveStreamDecoder,
    encodeLiveStreamFrame,
    h264KeyFrame,
    hevcKeyFrame
} from './live-stream.ts';

describe('hevcKeyFrame', () => {
    test('recognizes IRAP units in three and four byte Annex-B framing', () => {
        expect(hevcKeyFrame(new Uint8Array([0, 0, 0, 1, 19 << 1, 1]))).toBe(true);
        expect(hevcKeyFrame(new Uint8Array([0, 0, 1, 21 << 1, 1, 2]))).toBe(true);
        expect(hevcKeyFrame(new Uint8Array([0, 0, 0, 1, 1 << 1, 1]))).toBe(false);
    });
});

describe('h264KeyFrame', () => {
    test('recognizes an access unit that opens with its parameter sets', () => {
        const keyFrame = new Uint8Array([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x2a, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 1, 0x65, 0x88]);

        expect(h264KeyFrame(keyFrame)).toBe(true);
    });

    test('recognizes an IDR slice on its own and passes over a delta slice', () => {
        expect(h264KeyFrame(new Uint8Array([0, 0, 1, 0x65, 0x88, 0x84]))).toBe(true);
        expect(h264KeyFrame(new Uint8Array([0, 0, 0, 1, 0x41, 0x9a, 0x02]))).toBe(false);
        expect(h264KeyFrame(new Uint8Array([0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x41, 0x9a]))).toBe(false);
    });
});

describe('LiveStreamDecoder', () => {
    test('a reused input buffer cannot change a partial header or an earlier frame', () => {
        const frames = [0, 3, 0, 15].map((length, sequence) => ({ sequence, width: 7, height: 8, data: new Uint8Array(length).fill(sequence) }));
        const bytes = Uint8Array.from([...LIVE_STREAM_MAGIC, ...frames.flatMap((frame) => [...encodeLiveStreamFrame(frame)])]);

        for (let size = 1; size <= bytes.length; size++) {
            const decoder = new LiveStreamDecoder();
            const scratch = new Uint8Array(size);
            const decoded = [];

            for (let index = 0; index < bytes.length; index += size) {
                const piece = bytes.subarray(index, index + size);
                scratch.set(piece);
                decoded.push(...decoder.push(scratch.subarray(0, piece.length)));
                scratch.fill(0);
            }

            expect(decoded).toEqual(frames);
        }
    });

    test('rejects an oversized frame as soon as its header is complete', () => {
        const decoder = new LiveStreamDecoder();
        const header = new Uint8Array(LIVE_STREAM_FRAME_HEADER_BYTES);
        new DataView(header.buffer).setUint32(0, LIVE_STREAM_MAX_FRAME_BYTES + 1);
        decoder.push(LIVE_STREAM_MAGIC);
        decoder.push(header.subarray(0, 3));

        expect(() => decoder.push(header.subarray(3))).toThrow('too large');
    });

    test('decodes frames split across arbitrary transport chunks', () => {
        const encoded = encodeLiveStreamFrame({ sequence: 17, width: 640, height: 360, data: new Uint8Array([1, 2, 3, 4]) });
        const bytes = new Uint8Array(LIVE_STREAM_MAGIC.byteLength + encoded.byteLength);
        bytes.set(LIVE_STREAM_MAGIC);
        bytes.set(encoded, LIVE_STREAM_MAGIC.byteLength);
        const decoder = new LiveStreamDecoder();

        expect(decoder.push(bytes.slice(0, 5))).toEqual([]);
        expect(decoder.push(bytes.slice(5, 13))).toEqual([]);
        expect(decoder.push(bytes.slice(13))).toEqual([{ sequence: 17, width: 640, height: 360, data: new Uint8Array([1, 2, 3, 4]) }]);
    });

    test('rejects an unknown stream preamble', () => {
        const decoder = new LiveStreamDecoder();
        expect(() => decoder.push(new Uint8Array(8))).toThrow('Unknown live stream format');
    });
});
