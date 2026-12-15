import type { HostsAgentHost } from '../hosts/agent-host.ts';
import { hostToolkit } from '../tools/host-tools.ts';
import { defineAgentFeature } from './feature.ts';

declare module '../agent-calls/host.ts' {
    interface AgentHost {
        /* The code hosts the project's repositories are on, read through the person's own CLI; absent on a host that reads none. */
        hosts?: HostsAgentHost;
    }
}

export const hostFeature = defineAgentFeature({
    name: 'host',
    toolkit: hostToolkit,
    host: ({ git, agents }) => ({
        hosts: {
            registry: git.hosts,
            cwdOf: (nodeId) => agents.chats.get(nodeId)?.info.cwd ?? agents.sessions.get(nodeId)?.cwd ?? null
        }
    })
});
