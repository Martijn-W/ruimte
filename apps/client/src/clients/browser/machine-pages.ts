import { create } from 'zustand';
import { MachinePortHost } from '@/clients/ports/machine-port-host';
import { PortStreamHub } from '@/clients/ports/stream-client';
import { desktop } from '@/desktop/bridge';
import { LOCAL_ENDPOINT_ID } from '@/state/endpoints';
import { useServers } from '@/state/server';
import { machineTransport, pool } from '@/transport';
import { machineAnswers } from '@/transport/features';

interface MachinePage {
    readonly id: string;
    readonly partition: string;
    readonly host: MachinePortHost;
    readonly stopWatching: () => void;
}

interface MachinePartitions {
    /* The partition of each machine whose local servers this window opens, once the shell made it. */
    byEndpoint: Record<string, string>;
}

export const useMachinePartitions = create<MachinePartitions>(() => ({ byEndpoint: {} }));

export type MachinePageRoute = { kind: 'pending' } | { kind: 'ready'; partition: string };

const HOST = /^http:\/\/((?:[a-z0-9-]{1,63}\.)*localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?(?:[/?#]|$)/i;

/*
 * Whether an address is a local server of the project's machine, the one kind of page the shell's session of that
 * machine opens: `localhost` (or a name under it), `127.0.0.1` or `[::1]`, over http. The shell holds every request of
 * such a page to the same spellings (`apps/desktop/src/machine-ports/http-head.ts`).
 */
export function isMachinePageUrl(url: string): boolean {
    return HOST.test(url);
}

/* Whether the machine said its switch is off; a machine without the switch, or one that has not said, is not off. */
export function machineLocalServersOff(endpointId: string): boolean {
    return useServers.getState().byEndpoint[endpointId]?.devicesOpenLocalServers === false;
}

function shellSupports(): boolean {
    const shell = desktop();

    return (
        shell !== null &&
        typeof shell.openMachinePorts === 'function' &&
        typeof shell.closeMachinePorts === 'function' &&
        typeof shell.machinePortsSend === 'function' &&
        typeof shell.onMachinePorts === 'function'
    );
}

/*
 * The pages of local servers on another machine. Each machine gets a session of its own in the shell, with a proxy
 * that only that session uses, and a host here that carries its bytes over the link this window already has to the
 * machine. The session goes when its last page goes or the link closes, and comes back with the next page.
 */
class MachinePages {
    private readonly pages = new Map<string, MachinePage>();
    private readonly preparing = new Set<string>();
    private readonly waiting = new Map<string, () => void>();

    /* Whether this shell and the machine can open its local servers here at all; an older shell or machine cannot. */
    supported(endpointId: string): boolean {
        return endpointId !== LOCAL_ENDPOINT_ID && shellSupports() && machineAnswers(pool.statusOf(endpointId), 'port.open');
    }

    routeFor(endpointId: string): MachinePageRoute {
        const page = this.pages.get(endpointId);

        if (page !== undefined) {
            return { kind: 'ready', partition: page.partition };
        }

        this.prepare(endpointId);

        return { kind: 'pending' };
    }

    isMachinePartition(partition: string): boolean {
        return [...this.pages.values()].some((page) => page.partition === partition);
    }

    release(endpointId: string): void {
        this.preparing.delete(endpointId);
        this.waiting.get(endpointId)?.();
        this.waiting.delete(endpointId);

        const page = this.pages.get(endpointId);

        if (page === undefined) {
            return;
        }

        this.pages.delete(endpointId);
        page.stopWatching();
        page.host.dispose('The page closed');
        desktop()?.closeMachinePorts?.(page.id);
        useMachinePartitions.setState((state) => {
            const byEndpoint = { ...state.byEndpoint };

            delete byEndpoint[endpointId];

            return { byEndpoint };
        });
    }

    private prepare(endpointId: string): void {
        const shell = desktop();

        if (this.preparing.has(endpointId) || this.waiting.has(endpointId) || shell === null || !shellSupports()) {
            return;
        }

        // A session made while the link is down would only answer that the machine is gone, so it waits for the link.
        if (pool.statusOf(endpointId).status !== 'open') {
            const stop = pool.subscribeStatus(endpointId, (status) => {
                if (status === 'open') {
                    stop();
                    this.waiting.delete(endpointId);
                    this.prepare(endpointId);
                }
            });

            this.waiting.set(endpointId, stop);

            return;
        }

        this.preparing.add(endpointId);

        void shell.openMachinePorts!({ endpointId })
            .then((opened) => {
                if (!this.preparing.delete(endpointId) || opened === null) {
                    if (opened !== null) {
                        shell.closeMachinePorts!(opened.id);
                    }

                    return;
                }

                const transport = machineTransport(endpointId);
                const host = new MachinePortHost({
                    id: opened.id,
                    shell: { onMachinePorts: shell.onMachinePorts!, machinePortsSend: shell.machinePortsSend! },
                    hub: new PortStreamHub(transport)
                });
                // The machine cannot say its streams ended when the link itself went, so this side ends them.
                const stopWatching = pool.subscribeStatus(endpointId, (status) => {
                    if (status === 'connecting') {
                        host.abortAll('The connection to the machine was lost');
                    } else if (status === 'closed') {
                        this.release(endpointId);
                    }
                });

                host.start();
                this.pages.set(endpointId, { id: opened.id, partition: opened.partition, host, stopWatching });
                useMachinePartitions.setState((state) => ({ byEndpoint: { ...state.byEndpoint, [endpointId]: opened.partition } }));
            })
            .catch(() => this.preparing.delete(endpointId));
    }
}

export const machinePages = new MachinePages();
