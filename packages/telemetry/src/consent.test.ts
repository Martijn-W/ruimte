import { describe, expect, test } from 'bun:test';
import { doNotTrack, reportsIn } from './consent.ts';

describe('reportsIn', () => {
    test('reports only from a stamped release', () => {
        expect(reportsIn(true, { RUIMTE_TELEMETRY: '1' })).toBe(true);
        expect(reportsIn(false, { RUIMTE_TELEMETRY: '1' })).toBe(false);
        expect(reportsIn(true, {})).toBe(false);
    });

    test('reports nothing while DO_NOT_TRACK asks for it', () => {
        expect(reportsIn(true, { RUIMTE_TELEMETRY: '1', DO_NOT_TRACK: '1' })).toBe(false);
        expect(reportsIn(true, { RUIMTE_TELEMETRY: '1', DO_NOT_TRACK: 'true' })).toBe(false);
    });
});

describe('doNotTrack', () => {
    test('takes any value but empty, 0 or false as a no', () => {
        expect(['1', 'yes', 'TRUE', ' 1 '].map((value) => doNotTrack({ DO_NOT_TRACK: value }))).toEqual([true, true, true, true]);
        expect([undefined, '', '0', 'false', 'False'].map((value) => doNotTrack({ DO_NOT_TRACK: value }))).toEqual([false, false, false, false, false]);
    });
});
