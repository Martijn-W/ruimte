/* The window draws the guest on its next frame. The guest then hands back a frame of its own. */
export async function guestDrawn(): Promise<void> {
    for (let i = 0; i < 3; i++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
}

/* Even a completed navigation can still have an empty, white surface in the window. */
export async function revealPage(element: HTMLElement): Promise<void> {
    await guestDrawn();
    element.style.opacity = '';
}

/* A visible guest without a frame can stall the entire window. Only its first load
   needs this cover. Later navigations keep the previous page until Chromium swaps it. */
export function prepareGuestPaint(element: HTMLElement): () => void {
    element.style.opacity = '0';
    let waiting = true;
    return () => {
        if (waiting) {
            waiting = false;
            void revealPage(element);
        }
    };
}

/* Only the part of a `<webview>` this file needs, the id the shell knows its page by once it has one. */
interface GuestElement extends HTMLElement {
    getWebContentsId?(): number;
}

export function webContentsIdOf(element: HTMLElement): number | null {
    try {
        return (element as GuestElement).getWebContentsId?.() ?? null;
    } catch {
        return null;
    }
}

/* The HTML previews on screen. They are not browser nodes, so the registry never sees them, but the
   shell names a right-click in one by its web contents id all the same. */
const previews = new Set<HTMLElement>();

export function registerPreviewGuest(element: HTMLElement): () => void {
    previews.add(element);
    return () => {
        previews.delete(element);
    };
}

export function previewGuestOf(webContentsId: number): HTMLElement | undefined {
    return [...previews].find((element) => webContentsIdOf(element) === webContentsId);
}
