import type { RequestMap, RequestType } from '@ruimte/contracts';
import { machineTransport, pool } from '@/transport';
import { fireAndForget } from '@/transport-api/transport';
import { machineAnswers } from '@/transport/features';
import type { Transport } from '../transport-api/transport';

/* A request the machine takes with nothing in it, which is what a watch and its end are. */
export type BareRequest = { [K in RequestType]: Record<string, never> extends RequestMap[K]['payload'] ? K : never }[RequestType];

const holders = new Map<string, number>();

/*
 * One watch of a machine, held while a surface needs it. It asks the machine to watch on an open link
 * and again after every reconnect, and lets go on the way out. `listen` binds what the caller hears
 * from the link; `refresh` reads the caller's lists again whenever a link has just opened.
 */
export function startMachineWatch(
    endpointId: string,
    { watch, unwatch, refresh, listen }: { watch: BareRequest; unwatch: BareRequest; refresh(): void; listen(transport: Transport): (() => void)[] }
): () => void {
    const transport = machineTransport(endpointId);
    // The machine keeps one watch per client, so the last holder of it is the one that lets go.
    const key = `${endpointId}\u0000${watch}`;
    holders.set(key, (holders.get(key) ?? 0) + 1);
    const ask = (): void => {
        if (transport.status === 'open' && machineAnswers(pool.statusOf(endpointId), watch)) {
            void fireAndForget('transport.request', transport.request(watch, {}));
        }
    };
    const offListen = listen(transport);
    const offStatus = transport.subscribeStatus((status) => {
        if (status === 'open') {
            ask();
            refresh();
        }
    });

    ask();

    return () => {
        for (const off of offListen) {
            off();
        }

        offStatus();
        const left = (holders.get(key) ?? 1) - 1;

        if (left > 0) {
            holders.set(key, left);

            return;
        }

        holders.delete(key);

        if (transport.status === 'open' && machineAnswers(pool.statusOf(endpointId), unwatch)) {
            void fireAndForget('transport.request', transport.request(unwatch, {}));
        }
    };
}
