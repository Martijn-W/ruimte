import type { AuthSession } from '@ruimte/contracts';
import i18next from 'i18next';
import { useEndpoints } from '@/state/endpoints';
import { useToasts } from '@/state/toasts';
import { useUi } from '@/state/ui';
import { fireAndForget, type Transport } from '@/transport-api/transport';
import { startMachineWatch } from '@/transport/machine-watch';

/* Where this client keeps, per machine, when the newest client it already told of came in. */
function watermarkKey(endpointId: string): string {
    return `ruimte.knownClients.${endpointId}`;
}

function readWatermark(endpointId: string): number | null {
    const raw = localStorage.getItem(watermarkKey(endpointId));
    const value = raw === null ? Number.NaN : Number(raw);

    return Number.isFinite(value) ? value : null;
}

/*
 * The clients of the account that came in on a machine since this client last looked: never itself and never another
 * machine working here. The first look only takes the watermark, so a client new to a machine names nobody.
 */
export function clientsSince(sessions: readonly AuthSession[], watermark: number | null): { fresh: AuthSession[]; watermark: number } {
    const clients = sessions.filter((session) => !session.current && session.machineId === undefined);
    const newest = Math.max(watermark ?? 0, ...clients.map((session) => session.createdAt));

    if (watermark === null) {
        return { fresh: [], watermark: newest };
    }

    const fresh = clients.filter((session) => session.createdAt > watermark).sort((left, right) => left.createdAt - right.createdAt);

    return { fresh, watermark: newest };
}

/* The Access tab of this machine's detail in the settings, where the person can revoke the client. */
export function openMachineAccess(endpointId: string): void {
    useUi.getState().setSettings({ open: true, section: 'machines', target: `machines.machine.access:${endpointId}` });
}

/*
 * Tells the person when a client of their account came in on a machine this client holds, with the client's name and a
 * button to the machine's Access tab. Read on every open and on every change of who is connected.
 */
export function watchNewClients(endpointId: string, transport: Transport): () => void {
    const check = async (): Promise<void> => {
        const { sessions } = await transport.request('auth.sessions', {});
        const { fresh, watermark } = clientsSince(sessions, readWatermark(endpointId));
        localStorage.setItem(watermarkKey(endpointId), String(watermark));
        const machine = useEndpoints.getState().endpoints.find((endpoint) => endpoint.id === endpointId)?.label ?? '';

        for (const session of fresh) {
            const id = `new-client-${endpointId}-${session.id}`;

            useToasts.getState().show({
                id,
                kind: 'success',
                persist: true,
                title: i18next.t('settings:machine.newClient.title', { client: session.label, machine }),
                description: i18next.t('settings:machine.newClient.description'),
                action: {
                    label: i18next.t('settings:machine.newClient.open'),
                    run: () => {
                        useToasts.getState().dismiss(id);
                        openMachineAccess(endpointId);
                    }
                }
            });
        }
    };

    const look = (): void => {
        fireAndForget('Looking for new clients', check());
    };

    if (transport.status === 'open') {
        look();
    }

    // Held for as long as this client holds the machine, so a client that comes in later is told of at once.
    return startMachineWatch(endpointId, {
        watch: 'client.watch',
        unwatch: 'client.unwatch',
        refresh: look,
        listen: (link) => [link.on('client.changed', look)]
    });
}
