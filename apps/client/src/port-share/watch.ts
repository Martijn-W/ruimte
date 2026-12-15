import { machineMode } from '@/desktop/bridge';
import { LOCAL_ENDPOINT_ID } from '@/state/endpoints';
import { usePortShares } from '@/state/port-shares';
import { pool } from '@/transport';
import { fireAndForget } from '@/transport-api/transport';
import { machineAnswers } from '@/transport/features';
import { watchPool, type LinkWatch, type WatchablePool } from '@/transport/pool-watch';

/*
 * The dev ports this machine shares with the person's phone and the asks for one, on the machine this app runs and only
 * there: only the local secret shares or declines, so a window on another machine has nothing to answer.
 */
export function startPortShareWatch(source: WatchablePool = pool): () => void {
    return watchPool((link, endpointId): LinkWatch => {
        if (endpointId !== LOCAL_ENDPOINT_ID || machineMode() !== 'local') {
            return { subscriptions: [] };
        }

        const load = (): void => {
            if (!machineAnswers(link.connection, 'port.list')) {
                return;
            }

            void fireAndForget(
                'port.list',
                link.request('port.list', {}).then((answer) => usePortShares.getState().set(answer.grants, answer.asks ?? []))
            );
        };

        return { onOpen: load, subscriptions: [link.on('port.changed', load), () => usePortShares.getState().clear()] };
    }, source);
}
