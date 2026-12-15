import { AgentInfoSchema, AgentKindSchema } from '@adecore/agent-contracts/agent';
import { ChatAttachResultSchema } from '@adecore/agent-contracts/chat';
import {
    lossyItems,
    openUnion,
    openValues,
    readTolerant,
    type OpenUnions,
    type OpenWords,
    type TolerantWith,
    type ToleratedRead
} from '@adecore/agent-contracts/tolerance';
import type { z } from 'zod';
import { AgentIntegrationSchema, type AgentIntegration } from './agent-integrations.ts';
import { ARTIFACT_KINDS, ArtifactKindSchema } from './artifact.ts';
import { EndpointNameSourceSchema, ReachabilitySchema, type Reachability } from './auth.ts';
import { DesignPageResultSchema, type DesignPageResult, type DesignPageUnknownResult } from './design.ts';
import { MergeProposalStrategySchema, type MergeProposalStrategy } from './git.ts';
import { HostCheckStateSchema, HostStateSchema, HostUnreachableReasonSchema, type HostCheckState, type HostState, type HostUnreachableReason } from './host.ts';
import { KeepAwakeModeSchema, type KeepAwakeMode } from './keep-awake.ts';
import { TerminalShellSchema, type TerminalShell } from './machine-settings.ts';
import { MachineUpdateStatusSchema } from './machine-update.ts';
import { PortEndReasonSchema, PortHostSchema, type PortEndReason, type PortHost } from './port.ts';
import { ProjectSidebarResultSchema, ProjectSidebarViewSchema, type ProjectSidebarView } from './project-sidebar.ts';
import { NodeTitleSourceSchema, PROJECT_ICON_NAMES, ProjectIconNameSchema, ProjectListResultSchema, ProjectNameSourceSchema } from './project.ts';
import { PushNotifyKindSchema, type PushNotifyKind } from './push.ts';
import { TaskListResultSchema } from './task.ts';
import { TunnelProposalActionSchema, type TunnelProposalAction } from './tunnel.ts';
import { VoiceActivityKindSchema, VoiceActivityStatusSchema, VoicePhaseSchema, type VoiceActivityKind, type VoicePhase } from './voice.ts';

/*
 * Where a newer machine may add something without an older client refusing the whole reply, beside the stamps the chat
 * contracts carry themselves. A machine keeps parsing strictly; only a client reading what a machine sent applies them
 * (`readFromMachine`), and the iPhone app's generator reads the same stamps.
 */

// The CLIs the iPhone app knows by name; any other reads as a plain word there, as Gemini and Apple Intelligence do since they left.
export const KNOWN_AGENT_KINDS = ['claude', 'codex', 'copilot'] as const;

openValues(AgentKindSchema, 'AgentKind', { known: KNOWN_AGENT_KINDS });
openValues(ArtifactKindSchema, 'ArtifactKind', { known: ARTIFACT_KINDS });
openValues(ProjectIconNameSchema, 'ProjectIconName', { known: PROJECT_ICON_NAMES });

openValues(MachineUpdateStatusSchema, 'MachineUpdateStatus', { words: 'strings' });
openValues(PushNotifyKindSchema, 'PushNotifyKind', { words: 'strings' });
openValues(VoicePhaseSchema, 'VoicePhase', { words: 'strings' });
openValues(VoiceActivityKindSchema, 'VoiceActivityKind', { words: 'strings' });
openValues(VoiceActivityStatusSchema, 'VoiceActivityStatus', { words: 'strings' });
openValues(TunnelProposalActionSchema, 'TunnelProposalAction', { words: 'strings' });
// A later release may share another address family or end a stream for a reason of its own.
openValues(PortHostSchema, 'PortHost', { words: 'strings' });
openValues(PortEndReasonSchema, 'PortEndReason', { words: 'strings' });
openValues(MergeProposalStrategySchema, 'MergeProposalStrategy', { words: 'strings' });
// A host or provider added later brings states, check words and reasons of its own.
openValues(HostStateSchema, 'HostState', { words: 'strings' });
openValues(HostCheckStateSchema, 'HostCheckState', { words: 'strings' });
openValues(HostUnreachableReasonSchema, 'HostUnreachableReason', { words: 'strings' });

openValues(ReachabilitySchema, 'Reachability');
openValues(EndpointNameSourceSchema, 'EndpointNameSource');
openValues(KeepAwakeModeSchema, 'KeepAwakeMode');
openValues(TerminalShellSchema, 'TerminalShell');
openValues(AgentIntegrationSchema.shape.state, 'AgentIntegrationState');
openValues(NodeTitleSourceSchema, 'NodeTitleSource');
openValues(ProjectNameSourceSchema, 'ProjectNameSource');
openValues(ProjectSidebarViewSchema.shape.kind, 'ProjectSidebarViewKind');
openValues(ProjectSidebarViewSchema.shape.nodes.element.shape.kind, 'ProjectSidebarNodeKind');

openUnion(DesignPageResultSchema, 'DesignPageResult', { tag: 'kind', base: [] });

// One newer project or task left out keeps the page; these lists are only read, never written back.
lossyItems(ProjectListResultSchema.shape.projects);
lossyItems(ProjectSidebarResultSchema.shape.projects);
lossyItems(TaskListResultSchema.shape.tasks);

// A newer word in one sub-agent, workflow, visual or request of a session's agent leaves the rest of the chat or session standing.
lossyItems(ChatAttachResultSchema.shape.subagents.unwrap());
lossyItems(ChatAttachResultSchema.shape.workflows.unwrap());
lossyItems(ChatAttachResultSchema.shape.visuals.unwrap());
lossyItems(AgentInfoSchema.shape.requests.unwrap());

/*
 * The open vocabularies stamped here that are enums, by stamp name, as a strict parse types them. The name sources and
 * the node title source are left out on purpose: a client only compares them with one word of its own and sends them
 * back as they came, so a newer word reads as "not that one" and a stored document keeps its strict type.
 */
export type MachineOpenWords = {
    AgentIntegrationState: AgentIntegration['state'];
    HostCheckState: HostCheckState;
    HostState: HostState;
    HostUnreachableReason: HostUnreachableReason;
    KeepAwakeMode: KeepAwakeMode;
    MachineUpdateStatus: z.infer<typeof MachineUpdateStatusSchema>;
    MergeProposalStrategy: MergeProposalStrategy;
    PortEndReason: PortEndReason;
    PortHost: PortHost;
    ProjectSidebarNodeKind: ProjectSidebarView['nodes'][number]['kind'];
    ProjectSidebarViewKind: ProjectSidebarView['kind'];
    PushNotifyKind: PushNotifyKind;
    Reachability: Reachability;
    TerminalShell: TerminalShell;
    TunnelProposalAction: TunnelProposalAction;
    VoiceActivityKind: VoiceActivityKind;
    VoiceActivityStatus: z.infer<typeof VoiceActivityStatusSchema>;
    VoicePhase: VoicePhase;
};

/* The open unions stamped here, by stamp name: the type a strict parse gives and what a member this client cannot read becomes. */
export type MachineOpenUnions = {
    DesignPageResult: { known: DesignPageResult; unknown: DesignPageUnknownResult };
};

type Unions = OpenUnions & MachineOpenUnions;
type Words = OpenWords & MachineOpenWords;

/* `T` as a client reads it from a machine: an open union also holds its unknown member, an open vocabulary an `UnknownWord`. */
export type FromMachine<T> = TolerantWith<T, Unions, Words>;

/* Reads what a machine sent as a client should; what a client sends and what a machine receives stay strict. */
export function readFromMachine<S extends z.core.$ZodType>(schema: S, input: unknown): ToleratedRead<FromMachine<z.output<S>>> {
    return readTolerant<S, Unions, Words>(schema, input);
}
