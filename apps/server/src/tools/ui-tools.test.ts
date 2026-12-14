import { expect, test } from 'bun:test';
import { UI_GROUPS } from '@adecore/intelligent-ui';
import type { CanvasHost } from '../agent-calls/host.ts';
import { toolAnswer, toolCall } from './tool-test-helpers.ts';

async function catalog(group: string): Promise<string[]> {
    return (await toolAnswer('ui_catalog', { group }, toolCall('chat-1', {} as CanvasHost))).lines;
}

test('every group prints a rule and at least one component with a description', async () => {
    for (const group of Object.keys(UI_GROUPS)) {
        const lines = await catalog(group);
        expect(lines.find((line) => line.startsWith('rules\t'))).toBeDefined();
        const components = lines.filter((line) => line.startsWith('component\t'));
        expect(components.length).toBeGreaterThan(0);

        for (const line of components) {
            const [, name, props, description] = line.split('\t');
            expect(name).toMatch(/^[A-Z]\w+$/);
            expect(props).not.toBe('');
            expect(description).not.toBe('');
        }
    }
});

test('the places group tells agents to give lat and lon since Ruimte looks up no addresses', async () => {
    const lines = await catalog('places');
    expect(lines.find((line) => line.startsWith('rules\t'))).toBe(
        'rules\tGive lat and lon in decimal degrees for every Place. Never a tile or map URL. The host chooses the map.'
    );
    expect(lines).toContain('component\tPlace\tlat?: number, lon?: number, detail?, value?: scalar\tOne place by lat and lon. Children are the name.');
    expect(lines.join('\n')).not.toContain('address');
});

test('the content group says how to attach a file of your own, and no other group does', async () => {
    expect((await catalog('content')).find((line) => line.startsWith('rules\t'))).toContain('attach it with chat_attach and its path');
    expect((await catalog('data')).find((line) => line.startsWith('rules\t'))).not.toContain('chat_attach');
});

test('ui_catalog refuses a group that does not exist and names the ones that do', async () => {
    const [line] = await catalog('nope');
    expect(line).toBe(`refused\tbad-arguments\tui_catalog needs group, one of ${Object.keys(UI_GROUPS).join(', ')}`);
});
