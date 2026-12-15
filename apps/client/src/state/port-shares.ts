import type { FromMachine, PortAsk, PortGrant } from '@ruimte/contracts';
import { create } from 'zustand';

interface PortSharesStore {
    /* The dev ports a person on the machine this window runs shared with their phone. */
    grants: readonly FromMachine<PortGrant>[];
    /* The phones that wait for a person here to share a port, oldest first. */
    asks: readonly FromMachine<PortAsk>[];
    /* False until the machine answered, and on a machine that shares no ports. */
    answered: boolean;
    set(grants: readonly FromMachine<PortGrant>[], asks: readonly FromMachine<PortAsk>[]): void;
    clear(): void;
}

export const usePortShares = create<PortSharesStore>((set) => ({
    grants: [],
    asks: [],
    answered: false,
    set(grants, asks) {
        set({ grants, asks, answered: true });
    },
    clear() {
        set({ grants: [], asks: [], answered: false });
    }
}));
