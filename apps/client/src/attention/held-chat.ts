import { useChats, type ChatState } from '@adecore/agents-react/state';
import { useMemo } from 'react';

/*
 * A chat this window holds, read from its structure. A streamed word changes none of the fields read
 * here, so a Needs you card redraws for a new request or status and never per delta.
 */
export function useHeldChat(key: string | null): ChatState | undefined {
    const info = useChats((state) => (key === null ? undefined : state.byKey[key]?.info));
    const structure = useChats((state) => (key === null ? undefined : state.byKey[key]?.structure));
    const order = useChats((state) => (key === null ? undefined : state.byKey[key]?.order));
    const waitingBefore = useChats((state) => (key === null ? undefined : state.byKey[key]?.waitingBefore));

    // Kept by hand: the prompts built from it feed an effect of `WaitingPrompt`.
    return useMemo(() => {
        if (info === undefined || structure === undefined || order === undefined) {
            return undefined;
        }

        return { info, items: structure, structure, order, ...(waitingBefore === undefined ? {} : { waitingBefore }) };
    }, [info, structure, order, waitingBefore]);
}
