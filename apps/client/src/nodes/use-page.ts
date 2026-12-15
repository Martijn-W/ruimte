import { useEffect } from 'react';
import { useMachinePartitions } from '@/clients/browser/machine-pages';
import { localBrowserRouteAvailable } from '@/clients/browser/owner-route';
import { browserRegistry } from '@/clients/browser/registry';
import { isDesktop } from '@/desktop/bridge';
import { useEndpointId } from '@/state/current-endpoint';
import { LOCAL_ENDPOINT_ID, useEndpoints } from '@/state/endpoints';
import { endpointKey } from '@/state/keys';
import { useServers } from '@/state/server';
import { useNodeHost } from '@/surface/nodes/node-host';
import { useMachineAnswers } from '@/transport/features';

/* The local machine's daemon id, which decides whether a page's route is open; a caller may only need the redraw. */
export function useLocalDaemonId(): string | null | undefined {
    return useEndpoints((store) => store.endpoints.find((endpoint) => endpoint.id === LOCAL_ENDPOINT_ID)?.daemonId);
}

/*
 * Keeps one page alive for this client, started at the node's saved address. The page itself is a
 * <webview> in the parking layer. A node without an address has no page and shows the splash until
 * something gives it one.
 */
export function usePage(id: string): void {
    const host = useNodeHost(id);
    const savedUrl = host?.url ?? '';
    const owner = host?.browserOwner;
    const endpointId = useEndpointId();
    const key = endpointKey(endpointId, id);
    const localDaemonId = useLocalDaemonId();
    // A local server of another machine opens once the link says the machine answers for it and the shell made its session.
    const machinePorts = useMachineAnswers(endpointId, 'port.open');
    const localServersOff = useServers((store) => store.byEndpoint[endpointId]?.devicesOpenLocalServers === false);
    const machinePartition = useMachinePartitions((store) => store.byEndpoint[endpointId]);
    const available = isDesktop() && localBrowserRouteAvailable(endpointId, savedUrl, owner, localDaemonId);

    useEffect(() => {
        if (isDesktop() && savedUrl !== '') {
            browserRegistry.ensure(key, savedUrl, owner);
        } else if (!available) {
            browserRegistry.suspend(key);
        }
        // The page stays when this unmounts (culling, a view switch); only a delete destroys it.
    }, [key, available, savedUrl, owner, machinePorts, localServersOff, machinePartition]);
}
