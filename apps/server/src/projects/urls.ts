import { ToolRefusal } from '@adecore/agents/context';

/* The address a browser opens, as a node on a canvas or as a view of its own. */
export function checkUrl(url: string): string {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        throw new ToolRefusal('bad-url', `${url} is not a URL; url takes a whole http or https address, scheme and all`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new ToolRefusal('bad-url', `${url} is not an http or https address; a browser opens nothing else`);
    }
    return parsed.href;
}
