import { beforeEach, describe, expect, test } from 'bun:test';
import type { GitRepo } from '@ruimte/contracts';
import { FakeHostProvider } from './host-test-helpers.ts';
import { HostRegistry } from './registry.ts';

const FOLDER = '/work/project';

let remotes: Record<string, string>;
let branches: Record<string, string>;
let repos: GitRepo[];
let reads: number;
let now: number;
let registry: HostRegistry;

beforeEach(() => {
    remotes = {
        [FOLDER]: 'https://fake.test/owner/app',
        '/work/project/lib': 'https://fake.test/owner/lib',
        '/work/project/docs': 'https://elsewhere.test/docs'
    };
    branches = { [FOLDER]: 'main' };
    repos = [
        { path: FOLDER, label: 'project', kind: 'root' },
        { path: '/work/project/lib', label: 'lib', kind: 'nested' },
        { path: '/work/project/docs', label: 'docs', kind: 'nested' }
    ];
    reads = 0;
    now = 0;
    registry = new HostRegistry({
        providers: [new FakeHostProvider()],
        repos: async () => {
            reads += 1;

            return repos;
        },
        remoteOf: async (path) => remotes[path] ?? null,
        branchOf: async (path) => branches[path] ?? null,
        now: () => now
    });
});

describe('checkouts', () => {
    test('keeps the repositories on a host it reads, and reads them again after a minute', async () => {
        expect((await registry.checkouts(FOLDER)).map((checkout) => `${checkout.provider}:${checkout.locator}`)).toEqual(['fake:owner/app', 'fake:owner/lib']);
        expect(await registry.present(FOLDER)).toBe(true);
        expect(reads).toBe(1);

        now = 60_000;
        repos = [];

        expect(await registry.present(FOLDER)).toBe(false);
        expect(reads).toBe(2);
    });
});

describe('resolve', () => {
    test('reads a ref with its repository, inside the project or outside it', async () => {
        const inside = await registry.resolve(FOLDER, 'fake:owner/lib#4', null);
        const outside = await registry.resolve(FOLDER, 'other/thing#5', null);

        expect([inside.checkout.path, inside.number]).toEqual(['/work/project/lib', 4]);
        expect([outside.checkout.locator, outside.checkout.path, outside.number]).toEqual(['other/thing', FOLDER, 5]);
    });

    test("reads #12 against the caller's own checkout, else refuses to guess between repositories", async () => {
        const resolved = await registry.resolve(FOLDER, '#12', '/work/project/lib');

        expect(resolved.checkout.locator).toBe('owner/lib');
        await expect(registry.resolve(FOLDER, '#12', '/tmp/nowhere')).rejects.toMatchObject({
            code: 'ambiguous-ref',
            lines: ['repo\tfake:owner/app', 'repo\tfake:owner/lib']
        });
    });

    test('reads #12 against the one repository of a project that has one', async () => {
        repos = repos.slice(0, 1);

        expect((await registry.resolve(FOLDER, '#12', null)).checkout.locator).toBe('owner/app');
    });

    test('refuses text no provider owns', async () => {
        await expect(registry.resolve(FOLDER, 'ENG-12', null)).rejects.toMatchObject({ code: 'unknown-ref' });
    });
});

describe('here', () => {
    test('names the repository and branch of the folder a caller works in', async () => {
        const here = await registry.here(FOLDER);

        expect([here?.checkout.locator, here?.branch]).toEqual(['owner/app', 'main']);
        expect(await registry.here('/work/project/docs')).toBeNull();
    });
});
