import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { DEFAULT_EXTERNAL_CEILING, type ExternalGrant, type ExternalTier, type ProjectDesignView, type RuntimeMode } from '@ruimte/contracts';
import { serverActions } from '../actions/server-actions-test-helpers.ts';
import { externalActorId, type ExternalCaller } from '../agent-calls/external-caller.ts';
import type { AgentHost } from '../agent-calls/host.ts';
import { ContextRefusal } from '../context/context-store.ts';
import type { StartAgentEntry } from '../outbox/outbox.ts';
import { agentChatOpening, startAgentWork } from '../outbox/start-agent.ts';
import { agentHostFixture, type CanvasFixture } from '../tools/agent-host-fixture-test-helpers.ts';
import { catalog } from './catalog-test-helpers.ts';
import { visibleExternalTools } from './external-catalog.ts';
import { callExternalTool } from './external-route.ts';
import { APPROVAL_TOOLS, TIER_TOOLS } from './external-tiers.ts';

let fx: CanvasFixture;
let projectId: string;
let folder: string;

beforeEach(async () => {
    fx = await agentHostFixture();
    projectId = fx.projectId;
    folder = fx.folder;
});

afterEach(async () => {
    await fx.dispose();
});

function grant(tier: ExternalTier, rest: Partial<ExternalGrant> = {}): ExternalGrant {
    return { tier, projects: null, ceiling: DEFAULT_EXTERNAL_CEILING, approvals: false, ...rest };
}

function caller(tier: ExternalTier = 'work', rest: Partial<ExternalGrant> = {}, id = 'cred-1'): ExternalCaller {
    return { kind: 'external', id: externalActorId(id), credentialId: id, label: 'Hosted bot', grant: grant(tier, rest) };
}

/* The fixture's host, with the projects of the machine the way `ReachHost` lists them. */
function machine(): AgentHost {
    const base = fx.host();

    return {
        ...base,
        reach: {
            enabled: () => false,
            open: async () => [{ projectId, name: 'repo', folder }],
            recent: async () => [{ projectId: 'closed-1', name: 'old', folder: '/nowhere/old' }],
            reopen: async () => undefined,
            ask: () => false,
            machineFolders: () => [],
            openFolder: async () => ({ projectId, name: 'repo', folder }),
            askOpen: () => false
        },
        context: {
            ...base.context!,
            // Nothing is linked to a client elsewhere, which is how the store answers an id it reads over no line.
            answer: async (_targetId, sourceId) => {
                throw new ContextRefusal('unknown-source', `${sourceId} is not linked to you`);
            },
            answerSource: async () => ({ text: 'the body of the note' }) as never
        }
    };
}

async function call(who: ExternalCaller, name: string, input: Record<string, unknown>): Promise<{ refused: boolean; text: string }> {
    const through = machine();
    const result = await callExternalTool(visibleExternalTools(who, through, catalog()), who, name, input, {
        host: through,
        actions: serverActions,
        tools: catalog()
    });
    const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');

    return { refused: result.isError === true, text };
}

describe('the tiers', () => {
    test('each tier adds to the one below it, and the approval tools stand apart', () => {
        expect(TIER_TOOLS.work).toEqual(expect.arrayContaining([...TIER_TOOLS.read]));
        expect(TIER_TOOLS.machine).toEqual(expect.arrayContaining([...TIER_TOOLS.work]));

        for (const tool of APPROVAL_TOOLS) {
            expect(Object.values(TIER_TOOLS).flat()).not.toContain(tool);
        }
    });

    test('keeps what a client elsewhere never gets out of every tier', () => {
        const outside = [
            'secret_request',
            'task_done',
            'context_list',
            'chat_attach',
            'visual_write',
            'plan_new',
            'artifact_publish',
            'device_install',
            'device_media',
            'language_file'
        ];

        for (const name of outside) {
            expect(TIER_TOOLS.machine, name).not.toContain(name);
        }
    });

    test('has no tool in any tier that types into a terminal', () => {
        for (const name of TIER_TOOLS.machine) {
            expect(name, name).not.toMatch(/^(terminal|session|pty)_/);
        }
    });

    test('answers unknown-tool for a tool outside the tier', async () => {
        const { refused, text } = await call(caller('read'), 'node_new', { project: projectId, view: 'main', kind: 'note' });

        expect(refused).toBe(true);
        expect(text).toContain('refused unknown-tool');
    });

    test('hides computer use while it is off', () => {
        const names = visibleExternalTools(caller('machine'), machine(), catalog()).map((tool) => tool.name);

        expect(names).not.toContain('computer_state');
        expect(names).toContain('database_query');
    });
});

describe('the project', () => {
    test('lists the projects the credential reaches', async () => {
        const { refused, text } = await call(caller('read'), 'project_list', {});

        expect(refused).toBe(false);
        expect(text).toContain(`project\t${projectId}\trepo`);
        expect(text).toContain('recent\tclosed-1\told');
    });

    test('refuses a project outside the scope, and lists only the ones inside it', async () => {
        const narrow = caller('read', { projects: ['someone-else'] });

        expect((await call(narrow, 'project_list', {})).text).not.toContain(projectId);

        const { refused, text } = await call(narrow, 'node_list', { project: projectId, view: 'main' });

        expect(refused).toBe(true);
        expect(text).toContain('refused project-out-of-scope');
    });

    test('refuses a call without a project', async () => {
        const { refused, text } = await call(caller('read'), 'node_list', { view: 'main' });

        expect(refused).toBe(true);
        expect(text).toContain('refused bad-arguments');
    });

    test('opens a project from Recent, and one outside the scope not at all', async () => {
        expect((await call(caller('work'), 'project_open', { project_id: 'closed-1' })).text).toContain('opened');
        expect((await call(caller('work', { projects: [projectId] }), 'project_open', { project_id: 'closed-1' })).refused).toBe(true);
    });
});

describe('a client elsewhere reads', () => {
    test('lists the nodes of a canvas by naming the canvas, with no line', async () => {
        const { refused, text } = await call(caller('read'), 'node_list', { project: projectId, view: 'main' });

        expect(refused).toBe(false);
        expect(text).toContain('term-1');
        expect(text).toContain('note-1');
    });

    test('reads a node of a canvas it names', async () => {
        const { refused, text } = await call(caller('read'), 'context_read', { project: projectId, id: 'note-1', view: 'main' });

        expect(refused).toBe(false);
        expect(text).toContain('the body of the note');
    });

    test('reads a chat of the sidebar and a terminal of a canvas without naming a canvas', async () => {
        const chat = await call(caller('read'), 'context_read', { project: projectId, id: 'chat-1' });
        const terminal = await call(caller('read'), 'context_read', { project: projectId, id: 'term-1' });

        expect(chat).toEqual({ refused: false, text: 'the body of the note' });
        expect(terminal).toEqual({ refused: false, text: 'the body of the note' });
    });

    test('still names the canvas for any other node', async () => {
        const { refused, text } = await call(caller('read'), 'context_read', { project: projectId, id: 'note-1' });

        expect(refused).toBe(true);
        expect(text).toContain('refused view-required');
    });
});

describe('a client elsewhere writes', () => {
    test('adds a note on a canvas it names', async () => {
        const { refused } = await call(caller('work'), 'node_new', { project: projectId, view: 'main', kind: 'note', text: 'from outside' });

        expect(refused).toBe(false);
        expect(JSON.stringify(await fx.onDisk())).toContain('from outside');
    });

    test('writes in a note it did not make, by naming the canvas', async () => {
        const { refused } = await call(caller('work'), 'node_edit', { project: projectId, view: 'main', node_id: 'note-1', text: 'edited from outside' });

        expect(refused).toBe(false);
        expect(JSON.stringify(await fx.onDisk())).toContain('edited from outside');
    });

    test('signs a message with the name of its client, a bearer by its label and an OAuth client by its host', async () => {
        const bearer = await call(caller('work'), 'notify', { project: projectId, id: 'chat-1', text: 'check the build' });
        const oauth = await call({ ...caller('work', {}, 'cred-2'), label: 'grok.com' }, 'notify', { project: projectId, id: 'chat-1', text: 'and the docs' });

        expect([bearer.refused, oauth.refused]).toEqual([false, false]);
        expect(fx.notified.map(({ from, fromTitle }) => [from, fromTitle])).toEqual([
            ['external-cred-1', 'MCP · Hosted bot'],
            ['external-cred-2', 'MCP · grok.com']
        ]);
    });
});

describe('agents a client elsewhere starts', () => {
    test('starts a chat at depth 0 under its credential, within the ceiling', async () => {
        const who = caller('work', { ceiling: 'supervised' });
        const { refused } = await call(who, 'agent_start', {
            project: projectId,
            view: 'main',
            cli: 'claude',
            prompt: 'look around',
            mode: 'supervised'
        });

        expect(refused).toBe(false);
        expect(fx.started.at(-1)).toMatchObject({ openedBy: who.id, node: 'chat', runtimeMode: 'supervised' });
        expect(fx.lineage.depthOf(who.id)).toBe(0);
    });

    test('refuses a mode above the ceiling on the credential, and carries the ceiling on what it starts', async () => {
        const who = caller('work', { ceiling: 'supervised' });
        const wider = await call(who, 'agent_start', { project: projectId, view: 'main', cli: 'claude', prompt: 'go', mode: 'full-access' });
        const within = await call(who, 'agent_start', { project: projectId, view: 'main', cli: 'claude', prompt: 'go' });

        expect(wider.text).toContain('refused mode-above-parent');
        expect(fx.lineage.ceilingOf(within.text.split('\t')[0]!)).toBe('supervised');
    });
});

/*
 * RP-204: a credential's ceiling is what `modeForOpening` reads at the call and what the lineage keeps, so every
 * start it makes has to carry that same ceiling; the outbox otherwise falls back to the mode of a node the external
 * actor id is not, which is supervised.
 */
describe('the ceiling of a credential on what it starts', () => {
    const roles = JSON.stringify([
        { provider: 'claude', title: 'One', prompt: 'a' },
        { provider: 'codex', title: 'Two', prompt: 'b' },
        { provider: 'claude', title: 'Three', prompt: 'c', terminal: true }
    ]);

    function idsOf(text: string, team = false): string[] {
        const lines = text.split('\n').filter((line) => line.length > 0);

        return (team ? lines.slice(1) : lines.slice(0, 1)).map((line) => line.split('\t')[0]!);
    }

    /* The chat payload the outbox makes of a start, with the opener known to the daemon as the external actor is: as no node at all. */
    function chatOpeningOf(index: number, preference: RuntimeMode) {
        const start = fx.started[index]!;
        const work = startAgentWork(start, { chatMode: () => undefined });
        const entry = { target: start.nodeId, payload: work.payload } as unknown as StartAgentEntry;

        return agentChatOpening({ owed: () => entry } as never, () => ({ runtimeMode: preference }))(start.nodeId);
    }

    test('agent_start in full-access under a full-access credential carries the ceiling the lineage has, chat and terminal', async () => {
        const who = caller('work', { ceiling: 'full-access' });
        const chat = await call(who, 'agent_start', { project: projectId, view: 'main', cli: 'claude', prompt: 'go', mode: 'full-access' });
        const terminal = await call(who, 'agent_start', {
            project: projectId,
            view: 'main',
            cli: 'claude',
            terminal: true,
            prompt: 'go',
            mode: 'full-access'
        });

        expect([chat.refused, terminal.refused]).toEqual([false, false]);
        const ids = [...idsOf(chat.text), ...idsOf(terminal.text)];
        expect(ids.map((id) => fx.lineage.ceilingOf(id))).toEqual(['full-access', 'full-access']);
        expect(fx.started.map((start) => [start.nodeId, start.node, start.runtimeMode, start.ceiling])).toEqual([
            [ids[0], 'chat', 'full-access', 'full-access'],
            [ids[1], 'terminal', 'full-access', 'full-access']
        ]);
    });

    test('agent_team in full-access under a full-access credential carries the ceiling the lineage has on every role, a terminal one too', async () => {
        const who = caller('work', { ceiling: 'full-access' });
        const team = await call(who, 'agent_team', { project: projectId, view: 'main', label: 'Crew', mode: 'full-access', roles });

        expect(team.refused).toBe(false);
        const ids = idsOf(team.text, true);
        expect(ids).toHaveLength(3);
        expect(ids.map((id) => fx.lineage.ceilingOf(id))).toEqual(['full-access', 'full-access', 'full-access']);
        expect(fx.started.map((start) => [start.nodeId, start.node, start.runtimeMode, start.ceiling])).toEqual([
            [ids[0], 'chat', 'full-access', 'full-access'],
            [ids[1], 'chat', 'full-access', 'full-access'],
            [ids[2], 'terminal', 'full-access', 'full-access']
        ]);
    });

    test('a start without mode carries the ceiling of the credential, as the lineage has it', async () => {
        const who = caller('work', { ceiling: 'full-access' });
        const alone = await call(who, 'agent_start', { project: projectId, view: 'main', cli: 'claude', prompt: 'go' });
        const team = await call(who, 'agent_team', { project: projectId, view: 'main', label: 'Crew', roles });

        expect([alone.refused, team.refused]).toEqual([false, false]);
        const ids = [...idsOf(alone.text), ...idsOf(team.text, true)];
        expect(fx.started.map((start) => start.nodeId)).toEqual(ids);
        for (const start of fx.started) {
            expect(start.ceiling, start.nodeId).toBe(fx.lineage.ceilingOf(start.nodeId)!);
            expect(start.ceiling, start.nodeId).toBe('full-access');
        }
        // A chat without mode is left to the person's composer preference, so none is named for it here.
        expect(fx.started[0]!.runtimeMode).toBeUndefined();
    });

    test('a chat it starts without mode keeps a narrower composer preference under a full-access credential', async () => {
        const who = caller('work', { ceiling: 'full-access' });
        await call(who, 'agent_start', { project: projectId, view: 'main', cli: 'claude', prompt: 'go' });

        expect(chatOpeningOf(0, 'auto')?.runtimeMode).toBe('auto');
        expect(chatOpeningOf(0, 'full-access')?.runtimeMode).toBe('full-access');
    });

    test('a chat it starts without mode is held to supervised under a supervised credential, whatever the composer prefers', async () => {
        const who = caller('work', { ceiling: 'supervised' });
        await call(who, 'agent_start', { project: projectId, view: 'main', cli: 'claude', prompt: 'go' });

        expect(chatOpeningOf(0, 'full-access')?.runtimeMode).toBe('supervised');
        expect(chatOpeningOf(0, 'auto')?.runtimeMode).toBe('supervised');
    });

    test('a narrower mode under a full-access credential starts narrow with the ceiling still full-access', async () => {
        const who = caller('work', { ceiling: 'full-access' });
        const alone = await call(who, 'agent_start', { project: projectId, view: 'main', cli: 'claude', prompt: 'go', mode: 'auto-accept-edits' });
        const team = await call(who, 'agent_team', { project: projectId, view: 'main', label: 'Crew', mode: 'supervised', roles });

        expect([alone.refused, team.refused]).toEqual([false, false]);
        const ids = [...idsOf(alone.text), ...idsOf(team.text, true)];
        expect(ids.map((id) => fx.lineage.ceilingOf(id))).toEqual(ids.map(() => 'full-access'));
        expect(fx.started.map((start) => [start.runtimeMode, start.ceiling])).toEqual([
            ['auto-accept-edits', 'full-access'],
            ['supervised', 'full-access'],
            ['supervised', 'full-access'],
            ['supervised', 'full-access']
        ]);
    });

    test('a supervised credential asking for full-access is refused by both tools, also in a dry run, and leaves nothing behind', async () => {
        const who = caller('work', { ceiling: 'supervised' });
        const before = (await fx.onDisk()).rev;

        for (const tail of [{}, { dry_run: true }]) {
            const alone = await call(who, 'agent_start', {
                project: projectId,
                view: 'main',
                cli: 'claude',
                prompt: 'go',
                task: 'Look around',
                mode: 'full-access',
                ...tail
            });
            const team = await call(who, 'agent_team', { project: projectId, view: 'main', label: 'Crew', mode: 'full-access', task: true, roles, ...tail });

            expect([alone.refused, team.refused]).toEqual([true, true]);
            expect(alone.text).toContain('refused mode-above-parent');
            expect(team.text).toContain('refused mode-above-parent');
        }

        expect((await fx.onDisk()).rev).toBe(before);
        expect(fx.started).toEqual([]);
        expect(fx.held).toEqual([]);
        expect(fx.tasks.ofParent(who.id)).toEqual([]);
        expect(fx.lineage.openedCount(who.id)).toBe(0);
    });
});

describe('the design routes for a client elsewhere', () => {
    const DESKTOP: ProjectDesignView = { kind: 'design', id: 'desktop', name: 'Desktop', node: { provider: 'claude' }, path: 'designs/desktop' };

    test('design is refused as before, since a credential has no chat to show its card in', async () => {
        const who = caller('work', { ceiling: 'full-access' });
        const { refused, text } = await call(who, 'agent_start', {
            project: projectId,
            cli: 'claude',
            design: true,
            task: 'Onboarding screens',
            prompt: 'Three screens',
            mode: 'full-access'
        });

        expect(refused).toBe(true);
        expect(text).toContain('refused not-a-chat-parent');
        expect(fx.started).toEqual([]);
        expect(fx.store.hiddenAgents.all()).toEqual([]);
    });

    test('a further chat of a design is refused as before, since a credential reaches no design', async () => {
        const current = await fx.store.read(projectId);
        await fx.replaceContent({ ...current, views: [...current.views, DESKTOP] });
        const who = caller('work', { ceiling: 'full-access' });
        const { refused, text } = await call(who, 'agent_start', { project: projectId, view: 'desktop', cli: 'claude', prompt: 'darker', mode: 'full-access' });

        expect(refused).toBe(true);
        expect(text).toContain('refused design-not-reached');
        expect(fx.started).toEqual([]);
    });
});
