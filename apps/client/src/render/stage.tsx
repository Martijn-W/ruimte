import { ThemeScope } from '@adecore/ui';
import { useEffect, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { hangStage, stagedJobs, subscribeJobs, type Job } from './jobs';
import { RENDER_PENDING } from './ready';
import { StageSourcesContext } from './sources';
import { StagedContent } from './targets';

/*
 * The render stage: draws each job of `jobs.ts` into its container in the theme asked for, whatever the window's own, with
 * every provider of the workspace.
 */

function StagedJob({ job }: { job: Job }) {
    // The first commit is there, and what still comes marks itself.
    useEffect(() => {
        job.container.querySelector(`:scope > [${RENDER_PENDING}="the first render"]`)?.remove();
    }, [job]);

    return createPortal(
        // The side of the theme asked for, for the CSS and for what draws in script, such as code and diagrams.
        <ThemeScope theme={job.request.theme} className="contents">
            <StageSourcesContext.Provider value={job.sources}>
                <StagedContent target={job.request.target} />
            </StageSourcesContext.Provider>
        </ThemeScope>,
        job.container
    );
}

/* Hangs in the workspace, where an export draws with every provider of the window. */
export function RenderStage() {
    const staged = useSyncExternalStore(subscribeJobs, stagedJobs);

    useEffect(() => hangStage(), []);

    return staged.map((job) => <StagedJob key={job.id} job={job} />);
}
