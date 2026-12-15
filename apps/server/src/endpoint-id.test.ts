import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE_SIZE } from '@ruimte/contracts';
import { verifySignature } from '@ruimte/pulsar/verify-node';
import { LENT_NOTHING, NO_SETTING_PORTS } from './endpoint-id-test-helpers.ts';
import { readOrCreateEndpointIdentity as readIdentity } from './endpoint-id.ts';
import type { SettingPorts } from './machine-settings.ts';

let home: string;

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'ruimte-endpoint-id-'));
});

afterEach(async () => {
    await rm(home, { recursive: true, force: true });
});

/* The identity of a home, lent what the daemon would lend it unless a test lends something of its own. */
function readOrCreateEndpointIdentity(folder: string, defaultName?: string, ports: Partial<SettingPorts> = {}) {
    return readIdentity(folder, defaultName, () => ({ ...NO_SETTING_PORTS, ...ports }));
}

async function readWritten(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(join(home, 'endpoint.json'), 'utf8')) as Record<string, unknown>;
}

describe('readOrCreateEndpointIdentity', () => {
    test('a text model survives a restart, is announced to other clients and resets explicitly to Automatic', async () => {
        const identity = await readOrCreateEndpointIdentity(home);
        const choice = { provider: 'codex', model: 'small', account: 'work' };
        const changes: unknown[] = [];
        identity.subscribe('other-client', (event) => changes.push(event));
        expect(identity.textModel).toBeNull();
        await identity.setSwitches({ textModel: choice });
        expect((await readOrCreateEndpointIdentity(home)).textModel).toEqual(choice);
        expect(changes.at(-1)).toMatchObject({ event: 'endpoint.changed', payload: { textModel: choice } });
        await identity.setSwitches({ visualReplies: false });
        expect(identity.textModel).toEqual(choice);
        await identity.setSwitches({ textModel: null });
        expect((await readOrCreateEndpointIdentity(home)).textModel).toBeNull();
        expect(changes.at(-1)).toMatchObject({ payload: { textModel: null } });
    });

    test('mints an id and a key pair once and answers with the same ones after that', async () => {
        const first = await readOrCreateEndpointIdentity(home);
        expect(first.id.length).toBeGreaterThan(8);
        const again = await readOrCreateEndpointIdentity(home);
        expect(again.id).toBe(first.id);
        expect(again.publicKey).toBe(first.publicKey);
        expect(verifySignature(first.publicKey, 'hello', again.sign('hello'))).toBe(true);

        const written = await readWritten();
        expect(written.version).toBe(1);
        expect(written.id).toBe(first.id);
        expect(written.privateKey).toContain('PRIVATE KEY');
    });

    test('a home from before the key pair keeps its id and only gains the key', async () => {
        await writeFile(join(home, 'endpoint.json'), JSON.stringify({ version: 1, id: 'minted-earlier' }));
        const identity = await readOrCreateEndpointIdentity(home);
        expect(identity.id).toBe('minted-earlier');
        expect(verifySignature(identity.publicKey, 'x', identity.sign('x'))).toBe(true);
        expect((await readOrCreateEndpointIdentity(home)).publicKey).toBe(identity.publicKey);
    });

    test('a name and an icon go into the file and come back after a restart', async () => {
        const identity = await readOrCreateEndpointIdentity(home, 'the-hostname');
        await identity.setIdentity('Studio', { kind: 'lucide', value: 'server' });
        expect(identity.label).toBe('Studio');
        expect(identity.nameSource).toBe('chosen');

        const written = await readWritten();
        // Still version 1: an older daemon reading this file has to keep the id rather than mint one.
        expect(written.version).toBe(1);
        expect(written.name).toBe('Studio');
        // The key pair is written back with it, or the machine would have to pair again.
        expect(written.privateKey).toContain('PRIVATE KEY');

        const restarted = await readOrCreateEndpointIdentity(home, 'the-hostname');
        expect(restarted.id).toBe(identity.id);
        expect(restarted.label).toBe('Studio');
        expect(restarted.icon).toEqual({ kind: 'lucide', value: 'server' });
    });

    test.each([
        ['empty, as a power cut leaves it', ''],
        ['cut off halfway', '{"version":1,"id":"minted-earlier","publicKey":"-----BEGIN'],
        ['from a version this one does not read', '{"version":2,"id":"minted-later"}']
    ])('a file that will not read, %s, is set aside rather than minted over', async (_case, text) => {
        await writeFile(join(home, 'endpoint.json'), text);

        const minted = await readOrCreateEndpointIdentity(home);

        const aside = (await readdir(home)).filter((name) => name.startsWith('endpoint.json.corrupt-'));
        expect(aside).toHaveLength(1);
        expect(await readFile(join(home, aside[0]!), 'utf8')).toBe(text);
        expect((await readOrCreateEndpointIdentity(home)).id).toBe(minted.id);
    });

    test('clearing the name hands the machine back to the one it starts with', async () => {
        const identity = await readOrCreateEndpointIdentity(home, 'the-hostname');
        await identity.setIdentity('Studio', { kind: 'lucide', value: 'monitor' });
        await identity.setIdentity(null, null);
        expect(identity.label).toBe('the-hostname');
        expect(identity.nameSource).toBe('default');

        const written = await readWritten();
        expect(written.name).toBeUndefined();
        expect(written.icon).toBeUndefined();
    });

    test('every connected client hears the new name, and one that left hears nothing', async () => {
        const identity = await readOrCreateEndpointIdentity(home, 'the-hostname');
        const first: unknown[] = [];
        const second: unknown[] = [];
        identity.subscribe('c1', (event) => first.push(event));
        const unsubscribe = identity.subscribe('c2', (event) => second.push(event));

        await identity.setIdentity('Studio', null);
        expect(first).toEqual([
            {
                event: 'endpoint.changed',
                payload: {
                    id: identity.id,
                    label: 'Studio',
                    nameSource: 'chosen',
                    icon: null,
                    agentsDeleteAnyView: false,
                    reachOpenProjects: false,
                    steerMessages: false,
                    streamingAllowed: true,
                    devicesOpenLocalServers: true,
                    resumeAtReset: false,
                    visualReplies: true,
                    promptSuggestions: false,
                    textModel: null,
                    keepAwake: 'off',
                    keepAwakeOnBattery: false,
                    keepAwakeDisplay: false,
                    keepAwakeLidClosed: false,
                    ...LENT_NOTHING,
                    broker: { mode: 'default' },
                    lanDoor: true,
                    nodeSizes: {},
                    usageStats: true,
                    startFolder: ''
                }
            }
        ]);
        expect(second).toHaveLength(1);

        unsubscribe();
        await identity.setIdentity('Studio again', null);
        expect(first).toHaveLength(2);
        expect(second).toHaveLength(1);
    });

    // A switch is stored only away from its default, and a rename leaves it where it stands.
    test.each([
        { key: 'reachOpenProjects', fallback: false, change: true, set: 'setSwitches' },
        { key: 'streamingAllowed', fallback: true, change: false, set: 'setIdentity' }
    ] as const)(
        '$key starts at $fallback, survives a restart once changed and writes nothing when back at the default',
        async ({ key, fallback, change, set }) => {
            const identity = await readOrCreateEndpointIdentity(home, 'the-hostname');
            const apply = async (patch: Record<string, boolean>): Promise<void> => {
                if (set === 'setSwitches') {
                    await identity.setSwitches(patch);
                } else {
                    await identity.setIdentity(null, null, patch);
                }
            };
            expect(identity[key]).toBe(fallback);

            await apply({ [key]: change });
            expect((await readOrCreateEndpointIdentity(home, 'the-hostname'))[key]).toBe(change);
            expect((await readWritten())[key]).toBe(change);
            await identity.setIdentity('Studio', null);
            expect(identity[key]).toBe(change);

            await apply({ [key]: fallback });
            expect((await readWritten())[key]).toBeUndefined();
        }
    );

    test('a node size is stored only for a kind a person changed, survives a restart and resets to the built-in size', async () => {
        const identity = await readOrCreateEndpointIdentity(home, 'the-hostname');
        expect(identity.nodeSizes).toEqual({});
        expect(identity.nodeSize('terminal')).toEqual(NODE_SIZE.terminal);
        const heard: unknown[] = [];
        identity.subscribe('client', (event) => heard.push(event));

        await identity.setNodeSize('terminal', { w: 800, h: 480 });
        await identity.setNodeSize('note', { w: 400, h: 320 });
        const again = await readOrCreateEndpointIdentity(home, 'the-hostname');
        expect(again.nodeSize('terminal')).toEqual({ w: 800, h: 480 });
        expect(again.nodeSize('chat')).toEqual(NODE_SIZE.chat);
        expect(heard.at(-1)).toMatchObject({ event: 'endpoint.changed', payload: { nodeSizes: { terminal: { w: 800, h: 480 }, note: { w: 400, h: 320 } } } });

        await identity.setNodeSize('terminal', null);
        await identity.setNodeSize('note', null);
        expect(identity.nodeSize('terminal')).toEqual(NODE_SIZE.terminal);
        const written = await readWritten();
        expect(written.nodeSizes).toBeUndefined();
    });

    test('a node size that will not read costs only its own kind, and a kind this version does not know is left out', async () => {
        const identity = await readOrCreateEndpointIdentity(home, 'the-hostname');
        const written = await readWritten();
        const nodeSizes = { terminal: { w: 640, h: 400 }, chat: { w: 10, h: 400 }, note: { w: 320.5, h: 240 }, hologram: { w: 640, h: 400 } };
        await writeFile(join(home, 'endpoint.json'), JSON.stringify({ ...written, nodeSizes }));
        const again = await readOrCreateEndpointIdentity(home, 'the-hostname');
        expect(again.id).toBe(identity.id);
        expect(again.nodeSizes).toEqual({ terminal: { w: 640, h: 400 } });
    });

    test('a start folder is trimmed, survives a restart, and empty clears it from the file', async () => {
        const identity = await readOrCreateEndpointIdentity(home, 'the-hostname');
        expect(identity.startFolder).toBe('');
        const heard: unknown[] = [];
        identity.subscribe('client', (event) => heard.push(event));

        await identity.setStartFolder('  D:\\Work ');
        expect(identity.startFolder).toBe('D:\\Work');
        expect((await readWritten()).startFolder).toBe('D:\\Work');
        expect(heard.at(-1)).toMatchObject({ event: 'endpoint.changed', payload: { startFolder: 'D:\\Work' } });
        expect((await readOrCreateEndpointIdentity(home, 'the-hostname')).startFolder).toBe('D:\\Work');

        await identity.setStartFolder('');
        expect(identity.startFolder).toBe('');
        expect((await readWritten()).startFolder).toBeUndefined();
        expect(heard.at(-1)).toMatchObject({ payload: { startFolder: '' } });
    });

    test('a switch set on its own keeps the name and icon, and an announcement carries the closed-lid rule as described', async () => {
        let rule = false;
        const identity = await readOrCreateEndpointIdentity(home, 'the-hostname', {
            describe: () => ({ ...NO_SETTING_PORTS.describe(), keepAwakeLidRule: rule })
        });
        await identity.setIdentity('Studio', { kind: 'lucide', value: 'server' });
        const heard: unknown[] = [];
        identity.subscribe('c1', (event) => heard.push(event));

        await identity.setSwitches({ keepAwakeLidClosed: true });
        expect([identity.label, identity.icon, identity.keepAwakeLidClosed]).toEqual(['Studio', { kind: 'lucide', value: 'server' }, true]);
        rule = true;
        identity.announce();
        expect(heard).toMatchObject([
            { event: 'endpoint.changed', payload: { label: 'Studio', keepAwakeLidClosed: true, keepAwakeLidRule: false } },
            { event: 'endpoint.changed', payload: { label: 'Studio', keepAwakeLidClosed: true, keepAwakeLidRule: true } }
        ]);
    });

    test('the broker setting survives a restart, is applied before clients hear it, and a default one is not written', async () => {
        const applied: string[] = [];
        const identity = await readOrCreateEndpointIdentity(home, 'the-hostname', {
            brokerChanged: async () => {
                applied.push(identity.broker.mode);
            }
        });
        expect(identity.broker).toEqual({ mode: 'default' });
        const events: unknown[] = [];
        identity.subscribe('c1', (event) => events.push(event));

        await identity.setIdentity(null, null, { broker: { mode: 'off' } });
        expect(applied).toEqual(['off']);
        expect(events.at(-1)).toMatchObject({ payload: { broker: { mode: 'off' }, brokerUrl: null, brokerFixed: false } });
        expect((await readOrCreateEndpointIdentity(home, 'the-hostname')).broker).toEqual({ mode: 'off' });

        await identity.setIdentity('Studio', null);
        expect(applied).toEqual(['off']);

        await identity.setIdentity(null, null, { broker: { mode: 'default' } });
        const written = await readWritten();
        expect(written.broker).toBeUndefined();
    });

    test('a broker setting that will not read falls back to the default', async () => {
        const identity = await readOrCreateEndpointIdentity(home, 'the-hostname');
        await identity.persist();
        const path = join(home, 'endpoint.json');
        const file = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
        await writeFile(path, JSON.stringify({ ...file, broker: { mode: 'custom', url: 'http://nope' } }));
        const again = await readOrCreateEndpointIdentity(home, 'the-hostname');
        expect(again.id).toBe(identity.id);
        expect(again.broker).toEqual({ mode: 'default' });
    });

    test('a name or an icon that will not read is dropped, and the machine keeps its id', async () => {
        const identity = await readOrCreateEndpointIdentity(home, 'the-hostname');
        const written = await readWritten();
        await writeFile(join(home, 'endpoint.json'), JSON.stringify({ ...written, name: '', icon: { kind: 'nonsense', value: 'x' } }));

        const read = await readOrCreateEndpointIdentity(home, 'the-hostname');
        expect(read.id).toBe(identity.id);
        expect(read.publicKey).toBe(identity.publicKey);
        expect(read.label).toBe('the-hostname');
        expect(read.icon).toBeNull();
    });

    test('creates the home directory when the daemon has never written there', async () => {
        const fresh = join(home, 'nested', 'home');
        const minted = await readOrCreateEndpointIdentity(fresh);
        expect(await readFile(join(fresh, 'endpoint.json'), 'utf8')).toContain(minted.id);
    });
});
