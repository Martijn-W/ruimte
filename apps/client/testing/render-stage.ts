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

/*
 * happy-dom fetches no `blob:` URL, which is how the snapshot reads a picture the stage drew from bytes. This lets
 * `fetch` answer the blobs made meanwhile, until the function it answers puts both back.
 */
export function fetchableBlobs(): () => void {
    const made = new Map<string, Blob>();
    const create = URL.createObjectURL;
    const fetcher = globalThis.fetch;

    URL.createObjectURL = (blob: Blob | MediaSource) => {
        const url = create.call(URL, blob);

        if (blob instanceof Blob) {
            made.set(url, blob);
        }

        return url;
    };
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const blob = made.get(input instanceof Request ? input.url : String(input));

        return blob === undefined ? fetcher(input, init) : Promise.resolve(new Response(blob));
    }) as typeof fetch;

    return () => {
        URL.createObjectURL = create;
        globalThis.fetch = fetcher;
    };
}

/*
 * Every address a browser would load when it opens the document, in markup and in CSS: what is left once a document
 * that carries everything it shows is opened offline. A link is followed only by a reader, so it loads nothing.
 */
export function loadsOf(html: string): string[] {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const loads: string[] = [];
    const cssLoads = (css: string) => {
        for (const match of css.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)|@import\s+(['"])(.*?)\3/g)) {
            loads.push(match[2] ?? match[4] ?? '');
        }
    };
    for (const style of doc.querySelectorAll('style')) {
        cssLoads(style.textContent ?? '');
    }
    for (const element of doc.querySelectorAll('*')) {
        for (const { name, value } of [...element.attributes]) {
            const lower = name.toLowerCase();
            if (lower === 'style') {
                cssLoads(value);
            } else if (lower === 'srcset') {
                loads.push(...value.split(',').map((part) => part.trim().split(/\s+/)[0] ?? ''));
            } else if (['src', 'href', 'xlink:href', 'poster', 'background', 'data', 'action', 'formaction'].includes(lower) && element.localName !== 'a') {
                loads.push(value);
            }
        }
    }
    return loads.filter((url) => url !== '' && !url.startsWith('data:') && !url.startsWith('#'));
}
