import { describe, expect, test } from 'bun:test';
import { RenderError } from '@/render-port/render-port';
import { waitUntilReady, type ReadyClock, type ReadyInspection, type ReadyPage } from './ready';

/* Time that moves only when the test says so, with frames the test hands out or none at all. */
class FakeClock implements ReadyClock {
    time = 0;
    private nextId = 1;
    private readonly timers = new Map<number, { at: number; run: () => void }>();
    private readonly frames = new Map<number, () => void>();
    requestFrame?: (run: () => void) => unknown;
    cancelFrame?: (handle: unknown) => void;

    constructor(withFrames: boolean) {
        if (withFrames) {
            this.requestFrame = (run) => {
                const id = this.nextId++;

                this.frames.set(id, run);

                return id;
            };
            this.cancelFrame = (handle) => void this.frames.delete(handle as number);
        }
    }

    now(): number {
        return this.time;
    }

    setTimeout(run: () => void, ms: number): unknown {
        const id = this.nextId++;

        this.timers.set(id, { at: this.time + ms, run });

        return id;
    }

    clearTimeout(handle: unknown): void {
        this.timers.delete(handle as number);
    }

    /* Runs one frame of the page: every callback asked for so far. */
    async frame(): Promise<void> {
        const due = [...this.frames.values()];

        this.frames.clear();
        due.forEach((run) => run());
        await settle();
    }

    async advance(ms: number): Promise<void> {
        const end = this.time + ms;

        for (;;) {
            const [id, next] = [...this.timers.entries()].filter(([, timer]) => timer.at <= end).sort(([, a], [, b]) => a.at - b.at)[0] ?? [];

            if (id === undefined || next === undefined) {
                break;
            }

            this.timers.delete(id);
            this.time = next.at;
            next.run();
            await settle();
        }

        this.time = end;
        await settle();
    }
}

async function settle(): Promise<void> {
    for (let i = 0; i < 20; i += 1) {
        await Promise.resolve();
    }
}

/* A page whose state the test sets, and whose watchers it tells of a change. */
class FakePage implements ReadyPage {
    state: ReadyInspection = { failure: null, pending: [], decode: [] };
    fontsReady: Promise<unknown> = Promise.resolve();
    private readonly listeners = new Set<() => void>();

    inspect(): ReadyInspection {
        return this.state;
    }

    watch(changed: () => void): () => void {
        this.listeners.add(changed);

        return () => this.listeners.delete(changed);
    }

    fonts(): Promise<unknown> {
        return this.fontsReady;
    }

    change(state: Partial<ReadyInspection> = {}): void {
        this.state = { ...this.state, ...state };
        this.listeners.forEach((listener) => listener());
    }

    watching(): number {
        return this.listeners.size;
    }
}

/* The outcome of a wait, read without the test awaiting it. */
function outcome(wait: Promise<void>): { done: boolean; error: unknown } {
    const seen = { done: false, error: null as unknown };

    wait.then(
        () => {
            seen.done = true;
        },
        (e: unknown) => {
            seen.error = e;
        }
    );

    return seen;
}

describe('waiting until what was rendered settled', () => {
    test('answers once nothing is pending and two frames pass without a change', async () => {
        const clock = new FakeClock(true);
        const page = new FakePage();
        const wait = outcome(waitUntilReady(page, clock, 1000));

        await settle();
        await clock.frame();
        expect(wait.done).toBe(false);

        await clock.frame();
        expect(wait.done).toBe(true);
        expect(page.watching()).toBe(0);
    });

    test('waits on what is still pending, and names it when the deadline passes', async () => {
        const clock = new FakeClock(true);
        const page = new FakePage();

        page.state = { failure: null, pending: ['the image logo.png', 'a diagram'], decode: [] };

        const wait = outcome(waitUntilReady(page, clock, 30_000));

        await clock.advance(29_999);
        expect(wait.done).toBe(false);
        expect(wait.error).toBeNull();

        await clock.advance(1);
        expect(wait.error).toBeInstanceOf(RenderError);
        expect(wait.error).toMatchObject({
            code: 'timeout',
            message: 'What was rendered did not settle within 30 s: still waiting on the image logo.png, a diagram'
        });
        expect(page.watching()).toBe(0);
    });

    test('goes on once what was pending is there', async () => {
        const clock = new FakeClock(true);
        const page = new FakePage();

        page.state = { failure: null, pending: ['the image logo.png'], decode: [] };

        const wait = outcome(waitUntilReady(page, clock, 1000));

        await clock.advance(200);
        page.change({ pending: [] });
        await settle();
        await clock.frame();
        await clock.frame();

        expect(wait.done).toBe(true);
    });

    test('starts the quiet frames over after a change, and says it kept changing at the deadline', async () => {
        const clock = new FakeClock(true);
        const page = new FakePage();
        const wait = outcome(waitUntilReady(page, clock, 1000));

        await settle();
        await clock.frame();
        page.change();
        await clock.frame();
        expect(wait.done).toBe(false);

        await clock.frame();
        expect(wait.done).toBe(false);

        await clock.frame();
        expect(wait.done).toBe(true);

        const restless = new FakePage();
        const never = outcome(waitUntilReady(restless, clock, 1000));

        for (let i = 0; i < 12; i += 1) {
            await clock.frame();
            restless.change();
            await clock.advance(90);
        }

        expect(never.error).toMatchObject({ code: 'timeout', message: 'What was rendered did not settle within 1 s: it kept changing' });
    });

    test('fails at once with what the page says failed, under its code', async () => {
        const clock = new FakeClock(true);
        const page = new FakePage();

        page.state = { failure: { code: 'outside-project', message: '../secret.png is outside the project' }, pending: [], decode: [] };

        const wait = outcome(waitUntilReady(page, clock, 1000));

        await settle();
        expect(wait.error).toMatchObject({ code: 'outside-project', message: '../secret.png is outside the project' });
        expect(page.watching()).toBe(0);
    });

    test('fails for an image that will not decode', async () => {
        const clock = new FakeClock(true);
        const page = new FakePage();

        page.state = { failure: null, pending: [], decode: [async () => undefined, () => Promise.reject(new Error('EncodingError'))] };

        const wait = outcome(waitUntilReady(page, clock, 1000));

        await settle();
        expect(wait.error).toMatchObject({ code: 'failed', message: 'An image could not be shown' });
    });

    test('counts a frame on a timer while the window gets none', async () => {
        const clock = new FakeClock(false);
        const page = new FakePage();
        const wait = outcome(waitUntilReady(page, clock, 1000));

        await settle();
        await clock.advance(100);
        expect(wait.done).toBe(false);

        await clock.advance(100);
        expect(wait.done).toBe(true);
    });

    test('waits for the fonts first, within the deadline', async () => {
        const clock = new FakeClock(true);
        const page = new FakePage();

        page.fontsReady = new Promise(() => undefined);

        const wait = outcome(waitUntilReady(page, clock, 1000));

        await clock.frame();
        await clock.frame();
        expect(wait.done).toBe(false);

        await clock.advance(1000);
        expect(wait.error).toMatchObject({ code: 'timeout' });
    });
});
