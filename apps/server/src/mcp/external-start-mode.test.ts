import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { ManualClock } from '@adecore/agents/testing';
import type { ExternalGrant, ProjectContent, RuntimeMode } from '@ruimte/contracts';
import { serverActions } from '../actions/server-actions-test-helpers.ts';
import { externalActorId, type ExternalCaller } from '../agent-calls/external-caller.ts';
import type { ProjectStore } from '../projects/project-store.ts';
import { bootTestDaemon, releasedProject, type TestDaemon } from '../testing/test-daemon.ts';
import { catalog } from './catalog-test-helpers.ts';
import { visibleExternalTools } from './external-catalog.ts';
import { callExternalTool } from './external-route.ts';

/*
 * RP-204 end to end: a client elsewhere starts an agent through the external route as the daemon wires it, with the
 * reach of the machine's own project list, and the real outbox and chat core start it. What the agent runs in is read
 * off what started, not off the entry.
 */

const CONTENT = {
    name: 'repo',
    color: '#123456',
    views: [{ kind: 'canvas', id: 'main', name: 'Canvas', nodes: [], texts: [], edges: [], layouts: [] }]
} as ProjectContent;

let root: string;
let store: ProjectStore;
let projectId: string;
let daemon: TestDaemon;

beforeEach(async () => {
    const project = await releasedProject('ruimte-external-start-mode-', CONTENT);
    root = project.root;
    store = project.store;
    projectId = project.projectId;
    daemon = await bootTestDaemon({ home: project.home, store, clock: new ManualClock() });
});

afterEach(async () => {
    await daemon.stop();
    store.closeAll();
    await rm(root, { recursive: true, force: true });
});

function credential(ceiling: RuntimeMode): ExternalCaller {
    const grant: ExternalGrant = { tier: 'work', projects: null, ceiling, approvals: false };

    return { kind: 'external', id: externalActorId('cred-e2e'), credentialId: 'cred-e2e', label: 'Hosted bot', grant };
}

/* A call over the external route, with the daemon's own host: its reach, its actions and its outbox. */
async function call(who: ExternalCaller, name: string, input: Record<string, unknown>): Promise<{ refused: boolean; lines: string[] }> {
    const result = await callExternalTool(visibleExternalTools(who, daemon.host, catalog()), who, name, input, {
        host: daemon.host,
        actions: serverActions,
        tools: catalog()
    });
    const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');

    return { refused: result.isError === true, lines: text.split('\n').filter((line) => line.length > 0) };
}

/* The nodes this test started, in the order their entries were written; a work item carries no target of its own. */
let order: string[] = [];

beforeEach(() => {
    order = [];
});

function startEntryOf(nodeId: string): TestDaemon['enqueued'][number] | undefined {
    return daemon.enqueued.filter((work) => work.kind === 'start-agent')[order.indexOf(nodeId)];
}

async function startOne(who: ExternalCaller, input: Record<string, unknown>): Promise<string> {
    const { refused, lines } = await call(who, 'agent_start', { project: projectId, view: 'main', cli: 'claude', prompt: 'look around', ...input });

    expect(refused, lines.join('\n')).toBe(false);
    const nodeId = lines[0]!.split('\t')[0]!;
    order.push(nodeId);

    return nodeId;
}

describe('a credential whose actor id matches an unloaded chat', () => {
    const who = credential('supervised');

    beforeEach(async () => {
        expect(await daemon.request('chat.create', { chatId: who.id, provider: 'claude', runtimeMode: 'full-access' })).toMatchObject({ ok: true });
        expect(await daemon.chats.unloadIdle(who.id)).toBe(true);
    });

    test('its child inherits neither the mode nor the account of the unrelated chat', async () => {
        const child = await startOne(who, {});
        await daemon.worker.settled();
        const payload = startEntryOf(child)?.payload;
        expect(daemon.chats.get(child)?.info.runtimeMode).toBe('supervised');
        expect(payload).toEqual({ node: 'chat', provider: 'claude', cwd: expect.any(String), ceiling: 'supervised' });
    });

    test('its routine stays supervised regardless of the mode of the unrelated chat', async () => {
        const machine: ExternalCaller = { ...who, grant: { ...who.grant, tier: 'machine' } };
        const result = await call(machine, 'routine_new', {
            project: projectId,
            title: 'Review',
            at: 'daily 08:00',
            agent: 'claude',
            prompt: 'Review.',
            mode: 'full-access'
        });

        expect(result.refused, result.lines.join('\n')).toBe(false);
        expect(result.lines[0]).toBe('saved\treview\tReview\tagent\tsupervised\tprivate');
    });
});

describe('an agent a client elsewhere starts, through the real outbox', () => {
    test('a chat in full-access under a full-access credential runs in full-access', async () => {
        const nodeId = await startOne(credential('full-access'), { mode: 'full-access' });

        await daemon.worker.settled();

        expect(daemon.lineage.ceilingOf(nodeId)).toBe('full-access');
        expect(daemon.chats.get(nodeId)?.info.runtimeMode).toBe('full-access');
        expect(startEntryOf(nodeId)?.payload).toMatchObject({ node: 'chat', runtimeMode: 'full-access', ceiling: 'full-access' });
    });

    test('a terminal in full-access under a full-access credential is launched in full-access', async () => {
        const nodeId = await startOne(credential('full-access'), { terminal: true, mode: 'full-access' });

        await daemon.worker.settled();

        expect(daemon.lineage.ceilingOf(nodeId)).toBe('full-access');
        expect(daemon.sessions.get(nodeId)?.launch?.runtimeMode).toBe('full-access');
        expect(startEntryOf(nodeId)?.payload).toMatchObject({ node: 'terminal', runtimeMode: 'full-access', ceiling: 'full-access' });
    });

    test('a start without mode under a full-access credential carries the ceiling of the credential on its entry', async () => {
        const nodeId = await startOne(credential('full-access'), {});

        await daemon.worker.settled();

        expect(daemon.lineage.ceilingOf(nodeId)).toBe('full-access');
        expect(startEntryOf(nodeId)?.payload).toMatchObject({ node: 'chat', ceiling: 'full-access' });
    });

    test('under a supervised credential a chat and a terminal stay supervised', async () => {
        const chat = await startOne(credential('supervised'), { mode: 'supervised' });
        const terminal = await startOne(credential('supervised'), { terminal: true, mode: 'supervised' });

        await daemon.worker.settled();

        expect([daemon.lineage.ceilingOf(chat), daemon.lineage.ceilingOf(terminal)]).toEqual(['supervised', 'supervised']);
        expect(daemon.chats.get(chat)?.info.runtimeMode).toBe('supervised');
        expect(daemon.sessions.get(terminal)?.launch?.runtimeMode).toBe('supervised');
    });

    test('a supervised credential asking for full-access is refused and starts nothing', async () => {
        const { refused, lines } = await call(credential('supervised'), 'agent_start', {
            project: projectId,
            view: 'main',
            cli: 'claude',
            prompt: 'look around',
            mode: 'full-access'
        });

        await daemon.worker.settled();

        expect(refused).toBe(true);
        expect(lines[0]).toStartWith('refused mode-above-parent');
        expect(daemon.enqueued.filter((work) => work.kind === 'start-agent')).toEqual([]);
        expect(daemon.chats.list()).toEqual([]);
    });
});
