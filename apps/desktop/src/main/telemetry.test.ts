import { expect, test } from 'bun:test';
import { telemetryBuild } from './telemetry';

test('a packaged release reports nothing while DO_NOT_TRACK is set', () => {
    expect(telemetryBuild({ RUIMTE_TELEMETRY: '1' }, true)).toBe(true);
    expect(telemetryBuild({ RUIMTE_TELEMETRY: '1', DO_NOT_TRACK: '1' }, true)).toBe(false);
    expect(telemetryBuild({ RUIMTE_TELEMETRY: '1' }, false)).toBe(false);
});
