import type { RenderClock } from '@/render-port/render-port';

/*
 * A clock for the render stage in a DOM test. Short waits come on the next turn of the event loop, which `until` turns,
 * so a frame passes per turn; the deadline passes only when the test says so.
 */
export class TurnClock implements RenderClock {
    private readonly held = new Map<string, () => void>();
    private next = 1;

    now(): number {
        return 0;
    }

    setTimeout(run: () => void, ms: number): unknown {
        if (ms < 1000) {
            return setTimeout(run, 0);
        }

        const id = `held-${this.next++}`;

        this.held.set(id, run);

        return id;
    }

    clearTimeout(handle: unknown): void {
        if (typeof handle === 'string') {
            this.held.delete(handle);
        } else {
            clearTimeout(handle as ReturnType<typeof setTimeout>);
        }
    }

    expire(): void {
        const due = [...this.held.values()];

        this.held.clear();
        due.forEach((run) => run());
    }
}

/*
 * Runs a call that renders on the stage the way a page does, with React drawing on its own schedule rather than inside
 * `act`, for a caller that awaits the call whole: inside `act` React would hold the stage's commits until the call
 * returned, and the call waits on those commits. A throw of the call itself, such as a TypeError for a wrong argument,
 * stays a throw.
 */
export function outsideAct<Value>(run: () => Promise<Value>): Promise<Value> {
    const scope = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const before = scope.IS_REACT_ACT_ENVIRONMENT;
    const restore = (): void => {
        scope.IS_REACT_ACT_ENVIRONMENT = before;
    };

    scope.IS_REACT_ACT_ENVIRONMENT = false;

    try {
        return run().finally(restore);
    } catch (e) {
        restore();

        throw e;
    }
}
