import { afterEach, describe, expect, test } from 'bun:test';
import type { ExtensionManifest, ProjectSummary } from '@ruimte/contracts';
import i18next from 'i18next';
import { Component, createElement, type ReactNode } from 'react';
import { base64Of } from '@/base64';
import { defineBuiltIn } from '@/extensions/built-ins';
import { settingsGroupsWith } from '@/settings/sections';
import { startSharedStorage } from '@/shared-storage';
import { useContributions } from '@/state/extension-registry';
import { useProject } from '@/state/project';
import { mount, until } from '../../testing/dom';
import { connectFakeMachine, FakeMachine } from '../../testing/fake-machine';

const DISABLED_KEY = 'ruimte.builtIns.disabled';
const PROJECT: ProjectSummary = {
    projectId: 'project-a',
    name: 'A',
    color: '#000',
    folder: '/work/a',
    lastOpenedAt: 0,
    closedAt: null,
    available: true,
    icon: { kind: 'initial', value: 'A' },
    nameSource: 'chosen'
};
const BUILT_IN_API = new URL('./host/built-in-api.ts', import.meta.url).pathname;
const address = window.location.href;
const takeOuts: (() => void)[] = [];

afterEach(() => {
    takeOuts.splice(0).forEach((takeOut) => takeOut());
    window.history.replaceState(null, '', address);
    localStorage.removeItem(DISABLED_KEY);
});

/* Keeps what a child threw, as the boundary of a surface would show it. */
class Caught extends Component<{ caught: string[]; children?: ReactNode }, { failed: boolean }> {
    override state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    override componentDidCatch(error: unknown) {
        this.props.caught.push(error instanceof Error ? error.message : String(error));
    }

    override render() {
        return this.state.failed ? null : this.props.children;
    }
}

function manifest(id: string, permissions: Record<string, string> = {}): ExtensionManifest {
    return { id, name: id, version: '1.0.0', api: 1, permissions };
}

/* The API as a built-in's `@ruimte/extension/client` reaches it. */
async function apiOf(id: string): Promise<typeof import('./host/built-in-api')> {
    return (await import(`${BUILT_IN_API}?extension=${id}`)) as typeof import('./host/built-in-api');
}

/* A built-in whose entry adds a command through the public API, counting how often it ran. */
function counted(id: string, permissions?: Record<string, string>): { runs: number } {
    const count = { runs: 0 };

    takeOuts.push(
        defineBuiltIn({
            manifest: manifest(id, permissions),
            activate: async () => ({
                default: () => {
                    count.runs += 1;
                    void apiOf(id).then((api) => api.defineCommand({ id: 'hello', title: 'Hello', run: () => {} }));
                }
            })
        })
    );

    return count;
}

function commandOf(id: string): boolean {
    return useContributions.getState().commands.some((command) => command.id === `extension:${id}/hello`);
}

function turn(id: string, enabled: boolean): void {
    useContributions
        .getState()
        .builtIns.find((entry) => entry.id === id)
        ?.setEnabled(enabled);
}

describe('a built-in', () => {
    test('runs nothing that a person turned off before its entry came in', async () => {
        const count = counted('acme.overtaken');

        turn('acme.overtaken', false);
        // The start resumes once the loads came in, which this waits for too.
        await import('./host/loads');
        await Promise.resolve();

        expect(count.runs).toBe(0);
        expect(commandOf('acme.overtaken')).toBe(false);
    });

    test('holds to the permissions of its manifest', async () => {
        counted('acme.denied');
        await until(() => commandOf('acme.denied'));
        const api = await apiOf('acme.denied');

        expect((await api.chats.list()).ok).toBe(false);
    });

    test('reaches every name of the API an installed extension reaches', async () => {
        const { clientApiFor } = await import('./host/client-api');
        const installed = clientApiFor({ manifest: manifest('acme.names'), base: '/', disposers: [], settings: null });

        expect(Object.keys(await apiOf('acme.names')).sort()).toEqual(Object.keys(installed).sort());
    });

    test('draws a file of the project with FileDocument under the files.read of its own manifest', async () => {
        const machine = new FakeMachine();

        machine.answer('fs.readBytes', ({ path, offset }) => {
            const bytes = new TextEncoder().encode(path === '/work/a/notes.md' ? '# Notes\n\nShip on Friday.' : '');

            return { mime: 'text/markdown', size: bytes.byteLength, version: 'v1', offset, data: base64Of(bytes.subarray(offset)) };
        });
        takeOuts.push(connectFakeMachine(machine), () => useProject.setState({ current: null }));
        useProject.setState({ current: PROJECT });
        counted('acme.reader', { 'files.read': 'Reads notes' });
        counted('acme.blind');
        await until(() => commandOf('acme.reader') && commandOf('acme.blind'));

        const reader = await apiOf('acme.reader');
        const blind = await apiOf('acme.blind');
        const caught: string[] = [];
        const page = mount();

        await page.render(
            createElement(
                'div',
                null,
                createElement(reader.FileDocument, { path: 'notes.md' }),
                createElement(Caught, { caught }, createElement(blind.FileDocument, { path: 'notes.md' }))
            )
        );
        await until(() => page.host.textContent?.includes('Ship on Friday.') && caught.length > 0);
        expect(caught).toEqual(['acme.blind did not ask for the permission files.read in its manifest']);
        expect(machine.requests('fs.readBytes').map((request) => request.path)).toEqual(['/work/a/notes.md']);
        await page.unmount();
    });

    test('gets a section of its own in the settings, where an installed extension keeps its page under Extensions', async () => {
        const section = { group: 'workspace', after: 'views', label: 'section.label', description: 'section.description' } as const;
        const words = { section: { label: 'Acme', description: 'What Acme does.' } };

        takeOuts.push(
            defineBuiltIn({
                manifest: manifest('acme.section'),
                words: { en: async () => ({ default: words }) },
                activate: async () => ({
                    default: () => {
                        void apiOf('acme.section').then((api) => api.defineExtensionSettings({ component: async () => ({ default: () => null }), section }));
                    }
                })
            })
        );

        const { clientApiFor } = await import('./host/client-api');
        const installed = clientApiFor({ manifest: manifest('acme.installed'), base: '/', disposers: [], settings: null });

        installed.defineExtensionSettings({ component: async () => ({ default: () => null }), section });
        await until(() => useContributions.getState().settingsSections.some((each) => each.id === 'acme.section'));
        await until(() => i18next.t('extension-acme.section:section.label') === 'Acme');

        expect(useContributions.getState().settingsSections.map((each) => each.id)).not.toContain('acme.installed');
        expect(useContributions.getState().extensionSettings.map((each) => each.id)).toContain('acme.installed');
        expect(settingsGroupsWith(useContributions.getState().settingsSections)[1]?.sections.map((each) => each.id)).toContain('acme.section');
    });

    test('runs nothing in safe mode', async () => {
        window.history.replaceState(null, '', '?safe-mode');
        const count = counted('acme.safe');
        await Promise.resolve();

        expect(count.runs).toBe(0);
    });

    test('follows another window that turns it off and on, without writing the list back', async () => {
        const stop = startSharedStorage();
        const count = counted('acme.followed');
        const otherWindow = (disabled: string[]): void => {
            localStorage.setItem(DISABLED_KEY, JSON.stringify(disabled));
            window.dispatchEvent(new StorageEvent('storage', { key: DISABLED_KEY }));
        };

        await until(() => commandOf('acme.followed'));
        otherWindow(['acme.followed']);
        await until(() => !commandOf('acme.followed'));
        otherWindow([]);
        await until(() => commandOf('acme.followed'));
        stop();

        expect(count.runs).toBe(2);
        expect(localStorage.getItem(DISABLED_KEY)).toBe('[]');
    });
});
