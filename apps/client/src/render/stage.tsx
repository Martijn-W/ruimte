import { ChatHostProvider, useChatHost, type ChatHost } from '@adecore/agents-react';
import { Markdown } from '@adecore/agents-react/chat/ui';
import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { RenderTheme } from '@/render-port/render-port';
import { hangStage, stagedJobs, subscribeJobs, type Job } from './jobs';
import { RENDER_DIAGRAM, RENDER_PENDING } from './ready';
import { StageSourcesContext } from './sources';
import { StagedContent } from './targets';

/*
 * The render stage: draws each job of `jobs.ts` into its container in the theme asked for, whatever the window's own, with
 * every provider of the workspace.
 */

/* The fence a block of code is written in, longer than any run of backticks inside it. */
function fenced(language: string, code: string): string {
    const longest = Math.max(0, ...[...code.matchAll(/`+/g)].map((run) => run[0].length));
    const fence = '`'.repeat(Math.max(3, longest + 1));

    return `${fence}${language}\n${code}\n${fence}`;
}

/*
 * A diagram the stage can read: wrapped, so a diagram that failed tells itself apart from one still drawing, and drawn
 * by the chat's own diagram under a host without this wrapping.
 */
function StageDiagram({ code, host }: { code: string; host: Partial<ChatHost> }) {
    return (
        <div {...{ [RENDER_DIAGRAM]: '' }}>
            <ChatHostProvider host={host}>
                <Markdown text={fenced('mermaid', code)} />
            </ChatHostProvider>
        </div>
    );
}

/* The window's chat host in the theme asked for, so code and diagrams draw in it too. */
function themedHosts(parent: ChatHost, theme: RenderTheme): { staged: Partial<ChatHost>; diagram: Partial<ChatHost> } {
    const code = { ...parent.code, useMode: () => theme };
    const diagram = { code, renderCodeFence: parent.renderCodeFence };
    const staged = {
        code,
        renderCodeFence: (language: string | undefined, source: string): ReactNode =>
            language === 'mermaid' ? <StageDiagram code={source} host={diagram} /> : parent.renderCodeFence?.(language, source)
    };

    return { staged, diagram };
}

function StagedJob({ job }: { job: Job }) {
    const parent = useChatHost();
    const [hosts] = useState(() => themedHosts(parent, job.request.theme));

    // The first commit is there, and what still comes marks itself.
    useEffect(() => {
        job.container.querySelector(`:scope > [${RENDER_PENDING}="the first render"]`)?.remove();
    }, [job]);

    return createPortal(
        <ChatHostProvider host={hosts.staged}>
            <StageSourcesContext.Provider value={job.sources}>
                <StagedContent target={job.request.target} />
            </StageSourcesContext.Provider>
        </ChatHostProvider>,
        job.container
    );
}

/* Hangs in the workspace, where an export draws with every provider of the window. */
export function RenderStage() {
    const staged = useSyncExternalStore(subscribeJobs, stagedJobs);

    useEffect(() => hangStage(), []);

    return staged.map((job) => <StagedJob key={job.id} job={job} />);
}
