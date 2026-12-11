import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttachmentStore, ChatStore } from '@adecore/agents/chat';
import { inProcess, type InProcessCli, fakeCodexWith } from '@adecore/agents/testing';
import { generatedImageAttachment, type ChatInfo } from '@ruimte/contracts';
import type { ContextSource } from '@ruimte/contracts';
import { CONTEXT_LEAD, chatPrompt, contextPrompt, toolsNote } from '../context/context-note.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { OPEN_BOUNDS } from '../sessions/open-bounds-test-helpers.ts';
import { RUIMTE_SKILLS } from '../skills/catalog.ts';
import { testChatManager, type TestChatOptions } from './chat-manager-test-helpers.ts';
import { retire } from './chat-manager.fixture.test.ts';
import { ChatManager } from './chat-manager.ts';
import { ChatRecorder } from './chat-test-helpers.ts';

let home: string;
let store: ChatStore;
let attachments: AttachmentStore;
let manager: ChatManager;
let recorder: ChatRecorder;
let codex: InProcessCli;
let requests: Array<{ method: string; params: Record<string, unknown> }>;
let turnSent: (() => void) | null = null;
let modelPage: ((params: Record<string, unknown>) => unknown) | null;
// The name Codex gives its thread by itself once a turn starts; null gives none.
let pushedName: string | null;

const png = { name: 'shot.png', mime: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' };
function turnInputs() {
    return requests.filter((request) => request.method === 'turn/start').map((request) => request.params.input as Array<Record<string, unknown>>);
}

// The device of the session this line was written for; the Claude test asserts against the same call.
const LINKED: ContextSource[] = [{ id: 'dev-1', kind: 'device', title: 'iPhone 18 Pro Max' }];

const providers = new ProviderRegistry({ detect: async () => ({ installed: true, version: '0.0.0' }) });

function makeManager(extra: Partial<TestChatOptions> = {}) {
    return testChatManager({ ...OPEN_BOUNDS, providers, store, attachments, spawn: codex.spawn, env: { PATH: process.env.PATH, HOME: home }, ...extra });
}

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'ruimte-codex-'));
    attachments = new AttachmentStore(home);
    store = new ChatStore(home, { attachments: attachments });
    requests = [];
    turnSent = null;
    modelPage = null;
    pushedName = null;
    codex = inProcess((io) => {
        const program = fakeCodexWith({ resumeLead: CONTEXT_LEAD })(io);
        return {
            onLine: (line) => {
                const frame = JSON.parse(line);
                if (frame.method) {
                    requests.push(frame);
                    if (frame.method === 'turn/start') {
                        turnSent?.();
                    }
                }
                if (frame.method === 'model/list' && modelPage) {
                    io.out({ id: frame.id, result: modelPage(frame.params) });
                } else {
                    program.onLine(line);
                }
                if (frame.method === 'turn/start' && pushedName !== null) {
                    io.out({ method: 'thread/name/updated', params: { threadId: frame.params.threadId, threadName: pushedName } });
                }
            }
        };
    });
    manager = makeManager();
    recorder = new ChatRecorder();
    manager.core.subscribe('c1', recorder.sink());
});

afterEach(async () => {
    await retire(manager);
    await rm(home, { recursive: true, force: true });
});

function needsYou() {
    return recorder.info?.status === 'needs-you';
}

// A restart: the old manager goes, a new one reads the same store and a fresh client listens.
async function remake(extra: Partial<TestChatOptions> = {}): Promise<void> {
    await retire(manager);
    manager = makeManager(extra);
    recorder = new ChatRecorder();
    manager.core.subscribe('c1', recorder.sink());
}

async function open(chatId: string, extra: Record<string, unknown> = {}): Promise<ChatInfo> {
    const info = await manager.core.create({ chatId, provider: 'codex', cwd: home, ...extra });
    manager.core.attach(chatId, 'c1');
    return info;
}

describe('ChatManager with Codex', () => {
    test.each(['Inspect these', ''])('sends actual image inputs with prompt %j and keeps originals in the thread', async (text) => {
        await open('chat-images');
        await manager.core.send('chat-images', text, {}, [png, { ...png, name: 'finder.PNG', mime: 'application/octet-stream' }]);
        await recorder.untilIdle();
        const saved = recorder.ofKind('user')[0]!.attachments!;
        expect(saved).toHaveLength(2);
        expect(saved.map((attachment) => attachment.mime)).toEqual(['image/png', 'image/png']);
        expect(turnInputs()[0]).toEqual([
            { type: 'text', text: expect.stringContaining(saved[0]!.path), text_elements: [] },
            ...saved.map((attachment) => ({ type: 'localImage', path: attachment.path }))
        ]);
        expect((await readFile(saved[0]!.path)).toString('base64')).toBe(png.data);
        expect(recorder.ofKind('user')[0]!.text).toBe(text);
    });

    test('keeps unsupported images and documents as file references alongside native images', async () => {
        await open('chat-mixed');
        await manager.core.send('chat-mixed', 'Look', {}, [
            png,
            { name: 'drawing.svg', mime: 'image/svg+xml', data: btoa('<svg/>') },
            { name: 'notes.txt', mime: 'text/plain', data: btoa('notes') }
        ]);
        await recorder.untilIdle();
        const saved = recorder.ofKind('user')[0]!.attachments!;
        expect(turnInputs()[0]!.filter((input) => input.type === 'localImage')).toEqual([{ type: 'localImage', path: saved[0]!.path }]);
        for (const attachment of saved) {
            expect(turnInputs()[0]![0]!.text).toContain(attachment.path);
        }
    });

    test('queued images are sent after the active turn and survive reopening the chat', async () => {
        await open('chat-queued-image');
        await manager.core.send('chat-queued-image', 'slow');
        await recorder.until(() => recorder.ofKind('assistant').length === 1);
        expect(await manager.core.send('chat-queued-image', '', { delivery: 'queue' }, [png])).toMatchObject({ queued: true });
        const queued = recorder.info!.queue![0]!.attachments![0]!;
        manager.core.cancel('chat-queued-image');
        await recorder.untilIdle();
        expect(turnInputs()).toHaveLength(1);
        expect(recorder.info?.queuePaused).toBe(true);
        manager.core.sendNow('chat-queued-image', recorder.info!.queue![0]!.id);
        await recorder.until(() => turnInputs().length === 2 && recorder.ofKind('turn').at(-1)?.state === 'done' && recorder.idle);
        expect(turnInputs()[1]!.at(-1)).toEqual({ type: 'localImage', path: queued.path });
        const threadId = recorder.info!.agentSessionId;
        await remake();
        await manager.core.create({ chatId: 'chat-queued-image' });
        const snapshot = manager.core.attach('chat-queued-image', 'c1');
        expect(snapshot.items.find((item) => item.kind === 'user' && item.attachments?.length)).toMatchObject({ attachments: [queued] });
        expect(await Bun.file(queued.path).exists()).toBe(true);
        await manager.core.send('chat-queued-image', 'Another', {}, [png]);
        await recorder.untilIdle();
        expect(recorder.info!.agentSessionId).toBe(threadId);
        expect(turnInputs()[2]!.at(-1)?.type).toBe('localImage');
    });

    test('a queued image removed from disk fails visibly without sending an incomplete prompt', async () => {
        await open('chat-missing-image');
        await manager.core.send('chat-missing-image', 'slow');
        await recorder.until(() => recorder.ofKind('assistant').length === 1);
        await manager.core.send('chat-missing-image', 'Look', { delivery: 'queue' }, [png]);
        await rm(recorder.info!.queue![0]!.attachments![0]!.path);
        manager.core.cancel('chat-missing-image');
        await recorder.untilIdle();
        manager.core.sendNow('chat-missing-image', recorder.info!.queue![0]!.id);
        await recorder.until(() => recorder.ofKind('note').some((note) => note.text.includes('Could not read attached image')));
        expect(turnInputs()).toHaveLength(1);
        expect(recorder.ofKind('turn').at(-1)?.state).toBe('error');
    });

    test('finds image support on a later model page and tolerates older metadata without modalities', async () => {
        await open('chat-paged', { selection: { model: 'gpt-6-astra', options: {} } });

        modelPage = (params) =>
            params.cursor === 'next'
                ? { data: [{ model: 'gpt-6-astra', inputModalities: ['text'] }], nextCursor: null }
                : { data: [{ model: 'other', inputModalities: ['text', 'image'] }], nextCursor: 'next' };

        const rejected = () => recorder.ofKind('note').some((note) => note.text.includes('does not support image input'));
        await manager.core.send('chat-paged', 'Look', {}, [png]);
        await recorder.until(() => rejected() || turnInputs().length > 0);

        expect(rejected()).toBe(true);
        expect(turnInputs()).toHaveLength(0);

        manager.core.configure({ chatId: 'chat-paged', selection: { model: 'gpt-6.1-sol', options: {} } });
        modelPage = () => ({ data: [{ model: 'gpt-6.1-sol' }], nextCursor: null });
        await manager.core.send('chat-paged', 'Look', {}, [png]);
        await recorder.untilIdle();

        expect(recorder.info?.model).toContain('gpt-6.1-sol');
        expect(turnInputs()[0]!.at(-1)?.type).toBe('localImage');
    });

    test('rejects invalid uploads before starting a turn or writing any files', async () => {
        await open('chat-invalid');
        await expect(manager.core.send('chat-invalid', 'Look', {}, [{ ...png, data: 'not base64' }])).rejects.toMatchObject({ code: 'invalid-attachments' });
        expect(codex.started).toHaveLength(0);
        expect(await Bun.file(join(home, 'attachments', 'chat-invalid')).exists()).toBe(false);
        expect(recorder.ofKind('user')).toHaveLength(0);
    });

    test('the window the CLI of the pick before reports does not land on a meter that already reads the new one', async () => {
        await open('chat-window', { runtimeMode: 'supervised' });
        await manager.core.send('chat-window', 'tool: date');
        await recorder.until(needsYou);
        expect(recorder.info?.usage.contextWindow).toBe(258400);

        expect(manager.core.configure({ chatId: 'chat-window', selection: { model: 'gpt-5.3-codex-spark', options: {} } })).toMatchObject({
            usage: { contextWindow: 121600 }
        });
        // The turn in flight is the wider model's, and the usage it reports is that thread's.
        manager.core.approve('chat-window', recorder.ofKind('approval')[0]!.requestId, 'allow');
        await recorder.untilIdle();
        expect(recorder.info?.usage.contextWindow).toBe(121600);

        // The restart runs on the new pick, so what it reports is the chat's own again.
        const turns = recorder.info!.usage.turns;
        await manager.core.send('chat-window', 'after');
        await recorder.until(() => recorder.info?.usage.turns === turns + 1 && recorder.idle);
        expect(recorder.info?.model).toContain('gpt-5.3-codex-spark');
        expect(recorder.info?.usage.contextWindow).toBe(121600);
    });

    test.each([false, true])('a reply after background output completes with native background turn %j and delivers steering', async (nativeBackground) => {
        let sends = 0;
        const probe = inProcess((io) => {
            const program = fakeCodexWith({ resumeLead: CONTEXT_LEAD })(io);
            return {
                onLine: (line) => {
                    const frame = JSON.parse(line);
                    if (frame.method === 'turn/start' && sends === 1 && nativeBackground) {
                        io.out({
                            method: 'turn/completed',
                            params: { threadId: frame.params.threadId, turn: { id: 'background-turn', status: 'completed', items: [], error: null } }
                        });
                    }
                    program.onLine(line);
                    if (frame.method !== 'turn/start') {
                        return;
                    }
                    sends += 1;
                    const threadId = frame.params.threadId;
                    if (sends === 1) {
                        io.later(() => {
                            if (nativeBackground) {
                                io.out({
                                    method: 'turn/started',
                                    params: { threadId, turn: { id: 'background-turn', status: 'inProgress', items: [], error: null } }
                                });
                            }
                            io.out({
                                method: 'item/completed',
                                params: {
                                    threadId,
                                    item: { type: 'agentMessage', id: 'background-report', text: 'Background work finished', phase: 'commentary' }
                                }
                            });
                        });
                    }
                    io.out({
                        method: 'thread/tokenUsage/updated',
                        params: { threadId, tokenUsage: { last: { totalTokens: 25090 + sends } } }
                    });
                }
            };
        });
        await remake({ spawn: probe.spawn });
        await open('chat-background-reply');
        await manager.core.send('chat-background-reply', 'first');
        await recorder.untilIdle();
        probe.started[0]!.runLater();
        await recorder.until(() => recorder.ofKind('assistant').some((item) => item.text === 'Background work finished'));
        expect(recorder.ofKind('turn').at(-1)).toMatchObject({ origin: 'agent', state: 'running' });

        await manager.core.send('chat-background-reply', 'second');
        await recorder.until(() => recorder.info?.usage.contextTokens === 25092);
        expect(recorder.ofKind('assistant').at(-1)).toMatchObject({ text: 'echo: second (low)', streaming: false });
        expect(recorder.info).toMatchObject({ status: 'idle', activeTurnId: null });
        expect(recorder.ofKind('turn').at(-1)?.state).toBe('done');

        expect(await manager.core.send('chat-background-reply', 'third', { delivery: 'steer' })).toMatchObject({ queued: false });
        await recorder.until(() => recorder.info?.usage.contextTokens === 25093);
        expect(recorder.info).toMatchObject({ status: 'idle', activeTurnId: null });
        expect(recorder.info?.queue ?? []).toEqual([]);
    });

    test('a cancel sent before Codex named the turn still interrupts it', async () => {
        await open('chat-4');
        const sent = Promise.withResolvers<void>();
        turnSent = () => sent.resolve();
        await manager.core.send('chat-4', 'slow');
        await sent.promise;
        manager.core.cancel('chat-4');
        await recorder.untilIdle();
        expect(recorder.ofKind('turn')[0]?.state).toBe('aborted');
        expect(requests.filter((request) => request.method === 'turn/interrupt')).toHaveLength(1);
    });

    test('after a clear the next send starts a new Codex thread instead of resuming', async () => {
        await open('chat-clear');
        await manager.core.send('chat-clear', 'first');
        await recorder.untilIdle();
        const threadId = recorder.info?.agentSessionId;
        expect(threadId?.startsWith('fake-')).toBe(true);

        await manager.core.clear('chat-clear');
        expect(recorder.info).toMatchObject({ agentSessionId: null, running: false, activeTurnId: null });
        expect(manager.core.attach('chat-clear', 'c1').items).toEqual([]);

        await manager.core.send('chat-clear', 'second');
        await recorder.until(() => recorder.info?.usage.turns === 2 && recorder.idle);
        // `thread/resume` hands the fake its old id back; `thread/start` makes a new one.
        expect(recorder.info?.agentSessionId?.startsWith('fake-')).toBe(true);
        expect(recorder.info?.agentSessionId).not.toBe(threadId);
        expect(recorder.ofKind('assistant').map((item) => item.text)).toEqual(['echo: second (low)']);
    });

    test('a client opening an agent before its outbox start keeps the planned mode, while a later choice survives a reload', async () => {
        const openingAgent = (chatId: string) => ({ chatId, runtimeMode: 'full-access' as const });
        await remake({ openingAgent });
        await open('chat-mode', { selection: { model: 'gpt-6.1-sol', options: {} }, runtimeMode: 'supervised' });
        expect(manager.core.get('chat-mode')?.info.runtimeMode).toBe('full-access');
        await manager.core.send('chat-mode', 'hello');
        await recorder.untilIdle();
        expect(recorder.info?.model).toBe('gpt-6.1-sol never danger-full-access');

        manager.core.configure({ chatId: 'chat-mode', runtimeMode: 'supervised' });
        await remake({ openingAgent });
        const restored = await manager.core.create({ chatId: 'chat-mode', provider: 'codex', cwd: home });
        expect(restored.runtimeMode).toBe('supervised');
    });

    test('a standalone chat passes its location to Codex developer instructions', async () => {
        await remake({ standalone: (id) => id === 'chat-view' });
        await open('chat-view');
        await manager.core.send('chat-view', 'note?');
        await recorder.untilIdle();
        expect(recorder.ofKind('assistant')[0]?.text).toBe(toolsNote({ depth: 0, standalone: true }));
    });

    test('a thread starts with the note about the tools as developer instructions, and no prompt carries it', async () => {
        await remake({ depthOf: () => 1 });
        await open('chat-note');
        await manager.core.send('chat-note', 'note?');
        await recorder.untilIdle();
        expect(recorder.ofKind('assistant').map((item) => item.text)).toEqual([toolsNote({ depth: 1 })]);
        await manager.core.send('chat-note', 'hi');
        await recorder.until(() => recorder.info?.usage.turns === 2 && recorder.idle);
        expect(turnInputs().map((input) => input[0]!.text)).toEqual(['note?', 'hi']);
    });

    test('a thread with links names them in its developer instructions, the way Claude hears them', async () => {
        await remake({ contextSources: () => LINKED, depthOf: () => 2 });
        await open('chat-linked-note');
        await manager.core.send('chat-linked-note', 'note?');
        await recorder.untilIdle();
        expect(recorder.ofKind('assistant').map((item) => item.text)).toEqual([chatPrompt({ sources: LINKED, depth: 2 })]);
        expect(recorder.ofKind('assistant')[0]?.text).toContain('"iPhone 18 Pro Max" (device)');
        // A start already carries the names, so nothing is pasted in front of the prompt as well.
        expect(turnInputs().map((input) => input[0]!.text)).toEqual(['note?']);
    });

    test('a resumed thread whose note is unchanged keeps its instructions and hears about its links in front of the first prompt only', async () => {
        await open('chat-resumed-note');
        await manager.core.send('chat-resumed-note', 'first');
        await recorder.untilIdle();
        await retire(manager);

        const sources: ContextSource[] = [{ id: 'text-1', kind: 'text', title: 'Brief' }];
        manager = makeManager({ contextSources: () => sources });
        const again = new ChatRecorder();
        manager.core.subscribe('c2', again.sink());
        await manager.core.create({ chatId: 'chat-resumed-note' });
        manager.core.attach('chat-resumed-note', 'c2');
        await manager.core.send('chat-resumed-note', 'note?');
        await again.until(() => again.ofKind('assistant').length === 1 && again.info?.activeTurnId === null);
        await manager.core.send('chat-resumed-note', 'pasted?');
        await again.until(() => again.ofKind('assistant').length === 2 && again.info?.activeTurnId === null);
        expect(again.ofKind('assistant').map((item) => item.text)).toEqual([chatPrompt({ sources: [], depth: 0 }), contextPrompt(sources)!]);
        expect(requests.filter((request) => request.method === 'thread/resume').map((request) => request.params.developerInstructions)).toEqual([undefined]);
        expect(requests.some((request) => request.method === 'thread/inject_items')).toBe(false);
        expect(turnInputs().at(-1)![0]!.text).toBe('pasted?');
    });

    test('an app-server that dies mid-turn leaves an error note and the chat can go on', async () => {
        await open('chat-6');
        await manager.core.send('chat-6', 'crash');
        await recorder.until(() => recorder.crashed);
        expect(recorder.ofKind('note')[0]).toMatchObject({ level: 'error', text: 'Codex exited with code 1' });
        expect(recorder.ofKind('turn')[0]?.state).toBe('error');

        await manager.core.send('chat-6', 'again');
        await recorder.untilIdle();
        expect(recorder.ofKind('assistant').map((item) => item.text)).toEqual(['echo: again (low)']);
    });

    test('a binary that will not start ends the turn with the spawn error', async () => {
        const broken = makeManager({
            spawn: () => {
                throw new Error('Executable not found in $PATH: "codex"');
            }
        });
        const other = new ChatRecorder();
        broken.core.subscribe('c1', other.sink());
        await broken.core.create({ chatId: 'chat-m', provider: 'codex', cwd: home });
        broken.core.attach('chat-m', 'c1');
        void broken.core.send('chat-m', 'hi');
        await other.until(() => other.info?.status === 'error' && other.info.activeTurnId === null);
        expect(other.ofKind('note')[0]).toMatchObject({ level: 'error', text: expect.stringContaining('Executable not found') });
        await retire(broken);
    });

    describe('the name of a Codex chat', () => {
        const withNamer = (answer: (input: { prompt: string; answer: string }) => string | null) => {
            const asked: Array<{ prompt: string; answer: string }> = [];
            manager = makeManager({
                nameChat: async (provider, input) => {
                    expect(provider).toBe('codex');
                    asked.push({ prompt: input.prompt, answer: input.answer });
                    return answer(input);
                }
            });
            manager.core.subscribe('c1', recorder.sink());
            return asked;
        };

        test('is asked once, after the first turn, and given to the thread as well', async () => {
            await retire(manager);
            const asked = withNamer(() => 'Greeting the fake');
            await open('chat-name');

            await manager.core.send('chat-name', 'hello there');
            await recorder.until(() => recorder.info?.suggestedTitle === 'Greeting the fake');
            expect(asked).toEqual([{ prompt: 'hello there', answer: 'echo: hello there (low)' }]);

            // The app-server was told the same name, which is what its thread list and a resume carry.
            await recorder.untilIdle();
            await manager.core.send('chat-name', 'name?');
            await recorder.until(() => recorder.info?.usage.turns === 2 && recorder.idle);
            expect(recorder.ofKind('assistant').map((item) => item.text)).toContain('Greeting the fake');
            expect(asked).toHaveLength(1);
        });

        test('a name Codex gives its thread by itself reads a skill Ruimte ships as its title', async () => {
            await remake({ skills: () => RUIMTE_SKILLS.map((skill) => ({ skill, path: null })) });
            pushedName = 'Ruimte-design pricing page';
            await open('chat-skill');
            await manager.core.send('chat-skill', '$ruimte-design a pricing page');
            await recorder.until(() => recorder.info?.suggestedTitle !== undefined);

            expect(recorder.info?.suggestedTitle).toBe('Design pricing page');
        });
    });

    describe('the conversation of a spawned agent', () => {
        test('a snapshot of the spawn that arrives after the agent finished does not run it again', async () => {
            await open('chat-snapshot');
            await manager.core.send('chat-snapshot', 'spawn and finish: survey the docs');
            await recorder.until(() => recorder.idle && recorder.ofKind('subagent')[0]?.status === 'done');
            const finished = structuredClone(recorder.ofKind('subagent')[0]!);
            expect(typeof finished.finishedAt).toBe('number');

            const seen = recorder.events.length;
            codex.started[0]!.runLater();
            // The row is written again once the snapshot is heard, even with nothing in it changed.
            await recorder.until(() => recorder.events.slice(seen).some((event) => event.type === 'item' && event.item.kind === 'subagent'));

            expect(recorder.ofKind('subagent')).toEqual([finished]);
            // Nor does it open a turn of the agent's own that nothing would ever end.
            expect(recorder.ofKind('turn')).toHaveLength(1);
            expect(recorder.idle).toBe(true);
        });
    });
});

describe('Codex generated image attachments', () => {
    test.each(['success', 'replay'])('generated image %s is readable, reloads without bytes in the log and survives a fork', async (scenario) => {
        await open('image-chat');
        await manager.core.send('image-chat', `image:${scenario}`);
        await recorder.untilIdle();
        const tool = recorder.ofKind('tool').find((item) => item.name === 'ImageGeneration')!;
        expect(tool.state).toBe('done');
        const attachment = generatedImageAttachment(tool)!;
        expect(attachment).toMatchObject({ name: 'a-rabbit.png', mime: 'image/png', width: 1, height: 1, size: Buffer.from(png.data, 'base64').length });
        expect(manager.core.attachment('image-chat', attachment.id)).toEqual(attachment);
        expect(await readFile(attachment.path)).toEqual(Buffer.from(png.data, 'base64'));
        expect(await readdir(attachments.folderOf('image-chat'))).toHaveLength(1);
        expect(manager.core.attachment('another-chat', attachment.id)).toBeNull();
        expect(JSON.stringify(recorder.events)).not.toContain(png.data);
        const info = manager.core.get('image-chat')!.info;
        await manager.core.writeRecord('image-fork', { ...info, chatId: 'image-fork', running: false }, manager.core.get('image-chat')!.thread.list(), []);
        const fork = await store.read('image-fork');
        const copied = fork!.items.map(generatedImageAttachment).find(Boolean)!;
        expect(copied.id).toBe(attachment.id);
        expect(copied.path).not.toBe(attachment.path);
        await retire(manager);
        const files = await readdir(store.dir);
        for (const name of files.filter((name) => name.endsWith('.json') || name.endsWith('.jsonl'))) {
            expect(await readFile(join(store.dir, name), 'utf8')).not.toContain(png.data);
        }
        manager = makeManager();
        await manager.core.create({ chatId: 'image-chat' });
        expect(manager.core.attachment('image-chat', attachment.id)).toEqual(attachment);
        await attachments.removeAll('image-chat');
        expect(await readFile(copied.path)).toEqual(Buffer.from(png.data, 'base64'));
    });
});

test.each(['clear', 'kill'])('%s waits for an in-flight generated image before deleting its files', async (action) => {
    let started!: () => void;
    let release!: () => void;
    const saving = new Promise<void>((resolve) => {
        started = resolve;
    });
    const resumed = new Promise<void>((resolve) => {
        release = resolve;
    });
    class HeldImages extends AttachmentStore {
        override async saveGenerated(chatId: string, ref: string, upload: Parameters<AttachmentStore['saveGenerated']>[2]) {
            started();
            await resumed;
            return super.saveGenerated(chatId, ref, upload);
        }
    }
    attachments = new HeldImages(home);
    manager = makeManager();
    manager.core.subscribe('c1', recorder.sink());
    await open('held-image');
    await manager.core.send('held-image', 'image:success');
    await saving;
    const deleted = action === 'clear' ? manager.core.clear('held-image', true) : manager.core.kill('held-image');
    release();
    await deleted;
    expect(await Bun.file(attachments.folderOf('held-image')).exists()).toBe(false);
    if (action === 'clear') {
        expect(manager.core.get('held-image')!.thread.list()).toEqual([]);
    }
});

test('image storage failure remains a tool error and the turn still completes', async () => {
    class BrokenImages extends AttachmentStore {
        override async saveGenerated(): Promise<never> {
            throw new Error('The image store is not writable');
        }
    }
    attachments = new BrokenImages(home);
    manager = makeManager();
    manager.core.subscribe('c1', recorder.sink());
    await open('broken-image');
    await manager.core.send('broken-image', 'image:success');
    await recorder.untilIdle();
    expect(recorder.ofKind('tool').find((item) => item.name === 'ImageGeneration')).toMatchObject({
        state: 'error',
        output: 'The image store is not writable'
    });
});
