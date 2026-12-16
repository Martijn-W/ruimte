import type { ExtensionErrorCode } from '@ruimte/contracts';
import type { ComponentType } from 'react';
import type { Transport } from '@/transport-api/transport';

/*
 * The door to the render stage for a module below it, which `wiring` fills (`provideRender`): the stage draws with the
 * files, the chat host and the workspace above, which an extension's host may not import.
 */

export type RenderTheme = 'light' | 'dark';

/*
 * What is drawn. A file is read as the machine holds it, never from an open editor, and drawn as a document: markdown,
 * code or an image. A component is an extension's own, loaded lazily. HTML skips the stage.
 */
export type RenderTarget =
    | { kind: 'file'; path: string }
    | { kind: 'component'; load: () => Promise<{ default: ComponentType<object> }>; props?: object }
    | { kind: 'html'; html: string };

export type StagedTarget = Exclude<RenderTarget, { kind: 'html' }>;

/* HTML needs no stage: it is the document already. */
export function needsStage(target: RenderTarget): target is StagedTarget {
    return target.kind !== 'html';
}

/* Time as the stage reads it. A frame of the page is optional: a covered window gets none, and a timer stands in. */
export interface RenderClock {
    now(): number;
    setTimeout(run: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
    requestFrame?(run: () => void): unknown;
    cancelFrame?(handle: unknown): void;
}

export interface StageRequest {
    target: StagedTarget;
    /* The project folder. The file and every image it names stay inside it, past any symlink too. */
    within: string;
    /* The link of the machine the call began on, which every read goes over. */
    link: Transport;
    theme: RenderTheme;
    /* The width of what is drawn in CSS pixels, such as the width of a page's content. */
    width: number;
    /* How long the stage waits for what it draws to settle; 30 seconds by default. */
    deadlineMs?: number;
    /* The page's own by default. */
    clock?: RenderClock;
}

/* Why a render gave no container, under the code an extension reads. */
export class RenderError extends Error {
    readonly code: ExtensionErrorCode;

    constructor(code: ExtensionErrorCode, message: string) {
        super(message);
        this.code = code;
    }
}

/* Draws the target, waits until it settled, hands `take` the container and takes it down again, also after a failure. */
export type StageRun = <Value>(request: StageRequest, take: (container: HTMLElement) => Value | Promise<Value>) => Promise<Value>;

let run: StageRun | null = null;

export function provideRender(stage: StageRun): void {
    run = stage;
}

export function stageRender<Value>(request: StageRequest, take: (container: HTMLElement) => Value | Promise<Value>): Promise<Value> {
    if (run === null) {
        return Promise.reject(new RenderError('unavailable', 'This window has no render stage'));
    }

    return run(request, take);
}
