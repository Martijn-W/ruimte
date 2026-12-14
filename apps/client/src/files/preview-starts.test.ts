import { expect, test } from 'bun:test';
import { createPreviewStarts } from './preview-starts';

test('one preview starts immediately and the others keep starting on successive frames', () => {
    const frames: Array<() => void> = [];
    const start = createPreviewStarts((frame) => frames.push(frame));
    const opened: string[] = [];

    start(() => opened.push('first'));
    const cancel = start(() => opened.push('gone'));
    start(() => opened.push('second'));
    start(() => opened.push('third'));
    cancel();
    expect(opened).toEqual(['first']);

    frames.shift()!();
    expect(opened).toEqual(['first', 'second']);
    frames.shift()!();
    expect(opened).toEqual(['first', 'second', 'third']);

    frames.shift()!();
    expect(frames).toHaveLength(0);
    start(() => opened.push('later'));
    expect(opened.at(-1)).toBe('later');
});
