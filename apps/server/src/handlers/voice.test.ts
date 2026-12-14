import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import type { ServerFrame } from '@ruimte/contracts';
import { serverActions } from '../actions/server-actions-test-helpers.ts';
import type { CanvasHost } from '../agent-calls/host.ts';
import { connectionHostOf } from '../connection-test-helpers.ts';
import { connectionOpener } from '../connection.ts';
import { Dispatcher } from '../dispatcher.ts';
import { tempHomes } from '../temp-home-test-helpers.ts';
import { VoiceKeyStore } from '../voice/key-store.ts';
import { openAiLive } from '../voice/openai-live.ts';
import { VoicePreferencesStore } from '../voice/preferences-store.ts';
import type { ClientAccess, ClientConnection, ClientChannel } from '../wire.ts';
import { wireVoice } from '../wiring/voice.ts';
import { voiceArea, type VoiceDeps } from './voice.ts';

const KEY = 'sk-test-voice-0123456789abcdef';
const OWNER: ClientAccess = { reachability: 'loopback', sessionId: null };
const PHONE: ClientAccess = { reachability: 'public', sessionId: 'phone-session' };
const PEER: ClientAccess = { reachability: 'public', sessionId: 'peer-session', peer: { machineId: 'machine-b' } };

let root: string;
let keys: VoiceKeyStore;
let preferences: VoicePreferencesStore;
let started: string[];

function connection(id: string, access: ClientAccess): ClientConnection & { frames: ServerFrame[] } {
    const frames: ServerFrame[] = [];
    return { id, access, frames, send: (frame) => frames.push(frame) };
}

async function ask(dispatcher: Dispatcher, client: ClientConnection & { frames: ServerFrame[] }, type: string, payload: unknown) {
    await dispatcher.handle(client, JSON.stringify({ id: type, type, payload }));
    return client.frames.at(-1) as { ok: boolean; result?: unknown; error?: { code: string; message: string } };
}

function voiceDispatcher(): Dispatcher {
    const dispatcher = new Dispatcher();
    const sessions: VoiceDeps['sessions'] = {
        start: async (client, payload) => {
            started.push(`${client.id} ${payload.sceneId}`);
            return { sessionId: 'session-1', sdp: 'answer', status: { sessionId: 'session-1', sceneId: payload.sceneId, seq: 1, phase: 'active' } };
        },
        stop: async (client, payload) => ({ stopped: client.id === 'phone' && payload.sceneId === 'scene-1' }),
        confirm: async () => ({ accepted: false }),
        channelClosed: () => undefined,
        stopAll: async () => undefined
    };
    voiceArea({ keys, preferences, sessions }).handlers?.(dispatcher);
    return dispatcher;
}

/* A channel the opener sends whole frames into, for a test of what each client hears. */
function channel(): ClientChannel & { frames: ServerFrame[] } {
    const frames: ServerFrame[] = [];
    return {
        frames,
        send: (data) => {
            frames.push(JSON.parse(String(data)) as ServerFrame);
            return 1;
        },
        bufferedAmount: () => 0,
        close: () => undefined,
        onClose: () => undefined,
        onDrain: () => undefined
    };
}

function heard(frames: ServerFrame[], event: string): unknown[] {
    return frames.flatMap((frame) => ('type' in frame && frame.type === 'event' && frame.event === event ? [frame.payload] : []));
}

const START = { startId: 'start-1', sceneId: 'scene-1', projectId: 'project-1', sdp: 'v=0', language: 'en', voice: 'marin', timeZone: 'UTC' };

const newHome = tempHomes('ruimte-voice-handlers-');

beforeEach(async () => {
    root = await newHome();
    keys = new VoiceKeyStore(root);
    preferences = new VoicePreferencesStore(root);
    started = [];
});

describe('the voice requests', () => {
    test('only the local secret sets or clears the key, and anyone may ask whether one is set', async () => {
        const dispatcher = voiceDispatcher();
        const phone = connection('phone', PHONE);
        const owner = connection('owner', OWNER);
        expect(await ask(dispatcher, phone, 'voice.keyStatus', {})).toMatchObject({ ok: true, result: { present: false } });
        expect(await ask(dispatcher, phone, 'voice.setKey', { key: KEY })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        expect(await keys.has()).toBe(false);
        expect(await ask(dispatcher, owner, 'voice.setKey', { key: KEY })).toMatchObject({ ok: true, result: { present: true } });
        expect(await ask(dispatcher, phone, 'voice.keyStatus', {})).toMatchObject({ ok: true, result: { present: true } });
        expect(JSON.stringify(phone.frames)).not.toContain(KEY);
        expect(await ask(dispatcher, phone, 'voice.clearKey', {})).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        expect(await ask(dispatcher, owner, 'voice.clearKey', {})).toMatchObject({ ok: true, result: { present: false } });
        expect(await keys.has()).toBe(false);
    });

    test('the home an installed Ruimte uses takes the key from the local secret too', async () => {
        const home = join(root, '.ruimte');
        const wired = wireVoice({
            config: { home },
            projects: { hold: () => undefined, letGo: () => undefined, index: { folderOf: () => null, viewsOf: () => null } } as never,
            machine: { id: 'machine-1', label: 'Studio' },
            canvasHost: {} as CanvasHost,
            actions: serverActions,
            chats: { observe: () => () => undefined, get: () => undefined },
            live: openAiLive()
        });
        const dispatcher = new Dispatcher();
        voiceArea(wired).handlers?.(dispatcher);
        const owner = connection('owner', OWNER);
        expect(await ask(dispatcher, owner, 'voice.setKey', { key: KEY })).toMatchObject({ ok: true, result: { present: true } });
        expect(await new VoiceKeyStore(home).read()).toBe(KEY);
        expect(await ask(dispatcher, owner, 'voice.clearKey', {})).toMatchObject({ ok: true, result: { present: false } });
    });

    test('a key that is refused is answered and logged without the key', async () => {
        const dispatcher = voiceDispatcher();
        const owner = connection('owner', OWNER);
        const error = spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const reply = await ask(dispatcher, owner, 'voice.setKey', { key: `${KEY} ${KEY}` });
            expect(reply).toMatchObject({ ok: false, error: { code: 'invalid-key' } });
            expect(JSON.stringify(reply)).not.toContain(KEY);
            expect(JSON.stringify(error.mock.calls)).not.toContain(KEY);
        } finally {
            error.mockRestore();
        }
    });

    test('another machine is refused before its payload is read, whatever it sends', async () => {
        const dispatcher = voiceDispatcher();
        const peer = connection('peer', PEER);
        for (const type of ['voice.keyStatus', 'voice.setKey', 'voice.start', 'voice.stop', 'voice.confirm']) {
            expect(await ask(dispatcher, peer, type, { not: 'a payload' })).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        }
        expect(await ask(dispatcher, peer, 'voice.start', START)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        expect(started).toEqual([]);
    });

    test('a start and a stop reach the sessions with the connection they came on', async () => {
        const dispatcher = voiceDispatcher();
        const phone = connection('phone', PHONE);
        expect(await ask(dispatcher, phone, 'voice.start', START)).toMatchObject({ ok: true, result: { sessionId: 'session-1', sdp: 'answer' } });
        expect(started).toEqual(['phone scene-1']);
        expect(await ask(dispatcher, phone, 'voice.stop', { sceneId: 'scene-1', sessionId: 'session-1' })).toMatchObject({
            ok: true,
            result: { stopped: true }
        });
    });

    test('is wired without any variable and says nothing at start, and no request is a peer’s', () => {
        const log = spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            const wired = wireVoice({
                config: { home: root },
                projects: { hold: () => undefined, letGo: () => undefined, index: { folderOf: () => null, viewsOf: () => null } } as never,
                machine: { id: 'machine-1', label: 'Studio' },
                canvasHost: {} as CanvasHost,
                actions: serverActions,
                chats: { observe: () => () => undefined, get: () => undefined },
                live: openAiLive()
            });
            expect(log).not.toHaveBeenCalled();
            const dispatcher = new Dispatcher();
            voiceArea(wired).handlers?.(dispatcher);
            expect(dispatcher.peerTypes().filter((type) => type.startsWith('voice.'))).toEqual([]);
        } finally {
            log.mockRestore();
        }
    });
});

describe('the preferences of Voice', () => {
    test('any client but another machine reads and sets them', async () => {
        const dispatcher = voiceDispatcher();
        const phone = connection('phone', PHONE);
        const peer = connection('peer', PEER);
        expect(await ask(dispatcher, phone, 'voice.preferences', {})).toMatchObject({ ok: true, result: { preferences: null } });
        expect(await ask(dispatcher, phone, 'voice.setPreferences', { language: 'nl', voice: 'cedar' })).toMatchObject({
            ok: true,
            result: { preferences: { language: 'nl', voice: 'cedar' } }
        });
        for (const [type, payload] of [
            ['voice.preferences', {}],
            ['voice.setPreferences', { language: 'de', voice: 'marin' }]
        ] as const) {
            expect(await ask(dispatcher, peer, type, payload)).toMatchObject({ ok: false, error: { code: 'forbidden' } });
        }
        expect(await ask(dispatcher, phone, 'voice.preferences', {})).toMatchObject({ result: { preferences: { language: 'nl', voice: 'cedar' } } });
        expect(new VoicePreferencesStore(root).get()).toEqual({ language: 'nl', voice: 'cedar' });
    });

    test('a change goes to every client of the machine, and to no other machine', async () => {
        const dispatcher = voiceDispatcher();
        const open = connectionOpener(connectionHostOf(dispatcher, [{ name: 'voice', sources: [preferences] }]));
        const phone = channel();
        const desktop = channel();
        const peer = channel();
        const asking = open(phone, PHONE);
        open(desktop, OWNER);
        open(peer, PEER);
        asking.receive(JSON.stringify({ id: 'set', type: 'voice.setPreferences', payload: { language: 'ja', voice: 'marin' } }));
        for (let i = 0; i < 100 && !phone.frames.some((frame) => 'id' in frame && frame.id === 'set'); i++) {
            await Promise.resolve();
        }
        const change = { preferences: { language: 'ja', voice: 'marin' } };
        expect(heard(phone.frames, 'voice.preferences')).toEqual([change]);
        expect(heard(desktop.frames, 'voice.preferences')).toEqual([change]);
        expect(heard(peer.frames, 'voice.preferences')).toEqual([]);
    });
});
