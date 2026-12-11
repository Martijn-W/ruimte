/* Attaching a webview starts a renderer synchronously. A zoom can expose a whole row at
   once, so give each attachment its own frame while the camera keeps moving. */
export function createPreviewStarts(nextFrame: (frame: () => void) => void) {
    const waiting = new Set<() => void>();
    let busy = false;

    const run = (): void => {
        const start = waiting.values().next().value;

        if (start === undefined) {
            busy = false;
            return;
        }

        busy = true;
        waiting.delete(start);
        nextFrame(run);
        start();
    };

    return (start: () => void): (() => void) => {
        waiting.add(start);

        if (!busy) {
            run();
        }

        return () => {
            waiting.delete(start);
        };
    };
}

export const startCanvasPreview = createPreviewStarts((frame) => window.requestAnimationFrame(frame));
