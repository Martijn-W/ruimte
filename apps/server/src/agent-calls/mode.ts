import { ceilingForOpening, MODE_ORDER } from '@adecore/agents/providers';
import type { RuntimeMode } from '@ruimte/contracts';
import type { AgentCall } from './host.ts';

/*
 * The mode a caller acts in. A client elsewhere has no node whose mode the daemon could read, so the ceiling a
 * person put on its credential is its mode: what it may do itself is what an agent it starts in that mode may.
 */
export function callerMode(call: AgentCall): RuntimeMode {
    return call.external?.grant.ceiling ?? call.host.starts.modeOf(call.caller);
}

/* The mode an agent this call opens starts in at most, so a child never gets a wider mode than its parent. */
export function modeForOpening(call: AgentCall, requested: RuntimeMode | undefined): RuntimeMode {
    return ceilingForOpening(callerMode(call), requested);
}

/* How wide a mode is: a higher number allows more. */
export function modeRank(mode: RuntimeMode): number {
    return MODE_ORDER.indexOf(mode);
}
