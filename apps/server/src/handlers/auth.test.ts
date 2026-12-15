import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodedError } from '@adecore/agents';
import { PROTOCOL_VERSION, type ServerFrame, type TextModelChoice } from '@ruimte/contracts';
import { machineRegistrationMessage, peerAccessRequestMessage } from '@ruimte/pulsar';
import { verifySignature } from '@ruimte/pulsar/verify-node';
import { AgentIntegrations } from '../agents/integrations.ts';
import { AuthStore, type StatementAdmission } from '../auth/auth-store.ts';
import { generateKeyPair } from '../auth/keys.ts';
import { admitClient } from '../auth/test-admit.ts';
import { Dispatcher } from '../dispatcher.ts';
import { NO_SETTING_PORTS } from '../endpoint-id-test-helpers.ts';
import { readOrCreateEndpointIdentity, type EndpointIdentity } from '../endpoint-id.ts';
import { PeerKey } from '../peer/giver/peer-key.ts';
import { ClosedLidError, DEFAULT_ADMIN_PROMPT } from '../power/closed-lid.ts';
import { MachineUpdates } from '../power/machine-update.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import type { ClientAccess, ClientConnection } from '../wire.ts';
import { authArea } from './auth.ts';

const worktreeRoot = tempHomes('ruimte-wt-root-');

let home: string;
let store: AuthStore;
let identity: EndpointIdentity;
let dispatcher: Dispatcher;
let lanDoorOpen: boolean;
let disconnected: string[];
let streamingChanges: boolean[];
let validatedTextModels: TextModelChoice[];
let refuseTextModel: boolean;
let keepAwakeChanges: number;
let lidRule: boolean;
let lidCancels: boolean;
let ruleRequests: { install: boolean; prompt: string }[];
let updates: MachineUpdates;
let integrations: AgentIntegrations;
let peerKey: PeerKey;

function client(access?: ClientAccess): { connection: ClientConnection; frames: ServerFrame[] } {
    const frames: ServerFrame[] = [];
    return {
        frames,
        connection: {
            id: 'c1',
            access,
            send(frame) {
                frames.push(frame);
            }
        }
    };
}

// A client that presented the local secret: the app on this machine, or `ruimte login`.
const LOCAL: ClientAccess = { reachability: 'loopback', sessionId: null };

function sessionOf(admission: StatementAdmission): string {
    if (!('sessionId' in admission)) {
        throw new Error(`Expected an admission, got ${admission.refused}`);
    }
    return admission.sessionId;
}

async function ask(access: ClientAccess | undefined, type: string, payload: unknown = {}): Promise<ServerFrame> {
    const { connection, frames } = client(access);
    await dispatcher.handle(connection, JSON.stringify({ id: '1', type, payload }));
    return frames[0]!;
}

const NOW = Date.UTC(2026, 9, 1);

beforeEach(async () => {
    setSystemTime(NOW);
    home = await mkdtemp(join(tmpdir(), 'ruimte-auth-handlers-'));
    store = new AuthStore(home);
    lanDoorOpen = true;
    disconnected = [];
    streamingChanges = [];
    validatedTextModels = [];
    refuseTextModel = false;
    keepAwakeChanges = 0;
    lidRule = false;
    lidCancels = false;
    ruleRequests = [];
    updates = new MachineUpdates();
    identity = await readOrCreateEndpointIdentity(home, 'box', () => ({
        ...NO_SETTING_PORTS,
        describe: () => ({
            keepAwakeLidRule: lidRule,
            agentIntegrations: integrations.summary(),
            brokerUrl: identity.broker.mode === 'custom' ? identity.broker.url : null,
            brokerFixed: false,
            lan: lanDoorOpen ? { port: 4220, addresses: ['192.168.1.20'] } : null,
            lanDoorFixed: false
        }),
        keepAwakeChanged: () => {
            keepAwakeChanges += 1;
        },
        streamingChanged: (allowed) => streamingChanges.push(allowed)
    }));
    dispatcher = new Dispatcher();
    integrations = new AgentIntegrations({
        home,
        fixed: false,
        env: { HOME: join(home, 'user'), CLAUDE_CONFIG_DIR: join(home, 'claude'), CODEX_HOME: join(home, 'codex') },
        accountHomes: () => [],
        installed: async (kind) => kind !== 'antigravity'
    });
    await integrations.load();
    await integrations.refreshInstalled();
    peerKey = new PeerKey(home);
    authArea({
        store,
        identity,
        peerKey,
        home,
        version: '0.0.0',
        keepAwake: { available: true },
        announce: () => undefined,
        validateTextModel: async (choice) => {
            validatedTextModels.push(choice);

            if (refuseTextModel) {
                throw new CodedError('unavailable', 'Text model unavailable');
            }
        },
        closedLid: {
            available: true,
            rule: async () => lidRule,
            setRule: async (install, prompt) => {
                ruleRequests.push({ install, prompt });
                if (lidCancels) {
                    throw new ClosedLidError('closed-lid-cancelled', 'The administrator dialog was cancelled');
                }
                lidRule = install;
            }
        },
        agentIntegrations: { summary: () => integrations.summary(), files: () => integrations.files(), set: (kind, on) => integrations.set(kind, on) },
        updates: {
            subscribe: (clientId, sink) => updates.subscribe(clientId, sink),
            state: () => updates.state(),
            report: (clientId, report) => updates.report(clientId, report),
            requestInstall: () => updates.requestInstall(),
            ending: () => ({ terminals: 1, agents: 2 })
        },
        disconnect: (sessionId) => disconnected.push(sessionId)
    }).handlers?.(dispatcher);
});

afterEach(async () => {
    setSystemTime();
    await rm(home, { recursive: true, force: true });
});

describe('auth handlers', () => {
    test('endpoint.info says where the door on the local network stands, and the switch closes it from any client', async () => {
        expect(await ask({ reachability: 'loopback', sessionId: null }, 'endpoint.info')).toMatchObject({
            ok: true,
            result: { lan: { port: 4220, addresses: ['192.168.1.20'] }, lanDoor: true, lanDoorFixed: false }
        });
        const closed = await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.setIdentity', { name: 'Studio', icon: null, lanDoor: false });
        expect(closed).toMatchObject({ ok: true, result: { label: 'Studio', lanDoor: false } });
        expect(identity.lanDoor).toBe(false);
        const renamed = await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.setIdentity', { name: 'Studio 2', icon: null });
        expect(renamed).toMatchObject({ ok: true, result: { lanDoor: false } });
    });

    test('sessions list the asking client as current, and revoking an unknown one is an error', async () => {
        const laptop = await admitClient(store, generateKeyPair().publicKey, 'laptop');
        const listed = await ask({ reachability: 'lan', sessionId: laptop }, 'auth.sessions');
        expect(listed).toMatchObject({ ok: true, result: { sessions: [{ id: laptop, label: 'laptop', current: true }] } });

        const loopback: ClientAccess = { reachability: 'loopback', sessionId: null };
        expect(await ask(loopback, 'auth.revoke', { id: 'nope' })).toMatchObject({ ok: false, error: { code: 'session-not-found' } });
        expect(await ask(loopback, 'auth.revoke', { id: laptop })).toMatchObject({ ok: true });
        expect(await store.list(null)).toEqual([]);
        expect(disconnected).toEqual([laptop]);
    });

    test('keep awake is set from any paired client, and only a change of it reaches the holder', async () => {
        const set = await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.setIdentity', { name: null, icon: null, keepAwake: 'working' });
        expect(set).toMatchObject({ ok: true, result: { keepAwake: 'working' } });
        await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.setIdentity', { name: 'Box', icon: null });
        expect(keepAwakeChanges).toBe(1);
    });

    test('the closed-lid switch turns on only once the rule is installed, and off always goes through', async () => {
        const paired: ClientAccess = { reachability: 'lan', sessionId: 's1' };
        expect(await ask(paired, 'endpoint.info')).toMatchObject({
            result: { keepAwakeLidClosed: false, keepAwakeLidAvailable: true, keepAwakeLidRule: false }
        });
        expect(await ask(paired, 'endpoint.setIdentity', { name: null, icon: null, keepAwakeLidClosed: true })).toMatchObject({
            ok: false,
            error: { code: 'closed-lid-no-rule' }
        });
        expect([identity.keepAwakeLidClosed, keepAwakeChanges]).toEqual([false, 0]);

        lidRule = true;
        expect(await ask(paired, 'endpoint.setIdentity', { name: null, icon: null, keepAwakeLidClosed: true })).toMatchObject({
            ok: true,
            result: { keepAwakeLidClosed: true, keepAwakeLidRule: true }
        });
        expect(keepAwakeChanges).toBe(1);

        // A phone that sends the whole keep awake back after the rule went is not refused for a switch that was on already.
        lidRule = false;
        expect(await ask(paired, 'endpoint.setIdentity', { name: null, icon: null, keepAwake: 'always', keepAwakeLidClosed: true })).toMatchObject({
            ok: true
        });
        expect(await ask(paired, 'endpoint.setIdentity', { name: null, icon: null, keepAwakeLidClosed: false })).toMatchObject({
            ok: true,
            result: { keepAwakeLidClosed: false }
        });
        expect(keepAwakeChanges).toBe(3);
    });

    test('endpoint.settings changes the switches it names and leaves the name and icon as they are', async () => {
        const paired: ClientAccess = { reachability: 'lan', sessionId: 's1' };
        await ask(paired, 'endpoint.setIdentity', { name: 'Studio', icon: { kind: 'lucide', value: 'server' } });

        const set = await ask(paired, 'endpoint.settings', { keepAwake: 'working' });
        expect(set).toMatchObject({
            ok: true,
            result: { label: 'Studio', icon: { kind: 'lucide', value: 'server' }, keepAwake: 'working' }
        });
        expect(keepAwakeChanges).toBe(1);

        expect(await ask(paired, 'endpoint.settings', { keepAwakeLidClosed: true })).toMatchObject({ ok: false, error: { code: 'closed-lid-no-rule' } });
        expect(await ask(paired, 'endpoint.settings', { worktreeRoot: join(home, 'checkouts') })).toMatchObject({ ok: false, error: { code: 'owner-only' } });
        expect(identity.worktreeRoot).toBeNull();
    });

    test('only the app on this machine chooses where worktrees are made, and a refused folder changes nothing', async () => {
        const folder = join(home, 'checkouts');
        expect(await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.setIdentity', { name: null, icon: null, worktreeRoot: folder })).toMatchObject({
            ok: false,
            error: { code: 'owner-only' }
        });
        expect(identity.worktreeRoot).toBeNull();

        expect(await ask(LOCAL, 'endpoint.setIdentity', { name: null, icon: null, worktreeRoot: '/' })).toMatchObject({
            ok: false,
            error: { code: 'root-refused' }
        });
        expect(identity.worktreeRoot).toBeNull();

        const chosen = join(await worktreeRoot(), 'wt');
        expect(await ask(LOCAL, 'endpoint.setIdentity', { name: null, icon: null, worktreeRoot: chosen })).toMatchObject({
            ok: true,
            result: { worktreeRoot: chosen }
        });
        expect(identity.worktreeRoot).toBe(chosen);
        expect(await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.info')).not.toHaveProperty('result.worktreeRoot');

        expect(await ask(LOCAL, 'endpoint.setIdentity', { name: null, icon: null, worktreeRoot: '' })).toMatchObject({
            ok: true,
            result: { worktreeRoot: null }
        });
        expect(identity.worktreeRoot).toBeNull();
    });

    test('only the app on this machine installs or removes the closed-lid rule, through the dialog it asks macOS for', async () => {
        expect(await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.closedLidRule', { install: true })).toMatchObject({
            ok: false,
            error: { code: 'forbidden' }
        });
        expect(ruleRequests).toEqual([]);

        expect(await ask(LOCAL, 'endpoint.closedLidRule', { install: true })).toMatchObject({ ok: true, result: { keepAwakeLidRule: true } });
        expect(await ask(LOCAL, 'endpoint.closedLidRule', { install: false, prompt: 'Ruimte wil de regel weghalen.' })).toMatchObject({
            ok: true,
            result: { keepAwakeLidRule: false }
        });
        expect(ruleRequests).toEqual([
            { install: true, prompt: DEFAULT_ADMIN_PROMPT.install },
            { install: false, prompt: 'Ruimte wil de regel weghalen.' }
        ]);

        lidCancels = true;
        expect(await ask(LOCAL, 'endpoint.closedLidRule', { install: true })).toMatchObject({ ok: false, error: { code: 'closed-lid-cancelled' } });
    });

    test('only the app on this machine says where its update stands', async () => {
        const report = { status: 'ready', currentVersion: '1.0.0', version: '1.1.0' };
        expect(await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.reportUpdate', report)).toMatchObject({
            ok: false,
            error: { code: 'forbidden' }
        });
        expect(await ask(LOCAL, 'endpoint.reportUpdate', report)).toMatchObject({ ok: true });
        expect(await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.info')).toMatchObject({
            result: { update: { app: true, status: 'ready', version: '1.1.0' } }
        });
    });

    test('an install says what ends first, and starts only when confirmed with an app to do it', async () => {
        const phone: ClientAccess = { reachability: 'lan', sessionId: 's1' };
        expect(await ask(phone, 'endpoint.installUpdate', { confirm: false })).toMatchObject({
            ok: true,
            result: { started: false, ending: { terminals: 1, agents: 2 } }
        });
        expect(await ask(phone, 'endpoint.installUpdate', { confirm: true })).toMatchObject({ ok: false, error: { code: 'update-no-app' } });

        const heard: unknown[] = [];
        updates.subscribe('c1', (event) => heard.push(event));
        await ask(LOCAL, 'endpoint.reportUpdate', { status: 'current' });
        expect(await ask(phone, 'endpoint.installUpdate', { confirm: true })).toMatchObject({ ok: false, error: { code: 'update-none' } });

        await ask(LOCAL, 'endpoint.reportUpdate', { status: 'available', version: '1.1.0' });
        expect(await ask(phone, 'endpoint.installUpdate', { confirm: true })).toMatchObject({
            ok: true,
            result: { started: true, ending: { terminals: 1, agents: 2 } }
        });
        expect(heard.at(-1)).toEqual({ event: 'endpoint.updateInstall', payload: {} });
    });

    test('endpoint.info spells every field of a machine away from its defaults, and keeps the owner-only ones from other clients', async () => {
        const chosen = join(await worktreeRoot(), 'wt');
        await identity.setIdentity(
            'Studio',
            { kind: 'lucide', value: 'server' },
            {
                agentsDeleteAnyView: true,
                reachOpenProjects: true,
                steerMessages: true,
                streamingAllowed: false,
                devicesOpenLocalServers: false,
                resumeAtReset: true,
                visualReplies: false,
                promptSuggestions: true,
                keepAwake: 'always',
                keepAwakeOnBattery: true,
                keepAwakeDisplay: true,
                broker: { mode: 'custom', url: 'wss://mine.example.com' },
                lanDoor: false,
                worktreeRoot: chosen,
                terminalShell: 'cmd',
                usageStats: false
            }
        );
        await identity.setNodeSize('terminal', { w: 800, h: 480 });
        const fields = {
            id: identity.id,
            label: 'Studio',
            nameSource: 'chosen',
            icon: { kind: 'lucide', value: 'server' },
            agentsDeleteAnyView: true,
            reachOpenProjects: true,
            steerMessages: true,
            streamingAllowed: false,
            devicesOpenLocalServers: false,
            resumeAtReset: true,
            visualReplies: false,
            promptSuggestions: true,
            textModel: null,
            startFolder: '',
            keepAwake: 'always',
            keepAwakeOnBattery: true,
            keepAwakeDisplay: true,
            keepAwakeLidClosed: false,
            keepAwakeAvailable: true,
            keepAwakeLidAvailable: true,
            keepAwakeLidRule: false,
            agentIntegrations: integrations.summary(),
            update: updates.state(),
            platform: process.platform,
            version: '0.0.0',
            protocol: PROTOCOL_VERSION,
            publicKey: identity.publicKey,
            broker: { mode: 'custom', url: 'wss://mine.example.com' },
            brokerUrl: 'wss://mine.example.com',
            brokerFixed: false,
            lan: { port: 4220, addresses: ['192.168.1.20'] },
            lanDoor: false,
            lanDoorFixed: false,
            nodeSizes: { terminal: { w: 800, h: 480 } },
            usageStats: false,
            viewReferences: true
        };
        const features = dispatcher.types();

        const paired = await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.info');
        expect(paired).toEqual({ id: '1', ok: true, result: { ...fields, reachability: 'lan', authenticated: true, features } });

        const local = (await ask(LOCAL, 'endpoint.info')) as { result: Record<string, unknown> };
        const { gitBashMissing: _gitBashMissing, ...localResult } = local.result;
        expect(localResult).toEqual({
            ...fields,
            reachability: 'loopback',
            authenticated: false,
            features,
            accountId: null,
            worktreeRoot: chosen,
            terminalShell: 'cmd'
        });
    });

    test('endpoint.info names every request the machine answers, and nothing it does not', async () => {
        const info = await ask(undefined, 'endpoint.info');
        const features = (info as { result: { features: string[] } }).result.features;
        expect(features).toEqual(expect.arrayContaining(['endpoint.info', 'endpoint.settings', 'endpoint.setIdentity']));
        expect(features).not.toContain('auth.pairingToken');
        expect(features.toSorted()).toEqual(dispatcher.types().toSorted());
        // A reply to a change of the switches leaves the list out; only the request that introduces the machine carries it.
        expect(await ask(undefined, 'endpoint.settings', { visualReplies: false })).not.toHaveProperty('result.features');
    });

    test('naming the machine answers with the new name and tells every other client', async () => {
        const heard: unknown[] = [];
        identity.subscribe('other-client', (event) => heard.push(event));

        const set = await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.setIdentity', {
            name: 'The one under the desk',
            icon: { kind: 'lucide', value: 'server' }
        });
        expect(set).toMatchObject({ ok: true, result: { label: 'The one under the desk', nameSource: 'chosen', icon: { kind: 'lucide', value: 'server' } } });
        expect(heard).toEqual([
            {
                event: 'endpoint.changed',
                payload: expect.objectContaining({
                    id: identity.id,
                    label: 'The one under the desk',
                    nameSource: 'chosen',
                    icon: { kind: 'lucide', value: 'server' }
                })
            }
        ]);
    });

    test('a null name hands the machine back to the one it started with', async () => {
        await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.setIdentity', { name: 'Renamed', icon: null });
        const cleared = await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.setIdentity', { name: null, icon: null });
        expect(cleared).toMatchObject({ ok: true, result: { label: 'box', nameSource: 'default' } });
    });

    test('a text model is checked before it is saved, and Automatic needs no check', async () => {
        const choice = { provider: 'codex', model: null, account: 'work' };
        const access: ClientAccess = { reachability: 'lan', sessionId: 's1' };
        refuseTextModel = true;

        expect(await ask(access, 'endpoint.settings', { textModel: choice })).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(identity.textModel).toBeNull();

        refuseTextModel = false;

        expect(await ask(access, 'endpoint.settings', { textModel: choice })).toMatchObject({ ok: true, result: { textModel: choice } });
        expect(validatedTextModels).toEqual([choice, choice]);

        refuseTextModel = true;

        expect(await ask(access, 'endpoint.setIdentity', { name: null, icon: null, textModel: null })).toMatchObject({ ok: true, result: { textModel: null } });
        expect(validatedTextModels).toHaveLength(2);
    });

    test('usage statistics start on, and only a person on this machine turns them off', async () => {
        expect(await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.info')).toMatchObject({ ok: true, result: { usageStats: true } });

        const refused = await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.settings', { usageStats: false });
        expect(refused).toMatchObject({ ok: false, error: { code: 'owner-only' } });
        expect(identity.usageStats).toBe(true);

        const off = await ask({ reachability: 'loopback', sessionId: null }, 'endpoint.settings', { usageStats: false });
        expect(off).toMatchObject({ ok: true, result: { usageStats: false } });
        expect(identity.usageStats).toBe(false);
    });

    test('only the app on this machine hands over what it alone counts and how long it took to start, and only names from the list', async () => {
        const lan: ClientAccess = { reachability: 'lan', sessionId: 's1' };
        const local: ClientAccess = { reachability: 'loopback', sessionId: null };
        expect(await ask(lan, 'usage.startup', { ms: 1200 })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        expect(await ask(local, 'usage.startup', { ms: 1200 })).toEqual(expect.objectContaining({ ok: true }));
        expect(await ask(lan, 'usage.count', { counter: 'dictations' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        expect(await ask(lan, 'usage.timing', { timing: 'remoteConnectMs', ms: 640 })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        expect(await ask(local, 'usage.count', { counter: 'dictations' })).toEqual(expect.objectContaining({ ok: true }));
        expect(await ask(local, 'usage.timing', { timing: 'remoteConnectMs', ms: 640 })).toEqual(expect.objectContaining({ ok: true }));
        expect(await ask(local, 'usage.count', { counter: 'git.commits' })).toMatchObject({ ok: false, error: { code: 'bad-request' } });
    });

    test('any client the machine let in sets the size of new nodes of a kind, and every client hears it', async () => {
        const paired: ClientAccess = { reachability: 'lan', sessionId: 's1' };
        const heard: unknown[] = [];
        identity.subscribe('other-client', (event) => heard.push(event));

        const set = await ask(paired, 'endpoint.setNodeSize', { kind: 'chat', size: { w: 640, h: 720 } });
        expect(set).toMatchObject({ ok: true, result: { nodeSizes: { chat: { w: 640, h: 720 } } } });
        expect(identity.nodeSize('chat')).toEqual({ w: 640, h: 720 });
        expect(heard).toEqual([
            expect.objectContaining({ event: 'endpoint.changed', payload: expect.objectContaining({ nodeSizes: { chat: { w: 640, h: 720 } } }) })
        ]);

        const reset = await ask(paired, 'endpoint.setNodeSize', { kind: 'chat', size: null });
        expect(reset).toMatchObject({ ok: true, result: { nodeSizes: {} } });
    });

    test('any client the machine let in sets where browsing starts, empty clears it, and every client hears it', async () => {
        const paired: ClientAccess = { reachability: 'lan', sessionId: 's1' };
        const heard: unknown[] = [];
        identity.subscribe('other-client', (event) => heard.push(event));

        const set = await ask(paired, 'endpoint.setStartFolder', { folder: '  D:\\Work  ' });
        expect(set).toMatchObject({ ok: true, result: { startFolder: 'D:\\Work' } });
        expect(identity.startFolder).toBe('D:\\Work');
        expect(heard).toEqual([expect.objectContaining({ event: 'endpoint.changed', payload: expect.objectContaining({ startFolder: 'D:\\Work' }) })]);

        const cleared = await ask(paired, 'endpoint.setStartFolder', { folder: '   ' });
        expect(cleared).toMatchObject({ ok: true, result: { startFolder: '' } });
        expect(identity.startFolder).toBe('');
    });

    test('a node size, start folder or name past what the machine stores is refused before it reaches the file', async () => {
        const paired: ClientAccess = { reachability: 'lan', sessionId: 's1' };

        expect(await ask(paired, 'endpoint.setNodeSize', { kind: 'terminal', size: { w: 640.5, h: 400 } })).toMatchObject({ ok: false });
        expect(await ask(paired, 'endpoint.setNodeSize', { kind: 'terminal', size: { w: 640, h: 9000 } })).toMatchObject({ ok: false });
        expect(await ask(paired, 'endpoint.setNodeSize', { kind: 'hologram', size: { w: 640, h: 400 } })).toMatchObject({ ok: false });
        expect(await ask(paired, 'endpoint.setStartFolder', { folder: 'a'.repeat(4097) })).toMatchObject({ ok: false });
        expect(await ask(paired, 'endpoint.setIdentity', { name: '', icon: null })).toMatchObject({ ok: false });
        expect(identity.nodeSizes).toEqual({});
        expect(identity.startFolder).toBe('');
        expect(identity.label).toBe('box');
    });

    test('turning streaming off tells the holder of the change', async () => {
        const disabled = await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.setIdentity', {
            name: null,
            icon: null,
            streamingAllowed: false
        });
        expect(disabled).toMatchObject({ ok: true, result: { streamingAllowed: false } });
        expect(streamingChanges).toEqual([false]);
    });

    test('the broker setting is set from any client, checked, and endpoint.info carries the broker it leads to', async () => {
        const custom = await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.setIdentity', {
            name: null,
            icon: null,
            broker: { mode: 'custom', url: 'wss://mine.example.com' }
        });
        expect(custom).toMatchObject({ ok: true, result: { broker: { mode: 'custom', url: 'wss://mine.example.com' }, brokerUrl: 'wss://mine.example.com' } });
        const plain = await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.setIdentity', {
            name: null,
            icon: null,
            broker: { mode: 'custom', url: 'ws://mine.example.com' }
        });
        expect(plain).toMatchObject({ ok: false });
        expect(identity.broker).toEqual({ mode: 'custom', url: 'wss://mine.example.com' });
    });

    test('a registration is signed by the machine for the account a client names, with what a client needs to reach it', async () => {
        await identity.setIdentity('Studio', { kind: 'lucide', value: 'server' });
        const frame = await ask(LOCAL, 'endpoint.signRegistration', { accountId: 'account-1' });
        if (!('ok' in frame) || !frame.ok) {
            throw new Error(`Expected an answer, got ${JSON.stringify(frame)}`);
        }
        const { registration } = frame.result as {
            registration: { id: string; name: string; publicKey: string; issuedAt: number; signature: string; icon: unknown; brokerUrl: unknown };
        };
        expect(registration).toMatchObject({
            id: identity.id,
            name: 'Studio',
            publicKey: identity.publicKey,
            icon: { kind: 'lucide', value: 'server' },
            brokerUrl: null
        });
        const message = machineRegistrationMessage('account-1', identity.id, identity.publicKey, 'Studio', registration.issuedAt);
        expect(verifySignature(identity.publicKey, message, registration.signature)).toBe(true);
        expect(
            verifySignature(
                identity.publicKey,
                machineRegistrationMessage('account-2', identity.id, identity.publicKey, 'Studio', registration.issuedAt),
                registration.signature
            )
        ).toBe(false);
    });
    test('only the app on this machine has it sign a registration; a paired client is refused whatever account it names', async () => {
        for (const access of [{ reachability: 'lan', sessionId: 's1' } as const, { reachability: 'loopback', sessionId: 's1' } as const, undefined]) {
            expect(await ask(access, 'endpoint.signRegistration', { accountId: 'account-1' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        }
        expect(await store.accountBinding()).toBeUndefined();
    });

    test('signing a registration puts the machine on that account, and a second account is refused until a person takes it off', async () => {
        expect(await ask(LOCAL, 'endpoint.signRegistration', { accountId: 'account-1' })).toMatchObject({ ok: true });
        expect(await ask(LOCAL, 'endpoint.signRegistration', { accountId: 'account-1' })).toMatchObject({ ok: true });
        expect(await ask(LOCAL, 'endpoint.signRegistration', { accountId: 'account-2' })).toMatchObject({
            ok: false,
            error: { code: 'machine-has-account' }
        });
        expect(await ask(LOCAL, 'endpoint.info')).toMatchObject({ ok: true, result: { accountId: 'account-1' } });

        expect(await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.leaveAccount')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        expect(await ask(LOCAL, 'endpoint.leaveAccount')).toMatchObject({ ok: true, result: { revoked: 0 } });
        expect(await ask(LOCAL, 'endpoint.info')).toMatchObject({ ok: true, result: { accountId: null } });
        expect(await ask(LOCAL, 'endpoint.signRegistration', { accountId: 'account-2' })).toMatchObject({ ok: true });
        expect(await store.accountBinding()).toMatchObject({ id: 'account-2' });
    });

    test('a peer access request is signed by the peer key and by the machine key, for any client', async () => {
        const nonce = 'n'.repeat(22);
        for (const access of [LOCAL, { reachability: 'lan', sessionId: 's1' } as const]) {
            const frame = await ask(access, 'endpoint.signPeerAccess', { machineId: 'machine-b', nonce });
            if (!('ok' in frame) || !frame.ok) {
                throw new Error(`Expected an answer, got ${JSON.stringify(frame)}`);
            }
            const result = frame.result as { peerMachineId: string; peerPublicKey: string; peerSignature: string; machineSignature: string };
            const message = peerAccessRequestMessage('machine-b', result.peerPublicKey, identity.id, nonce);
            expect(result.peerMachineId).toBe(identity.id);
            expect(result.peerPublicKey).toBe(await peerKey.publicKey());
            expect(result.peerPublicKey).not.toBe(identity.publicKey);
            expect(verifySignature(result.peerPublicKey, message, result.peerSignature)).toBe(true);
            expect(verifySignature(identity.publicKey, message, result.machineSignature)).toBe(true);
            expect(verifySignature(identity.publicKey, message, result.peerSignature)).toBe(false);
            expect(verifySignature(result.peerPublicKey, message, result.machineSignature)).toBe(false);
            expect(
                verifySignature(result.peerPublicKey, peerAccessRequestMessage('machine-c', result.peerPublicKey, identity.id, nonce), result.peerSignature)
            ).toBe(false);
        }
    });

    test('a machine does not ask to work in itself, and the request needs a nonce', async () => {
        expect(await ask(LOCAL, 'endpoint.signPeerAccess', { machineId: identity.id, nonce: 'n'.repeat(22) })).toMatchObject({
            ok: false,
            error: { code: 'bad-request' }
        });
        expect(await ask(LOCAL, 'endpoint.signPeerAccess', { machineId: 'machine-b', nonce: 'short' })).toMatchObject({
            ok: false,
            error: { code: 'bad-request' }
        });
    });

    const admitStatementFor = (
        publicKey: string,
        label: string,
        nonceChar: string,
        accountId: string,
        peer?: { machineId: string; machinePublicKey: string }
    ) =>
        store.admitStatement({
            publicKey,
            label,
            nonce: nonceChar.repeat(22),
            keepNonceUntil: NOW + 60_000,
            accountId,
            ...(peer === undefined ? {} : { peer })
        });

    describe('for a peer', () => {
        const PEER = { reachability: 'lan', sessionId: 'peer-session', peer: { machineId: 'machine-a' } } as const;
        const peerOf = () => ({ machineId: 'machine-a', machinePublicKey: generateKeyPair().publicKey });

        async function admitPeer(): Promise<{ sessionId: string; publicKey: string }> {
            const key = generateKeyPair();
            return { sessionId: sessionOf(await admitStatementFor(key.publicKey, 'Studio', 'p', 'owner', peerOf())), publicKey: key.publicKey };
        }

        test('endpoint.info answers a peer who this machine is and what it may ask, and a person still sees everything', async () => {
            const asPeer = await ask(PEER, 'endpoint.info');
            if (!('ok' in asPeer) || !asPeer.ok) {
                throw new Error(`Expected an answer, got ${JSON.stringify(asPeer)}`);
            }
            expect(Object.keys(asPeer.result as object).toSorted()).toEqual(
                ['authenticated', 'features', 'id', 'label', 'platform', 'protocol', 'publicKey', 'reachability', 'version'].toSorted()
            );
            expect(asPeer.result).toMatchObject({ id: identity.id, publicKey: identity.publicKey, features: ['endpoint.info'] });
            const asPerson = await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.info');
            expect('ok' in asPerson && asPerson.ok && (asPerson.result as { features: string[] }).features).toContain('auth.revoke');
            expect('ok' in asPerson && asPerson.ok && 'streamingAllowed' in (asPerson.result as object)).toBe(true);
        });

        test('asks nothing else of this machine: not its sessions, not a revoke, not a signature, not a registration', async () => {
            for (const type of [
                'auth.sessions',
                'auth.revoke',
                'endpoint.setStartFolder',
                'endpoint.signPeerAccess',
                'endpoint.signRegistration',
                'endpoint.leaveAccount',
                'endpoint.installUpdate'
            ]) {
                expect(await ask(PEER, type, {})).toMatchObject({ ok: false, error: { code: 'forbidden' } });
            }
        });

        test('is listed as a machine beside the clients, and revoking it closes its channel and refuses its key for good', async () => {
            const peer = await admitPeer();
            expect(await ask(LOCAL, 'auth.sessions')).toMatchObject({
                ok: true,
                result: { sessions: [{ id: peer.sessionId, label: 'Studio', origin: 'statement', machineId: 'machine-a' }] }
            });
            expect(await ask(LOCAL, 'auth.revoke', { id: peer.sessionId })).toMatchObject({ ok: true });
            expect(disconnected).toContain(peer.sessionId);
            expect(await store.sessionForPublicKey(peer.publicKey)).toBeNull();
            expect(await admitStatementFor(peer.publicKey, 'Studio', 'q', 'owner', peerOf())).toEqual({ refused: 'revoked' });
        });
    });

    test('leaving the account revokes its statement clients and closes their channels', async () => {
        await ask(LOCAL, 'endpoint.signRegistration', { accountId: 'account-1' });
        const phone = generateKeyPair();
        const admitted = await admitStatementFor(phone.publicKey, 'Phone', 'n', 'account-1');

        expect(await ask(LOCAL, 'endpoint.leaveAccount')).toMatchObject({ ok: true, result: { revoked: 1 } });
        expect(disconnected).toEqual([sessionOf(admitted)]);
        expect(await store.list(null)).toEqual([]);
    });

    test('joining an account cuts off a client another account let in on a statement', async () => {
        const colleague = generateKeyPair();
        const admitted = await admitStatementFor(colleague.publicKey, 'Colleague', 'c', 'colleague');
        expect(await ask(LOCAL, 'endpoint.signRegistration', { accountId: 'owner' })).toMatchObject({ ok: true });
        expect(disconnected).toEqual([sessionOf(admitted)]);
        expect(await store.list(null)).toEqual([]);
    });

    test('endpoint.info carries the integration summary, without paths', async () => {
        const reply = await ask({ reachability: 'lan', sessionId: 's1' }, 'endpoint.info');

        expect(reply).toMatchObject({ ok: true, result: { agentIntegrations: { fixed: false } } });
        expect(JSON.stringify(reply)).not.toContain(home);
    });

    test('only the local secret reads the files or changes the choice', async () => {
        const lan: ClientAccess = { reachability: 'lan', sessionId: 's1' };

        expect(await ask(lan, 'endpoint.agentIntegrations')).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        expect(await ask(lan, 'endpoint.setAgentIntegration', { provider: 'claude', on: true })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        expect(integrations.allows('claude')).toBe(false);

        expect(await ask(LOCAL, 'endpoint.setAgentIntegration', { provider: 'claude', on: true })).toMatchObject({
            ok: true,
            result: { summary: { providers: expect.arrayContaining([{ provider: 'claude', state: 'on', reviewed: true }]) } }
        });
        expect(integrations.allows('claude')).toBe(true);
        expect(await ask(LOCAL, 'endpoint.agentIntegrations')).toMatchObject({
            ok: true,
            result: { files: expect.arrayContaining([expect.objectContaining({ provider: 'claude', kind: 'hooks', ours: true })]) }
        });
    });

    test('a provider whose settings Ruimte does not write is unknown', async () => {
        expect(await ask(LOCAL, 'endpoint.setAgentIntegration', { provider: 'nanogpt', on: true })).toMatchObject({
            ok: false,
            error: { code: 'unknown-provider' }
        });
    });
});
