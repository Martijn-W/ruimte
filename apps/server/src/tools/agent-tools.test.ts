import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_PROMPT_LENGTH } from '@ruimte/actions';
import type { ActionOutput, ActionResult } from '@ruimte/actions';
import { type ProjectCanvasView } from '@ruimte/contracts';
import { serverActionCall, voiceActionCall, type VoiceCaller } from '../actions/context.ts';
import { serverActions } from '../actions/server-actions-test-helpers.ts';
import { AGENT_KINDS } from '../agent-calls/agents.ts';
import { MAX_AGENT_DEPTH, MAX_OPENED_PER_CALLER, MAX_TEAM_DEPTH } from '../agent-calls/depth.ts';
import { MAX_TITLE_LENGTH, type AgentHost } from '../agent-calls/host.ts';
import { projectReach } from '../agent-calls/reach.ts';
import { MAX_LINKS } from '../canvas/links.ts';
import { NEW_NODE } from '../canvas/nodes.ts';
import type { IndexedPlace } from '../projects/project-index.ts';
import { createAntigravityProvider } from '../providers/acp-providers.ts';
import { createProviders } from '../providers/table.ts';
import { agentHostFixture, type CanvasFixture, content, madeId, TOKENS } from './agent-host-fixture-test-helpers.ts';
import { MAX_ROLES, ROLES_SHAPE } from './agent-tools.ts';

let fx: CanvasFixture;

beforeEach(async () => {
    fx = await agentHostFixture();
});

afterEach(async () => {
    await fx.dispose();
});

describe('agent model selection', () => {
    const codexModel = (alias: string): string => {
        // Published and linked catalogs can have different current versions of the same family.
        const model = fx
            .host()
            .starts.provider('codex')
            .catalog.list()
            .find((entry) => !entry.legacy && entry.slug.endsWith(`-${alias}`));

        if (!model) {
            throw new Error(`The Codex catalog has no model for ${alias}`);
        }

        return model.slug;
    };

    test('a model alias selects that model with its defaults, and effort beside it sets the effort', async () => {
        expect((await fx.invoke('agent_start', { cli: 'codex', model: 'sol', prompt: 'implement' })).status).toBe(200);
        expect((await fx.invoke('agent_start', { cli: 'codex', model: 'astra', effort: 'high', prompt: 'research' })).status).toBe(200);
        expect(fx.started.map((start) => start.selection)).toEqual([
            { model: codexModel('sol'), options: { effort: 'low', serviceTier: false } },
            { model: codexModel('astra'), options: { effort: 'high', serviceTier: false } }
        ]);
    });

    test('unknown and terminal models refuse before creating nodes, also in a dry run', async () => {
        const before = await fx.onDisk();
        const sol = codexModel('sol');

        for (const tail of [{}, { dry_run: true }]) {
            const unknown = await fx.invoke('agent_start', { cli: 'codex', model: 'missing', ...tail });

            expect(unknown.lines[0]).toStartWith('refused\tunknown-model\t');
            expect(unknown.lines.some((line) => line.includes(sol))).toBe(true);

            const terminal = await fx.invoke('agent_start', { cli: 'codex', terminal: true, model: 'sol', ...tail });

            expect(terminal.lines[0]).toStartWith('refused\tmodel-needs-chat\t');
        }

        expect((await fx.onDisk()).rev).toBe(before.rev);
        expect(fx.started).toEqual([]);
    });

    test("effort without model keeps the person's model and its other options", async () => {
        fx.knobs.preferredSelections = { codex: { model: 'gpt-6.1-sol', options: { effort: 'low', serviceTier: true } } };
        expect((await fx.invoke('agent_start', { cli: 'codex', effort: 'xhigh' })).status).toBe(200);
        expect(fx.started[0]?.selection).toEqual({ model: 'gpt-6.1-sol', options: { effort: 'xhigh', serviceTier: true } });
    });

    test("effort without model or a preference applies to the provider's default model", async () => {
        const { defaultModel } = fx.host().starts.provider('codex').catalog;

        expect((await fx.invoke('agent_start', { cli: 'codex', effort: 'ultra' })).status).toBe(200);
        expect(fx.started[0]?.selection).toEqual({ model: defaultModel, options: { effort: 'ultra', serviceTier: false } });
    });

    test("model without effort carries the person's last effort when the new model offers it, and nothing else", async () => {
        fx.knobs.preferredSelections = { codex: { model: 'gpt-6-astra', options: { effort: 'high', serviceTier: true } } };
        await fx.invoke('agent_start', { cli: 'codex', model: 'sol' });
        fx.knobs.preferredSelections = { codex: { model: 'gpt-6-astra', options: { effort: 'ultra', serviceTier: false } } };
        await fx.invoke('agent_start', { cli: 'codex', model: 'luna' });
        expect(fx.started.map((start) => start.selection)).toEqual([
            { model: codexModel('sol'), options: { effort: 'high', serviceTier: false } },
            { model: 'gpt-6-luna', options: { effort: 'medium', serviceTier: false } }
        ]);
    });

    test('an effort the model lacks, a model without effort and a terminal refuse before creating nodes', async () => {
        const before = await fx.onDisk();
        for (const tail of [{}, { dry_run: true }]) {
            const unknown = await fx.invoke('agent_start', { cli: 'codex', model: 'luna', effort: 'ultra', ...tail });
            expect(unknown.lines[0]).toBe('refused\tunknown-choice\tultra is no reasoning effort of gpt-6-luna; it takes low, medium, high, xhigh, max');
            expect(unknown.lines).toContain('model\tcodex\tgpt-6-luna\tGPT-6 Luna\teffort low, medium, high, xhigh, max, default medium');
            const none = await fx.invoke('agent_start', { cli: 'claude', model: 'claude-haiku-4-5', effort: 'high', ...tail });
            expect(none.lines[0]).toStartWith('refused\tno-effort\t');
            const terminal = await fx.invoke('agent_start', { cli: 'codex', terminal: true, effort: 'high', ...tail });
            expect(terminal.lines[0]).toStartWith('refused\teffort-needs-chat\t');
        }
        expect((await fx.onDisk()).rev).toBe(before.rev);
        expect(fx.started).toEqual([]);
    });

    test('each team role chooses its own model and effort, and a wrong one names the role and creates nothing', async () => {
        const roles = [
            { title: 'Research', prompt: 'research', provider: 'codex', model: 'astra', effort: 'high' },
            { title: 'Build', prompt: 'build', provider: 'codex', model: 'sol' }
        ];
        const before = await fx.onDisk();
        const model = await fx.invoke('agent_team', { label: 'Team', roles: JSON.stringify([...roles, { ...roles[1], model: 'missing' }]) });
        expect(model.lines[0]).toStartWith('refused\tunknown-model\trole 2 (model):');
        const effort = await fx.invoke('agent_team', { label: 'Team', roles: JSON.stringify([...roles, { ...roles[0], model: 'luna', effort: 'ultra' }]) });
        expect(effort.lines[0]).toStartWith('refused\tunknown-choice\trole 2 (effort):');
        expect((await fx.onDisk()).rev).toBe(before.rev);
        expect(fx.started).toEqual([]);
        expect((await fx.invoke('agent_team', { label: 'Team', roles: JSON.stringify(roles) })).status).toBe(200);
        expect(fx.started.map((start) => start.selection)).toEqual([
            { model: codexModel('astra'), options: { effort: 'high', serviceTier: false } },
            { model: codexModel('sol'), options: { effort: 'low', serviceTier: false } }
        ]);
    });

    test('the models guide names a model the catalog gained while the daemon runs, and a roles refusal names no model', async () => {
        const codex = createProviders().providers.find((provider) => provider.kind === 'codex')!;
        fx.knobs.providers = { codex };

        const listed = async () => (await fx.invoke('guide', { topic: 'models' })).lines;

        expect((await listed()).some((line) => line.includes('gpt-9-nova'))).toBe(false);

        // What the address book or the CLI's own list hands the registry after this build shipped.
        expect(
            codex.catalog.replace({
                updatedAt: '2099-01-01T00:00:00Z',
                defaultModel: 'gpt-9-nova',
                profiles: { plain: { options: [], contextWindowTokens: { '*': 200000 } } },
                models: [{ slug: 'gpt-9-nova', name: 'GPT-9 Nova', profile: 'plain' }]
            })
        ).toBe(true);

        expect(await listed()).toContain('model\tcodex\tgpt-9-nova\tGPT-9 Nova');
        expect((await fx.invoke('agent_start', { cli: 'codex', model: 'gpt-9-nova', prompt: 'go' })).status).toBe(200);

        // A catalog runs to hundreds of models, so the shape of a role points at the guide and lists none.
        const refused = await fx.invoke('agent_team', { label: 'Team', roles: '[]' });

        expect(refused.lines[0]).toStartWith('refused\tbad-roles\t');
        expect(refused.lines.filter((line) => line.startsWith('model\t'))).toEqual([]);
        expect(refused.lines.some((line) => line.startsWith('roles\tmodel\t') && line.endsWith('Ids: guide topic models'))).toBe(true);
    });
});

describe('agent', () => {
    test('request_id answers a retry with the node the first call made, and starts one agent', async () => {
        const first = await fx.invoke('agent_start', { cli: 'claude', prompt: 'x', request_id: 'r1' });
        const second = await fx.invoke('agent_start', { cli: 'claude', prompt: 'x', request_id: 'r1' });

        expect([first.status, second.status]).toEqual([200, 200]);
        expect(second.lines[0]).toBe(first.lines[0]!);
        expect(fx.started).toHaveLength(1);
        const ids = (await fx.canvasOnDisk()).nodes.filter((node) => node.id === first.lines[0]!.split('\t')[0]);
        expect(ids).toHaveLength(1);

        const other = await fx.invoke('agent_start', { cli: 'claude', prompt: 'y', request_id: 'r1' });
        expect(other.lines[0]).toStartWith('refused\trequest-id-reused\t');
        expect((await fx.invoke('agent_start', { cli: 'claude', request_id: 'has space' })).lines[0]).toBe(
            'refused\tbad-arguments\trequest_id takes 1 to 128 characters of letters, digits and . _ : -'
        );
        expect(fx.started).toHaveLength(1);
    });

    test('terminal opens a terminal agent with an edge from the caller into it, and holds the prompt', async () => {
        const { status, lines } = await fx.invoke('agent_start', { cli: 'claude', terminal: true, prompt: 'say hello' });
        expect(status).toBe(200);
        const [id, kind, viewId, cli, edgeId] = lines[0]!.split('\t');
        expect(id).toMatch(/^terminal-[0-9a-z]{8}$/);
        expect([kind, viewId, cli]).toEqual(['terminal', 'main', 'claude']);

        const canvas = await fx.canvasOnDisk();
        const node = canvas.nodes.find((candidate) => candidate.id === id)!;
        expect([node.kind, node.title, node.provider, node.titleSource]).toEqual(['terminal', 'Claude Code', 'claude', undefined]);
        // Context flows from the edge's `from` into the agent at `to`, so the caller is what the new agent may read.
        expect(canvas.edges).toEqual([{ id: edgeId!, from: 'term-1', to: id!, label: 'context' }]);
        expect(fx.held).toEqual([{ projectId: fx.projectId, nodeId: id!, prompt: 'say hello' }]);
        // Started by the daemon, not by whichever client shows it first, where a client would start it.
        expect(fx.started).toEqual([
            {
                projectId: fx.projectId,
                nodeId: id!,
                openedBy: 'term-1',
                node: 'terminal',
                provider: 'claude',
                cwd: fx.folder,
                runtimeMode: 'full-access',
                ceiling: 'full-access'
            }
        ]);
        // The mode is on the node, so a client that starts it again after a reload starts the same line.
        expect(node.runtimeMode).toBe('full-access');
    });

    test('a CLI with a chat backend opens as a chat node fixed to its CLI', async () => {
        const { lines } = await fx.invoke('agent_start', { cli: 'codex', title: 'Reviewer' });
        const [id, kind] = lines[0]!.split('\t');
        expect(kind).toBe('chat');
        const node = (await fx.nodeOnDisk(id))!;
        expect([node.provider, node.providerFixed, node.title, node.titleSource]).toEqual(['codex', true, 'Reviewer', 'user']);
        // Without a prompt it is still started: a chat registers and waits, a terminal runs its CLI at its own prompt.
        expect(fx.started).toEqual([
            { projectId: fx.projectId, nodeId: id!, openedBy: 'term-1', node: 'chat', provider: 'codex', cwd: fx.folder, ceiling: 'full-access' }
        ]);
    });

    test('Antigravity on an agy too old for chats here still opens as a chat, alone and in a team', async () => {
        const antigravity = createAntigravityProvider();
        fx.knobs.providers = { antigravity: { ...antigravity, capabilities: { ...antigravity.capabilities, chat: false } } };
        const alone = await fx.invoke('agent_start', { cli: 'antigravity' });
        const team = await fx.invoke('agent_team', {
            label: 'Crew',
            roles: JSON.stringify([{ title: 'Docs', prompt: 'write the docs', provider: 'antigravity' }])
        });
        expect([alone.lines[0]!.split('\t')[1], team.lines[1]!.split('\t')[1]]).toEqual(['chat', 'chat']);
        expect(fx.started.map((start) => start.node)).toEqual(['chat', 'chat']);
    });

    test('a CLI that is not installed is refused with the ones that are', async () => {
        fx.knobs.installed = ['codex'];
        const { lines } = await fx.invoke('agent_start', { cli: 'claude' });
        expect(lines[0]).toBe('refused\tcli-not-installed\tClaude Code is not installed on this machine');
        expect(lines.slice(1)).toEqual(['cli\tcodex\tCodex']);
        fx.knobs.installed = [];
        expect((await fx.invoke('agent_start', { cli: 'claude' })).lines.slice(1)).toEqual(['note\tNo agent CLI is installed on this machine']);
        expect((await fx.onDisk()).rev).toBe(1);
    });

    test('an empty prompt and a prompt past the cap are refused', async () => {
        expect((await fx.invoke('agent_start', { cli: 'claude', prompt: '   ' })).lines[0]).toStartWith('refused\tempty-prompt\t');
        const long = 'x'.repeat(MAX_PROMPT_LENGTH + 1);
        const refusal = await fx.invoke('agent_start', { cli: 'claude', prompt: long });
        expect(refusal.lines[0]).toStartWith(`refused\tprompt-too-long\tThe prompt is ${MAX_PROMPT_LENGTH + 1} characters`);
        expect(fx.held).toEqual([]);
    });

    test('group puts the node inside the group, and a collapsed one also takes its id', async () => {
        const withGroup = content();
        const canvas = withGroup.views[0] as ProjectCanvasView;
        canvas.nodes.push({ id: 'group-1', kind: 'group', title: 'Work', x: 2000, y: 0, w: 900, h: 800 });
        canvas.nodes.push({ id: 'group-2', kind: 'group', title: 'Folded', x: 5000, y: 0, w: 900, h: 39, collapsed: true, expandedHeight: 800, memberIds: [] });
        await fx.replaceContent(withGroup);

        const open = await fx.invoke('agent_start', { cli: 'claude', group: 'group-1' });
        const openId = open.lines[0]!.split('\t')[0]!;
        const node = (await fx.nodeOnDisk(openId))!;
        expect(node.x).toBe(2000 + 32);
        expect(node.y).toBe(0 + 40 + 32);
        // Its center falls inside the frame, which is what makes it a member of an open group.
        expect(node.x + node.w / 2).toBeLessThan(2000 + 900);

        const folded = await fx.invoke('agent_start', { cli: 'claude', group: 'group-2' });
        const foldedId = folded.lines[0]!.split('\t')[0]!;
        const group = (await fx.nodeOnDisk('group-2'))!;
        expect(group.memberIds).toEqual([foldedId]);
        expect(group.h).toBe(39);
        expect(group.expandedHeight).toBe(800);
    });

    test('a group that is not a group of that canvas is refused with the groups', async () => {
        const withGroup = content();
        (withGroup.views[0] as ProjectCanvasView).nodes.push({ id: 'group-1', kind: 'group', title: 'Work', x: 2000, y: 0, w: 900, h: 800 });
        await fx.replaceContent(withGroup);
        const { lines } = await fx.invoke('agent_start', { cli: 'claude', group: 'note-1' });
        expect(lines[0]).toBe('refused\tunknown-group\tnote-1 is not a group on main');
        expect(lines.slice(1)).toEqual(['group\tgroup-1\tWork']);
        expect((await fx.invoke('agent_start', { cli: 'claude', group: 'group-1', beside: 'note-1' })).lines[0]).toStartWith('refused\ttwo-places\t');
    });

    test('a caller that is not a node on the canvas gets no edge', async () => {
        const { lines } = await fx.invoke('agent_start', { cli: 'claude', view: 'board' }, 'chat');
        expect(lines[0]!.split('\t').slice(1)).toEqual(['chat', 'board', 'claude', '-']);
        expect((await fx.canvasOnDisk('board')).edges).toEqual([]);
    });

    test('cwd has to stay inside the project folder', async () => {
        expect((await fx.invoke('agent_start', { cli: 'claude', cwd: fx.outside })).lines[0]).toStartWith('refused\tcwd-outside-project\t');
        const { lines } = await fx.invoke('agent_start', { cli: 'claude', cwd: 'src' });
        const node = (await fx.nodeOnDisk(lines[0]!.split('\t')[0]!))!;
        expect(node.cwd).toBe('./src');
        expect(fx.started.map((start) => start.cwd)).toEqual([join(fx.folder, 'src')]);
    });

    test('a write the store refuses leaves no held prompt and no lineage, and neither does a dry run', async () => {
        fx.knobs.breakWrites = true;
        const { status, lines } = await fx.invoke('agent_start', { cli: 'claude', prompt: 'say hello' });
        expect(status).toBe(422);
        expect(lines[0]).toStartWith('refused\tproject-invalid\t');
        fx.knobs.breakWrites = false;
        expect((await fx.invoke('agent_start', { cli: 'claude', prompt: 'say hello', dry_run: true })).status).toBe(200);
        expect((await fx.onDisk()).rev).toBe(1);
        expect(fx.held).toEqual([]);
        expect(fx.started).toEqual([]);
        expect(fx.lineage.openedCount('term-1')).toBe(0);
    });

    test('reads draws a line from every node it names into the new agent, before the agent is started', async () => {
        let drawn: string[][] = [];
        fx.knobs.onStart = async () => {
            drawn = (await fx.canvasOnDisk()).edges.map((edge) => [edge.from, edge.to]);
        };
        const { status, lines } = await fx.invoke('agent_start', { cli: 'claude', prompt: 'read the note', reads: 'note-1' });
        expect(status).toBe(200);
        const [id, , , , edgeId] = lines[0]!.split('\t');
        const [row, readEdgeId, from, to] = lines[1]!.split('\t');
        expect([row, from, to]).toEqual(['reads', 'note-1', id!]);
        // Into the new agent, the direction that makes the note readable to it, and labelled like every line that lands in one.
        expect((await fx.canvasOnDisk()).edges).toEqual([
            { id: edgeId!, from: 'term-1', to: id!, label: 'context' },
            { id: readEdgeId!, from: 'note-1', to: id!, label: 'context' }
        ]);
        // One write for the node, its lines and the start, so no first turn ever runs without them.
        expect(drawn).toEqual([
            ['term-1', id],
            ['note-1', id]
        ]);
    });

    test('reads that names the caller is the line agent draws anyway, once', async () => {
        const { lines } = await fx.invoke('agent_start', { cli: 'claude', reads: 'term-1' });
        const [id, , , , edgeId] = lines[0]!.split('\t');
        expect(lines[1]!.split('\t')).toEqual(['reads', edgeId!, 'term-1', id!]);
        expect((await fx.canvasOnDisk()).edges).toEqual([{ id: edgeId!, from: 'term-1', to: id!, label: 'context' }]);
    });

    test('reads refuses an id that is on no canvas and names the nodes that are', async () => {
        const { status, lines } = await fx.invoke('agent_start', { cli: 'claude', reads: 'note-1,ghost' });
        expect(status).toBe(422);
        expect(lines[0]).toBe('refused\tunknown-node\tghost is not a node on main');
        expect(lines.slice(1)).toEqual(['node\tterm-1\tterminal\tshell', 'node\tnote-1\tnote\tPlan with a tab']);
        expect((await fx.onDisk()).rev).toBe(1);
        expect(fx.started).toEqual([]);
        expect(fx.held).toEqual([]);
    });

    test('reads refuses more than the cap and an empty id', async () => {
        const many = Array.from({ length: MAX_LINKS + 1 }, (_, i) => `n-${i}`).join(',');
        expect((await fx.invoke('agent_start', { cli: 'claude', reads: many })).lines[0]).toStartWith('refused\ttoo-many-links\t');
        expect((await fx.invoke('agent_start', { cli: 'claude', reads: 'note-1,' })).lines[0]).toStartWith('refused\tbad-arguments\t');
        expect((await fx.onDisk()).rev).toBe(1);
    });
});

/* The fields of agent.start a caller may leave out, each of which reads as null when it does. */
const NULLISH_START_FIELDS = [
    'prompt',
    'promptFile',
    'cwd',
    'reads',
    'viewId',
    'beside',
    'group',
    'title',
    'task',
    'model',
    'mode',
    'worktree',
    'branch',
    'requestId',
    'base',
    'machine',
    'effort'
] as const;

/* What a start made, with the ids it minted taken out, so two starts of the same input read the same. */
function startOutcome(result: ActionResult, before: number): unknown {
    const made = fx.started.slice(before).map(({ nodeId: _nodeId, ...start }) => start);
    if (result.status === 'failed') {
        return { failed: result.error.code, made };
    }
    const output = 'output' in result ? (result.output as ActionOutput<'agent.start'>) : null;
    return { status: result.status, kind: output?.kind, viewId: output?.viewId, edge: output?.edge?.from ?? null, made };
}

describe('agent.start takes an absent field as null', () => {
    for (const field of NULLISH_START_FIELDS) {
        test(field, async () => {
            const place = fx.store.locate('term-1')!;
            const base: Record<string, unknown> = {
                ...Object.fromEntries(NULLISH_START_FIELDS.map((name) => [name, null])),
                provider: 'claude',
                terminal: false
            };
            const absent = Object.fromEntries(Object.entries(base).filter(([name]) => name !== field));
            const before = fx.started.length;
            const given = startOutcome(await serverActions.execute('agent.start', base, serverActionCall(fx.host(), place, 'term-1')), before);
            const middle = fx.started.length;
            const left = startOutcome(await serverActions.execute('agent.start', absent, serverActionCall(fx.host(), place, 'term-1')), middle);
            expect(left).toEqual(given);
            expect(given).toMatchObject({ status: 'running', kind: 'chat', viewId: 'main', edge: 'term-1' });
        });
    }
});

describe('agent.start from Voice', () => {
    const VOICE: VoiceCaller = {
        sessionId: 'session-1',
        owner: { clientId: 'client-1', sceneId: 'scene-1' },
        projectId: '',
        timeZone: 'Europe/Amsterdam'
    };
    const voiceStart = {
        provider: 'claude',
        terminal: false,
        prompt: 'Run the tests',
        viewId: null,
        beside: null,
        title: null,
        model: null,
        mode: null,
        requestId: null,
        effort: null
    };

    function voiceCall(canvasId: string | null = 'main', untrusted = false) {
        const place: IndexedPlace = { projectId: fx.projectId, folder: fx.folder, standing: 'outside', canvasId };
        const withUntrusted: AgentHost = {
            ...fx.host(),
            untrusted: { node: () => false, inFolder: (path) => untrusted && path === fx.folder, fromPeer: () => false }
        };
        return voiceActionCall(withUntrusted, place, { ...VOICE, projectId: fx.projectId });
    }

    test('opens a supervised chat at depth 1 on the canvas of the phone, with no line from anyone', async () => {
        const result = await serverActions.execute('agent.start', voiceStart, voiceCall());
        expect(result).toMatchObject({ status: 'running', output: { kind: 'chat', viewId: 'main', edge: null, taskId: null } });
        const nodeId = (result as { output: ActionOutput<'agent.start'> }).output.nodeId;
        expect(fx.started).toEqual([
            { projectId: fx.projectId, nodeId, openedBy: 'voice:session-1', node: 'chat', provider: 'claude', cwd: fx.folder, ceiling: 'supervised' }
        ]);
        expect(fx.held).toEqual([{ projectId: fx.projectId, nodeId, prompt: 'Run the tests' }]);
        expect([fx.lineage.depthOf(nodeId), fx.lineage.ceilingOf(nodeId), fx.lineage.startedBy(nodeId)]).toEqual([1, 'supervised', 'voice:session-1']);
        expect((await fx.canvasOnDisk()).edges).toEqual([]);
    });

    test('never starts a terminal or a CLI without a chat, and never wider than supervised', async () => {
        expect(await serverActions.execute('agent.start', { ...voiceStart, terminal: true }, voiceCall())).toMatchObject({
            error: { code: 'voice-chat-only' }
        });
        expect(await serverActions.execute('agent.start', { ...voiceStart, provider: 'gemini' }, voiceCall())).toMatchObject({
            error: { code: 'voice-chat-only' }
        });
        expect(await serverActions.execute('agent.start', { ...voiceStart, mode: 'auto' }, voiceCall())).toMatchObject({ error: { code: 'mode-above-voice' } });
        expect(fx.started).toEqual([]);
    });

    test('a folder made from the work of another machine starts nothing that would load its configuration', async () => {
        const result = await serverActions.execute('agent.start', { ...voiceStart, provider: 'codex' }, voiceCall('main', true));
        expect(result).toMatchObject({ status: 'failed', error: { code: 'untrusted-folder' } });
        expect(fx.started).toEqual([]);
        // Claude Code is kept from that configuration, so it starts there as it would for an agent.
        expect(await serverActions.execute('agent.start', voiceStart, voiceCall('main', true))).toMatchObject({ status: 'running' });
    });

    test('a project without a canvas gets a chat view of its own', async () => {
        const result = await serverActions.execute('agent.start', { ...voiceStart, title: 'Tests' }, voiceCall(null));
        expect(result).toMatchObject({ status: 'running', output: { kind: 'chat', viewId: null, edge: null } });
        const nodeId = (result as { output: ActionOutput<'agent.start'> }).output.nodeId;
        expect(await fx.viewOnDisk(nodeId)).toMatchObject({ kind: 'chat', id: nodeId, name: 'Tests', node: { provider: 'claude', providerFixed: true } });
        expect(fx.started.map((start) => start.nodeId)).toEqual([nodeId]);
        expect(fx.store.locate(nodeId)).toMatchObject({ projectId: fx.projectId, canvasId: null });
        expect(await serverActions.execute('agent.start', { ...voiceStart, beside: 'term-1' }, voiceCall(null))).toMatchObject({
            error: { code: 'no-canvas' }
        });
    });
});

describe('the mode ceiling', () => {
    test("mode wider than the caller is refused with a code and the caller's mode", async () => {
        fx.knobs.modes = { 'chat-1': 'supervised' };
        const { status, lines } = await fx.invoke('agent_start', { cli: 'claude', mode: 'full-access', view: 'board' }, 'chat');
        expect(status).toBe(422);
        expect(lines[0]).toBe(
            'refused\tmode-above-parent\tYou run in supervised and mode full-access is wider; an agent you open runs in your mode or a narrower one'
        );
        expect(lines.slice(1)).toEqual(['mode\tyou\tsupervised', 'mode\tsupervised\tallowed']);
        const team = await fx.invoke(
            'agent_team',
            { label: 'Crew', mode: 'auto', view: 'board', roles: JSON.stringify([{ provider: 'claude', title: 'One', prompt: 'a' }]) },
            'chat'
        );
        expect(team.lines[0]).toStartWith('refused\tmode-above-parent\t');
        expect((await fx.onDisk()).rev).toBe(1);
        expect((await fx.invoke('agent_start', { cli: 'claude', mode: 'everything' })).lines[0]).toStartWith(
            'refused\tbad-arguments\tmode is one of supervised'
        );
    });

    test('mode at or under the caller is what the agent starts in', async () => {
        fx.knobs.modes = { 'term-1': 'auto' };
        const chat = await fx.invoke('agent_start', { cli: 'claude', mode: 'auto-accept-edits' });
        const terminal = await fx.invoke('agent_start', { cli: 'codex', terminal: true, mode: 'auto' });
        expect(fx.started.map((start) => [start.node, start.runtimeMode])).toEqual([
            ['chat', 'auto-accept-edits'],
            ['terminal', 'auto']
        ]);
        const nodes = (await fx.canvasOnDisk()).nodes;
        expect(nodes.find((node) => node.id === terminal.lines[0]!.split('\t')[0])?.runtimeMode).toBe('auto');
        // A chat keeps its mode in its own thread, not on the node.
        expect(nodes.find((node) => node.id === chat.lines[0]!.split('\t')[0])?.runtimeMode).toBeUndefined();
    });

    test("a terminal agent takes the person's terminal mode narrowed to the caller, and a chat is left to the daemon", async () => {
        fx.knobs.modes = { 'term-1': 'auto-accept-edits' };
        fx.knobs.terminalPreference = 'full-access';
        await fx.invoke('agent_start', { cli: 'claude', terminal: true });
        fx.knobs.terminalPreference = 'supervised';
        await fx.invoke('agent_start', { cli: 'claude', terminal: true });
        await fx.invoke('agent_start', { cli: 'claude' });
        expect(fx.started.map((start) => start.runtimeMode)).toEqual(['auto-accept-edits', 'supervised', undefined]);
        const roles = JSON.stringify([
            { provider: 'claude', title: 'One', prompt: 'a', terminal: true },
            { provider: 'claude', title: 'Two', prompt: 'b' }
        ]);
        fx.started.length = 0;
        await fx.invoke('agent_team', { label: 'Crew', mode: 'supervised', roles });
        expect(fx.started.map((start) => [start.node, start.runtimeMode])).toEqual([
            ['terminal', 'supervised'],
            ['chat', 'supervised']
        ]);
    });
    // RP-204: the ceiling the tool read is the one the lineage keeps, and the start carries that same value.
    test('every start carries the ceiling its lineage has, alone and in a team, a chat and a terminal', async () => {
        fx.knobs.modes = { 'term-1': 'auto' };
        const chat = await fx.invoke('agent_start', { cli: 'claude' });
        const narrower = await fx.invoke('agent_start', { cli: 'claude', mode: 'supervised' });
        const terminal = await fx.invoke('agent_start', { cli: 'codex', terminal: true });
        const team = await fx.invoke('agent_team', {
            label: 'Crew',
            roles: JSON.stringify([
                { provider: 'claude', title: 'One', prompt: 'a' },
                { provider: 'claude', title: 'Two', prompt: 'b', terminal: true }
            ])
        });
        const ids = [chat, narrower, terminal].map((answer) => answer.lines[0]!.split('\t')[0]!);
        ids.push(...team.lines.slice(1).map((line) => line.split('\t')[0]!));

        expect(fx.started.map((start) => start.nodeId)).toEqual(ids);
        expect(ids.map((id) => fx.lineage.ceilingOf(id))).toEqual(['auto', 'auto', 'auto', 'auto', 'auto']);
        expect(fx.started.map((start) => [start.node, start.runtimeMode, start.ceiling])).toEqual([
            ['chat', undefined, 'auto'],
            ['chat', 'supervised', 'auto'],
            ['terminal', 'auto', 'auto'],
            ['chat', undefined, 'auto'],
            ['terminal', 'auto', 'auto']
        ]);
    });
});

describe('worktree', () => {
    test('outside a repository is refused, and so is branch or base without worktree', async () => {
        expect((await fx.invoke('agent_start', { cli: 'claude', worktree: true })).lines[0]).toStartWith('refused\tnot-a-repository\t');
        expect((await fx.invoke('agent_start', { cli: 'claude', worktree: true, cwd: 'src' })).lines[0]).toStartWith('refused\tnot-a-repository\t');
        expect((await fx.invoke('agent_start', { cli: 'claude', branch: 'x' })).lines[0]).toStartWith('refused\tbranch-needs-worktree\t');
        expect((await fx.invoke('agent_start', { cli: 'claude', base: 'main' })).lines[0]).toStartWith('refused\tbase-needs-worktree\t');
        expect(
            (await fx.invoke('agent_team', { label: 'Crew', worktree: true, roles: JSON.stringify([{ provider: 'claude', title: 'One', prompt: 'a' }]) }))
                .lines[0]
        ).toStartWith('refused\tnot-a-repository\t');
        expect(fx.madeWorktrees).toEqual([]);
    });

    test('every role gets a branch of its own named after it, clear of the branches there are', async () => {
        fx.knobs.branches = ['main', 'lexer'];
        const roles = JSON.stringify([
            { provider: 'claude', title: 'Lexer', prompt: 'a' },
            { provider: 'claude', title: 'Lexer', prompt: 'b' },
            { provider: 'codex', title: 'Parser!', prompt: 'c' }
        ]);
        const { lines } = await fx.invoke('agent_team', { label: 'Crew', worktree: true, roles });
        expect(fx.madeWorktrees.map((made) => made.branch)).toEqual(['lexer-2', 'lexer-3', 'parser']);
        const nodes = (await fx.canvasOnDisk()).nodes;
        const ids = lines.slice(1).map((line) => line.split('\t')[0]);
        expect(ids.map((id) => nodes.find((node) => node.id === id)?.cwd)).toEqual(fx.madeWorktrees.map((made) => made.path));
        expect(fx.started.map((start) => start.cwd)).toEqual(fx.madeWorktrees.map((made) => made.path));
        // The group means "every node made inside it starts here", which a team of worktrees is not.
        expect(nodes.find((node) => node.kind === 'group')?.worktree).toBeUndefined();
    });

    test('a single agent is named after its task, or takes the branch it is given', async () => {
        fx.knobs.branches = ['main'];
        fx.knobs.modes = { 'chat-1': 'full-access' };
        await fx.invoke('agent_start', { cli: 'claude', worktree: true, task: 'Fix the lexer', prompt: 'go', view: 'board' }, 'chat');
        await fx.invoke('agent_start', { cli: 'claude', worktree: true, branch: 'feature/own' });
        expect(fx.madeWorktrees.map((made) => made.branch)).toEqual(['fix-the-lexer', 'feature/own']);
    });

    describe('with cwd', () => {
        let api: string;
        let repoA: string;

        beforeEach(async () => {
            repoA = join(fx.folder, 'repo-a');
            api = join(repoA, 'packages', 'api');
            await mkdir(api, { recursive: true });
            fx.knobs.branches = ['main'];
            fx.knobs.repos = [
                { path: repoA, label: 'repo-a', kind: 'nested' },
                { path: join(fx.folder, 'repo-b'), label: 'repo-b', kind: 'nested' }
            ];
            fx.knobs.checkouts = [{ root: repoA, main: repoA }];
        });

        test('makes the worktree of the repository cwd is in and starts at the same path inside it', async () => {
            const { lines } = await fx.invoke('agent_start', { cli: 'claude', worktree: true, cwd: 'repo-a/packages/api' });
            const worktree = fx.madeWorktrees[0]!.path;
            const node = (await fx.canvasOnDisk()).nodes.find((candidate) => candidate.id === lines[0]!.split('\t')[0]);

            expect(node?.cwd).toBe(join(worktree, 'packages', 'api'));
            expect(fx.started.map((start) => start.cwd)).toEqual([join(worktree, 'packages', 'api')]);
            expect(fx.worktreeCalls).toEqual([`add\t${repoA}\t${worktree}`, `claim\t${repoA}\t${worktree}\t${node?.id}`]);
        });

        test('a team gives every role a worktree of its own of that repository, each starting at that path', async () => {
            const roles = JSON.stringify([
                { provider: 'claude', title: 'One', prompt: 'a' },
                { provider: 'claude', title: 'Two', prompt: 'b' }
            ]);
            await fx.invoke('agent_team', { label: 'Crew', worktree: true, cwd: 'repo-a/packages/api', roles });

            expect(fx.started.map((start) => start.cwd)).toEqual(fx.madeWorktrees.map((made) => join(made.path, 'packages', 'api')));
            expect(fx.worktreeCalls.filter((call) => call.startsWith('add\t')).map((call) => call.split('\t')[1])).toEqual([repoA, repoA]);
        });

        test('a refused write takes the worktree back from the repository it was made of', async () => {
            fx.knobs.breakWrites = true;

            expect((await fx.invoke('agent_start', { cli: 'claude', worktree: true, cwd: 'repo-a' })).status).toBe(422);
            expect(fx.worktreeCalls.at(-1)).toBe(`remove\t${repoA}\t${fx.madeWorktrees[0]!.path}`);
        });

        test('a cwd in a worktree, in no repository or in one that is none of the project folder is refused with what to give', async () => {
            const own = join(fx.folder, 'own');
            const stray = join(fx.folder, 'stray');
            await mkdir(own, { recursive: true });
            await mkdir(stray, { recursive: true });
            fx.knobs.checkouts = [
                { root: own, main: repoA },
                { root: stray, main: stray }
            ];

            const inWorktree = await fx.invoke('agent_start', { cli: 'claude', worktree: true, cwd: 'own' });
            const inNone = await fx.invoke('agent_start', { cli: 'claude', worktree: true, cwd: 'repo-a' });
            const inOther = await fx.invoke('agent_start', { cli: 'claude', worktree: true, cwd: 'stray' });

            expect(inWorktree.lines).toEqual([expect.stringMatching(/^refused\tworktree-in-worktree\t/), `main\t${repoA}`]);
            expect(inNone.lines).toEqual([expect.stringMatching(/^refused\tnot-a-repository\t/), 'repo\trepo-a', 'repo\trepo-b']);
            expect(inOther.lines).toEqual([expect.stringMatching(/^refused\tnot-a-repository\t/), 'repo\trepo-a', 'repo\trepo-b']);
            expect(fx.madeWorktrees).toEqual([]);
        });
    });

    test("a child's new branch starts from the branch of the checkout its parent works in, unless base names another", async () => {
        const own = join(fx.root, 'parent-worktree');
        const other = join(fx.root, 'other-repo');
        await mkdir(own, { recursive: true });
        fx.knobs.branches = ['main'];
        fx.knobs.repos = [{ path: fx.folder, label: 'repo', kind: 'root' }];
        fx.knobs.checkouts = [
            { root: own, main: fx.folder },
            { root: other, main: other },
            { root: fx.folder, main: fx.folder }
        ];
        const parentIn = async (cwd: string): Promise<void> => {
            const next = content();
            const canvas = next.views[0] as ProjectCanvasView;
            await fx.replaceContent({
                ...next,
                views: [{ ...canvas, nodes: canvas.nodes.map((node) => (node.id === 'term-1' ? { ...node, cwd } : node)) }, ...next.views.slice(1)]
            });
        };

        await fx.invoke('agent_start', { cli: 'claude', worktree: true });
        await parentIn(own);
        await fx.invoke('agent_start', { cli: 'claude', worktree: true });
        await fx.invoke('agent_start', { cli: 'claude', worktree: true, base: 'main' });
        await parentIn(other);
        await fx.invoke('agent_start', { cli: 'claude', worktree: true });

        expect(fx.worktreeFroms).toEqual([fx.folder, own, undefined, undefined]);
    });

    describe('in a project of several repositories', () => {
        beforeEach(() => {
            fx.knobs.repos = [
                { path: join(fx.folder, 'api'), label: 'api', kind: 'nested' },
                { path: join(fx.folder, 'web'), label: 'web', kind: 'nested' }
            ];
        });

        test('worktree without cwd starts the agent in a set over every repository, claimed for its node', async () => {
            const { lines } = await fx.invoke('agent_start', { cli: 'claude', worktree: true, task: 'Both sides', prompt: 'go', view: 'board' }, 'chat');
            const set = fx.madeWorktrees[0]!.path;
            const id = lines[0]!.split('\t')[0];

            expect(fx.started.map((start) => start.cwd)).toEqual([set]);
            expect(fx.worktreeCalls).toEqual([`addSet\t${fx.folder}\t${set}`, `claimSet\t${fx.folder}\t${set}\t${id}`]);
        });

        test('a refused write takes the set back, and base, which names one repository, is refused', async () => {
            fx.knobs.breakWrites = true;
            expect((await fx.invoke('agent_start', { cli: 'claude', worktree: true })).status).toBe(422);
            expect(fx.worktreeCalls.at(-1)).toBe(`removeSet\t${fx.folder}\t${fx.madeWorktrees[0]!.path}`);

            expect((await fx.invoke('agent_start', { cli: 'claude', worktree: true, base: 'main' })).lines[0]).toStartWith('refused\tworktree-several-repos\t');
        });

        test("a child of an agent in a set starts each repository from the parent's member", async () => {
            const parent = join(fx.root, 'sets', 'parent', 'repo');
            fx.knobs.sets = [
                { path: parent, branch: 'parent', members: [{ main: join(fx.folder, 'api'), label: 'api', path: join(parent, 'api') }], skipped: [] }
            ];
            const next = content();
            const canvas = next.views[0] as ProjectCanvasView;
            await fx.replaceContent({
                ...next,
                views: [{ ...canvas, nodes: canvas.nodes.map((node) => (node.id === 'term-1' ? { ...node, cwd: parent } : node)) }, ...next.views.slice(1)]
            });

            await fx.invoke('agent_start', { cli: 'claude', worktree: true });

            expect(fx.worktreeFroms).toEqual([JSON.stringify({ [join(fx.folder, 'api')]: join(parent, 'api') })]);
        });
    });

    test('in a project of one repository, cwd starts the agent in that subfolder of its worktree', async () => {
        fx.knobs.branches = ['main'];
        fx.knobs.repos = [{ path: fx.folder, label: 'repo', kind: 'root' }];
        fx.knobs.checkouts = [{ root: fx.folder, main: fx.folder }];
        await mkdir(join(fx.folder, 'src'), { recursive: true });

        await fx.invoke('agent_start', { cli: 'claude', worktree: true, cwd: 'src' });

        expect(fx.started.map((start) => start.cwd)).toEqual([join(fx.madeWorktrees[0]!.path, 'src')]);
    });

    test('a dry run makes no worktree, and a write the store refuses takes back the ones it made', async () => {
        fx.knobs.branches = ['main'];
        expect((await fx.invoke('agent_start', { cli: 'claude', worktree: true, dry_run: true })).status).toBe(200);
        expect(fx.madeWorktrees).toEqual([]);
        fx.knobs.breakWrites = true;
        expect((await fx.invoke('agent_start', { cli: 'claude', worktree: true })).status).toBe(422);
        expect(fx.removedWorktrees).toEqual(fx.madeWorktrees.map((made) => made.path));
        expect(fx.removedWorktrees).toHaveLength(1);
    });
});

describe('team', () => {
    test('a write the store refuses leaves no held prompt and no lineage for any role', async () => {
        fx.knobs.breakWrites = true;
        const roles = JSON.stringify([
            { provider: 'claude', title: 'One', prompt: 'a' },
            { provider: 'codex', title: 'Two', prompt: 'b' }
        ]);
        const { status, lines } = await fx.invoke('agent_team', { label: 'Crew', roles });
        expect(status).toBe(422);
        expect(lines[0]).toStartWith('refused\tproject-invalid\t');
        expect((await fx.onDisk()).rev).toBe(1);
        expect(fx.held).toEqual([]);
        expect(fx.started).toEqual([]);
        expect(fx.lineage.openedCount('term-1')).toBe(0);
    });

    const THREE = [
        { title: 'Lexer', prompt: 'fix the tokenizer', provider: 'claude', terminal: true },
        { title: 'Parser', prompt: 'fix the parser', provider: 'codex' },
        { title: 'Docs', prompt: 'write the docs', provider: 'antigravity', terminal: true }
    ];

    const args = (roles: unknown, label = 'Crew') => ({ label, roles: JSON.stringify(roles) });

    const many = (count: number): unknown[] => Array.from({ length: count }, (_, index) => ({ title: `R${index}`, prompt: 'go', provider: 'claude' }));

    test('opens an agent per role in a group, with an edge into each and every prompt held', async () => {
        const { status, lines } = await fx.invoke('agent_team', args(THREE));
        expect(status).toBe(200);
        expect(lines).toHaveLength(4);

        const [groupId, ...group] = lines[0]!.split('\t');
        expect(groupId).toMatch(/^group-[0-9a-z]{8}$/);
        expect(group).toEqual(['group', 'Crew', 'main', '-', '-']);
        const members = lines.slice(1).map((line) => line.split('\t'));
        // The title is the column that tells two roles of one CLI apart, which the order alone cannot.
        expect(members.map((fields) => fields.slice(1, 5))).toEqual([
            ['terminal', 'Lexer', 'main', 'claude'],
            ['chat', 'Parser', 'main', 'codex'],
            ['terminal', 'Docs', 'main', 'antigravity']
        ]);

        const ids = members.map((fields) => fields[0]!);
        const canvas = await fx.canvasOnDisk();
        const frame = canvas.nodes.find((node) => node.id === groupId)!;
        expect([frame.kind, frame.title]).toEqual(['group', 'Crew']);
        expect(frame.memberIds).toEqual(ids);
        for (const id of ids) {
            const node = canvas.nodes.find((candidate) => candidate.id === id)!;
            expect(node.x + node.w / 2).toBeWithin(frame.x, frame.x + frame.w);
            expect(node.y + node.h / 2).toBeWithin(frame.y, frame.y + frame.h);
        }
        const chat = canvas.nodes.find((node) => node.id === ids[1])!;
        expect([chat.title, chat.titleSource, chat.provider, chat.providerFixed]).toEqual(['Parser', 'user', 'codex', true]);

        expect(canvas.edges.map((edge) => [edge.id, edge.from, edge.to, edge.label])).toEqual(
            ids.map((id, index) => [members[index]![5], 'term-1', id, 'context'])
        );
        expect(fx.held).toEqual(ids.map((id, index) => ({ projectId: fx.projectId, nodeId: id, prompt: THREE[index]!.prompt })));
        expect(fx.started.map((start) => [start.nodeId, start.node, start.provider, start.openedBy, start.cwd])).toEqual([
            [ids[0], 'terminal', 'claude', 'term-1', fx.folder],
            [ids[1], 'chat', 'codex', 'term-1', fx.folder],
            [ids[2], 'terminal', 'antigravity', 'term-1', fx.folder]
        ]);
    });

    test('roles that are not JSON, too few or too many are refused with the shape', async () => {
        const broken = await fx.invoke('agent_team', { label: 'Crew', roles: '[{"title":]' });
        expect(broken.status).toBe(422);
        expect(broken.lines[0]).toStartWith('refused\tbad-roles-json\troles is not JSON: ');
        expect(broken.lines[1]).toBe(`roles\tshape\t${ROLES_SHAPE}`);

        // The number that came in, not only the one that fits: a refusal that counts is one a caller can act on.
        expect((await fx.invoke('agent_team', args(many(MAX_ROLES + 1)))).lines[0]).toBe(
            `refused\tbad-roles\troles has ${MAX_ROLES + 1} roles and a team takes at most ${MAX_ROLES}`
        );
        expect((await fx.invoke('agent_team', args([]))).lines[0]).toBe(
            `refused\tbad-roles\troles has no roles in it; a team is between 1 and ${MAX_ROLES} of them`
        );
        expect((await fx.invoke('agent_team', args('claude'))).lines[0]).toBe('refused\tbad-roles\troles is a JSON array of roles');
        expect((await fx.onDisk()).rev).toBe(1);
    });

    test('a role that is wrong is named by its place in the array', async () => {
        const cases: Array<[unknown, string]> = [
            [[{ title: 'Lexer', prompt: 'go', provider: 'kimi' }], `role 0 (provider): provider needs a CLI: ${AGENT_KINDS.join(', ')}`],
            [[THREE[0], { title: 'Parser', provider: 'codex' }], 'role 1 (prompt): prompt says what this agent starts working on'],
            [
                [{ title: 'Lexer', prompt: 'go', provider: 'Kimi CLI' }],
                `role 0 (provider): provider needs a CLI: ${AGENT_KINDS.join(', ')}, or the kind of an agent installed from the ACP registry`
            ],
            [[{ prompt: 'go', provider: 'claude' }], 'role 0 (title): title needs a name for the node'],
            [[THREE[0], { title: 'Parser', prompt: 'go', provider: 'codex', terminal: 'yes' }], 'role 1 (terminal): terminal is true or false'],
            [[{ title: 'Lexer', prompt: 'go', provider: 'claude', cwd: 'src' }], 'role 0: Unrecognized key: "cwd"'],
            [
                [{ title: 'Lexer', prompt: 'x'.repeat(MAX_PROMPT_LENGTH + 1), provider: 'claude' }],
                `role 0 (prompt): prompt is ${MAX_PROMPT_LENGTH + 1} characters and at most ${MAX_PROMPT_LENGTH} fit on the line a CLI is started with`
            ],
            [
                [{ title: 'L'.repeat(MAX_TITLE_LENGTH + 1), prompt: 'go', provider: 'claude' }],
                `role 0 (title): title is ${MAX_TITLE_LENGTH + 1} characters and at most ${MAX_TITLE_LENGTH} fit in a name on the canvas`
            ]
        ];
        for (const [roles, message] of cases) {
            expect((await fx.invoke('agent_team', args(roles))).lines[0]).toBe(`refused\tbad-roles\t${message}`);
        }
        expect(fx.held).toEqual([]);
        expect((await fx.onDisk()).rev).toBe(1);
    });

    test('a role for a CLI that is not here is refused by index', async () => {
        fx.knobs.installed = ['claude'];
        const gone = await fx.invoke('agent_team', args(THREE));
        expect(gone.lines[0]).toBe('refused\tcli-not-installed\trole 1 (codex): Codex is not installed on this machine');
        expect(gone.lines.slice(1)).toEqual(['cli\tclaude\tClaude Code']);
        expect((await fx.onDisk()).rev).toBe(1);
    });

    test('cwd goes to every role and has to stay inside the project folder', async () => {
        expect((await fx.invoke('agent_team', { ...args(THREE), cwd: fx.outside })).lines[0]).toStartWith('refused\tcwd-outside-project\t');
        const { lines } = await fx.invoke('agent_team', { ...args(THREE), cwd: 'src' });
        const canvas = await fx.canvasOnDisk();
        for (const line of lines.slice(1)) {
            expect(canvas.nodes.find((node) => node.id === line.split('\t')[0])!.cwd).toBe('./src');
        }
    });

    test('a caller that is not a node on the canvas gets a team without edges', async () => {
        const { lines } = await fx.invoke('agent_team', { ...args(THREE), view: 'board' }, 'chat');
        expect(lines.every((line) => line.split('\t')[3] === 'board')).toBe(true);
        // No caller on that canvas, so no edge to name in the last column either.
        expect(lines.every((line) => line.split('\t')[5] === '-')).toBe(true);
        expect((await fx.canvasOnDisk('board')).edges).toEqual([]);
        expect(fx.held).toHaveLength(3);
    });

    test('dry_run names every role it would open and writes nothing', async () => {
        const { status, lines } = await fx.invoke('agent_team', { ...args(THREE), dry_run: true });
        expect(status).toBe(200);
        expect(lines).toEqual([
            'dry-run\tgroup\tCrew\tmain\t-\t-',
            'dry-run\tterminal\tLexer\tmain\tclaude\tterm-1 -> <Lexer>',
            'dry-run\tchat\tParser\tmain\tcodex\tterm-1 -> <Parser>',
            'dry-run\tterminal\tDocs\tmain\tantigravity\tterm-1 -> <Docs>'
        ]);
        expect((await fx.onDisk()).rev).toBe(1);
        expect(fx.held).toEqual([]);
        expect(fx.lineage.openedCount('term-1')).toBe(0);
    });

    test('a label or a title past the cap is refused', async () => {
        const long = 'L'.repeat(MAX_TITLE_LENGTH + 1);
        expect((await fx.invoke('agent_team', args(THREE, long))).lines[0]).toBe(
            `refused\tbad-arguments\tlabel is ${MAX_TITLE_LENGTH + 1} characters and at most ${MAX_TITLE_LENGTH} fit in a name on the canvas`
        );
        expect((await fx.invoke('agent_start', { cli: 'claude', title: long })).lines[0]).toBe(
            `refused\tbad-arguments\ttitle is ${MAX_TITLE_LENGTH + 1} characters and at most ${MAX_TITLE_LENGTH} fit in a name on the canvas`
        );
        // A name of exactly the cap is a name, not a refusal.
        expect((await fx.invoke('node_new', { kind: 'note', title: 'L'.repeat(MAX_TITLE_LENGTH) })).status).toBe(200);
    });

    test('reads draws a line from every node it names into every role', async () => {
        const { lines } = await fx.invoke('agent_team', { ...args(THREE.slice(0, 2)), reads: 'note-1' });
        const ids = lines.slice(1, 3).map((line) => line.split('\t')[0]!);
        expect(lines.slice(3).map((line) => line.split('\t'))).toEqual([
            ['reads', expect.any(String), 'note-1', ids[0]!],
            ['reads', expect.any(String), 'note-1', ids[1]!]
        ]);
        const canvas = await fx.canvasOnDisk();
        expect(canvas.edges.filter((edge) => edge.from === 'note-1')).toEqual(
            ids.map((id) => ({ id: expect.any(String), from: 'note-1', to: id, label: 'context' }))
        );
    });
});

describe('the depth limit', () => {
    const args = (label: string) => ({ label, roles: JSON.stringify([{ title: 'Lexer', prompt: 'go', provider: 'claude' }]) });

    /* The team a person's own agent opens, and a token for the first of its members. */
    const openTeam = async (label = 'Crew', token = 'term'): Promise<string> => {
        const { lines } = await fx.invoke('agent_team', args(label), token);
        const member = lines[1]!.split('\t')[0]!;
        TOKENS.member = member;
        return member;
    };

    test('a person opens a team, its members open none, and a restart does not forget that', async () => {
        const member = await openTeam();
        expect(fx.lineage.depthOf(member)).toBe(MAX_TEAM_DEPTH);

        const refused = await fx.invoke('agent_team', args('Subcrew'), 'member');
        expect(refused.status).toBe(422);
        expect(refused.lines[0]).toBe(
            `refused\ttoo-deep\tYou sit at depth ${MAX_TEAM_DEPTH} and agent_team would open agents at depth ${MAX_TEAM_DEPTH + 1}; agent_team opens up to depth ${MAX_TEAM_DEPTH}`
        );
        expect(refused.lines.slice(1)).toEqual([
            `depth\tyou\t${MAX_TEAM_DEPTH}`,
            'depth\t0\ta node a person opened',
            `depth\tagent_start\topens up to depth ${MAX_AGENT_DEPTH}`,
            `depth\tagent_team\topens up to depth ${MAX_TEAM_DEPTH}`
        ]);

        // The depths are on disk, which is the moment a loop would otherwise start counting over.
        await fx.reloadLineage();
        expect(fx.lineage.depthOf(member)).toBe(MAX_TEAM_DEPTH);
        expect((await fx.invoke('agent_team', args('Subcrew'), 'member')).lines[0]).toStartWith('refused\ttoo-deep\t');
    });

    test('a member may still open one agent, and that one may open none', async () => {
        await openTeam();
        const opened = await madeId(fx.invoke('agent_start', { cli: 'claude' }, 'member'));
        expect(fx.lineage.depthOf(opened)).toBe(MAX_AGENT_DEPTH);

        TOKENS.deep = opened;
        const refused = await fx.invoke('agent_start', { cli: 'claude' }, 'deep');
        expect(refused.lines[0]).toBe(
            `refused\ttoo-deep\tYou sit at depth ${MAX_AGENT_DEPTH} and agent_start would open agents at depth ${MAX_AGENT_DEPTH + 1}; agent_start opens up to depth ${MAX_AGENT_DEPTH}`
        );
        expect(fx.lineage.openedCount(opened)).toBe(0);
    });

    test('one caller may not run away with a canvas, however deep it sits', async () => {
        for (let index = 0; index < MAX_OPENED_PER_CALLER; index += 1) {
            await fx.lineage.put({ projectId: fx.projectId, nodeId: `stub-${index}`, openedBy: 'term-1', depth: 1, agent: true });
        }
        const refused = await fx.invoke('agent_start', { cli: 'claude' });
        expect(refused.lines[0]).toBe(
            `refused\ttoo-many-agents\tYou have ${MAX_OPENED_PER_CALLER} agents open and this would open 1 more; one caller may have ${MAX_OPENED_PER_CALLER} open at a time. Removing a canvas node or finishing a hidden agent frees the count`
        );
        expect((await fx.invoke('agent_team', args('Crew'))).lines[0]).toStartWith('refused\ttoo-many-agents\t');
        expect((await fx.onDisk()).rev).toBe(1);

        // The nodes a person removed free the count again.
        await fx.lineage.prune(fx.projectId, new Set(['stub-0', 'stub-1']));
        expect((await fx.invoke('agent_team', args('Crew'))).status).toBe(200);
        expect((await fx.onDisk()).rev).toBe(2);
    });

    test('calls at the same moment are counted one after the other', async () => {
        const answers = await Promise.all(Array.from({ length: MAX_OPENED_PER_CALLER + 4 }, () => fx.invoke('agent_start', { cli: 'claude' })));
        expect(answers.filter((answer) => answer.status === 200)).toHaveLength(MAX_OPENED_PER_CALLER);
        expect(answers.filter((answer) => answer.lines[0]?.startsWith('refused\ttoo-many-agents\t'))).toHaveLength(4);
        expect(fx.lineage.openedCount('term-1')).toBe(MAX_OPENED_PER_CALLER);
    });
});

describe('dry_run', () => {
    test('agent prints what it would make, with the lines reads would draw, and writes nothing', async () => {
        const { status, lines } = await fx.invoke('agent_start', { cli: 'claude', prompt: 'hi', reads: 'note-1', dry_run: true });
        expect(status).toBe(200);
        expect(lines).toEqual([`dry-run\tchat\tmain\tclaude\tterm-1 -> ${NEW_NODE}`, `dry-run\treads\tnote-1 -> ${NEW_NODE}`]);
        expect((await fx.onDisk()).rev).toBe(1);
        expect(fx.held).toEqual([]);
    });

    test('a dry run still refuses what a real one would', async () => {
        expect((await fx.invoke('agent_start', { cli: 'claude', reads: 'ghost', dry_run: true })).lines[0]).toStartWith('refused\tunknown-node\t');
        fx.knobs.installed = ['codex'];
        expect((await fx.invoke('agent_start', { cli: 'claude', dry_run: true })).lines[0]).toStartWith('refused\tcli-not-installed\t');
        fx.knobs.installed = ['claude'];
        expect((await fx.invoke('agent_start', { cli: 'claude', group: 'note-1', dry_run: true })).lines[0]).toStartWith('refused\tunknown-group\t');
    });
});

describe('reaching another open project', () => {
    let other: string;
    let otherId: string;
    let reachOn: boolean;

    beforeEach(async () => {
        reachOn = true;
        other = join(fx.root, 'other');
        await mkdir(other);
        const opened = await fx.store.openProject({ folder: other });
        otherId = opened.summary.projectId;
        await fx.store.save(otherId, opened.document.rev, {
            name: 'other',
            color: '#654321',
            views: [
                {
                    kind: 'canvas',
                    id: 'work',
                    name: 'Work',
                    nodes: [{ id: 'note-b', kind: 'note', title: 'Their plan', x: 0, y: 0, w: 320, h: 240, body: 'ship it' }],
                    texts: [],
                    edges: [],
                    layouts: []
                },
                { kind: 'chat', id: 'chat-b', name: 'Their chat', node: {} }
            ]
        });
        fx.store.hold('client-1', otherId);
        fx.store.letGo('client-1', otherId);
    });

    function reaching(): AgentHost {
        return {
            ...fx.host(),
            reach: projectReach(fx.store, () => reachOn)
        };
    }

    test('agent opens on a canvas of the other project, in its folder, never wider than its caller', async () => {
        fx.knobs.modes = { 'term-1': 'supervised' };
        expect((await fx.invoke('agent_start', { cli: 'claude', project: otherId }, 'term', reaching())).lines[0]).toStartWith('refused\tview-required\t');
        const made = await fx.invoke('agent_start', { cli: 'claude', project: otherId, view: 'work', mode: 'full-access' }, 'term', reaching());
        expect(made.lines[0]).toStartWith('refused\tmode-above-parent\t');
        const id = await madeId(fx.invoke('agent_start', { cli: 'claude', project: otherId, view: 'work' }, 'term', reaching()));
        const placed = (await fx.store.read(otherId)).views.find((view): view is ProjectCanvasView => view.id === 'work')!;
        expect(placed.nodes.map((node) => node.id)).toContain(id);
        expect(placed.edges).toEqual([]);
        expect(fx.started.at(-1)).toMatchObject({ projectId: otherId, nodeId: id, openedBy: 'term-1', cwd: other });
        expect(fx.lineage.madeBy(id)).toBe('term-1');
        expect(fx.lineage.ceilingOf(id)).toBe('supervised');
        expect((await fx.canvasOnDisk()).nodes.map((node) => node.id)).not.toContain(id);
    });

    test('cwd stays inside the other project and machine works only from the own one', async () => {
        const outsideCwd = await fx.invoke('agent_start', { cli: 'claude', project: otherId, view: 'work', cwd: fx.folder }, 'term', reaching());
        expect(outsideCwd.lines[0]).toStartWith('refused\tcwd-outside-project\t');
        const remote = await fx.invoke(
            'agent_start',
            { cli: 'claude', project: otherId, view: 'work', machine: 'm', task: 't', prompt: 'p' },
            'term',
            reaching()
        );
        expect(remote.lines[0]).toStartWith('refused\tcross-project-refused\t');
    });

    test('a chat gives a task in the other project, judged a chat in its own', async () => {
        const made = await fx.invoke('agent_start', { cli: 'claude', project: otherId, view: 'work', task: 'Look', prompt: 'look around' }, 'chat', reaching());
        expect(made.status).toBe(200);
        const [id, , , , , taskId] = made.lines[0]!.split('\t');
        expect(fx.tasks.get(taskId!)).toMatchObject({ parentId: 'chat-1', childId: id, projectId: otherId });
        const terminal = await fx.invoke('agent_start', { cli: 'claude', project: otherId, view: 'work', task: 'Look', prompt: 'p' }, 'term', reaching());
        expect(terminal.lines[0]).toStartWith('refused\tnot-a-chat-parent\t');
    });
});
