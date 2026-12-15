import type { HostRegistry } from './registry.ts';

/* The code hosts of a project as an agent reads them, and the folder the agent works in, against which `#12` and its own branch are read. */
export interface HostsAgentHost {
    registry: HostRegistry;
    /* The folder a chat or terminal works in; null for a caller that runs in none, such as Voice. */
    cwdOf(nodeId: string): string | null;
}
