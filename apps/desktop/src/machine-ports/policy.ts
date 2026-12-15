import { parseAuthority } from './http-head';

/*
 * Where a page of another machine's local servers may go: a loopback spelling over http or ws, and the documents
 * and memory the page makes itself. Everything else, an outside address and https included, is refused rather than
 * opened on this computer: the page has no connection of its own, and none is made for it behind its back.
 */
export function machinePageAllowed(url: string): boolean {
    if (url === 'about:blank' || url.startsWith('data:') || url.startsWith('blob:')) {
        return true;
    }

    const match = /^(?:http|ws):\/\/([^/?#\s@]+)(?:[/?#]|$)/i.exec(url);

    return match !== null && parseAuthority(match[1]!) !== null;
}

/* A page of a machine's session outside the window that made it may load nothing but the blank document. */
export function machinePageAllowedFor(owned: boolean, url: string): boolean {
    return url === 'about:blank' || (owned && machinePageAllowed(url));
}
