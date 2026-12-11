import { expect, test } from 'bun:test';
import { rewriteDocument } from './rewrite.ts';
import { KEY, ORIGIN, SECRET } from './test/harness.ts';

test('rewriting preserves every source name, its position and its resource kind', async () => {
    const url = `https://api.tomtom.com/maps/orbis/map-display/tile/{z}/{x}/{y}?apiVersion=2&key=${KEY}`;
    const names = ['roads', '__proto__', 'constructor'];
    const sources = Object.fromEntries(names.map((name) => [name, { tiles: [url, url], url }]));

    const style = (await rewriteDocument({ sources }, SECRET, KEY, ORIGIN)) as { sources: Record<string, { tiles: string[]; url: string }> };
    const tile = style.sources.roads!.tiles[0]!;

    expect(Object.keys(style.sources)).toEqual(names);
    expect(tile.startsWith(ORIGIN)).toBe(true);

    for (const source of Object.values(style.sources)) {
        expect(source).toEqual({ tiles: [tile, tile], url: '' });
    }
});
