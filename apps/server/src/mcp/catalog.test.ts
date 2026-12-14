import { describe, expect, test } from 'bun:test';
import type { CanvasHost } from '../agent-calls/host.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { catalog } from './catalog-test-helpers.ts';
import type { ToolContext } from './catalog.ts';

describe('catalog', () => {
    test('a schema is one flat object without bounds, unions or nulls', () => {
        const text = JSON.stringify(catalog().map((tool) => tool.inputSchema));
        const keywords = ['additionalProperties', 'anyOf', 'oneOf', 'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', '"type":"null"'];

        expect(keywords.filter((keyword) => text.includes(keyword))).toEqual([]);
    });

    test('no description points at the CLI', () => {
        const pointing = catalog().filter((tool) => JSON.stringify([tool.description, tool.inputSchema]).includes('ruimte-context'));

        expect(pointing.map((tool) => tool.name)).toEqual([]);
    });

    test('every guide topic prints its format with fields in place of flags', async () => {
        const guide = catalog().find((tool) => tool.name === 'guide')!;
        const topics = guide.inputSchema.properties.topic?.enum ?? [];
        // A topic such as `models` reads the machine's own catalogs, so the call carries a registry.
        const providers = new ProviderRegistry();
        const host = { starts: { offeredKinds: () => providers.kinds(), provider: (kind) => providers.get(kind) } } as CanvasHost;
        const printed = await Promise.all(topics.map((topic) => guide.run({ topic }, { host } as ToolContext)));

        expect(topics.filter((_topic, index) => printed[index]!.lines.length === 0)).toEqual([]);
        expect(printed.flatMap((outcome) => outcome.lines).filter((line) => /(^|\s)--[a-z]|ruimte-context/.test(line))).toEqual([]);
    });
});
