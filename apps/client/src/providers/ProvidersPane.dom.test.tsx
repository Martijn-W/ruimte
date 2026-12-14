import { afterEach, describe, expect, test } from 'bun:test';
import type { AgentServerStatus, ProviderInfo } from '@ruimte/contracts';
import { act } from 'react';
import { useServers } from '@/state/server';
import { useUi } from '@/state/ui';
import { clickOn, mount, until, type Mounted } from '../../testing/dom';
import { FakeMachine } from '../../testing/fake-machine';
import { openFakeWorkspace, type FakeWorkspace } from '../../testing/fake-workspace';

const ANTIGRAVITY: ProviderInfo = {
    kind: 'antigravity',
    name: 'Antigravity',
    installed: false,
    version: null,
    models: [],
    defaultModel: null,
    capabilities: {
        chat: true,
        terminal: true,
        hooks: true,
        streamsToolOutput: false,
        diffs: 'none',
        attachments: false,
        mentions: false,
        denyReason: false,
        allowAlways: true,
        asyncQuestions: false,
        compaction: 'none',
        reportsCost: false,
        reportsContextWindow: false,
        reportsThinking: false,
        slashCommands: false
    },
    resumeCommand: 'agy {flags} --conversation {id}',
    install: {
        description: "Google's coding agent, in a terminal and in a chat.",
        commands: { darwin: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' },
        signIn: [{ kind: 'chat' }]
    }
};

const CHAT_ONLY: ProviderInfo['capabilities'] = { ...ANTIGRAVITY.capabilities, terminal: false, hooks: false };

const NANOGPT: ProviderInfo = {
    kind: 'nanogpt',
    name: 'NanoGPT',
    installed: false,
    version: null,
    models: [],
    defaultModel: null,
    capabilities: CHAT_ONLY,
    resumeCommand: ''
};

const SERVER_MISSING: AgentServerStatus = { provider: 'antigravity', state: 'missing', version: '1.4.1', installed: null };

let machine: FakeMachine;
let workspace: FakeWorkspace;
let page: Mounted;

function stepStates(): Record<string, string | undefined> {
    const steps = [...document.querySelectorAll<HTMLElement>('[role="dialog"] li[data-state]')];
    return Object.fromEntries(steps.map((step) => [step.querySelector('h4')?.textContent ?? '', step.dataset.state]));
}

async function openProviders(providers: ProviderInfo[], server: AgentServerStatus = SERVER_MISSING): Promise<void> {
    machine = new FakeMachine();
    machine.answer('provider.list', () => ({ providers }));
    machine.answer('provider.server', () => ({ server }));
    workspace = await openFakeWorkspace(machine, { views: [] } as never, { activeViewId: null, views: {} });
    page = mount();
    await page.renderApp();
    await act(async () => useUi.getState().setSettings({ open: true, section: 'providers' }));
}

async function openInstallPage(): Promise<void> {
    await openProviders([ANTIGRAVITY]);
    const row = (): HTMLButtonElement | undefined =>
        [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((element) => element.textContent?.includes('Antigravity'));
    await until(() => row() !== undefined);
    await clickOn(row()!);
    await until(() => stepStates()['Install the CLI'] !== undefined);
}

afterEach(async () => {
    await page.unmount();
    // The stores outlive the page, and the next file would open on these settings.
    useUi.getState().setSettings({ open: false, section: 'appearance', target: null });
    useServers.setState({ byEndpoint: {} });
    workspace.close();
});

describe('installing Antigravity in Settings, Providers', () => {
    test('the CLI is done once `agy` is found, and the chat server is the step after it', async () => {
        await openInstallPage();
        expect(stepStates()).toMatchObject({ 'Install the CLI': 'current', 'Install the chat server': 'later' });

        // What the machine reports once `agy` is there and its chat server is not yet.
        act(() =>
            machine.emit('provider.changed', {
                providers: [{ ...ANTIGRAVITY, installed: true, version: '1.4.0', capabilities: { ...ANTIGRAVITY.capabilities, chat: false } }]
            })
        );
        await until(() => stepStates()['Install the CLI'] === 'done');
        expect(stepStates()['Install the chat server']).toBe('current');
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Installed, version 1.4.0.');
    });
});

describe('the providers list in Settings, Providers', () => {
    test('NanoGPT without a key needs setup and says why', async () => {
        await openProviders([NANOGPT]);
        const group = (): HTMLElement | null => document.querySelector<HTMLElement>('[role="dialog"] section[aria-label="Needs setup"]');
        await until(() => group()?.textContent?.includes('NanoGPT') === true);
        expect(group()?.textContent).toContain('NanoGPTNo key');
        expect(document.querySelector('[role="dialog"] section[aria-label="Ready"]')).toBeNull();
    });

    test('an agy too old for chats needs setup, says to update it and offers no chat server', async () => {
        const tooOld = { ...ANTIGRAVITY, installed: true, version: '1.4.0', capabilities: { ...ANTIGRAVITY.capabilities, chat: false } };
        await openProviders([tooOld], { provider: 'antigravity', state: 'unsupported', version: '', installed: null });
        const group = (): HTMLElement | null => document.querySelector<HTMLElement>('[role="dialog"] section[aria-label="Needs setup"]');
        await until(() => group()?.textContent?.includes('Update agy to chat') === true);
        expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('chat server');
    });
});
