import type { GitRepo, HostRepoStatus } from '@ruimte/contracts';
import { HostError, type HostCheckout, type HostProvider } from './provider.ts';

// A remote rarely changes, and the tool list asks on every session start.
const CHECKOUTS_TTL_MS = 60_000;

interface HostRegistryDeps {
    providers: readonly HostProvider[];
    /* The checkouts of a project folder, as the git panel lists them. */
    repos(folder: string): Promise<readonly GitRepo[]>;
    /* The URL of the remote `origin` of the checkout a folder is in; null without one. */
    remoteOf(path: string): Promise<string | null>;
    /* The branch checked out in a folder; null when it is in no checkout or on no branch. */
    branchOf(path: string): Promise<string | null>;
    now(): number;
}

/* An issue or a change a ref named: the provider that reads it, the repository and the number there. */
export interface ResolvedRef {
    provider: HostProvider;
    checkout: HostCheckout;
    number: number;
}

/* Where a caller works: the repository of its checkout on a host, and the branch it is on. */
export interface HostHere {
    provider: HostProvider;
    checkout: HostCheckout;
    branch: string | null;
}

const PREFIX = /^([a-z][a-z0-9-]*):(.+)$/;

/* The providers this machine has, and which of them a project's checkouts are on. */
export class HostRegistry {
    private readonly cached = new Map<string, { at: number; checkouts: Promise<HostCheckout[]> }>();
    private readonly deps: HostRegistryDeps;

    constructor(deps: HostRegistryDeps) {
        this.deps = deps;
    }

    provider(id: string): HostProvider | null {
        return this.deps.providers.find((provider) => provider.id === id) ?? null;
    }

    /* The checkouts of a project folder whose remote is on a host this machine has a provider for. */
    checkouts(folder: string): Promise<HostCheckout[]> {
        const now = this.deps.now();
        const cached = this.cached.get(folder);

        if (cached !== undefined && now - cached.at < CHECKOUTS_TTL_MS) {
            return cached.checkouts;
        }

        const checkouts = this.read(folder);

        this.cached.set(folder, { at: now, checkouts });
        // A failed read is not kept, so the next call tries again.
        checkouts.catch(() => this.cached.delete(folder));

        return checkouts;
    }

    async present(folder: string): Promise<boolean> {
        return (await this.checkouts(folder).catch(() => [])).length > 0;
    }

    async status(folder: string): Promise<HostRepoStatus[]> {
        const checkouts = await this.checkouts(folder);

        return Promise.all(checkouts.map((checkout) => this.providerOf(checkout).status(checkout)));
    }

    providerOf(checkout: HostCheckout): HostProvider {
        const provider = this.provider(checkout.provider);

        if (provider === null) {
            throw new HostError('no-host', `Ruimte cannot read ${checkout.provider} on this machine`);
        }

        return provider;
    }

    /* The repository and branch of the checkout a folder is in, when its remote is on a host this machine reads. */
    async here(path: string): Promise<HostHere | null> {
        const remote = await this.deps.remoteOf(path);
        const found = remote === null ? null : this.onHost(remote);

        if (found === null) {
            return null;
        }

        const label =
            path
                .split(/[\\/]/)
                .filter((part) => part !== '')
                .at(-1) ?? path;

        return {
            provider: found.provider,
            checkout: { provider: found.provider.id, locator: found.locator, label, path },
            branch: await this.deps.branchOf(path)
        };
    }

    /*
     * The issue or change a ref names: `<provider>:<locator>`, a link, or a short form a provider owns. A ref without its
     * repository is read against the caller's own checkout, else the one repository of the project on that host.
     */
    async resolve(folder: string, text: string, cwd: string | null): Promise<ResolvedRef> {
        const trimmed = text.trim();
        const prefixed = PREFIX.exec(trimmed);
        const named = prefixed === null ? null : this.provider(prefixed[1]!);
        const candidates = named === null ? this.deps.providers : [named];
        const rest = named === null ? trimmed : prefixed![2]!;
        const checkouts = await this.checkouts(folder);

        for (const provider of candidates) {
            const parsed = provider.parseRef(rest);

            if (parsed === null) {
                continue;
            }

            const own = checkouts.filter((checkout) => checkout.provider === provider.id);

            if (parsed.locator !== null) {
                const wanted = parsed.locator.toLowerCase();
                const checkout = own.find((candidate) => candidate.locator.toLowerCase() === wanted);

                // A repository outside the project reads the same way, its CLI run in the project folder.
                return {
                    provider,
                    checkout: checkout ?? { provider: provider.id, locator: parsed.locator, label: parsed.locator, path: folder },
                    number: parsed.number
                };
            }

            const here = cwd === null ? null : await this.here(cwd).catch(() => null);

            if (here !== null && here.provider === provider) {
                return { provider, checkout: here.checkout, number: parsed.number };
            }

            if (own.length === 1) {
                return { provider, checkout: own[0]!, number: parsed.number };
            }

            throw new HostError(
                'ambiguous-ref',
                own.length === 0
                    ? `${trimmed} names no repository, and the project has none on ${provider.id}`
                    : `${trimmed} could be in any of these repositories; name one`,
                own.map((checkout) => `repo\t${checkout.provider}:${checkout.locator}`)
            );
        }

        throw new HostError(
            'unknown-ref',
            `${trimmed} is no issue or change Ruimte reads; name it as a link, owner/name#12, #12 or github:owner/name#12`,
            checkouts.map((checkout) => `repo\t${checkout.provider}:${checkout.locator}`)
        );
    }

    private onHost(remote: string): { provider: HostProvider; locator: string } | null {
        for (const provider of this.deps.providers) {
            const locator = provider.repoOf(remote);

            if (locator !== null) {
                return { provider, locator };
            }
        }

        return null;
    }

    private async read(folder: string): Promise<HostCheckout[]> {
        const repos = await this.deps.repos(folder);
        const found = await Promise.all(
            repos.map(async (repo) => {
                const remote = await this.deps.remoteOf(repo.path);
                const host = remote === null ? null : this.onHost(remote);

                return host === null ? null : { provider: host.provider.id, locator: host.locator, label: repo.label, path: repo.path };
            })
        );
        const seen = new Set<string>();

        // Two checkouts of one repository, such as a submodule beside its own clone, read as one.
        return found.filter((checkout): checkout is HostCheckout => {
            if (checkout === null || seen.has(`${checkout.provider}:${checkout.locator}`)) {
                return false;
            }

            seen.add(`${checkout.provider}:${checkout.locator}`);

            return true;
        });
    }
}
