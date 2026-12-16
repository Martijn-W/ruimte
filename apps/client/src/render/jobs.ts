import { RenderError, type StageRequest } from '@/render-port/render-port';
import { containerPage, pageClock, RENDER_PENDING, waitUntilReady } from './ready';
import type { StageSources } from './sources';

/*
 * The jobs of the render stage: what an export draws, mounted fresh from the file as it is saved, never taken from a node
 * on screen. Each job gets a container off screen in this window, which `RenderStage` draws into with every provider the
 * window has; once what it drew settled, the container is handed on and taken down again.
 */

export interface Job {
    readonly id: number;
    readonly request: StageRequest;
    readonly container: HTMLDivElement;
    readonly sources: StageSources;
}

let jobs: readonly Job[] = [];
let nextId = 1;
let stages = 0;
const listeners = new Set<() => void>();

function setJobs(next: readonly Job[]): void {
    jobs = next;
    listeners.forEach((listener) => listener());
}

export function subscribeJobs(listener: () => void): () => void {
    listeners.add(listener);

    return () => listeners.delete(listener);
}

export function stagedJobs(): readonly Job[] {
    return jobs;
}

/* A stage hangs in the page from now until the returned function runs, so a render has somewhere to draw. */
export function hangStage(): () => void {
    stages += 1;

    return () => {
        stages -= 1;
    };
}

/* A place out of view that keeps its width, which no click, key or screen reader reaches. */
function stageContainer(request: StageRequest): HTMLDivElement {
    const container = document.createElement('div');

    container.dataset.theme = request.theme;
    container.dataset.renderStage = '';
    container.inert = true;
    container.setAttribute('aria-hidden', 'true');
    Object.assign(container.style, { position: 'fixed', left: '-100000px', top: '0', width: `${request.width}px`, pointerEvents: 'none' });

    // Until the first commit of what it draws, so an empty container never reads as ready.
    const first = document.createElement('span');

    first.setAttribute(RENDER_PENDING, 'the first render');
    container.append(first);

    return container;
}

export async function renderOnStage<Value>(request: StageRequest, take: (container: HTMLElement) => Value | Promise<Value>): Promise<Value> {
    if (stages === 0) {
        throw new RenderError('unavailable', 'Rendering needs an open project in this window');
    }

    const container = stageContainer(request);
    const job: Job = { id: nextId++, request, container, sources: { link: request.link, within: request.within } };

    document.body.append(container);
    setJobs([...jobs, job]);

    try {
        await waitUntilReady(containerPage(container), request.clock ?? pageClock(), request.deadlineMs);

        return await take(container);
    } finally {
        setJobs(jobs.filter((each) => each !== job));
        container.remove();
    }
}
