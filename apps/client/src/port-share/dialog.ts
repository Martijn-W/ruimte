import { lazyDialog } from '@adecore/ui';
import type { DialogContribution } from '@/registry/dialogs';
import { usePortShares } from '@/state/port-shares';

const PortAskDialog = lazyDialog(
    () => import('@/port-share/PortAskDialog'),
    'PortAskDialog',
    usePortShares,
    (s) => s.asks.length > 0
);

/* A phone waits for a person on this machine to share a dev port, wherever the window is. */
export const PORT_SHARE_DIALOGS: readonly DialogContribution[] = [{ id: 'port-ask', surface: 'dialog', component: PortAskDialog }];
