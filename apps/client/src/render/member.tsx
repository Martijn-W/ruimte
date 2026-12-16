import type { ExtensionErrorCode } from '@ruimte/contracts';
import { Component, type ReactNode } from 'react';
import { MemberContext, OMITTED_TEXT, RENDER_OMITTED } from './member-failure';
import type { Failure } from './sources';

/*
 * The boundary of one member of a scene. A member that cannot be drawn, a file of a kind the stage does not draw, one
 * outside the project or gone, or content that fails, is its frame and title with a line that says so, as a drawing with
 * nothing to draw is, so one node never costs the canvas around it. What the extension asked too much of, or lacks the
 * permission for, or a stage that ran out of time, still fails the whole render.
 */

export function Omitted({ code }: { code: ExtensionErrorCode }) {
    return (
        <div {...{ [RENDER_OMITTED]: code }} className="px-3 pb-3 text-xs text-text-muted">
            {OMITTED_TEXT[code] ?? 'Could not be drawn'}
        </div>
    );
}

export class MemberBoundary extends Component<{ children: ReactNode }, { failure: Failure | null }> {
    override state: { failure: Failure | null } = { failure: null };

    private readonly omit: (failure: Failure) => void;

    constructor(props: { children: ReactNode }) {
        super(props);
        this.omit = (failure) => this.setState((state) => (state.failure === null ? { failure } : state));
    }

    static getDerivedStateFromError(error: unknown) {
        return { failure: { code: 'failed', message: error instanceof Error ? error.message : String(error) } };
    }

    override render() {
        if (this.state.failure !== null) {
            return <Omitted code={this.state.failure.code} />;
        }

        return <MemberContext.Provider value={this.omit}>{this.props.children}</MemberContext.Provider>;
    }
}
