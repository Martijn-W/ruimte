import { join } from 'node:path';
import { CodedError } from '@adecore/agents';
import { PortGrantSchema, type PortAsk, type PortGrant, type PortHost } from '@ruimte/contracts';
import { z } from 'zod';
import { JsonFileStore } from '../json-file-store.ts';

const PORTS_DIR = 'ports';

/* More than a person shares by hand, and few enough that the list stays one request. */
const MAX_PORT_GRANTS = 256;

/* Asks wait for a person without a clock, so a new one past this pushes out the oldest. */
const MAX_PORT_ASKS = 16;

const StoredPortsSchema = z.object({ version: z.literal(1), grants: z.array(PortGrantSchema).max(MAX_PORT_GRANTS) });
type StoredPorts = z.infer<typeof StoredPortsSchema>;

export class PortGrantError extends CodedError {}

export function portsStore(home: string | undefined): JsonFileStore<StoredPorts> {
    return new JsonFileStore(home === undefined ? undefined : join(home, PORTS_DIR, 'grants.json'), StoredPortsSchema, 'no port is shared');
}

/* Why no grant may name this port, or null: the ports Ruimte listens on stay Ruimte's. */
export function deniedPortReason(port: number, denied: readonly number[]): string | null {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return `${port} is no port`;
    }

    return denied.includes(port) ? `Port ${port} belongs to Ruimte itself and is never shared` : null;
}

interface PortGrantsOptions {
    store: JsonFileStore<StoredPorts>;
    /* The ports Ruimte listens on, which no grant may name; read again at every open. */
    deniedPorts(): readonly number[];
    random(bytes: number): string;
    now(): number;
    changed(): void;
}

/*
 * The development ports a person on the machine shared, kept under `$RUIMTE_HOME` until someone revokes them, and
 * the asks of the account's other clients for one, in memory until a person shares or declines. A grant is the only
 * way a client reaches a loopback service through the machine connection: discovery, an ask, a launch's port or a
 * URL in a project file grants nothing.
 */
export class PortGrants {
    private readonly options: PortGrantsOptions;
    private grants: PortGrant[];
    private asks: PortAsk[] = [];
    private readonly revokedListeners = new Set<(grant: PortGrant) => void>();

    constructor(options: PortGrantsOptions) {
        this.options = options;
        this.grants = options.store.read()?.grants ?? [];
    }

    list(): PortGrant[] {
        return [...this.grants];
    }

    pendingAsks(): PortAsk[] {
        return [...this.asks];
    }

    find(id: string): PortGrant | undefined {
        return this.grants.find((grant) => grant.id === id);
    }

    /* Why the grant may not be used now, or null; asked at every open since the ports Ruimte listens on can change. */
    deniedReason(grant: PortGrant): string | null {
        return deniedPortReason(grant.port, this.options.deniedPorts());
    }

    /* Sharing the same endpoint of the same project twice answers the grant that exists. Every ask it answers goes. */
    share(projectId: string, port: number, host: PortHost): PortGrant {
        const reason = deniedPortReason(port, this.options.deniedPorts());

        if (reason !== null) {
            throw new PortGrantError('port-denied', reason);
        }

        const existing = this.grants.find((grant) => grant.projectId === projectId && grant.port === port && grant.host === host);

        if (existing !== undefined) {
            this.dropAsks(projectId, port);

            return existing;
        }

        if (this.grants.length >= MAX_PORT_GRANTS) {
            throw new PortGrantError('too-many-grants', `Only ${MAX_PORT_GRANTS} ports can be shared at once. Stop sharing one first`);
        }

        const grant: PortGrant = {
            id: this.options.random(12),
            projectId,
            host,
            port,
            createdAt: this.options.now()
        };

        this.grants = [...this.grants, grant];
        this.asks = this.asks.filter((ask) => ask.projectId !== projectId || ask.port !== port);
        this.save();

        return grant;
    }

    /*
     * A client asks a person on the machine to share a port. The grant when there is one already; an ask for the
     * same port of the same project again answers the one that waits, so asking twice raises nothing twice.
     */
    ask(projectId: string, port: number, from: string | undefined): { grant?: PortGrant; ask?: PortAsk } {
        const reason = deniedPortReason(port, this.options.deniedPorts());

        if (reason !== null) {
            throw new PortGrantError('port-denied', reason);
        }

        const grant = this.grants.find((entry) => entry.projectId === projectId && entry.port === port);

        if (grant !== undefined) {
            return { grant };
        }

        const waiting = this.asks.find((entry) => entry.projectId === projectId && entry.port === port);

        if (waiting !== undefined) {
            return { ask: waiting };
        }

        const ask: PortAsk = { id: this.options.random(12), projectId, port, ...(from === undefined ? {} : { from }), askedAt: this.options.now() };

        this.asks = [...this.asks, ask].slice(-MAX_PORT_ASKS);
        this.options.changed();

        return { ask };
    }

    /* False for an ask that was gone already. */
    decline(id: string): boolean {
        if (!this.asks.some((ask) => ask.id === id)) {
            return false;
        }

        this.asks = this.asks.filter((ask) => ask.id !== id);
        this.options.changed();

        return true;
    }

    /* False for a grant that was gone already. Every stream of it ends before this returns. */
    revoke(id: string): boolean {
        const grant = this.find(id);

        if (grant === undefined) {
            return false;
        }

        this.grants = this.grants.filter((entry) => entry.id !== id);
        this.save();

        for (const listener of this.revokedListeners) {
            listener(grant);
        }

        return true;
    }

    onRevoked(listener: (grant: PortGrant) => void): () => void {
        this.revokedListeners.add(listener);

        return () => {
            this.revokedListeners.delete(listener);
        };
    }

    private dropAsks(projectId: string, port: number): void {
        const before = this.asks.length;

        this.asks = this.asks.filter((ask) => ask.projectId !== projectId || ask.port !== port);

        if (this.asks.length !== before) {
            this.options.changed();
        }
    }

    private save(): void {
        this.options.store.write({ version: 1, grants: this.grants });
        this.options.changed();
    }
}
