import { describe, expect, test } from 'bun:test';
import { EndpointChangedEventSchema, EndpointInfoSchema, EndpointSetIdentityPayloadSchema, EndpointSettingsSchema } from './auth.ts';
import { MACHINE_SETTING_KEYS, isOwnerOnlySetting, isOwnerSeenSetting } from './machine-settings.ts';

const SWITCHES = [
    'agentsDeleteAnyView',
    'reachOpenProjects',
    'steerMessages',
    'streamingAllowed',
    'devicesOpenLocalServers',
    'resumeAtReset',
    'visualReplies',
    'promptSuggestions',
    'textModel',
    'keepAwake',
    'keepAwakeOnBattery',
    'keepAwakeDisplay',
    'keepAwakeLidClosed',
    'broker',
    'lanDoor',
    'worktreeRoot',
    'terminalShell',
    'usageStats'
];

describe('the machine settings table', () => {
    test('sets the fields a client has always been able to set, and no more', () => {
        expect(Object.keys(EndpointSettingsSchema.shape).toSorted()).toEqual(SWITCHES.toSorted());
        expect(Object.keys(EndpointSetIdentityPayloadSchema.shape).toSorted()).toEqual(['icon', 'name', ...SWITCHES].toSorted());
    });

    test('tells every client of a setting but the two only the owner sees', () => {
        const settings = (shape: Record<string, unknown>): string[] =>
            Object.keys(shape).filter((key) => (MACHINE_SETTING_KEYS as readonly string[]).includes(key));

        expect(settings(EndpointInfoSchema.shape).toSorted()).toEqual([...SWITCHES, 'nodeSizes', 'startFolder'].toSorted());
        expect(settings(EndpointChangedEventSchema.shape).toSorted()).toEqual(
            [...SWITCHES.filter((key) => key !== 'worktreeRoot' && key !== 'terminalShell'), 'nodeSizes', 'startFolder'].toSorted()
        );
    });

    test('refuses the owner-only settings to other clients and keeps two of them from the event', () => {
        expect(MACHINE_SETTING_KEYS.filter(isOwnerOnlySetting).toSorted()).toEqual(['devicesOpenLocalServers', 'terminalShell', 'usageStats', 'worktreeRoot']);
        expect(MACHINE_SETTING_KEYS.filter(isOwnerSeenSetting).toSorted()).toEqual(['terminalShell', 'worktreeRoot']);
    });
});
