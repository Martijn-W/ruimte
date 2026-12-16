import type { ExtensionErrorCode } from '@ruimte/contracts';
import { createContext, useContext, useLayoutEffect } from 'react';
import type { Failure } from './sources';

/* Which failures inside a member of a scene are the member's alone, and how a piece of it hands one over (`member.tsx`). */

const OMITTED_CODES: ReadonlySet<ExtensionErrorCode> = new Set(['unavailable', 'not-found', 'outside-project', 'failed']);

/* Marks a member drawn as its frame alone, with the code of why; the stage never counts it as a failure. */
export const RENDER_OMITTED = 'data-render-omitted';

/* No path or message of the failure: a message may name a folder of this computer, which an export never carries. */
export const OMITTED_TEXT: Partial<Record<ExtensionErrorCode, string>> = {
    unavailable: 'Cannot be drawn in an export',
    'not-found': 'Not found',
    'outside-project': 'Outside the project'
};

export function omitsMember(code: ExtensionErrorCode): boolean {
    return OMITTED_CODES.has(code);
}

export const MemberContext = createContext<((failure: Failure) => void) | null>(null);

/*
 * Whether a failure inside a member is the member's alone: if so it is handed to the member, which draws its frame
 * instead, before the stage reads it, since a layout effect lands in the same commit.
 */
export function useMemberOmits(failure: Failure | null): boolean {
    const omit = useContext(MemberContext);
    const omitted = omit !== null && failure !== null && omitsMember(failure.code);
    const code = failure?.code;
    const message = failure?.message;

    useLayoutEffect(() => {
        if (omitted && code !== undefined && message !== undefined) {
            omit({ code, message });
        }
    }, [omit, omitted, code, message]);

    return omitted;
}
