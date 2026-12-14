import { useEffect, useMemo, useRef } from 'react';
import { BrowserContextMenu } from '@/browser/BrowserContextMenu';
import { createGuestCanvasInput } from '@/browser/guest-canvas-input';
import { oncePerFrame } from '@/browser/once-per-frame';
import { belowSinceOf, pageFar, wakeAt } from '@/browser/page-distance';
import { pageSnapshots, usePageSnapshots } from '@/browser/page-snapshots';
import { pageClipPath, type PageHole } from '@/canvas-model/page-clip';
import { RENDER_DISTANCE_ZOOM, rendersAtZoom } from '@/canvas-model/render-distance';
import { browserRegistry, useBrowser } from '@/clients/browser/registry';
import { isDesktop } from '@/desktop/bridge';
import { cellElement, subscribeCells } from '@/layout/cell-rects';
import { shownViewIdsIn } from '@/layout/split';
import { defaultCanvases, GROUP_HEADER_PX, isNodeActive, liveCanvas, maximizedNodeOf, subscribeCanvases, type CanvasState } from '@/state/canvas';
import { useDocument } from '@/state/document';
import { splitKey } from '@/state/keys';
import { useSettings } from '@/state/settings';
import { isSpaceDown, subscribeSpacePan } from '@/surface/canvas/space-pan';
import { nodesOverBrowsers } from '@/surface/canvas/stacking';
import { focusCellOfView, watchGuestFocus } from '@/surface/guest-focus';

// The browser toolbar sits under the frame's header, both above the page.
const TOOLBAR_PX = 37;
const NODE_BORDER_PX = 1;

/*
 * The open view a page belongs to, and whether it stands on its canvas. The live canvases are asked
 * first: a new node is on its canvas before the project's views, which only change when a view opens
 * or the project saves.
 */
function pageViewOf(nodeId: string, open: readonly string[]): { viewId: string; onCanvas: boolean } | null {
    for (const viewId of open) {
        if (liveCanvas(viewId)?.nodes[nodeId] !== undefined) {
            return { viewId, onCanvas: true };
        }
    }
    // A browser of its own is one page over a whole cell, and the node is the view.
    return open.includes(nodeId) ? { viewId: nodeId, onCanvas: false } : null;
}

/* Only the view in front of each cell has a place; a page in a background tab stays parked, hidden, with its session. */
function shownViewIds(): readonly string[] {
    const { layout } = useDocument.getState();
    return layout === null ? [] : shownViewIdsIn(layout);
}

interface Covering {
    nodes: unknown;
    order: unknown;
    hidden: unknown;
    selection: unknown;
    aimed: unknown;
    over: Record<string, PageHole[]>;
}

/* Where a cell stands on screen, read before anything is written and kept until the layer forgets it (`forgetBoxes`). */
interface CellBox {
    rect: DOMRect;
    radius: string;
}

function cellBoxOf(measured: Map<HTMLElement, CellBox>, cell: HTMLElement | null): CellBox | null {
    if (cell === null) {
        return null;
    }
    let cellBox = measured.get(cell);
    if (cellBox === undefined) {
        cellBox = { rect: cell.getBoundingClientRect(), radius: getComputedStyle(cell).borderRadius };
        measured.set(cell, cellBox);
    }
    return cellBox;
}

/* Answered once per canvas and kept until its nodes change, since it is asked again on every pan. */
const coveringCache = new Map<string, Covering>();
const MAX_COVERINGS = 16;

function coveringIn(viewId: string, canvas: CanvasState): Record<string, PageHole[]> {
    const aimed = canvas.linkDraft?.over ?? null;
    const cached = coveringCache.get(viewId);
    if (
        cached &&
        cached.nodes === canvas.nodes &&
        cached.order === canvas.order &&
        cached.hidden === canvas.hidden &&
        cached.selection === canvas.selection &&
        cached.aimed === aimed
    ) {
        return cached.over;
    }
    const ringed = new Set(aimed === null ? canvas.selection : [...canvas.selection, aimed]);
    const over = nodesOverBrowsers(canvas.nodes, canvas.order, canvas.hidden, ringed);
    // Each entry holds a whole canvas, so the views a person left do not stay for the life of the window.
    if (coveringCache.size >= MAX_COVERINGS && !coveringCache.has(viewId)) {
        coveringCache.clear();
    }
    coveringCache.set(viewId, { nodes: canvas.nodes, order: canvas.order, hidden: canvas.hidden, selection: canvas.selection, aimed, over });
    return over;
}

// Chromium discards a <webview> removed from the DOM, so hosts stay mounted and move in screen coordinates.
export function WebviewParking() {
    return isDesktop() ? <DesktopWebviewParking /> : null;
}

// The React Compiler leaves this as written (a `??=`), so its memo stays by hand.
function DesktopWebviewParking() {
    /* One string, so the list is new only when a page comes or goes: every title, favicon and loading
       state patches the object, and a new list restarts the effects below with their listeners. Only
       pages the registry holds count. A row can come before its page (a remembered favicon), and a
       host drawn without its page never adopts it later. */
    const keyList = useBrowser((s) =>
        Object.keys(s.byKey)
            .filter((key) => browserRegistry.has(key))
            .join('\n')
    );
    const keys = useMemo(() => (keyList === '' ? [] : keyList.split('\n')), [keyList]);
    const hosts = useRef(new Map<string, HTMLDivElement>());
    const clips = useRef(new Map<string, HTMLDivElement>());
    const root = useRef<HTMLDivElement>(null);
    /* Since when each page's camera has been past the render distance, for the pause before it goes. Kept
       across the layer's passes over a new set of pages, so a page added elsewhere restarts no pause. */
    const pausing = useRef(new Map<string, number>());

    useEffect(() => {
        const inputs = new Map<string, ReturnType<typeof createGuestCanvasInput>>();
        const configurations = new Map<string, string>();
        const belowSince = pausing.current;
        for (const key of [...belowSince.keys()]) {
            if (!keys.includes(key)) {
                belowSince.delete(key);
            }
        }
        /* What the distance asked of each page in the last pass, so a picture asks again before the page goes. */
        const wantsFar = new Map<string, boolean>();
        let wake: ReturnType<typeof setTimeout> | null = null;
        /* The layer's box and the cells' boxes, kept until one changes size or the grid or the document
           changes. Read again on every pass, each read forced a layout of the window right after the
           camera wrote its transform, on every frame of a pan or a zoom. */
        let rootBox: DOMRect | null = null;
        const cellBoxes = new Map<HTMLElement, CellBox>();
        const forgetBoxes = (): void => {
            rootBox = null;
            cellBoxes.clear();
        };
        // SplitGrid observes each cell for subscribeCells and releases it on a switch. Only the root lives here.
        const rootObserver = new ResizeObserver(() => {
            forgetBoxes();
            schedule();
        });
        if (root.current !== null) {
            rootObserver.observe(root.current);
        }
        pageSnapshots.judge((key) => wantsFar.get(key) === true);
        /* A page that goes far while it still had the keyboard hands it back to the canvas of its own cell. */
        const releaseFocus = (key: string, viewId: string): void => {
            const element = browserRegistry.get(key);
            if (element === undefined || document.activeElement !== element) {
                return;
            }
            element.blur();
            cellElement(viewId)?.querySelector<HTMLElement>('[data-canvas-surface]')?.focus({ preventScroll: true });
        };
        const tellCanvas = (key: string, enabled: boolean, pan: boolean): void => {
            const configuration = { enabled, pan };
            const saved = JSON.stringify(configuration);
            if (configurations.get(key) === saved) {
                return;
            }
            try {
                browserRegistry.get(key)?.send('ruimte:canvas-input', configuration);
                configurations.set(key, saved);
            } catch {
                // A guest that has not attached hears this again on dom-ready.
            }
        };
        /*
         * Every page is placed against the cell of the view it belongs to, not the focused one. With
         * the views side by side, a page on a canvas two cells over still has to land on that canvas.
         * The clip box is the cell, so a node scrolled past the cell's edge is cut off by it rather
         * than drawn over the cell beside it.
         */
        const place = (): void => {
            const box = (rootBox ??= root.current?.getBoundingClientRect() ?? null);
            if (!box) {
                return;
            }
            const open = shownViewIds();
            const distance = useSettings.getState().canvasRenderDistance;
            const now = performance.now();
            let nextWake: number | null = null;
            const pages = [...hosts.current].flatMap(([key, host]) => {
                const nodeId = splitKey(key).id;
                const clip = clips.current.get(key);
                if (!clip) {
                    return [];
                }
                const view = pageViewOf(nodeId, open);
                const element = view === null ? null : cellElement(view.viewId);
                return [{ key, host, clip, nodeId, view, cell: cellBoxOf(cellBoxes, element) }];
            });
            for (const { key, host, clip, nodeId, view, cell } of pages) {
                wantsFar.set(key, false);
                if (view === null || cell === null) {
                    inputs.get(key)?.end();
                    tellCanvas(key, false, false);
                    // Both boxes are hidden here; a child marked visible would still show through a parent marked hidden.
                    clip.style.visibility = 'hidden';
                    host.style.visibility = 'hidden';
                    host.style.opacity = '';
                    host.style.pointerEvents = 'none';
                    continue;
                }
                const { rect } = cell;
                clip.style.visibility = 'visible';
                clip.style.transform = `translate(${rect.left - box.left}px, ${rect.top - box.top}px)`;
                clip.style.width = `${rect.width}px`;
                clip.style.height = `${rect.height}px`;
                clip.style.borderRadius = cell.radius;

                // A view of its own is one page over the whole cell; there is no canvas under it.
                if (!view.onCanvas) {
                    inputs.get(key)?.end();
                    tellCanvas(key, false, false);
                    host.dataset.square = '';
                    host.style.clipPath = '';
                    host.style.visibility = 'visible';
                    host.style.opacity = '';
                    host.style.pointerEvents = 'auto';
                    host.style.width = '100%';
                    host.style.height = '100%';
                    host.style.transform = 'none';
                    continue;
                }
                delete host.dataset.square;
                const canvas = liveCanvas(view.viewId);
                const node = canvas?.nodes[nodeId];
                const maximized = canvas === null ? null : maximizedNodeOf(canvas);
                // A page is always over the canvas, so the node maximized in front of it would sit under it.
                const shown =
                    canvas !== null &&
                    node !== undefined &&
                    node.kind === 'browser' &&
                    !canvas.hidden.has(nodeId) &&
                    // Folded to its header, the page stays parked out of sight and keeps running.
                    node.collapsed !== true &&
                    (maximized === null || maximized === nodeId);
                /* Past the render distance a page is hidden like a folded one and keeps running, while its
                   node shows the last picture of it. Only a page that would be drawn is asked, so whatever
                   already hides one goes first; the host, its parent and the guest stay as they are. */
                let far = false;
                if (shown) {
                    const below = maximized === null && !rendersAtZoom(distance, canvas!.camera.zoom);
                    const since = belowSinceOf(belowSince.get(key) ?? null, below, now);
                    if (since === null) {
                        belowSince.delete(key);
                    } else {
                        belowSince.set(key, since);
                    }
                    const wants = pageFar({
                        zoom: canvas!.camera.zoom,
                        distance,
                        maximized: maximized === nodeId,
                        onCanvas: true,
                        active: isNodeActive(canvas!.bodyFocusId, nodeId),
                        gesturing: canvas!.gesturing || canvas!.panning,
                        wasFar: pageSnapshots.goingFar(key),
                        belowSince: since,
                        now
                    });
                    wantsFar.set(key, wants);
                    // The picture is as wide as the node is drawn at the line, never more.
                    far = pageSnapshots.settle(key, wants, Math.max(1, Math.round(node!.w * RENDER_DISTANCE_ZOOM[distance] * window.devicePixelRatio)));
                    const at = wants ? null : wakeAt(since, now);
                    if (at !== null) {
                        nextWake = Math.min(nextWake ?? Infinity, at);
                    }
                    if (far) {
                        releaseFocus(key, view.viewId);
                    }
                }
                const drawn = shown && !far;
                // A far page is drawn again, transparent, only for the moment the shell photographs it.
                const revealed = far && pageSnapshots.of(key).revealing > 0;
                host.style.visibility = drawn || revealed ? 'visible' : 'hidden';
                host.style.opacity = revealed ? '0' : '';
                if (!drawn) {
                    inputs.get(key)?.end();
                }
                tellCanvas(key, drawn, drawn && !canvas!.locks.pan && maximized === null);
                /* Only the active node hands the pointer to its page, and never while a gesture runs.
                   A page that always took it would swallow the wheel, and panning over it would stop. */
                host.style.pointerEvents =
                    drawn &&
                    (inputs.get(key)?.isPanning() || (isNodeActive(canvas!.bodyFocusId, nodeId) && !canvas!.gesturing && !canvas!.panning && !isSpaceDown()))
                        ? 'auto'
                        : 'none';
                if (!shown) {
                    continue;
                }
                // Maximized, the node fills the canvas at actual size and nothing stands on it.
                if (maximized === nodeId) {
                    host.dataset.square = '';
                    host.style.width = `${rect.width}px`;
                    host.style.height = `${Math.max(1, rect.height - GROUP_HEADER_PX - TOOLBAR_PX)}px`;
                    host.style.transform = `translate(0px, ${GROUP_HEADER_PX + TOOLBAR_PX}px)`;
                    host.style.clipPath = '';
                    continue;
                }
                const { camera } = canvas!;
                // The parked page sits above the frame, so it must leave its border uncovered.
                const pageLeft = node!.x + NODE_BORDER_PX;
                const left = camera.x + pageLeft * camera.zoom;
                const pageTop = node!.y + NODE_BORDER_PX + GROUP_HEADER_PX + TOOLBAR_PX;
                const top = camera.y + pageTop * camera.zoom;
                const width = Math.max(1, node!.w - NODE_BORDER_PX * 2);
                const height = Math.max(1, node!.h - NODE_BORDER_PX * 2 - GROUP_HEADER_PX - TOOLBAR_PX);
                host.style.width = `${width}px`;
                host.style.height = `${height}px`;
                host.style.transform = `translate(${left}px, ${top}px) scale(${camera.zoom})`;
                /* A page cannot go under a node, so it cuts a hole for every node standing on it and
                   the canvas under the layer shows through. The hole is in the page's own pixels,
                   which the camera's scale is applied to afterwards. */
                const covering = coveringIn(view.viewId, canvas!)[nodeId] ?? [];
                const holes = covering.map((hole) => ({ ...hole, x: hole.x - pageLeft, y: hole.y - pageTop }));
                host.style.clipPath = pageClipPath(width, height, holes) ?? '';
            }
            if (wake !== null) {
                clearTimeout(wake);
                wake = null;
            }
            // The pause before a page goes ends with no event of its own, so the layer looks again then.
            if (nextWake !== null) {
                wake = setTimeout(schedule, Math.max(0, nextWake - performance.now()));
            }
        };
        const frame = oncePerFrame(place);
        const schedule = (): void => frame.request();
        const offGuests: Array<() => void> = [];
        for (const key of keys) {
            const element = browserRegistry.get(key);
            if (!element) {
                continue;
            }
            const nodeId = splitKey(key).id;
            const input = createGuestCanvasInput(
                nodeId,
                () => {
                    const view = pageViewOf(nodeId, shownViewIds());
                    return view?.onCanvas ? (defaultCanvases.peek(view.viewId) ?? null) : null;
                },
                () => {
                    element.blur();
                    const view = pageViewOf(nodeId, shownViewIds());
                    if (view !== null) {
                        cellElement(view.viewId)?.querySelector<HTMLElement>('[data-canvas-surface]')?.focus({ preventScroll: true });
                    }
                }
            );
            inputs.set(key, input);
            const message = (event: Event): void => {
                const { channel, args } = event as unknown as { channel: string; args: unknown[] };
                input.handle(channel, args[0]);
            };
            const ready = (): void => {
                input.end();
                configurations.delete(key);
                schedule();
            };
            element.addEventListener('ipc-message', message);
            element.addEventListener('dom-ready', ready);
            offGuests.push(() => {
                element.removeEventListener('ipc-message', message);
                element.removeEventListener('dom-ready', ready);
                input.end();
                tellCanvas(key, false, false);
            });
        }
        place();
        // A change of the grid or the document may move a cell without resizing it, so the kept boxes go too.
        const relayout = (): void => {
            forgetBoxes();
            schedule();
        };
        const offCanvas = subscribeCanvases(schedule);
        const offDocument = useDocument.subscribe(relayout);
        const offCells = subscribeCells(relayout);
        const offSpace = subscribeSpacePan(schedule);
        const offDistance = useSettings.subscribe((state, previous) => {
            if (state.canvasRenderDistance !== previous.canvasRenderDistance) {
                schedule();
            }
        });
        // A picture that came in, or a far page drawn again for one, moves the hosts as well.
        const offSnapshots = usePageSnapshots.subscribe(schedule);
        /* A far page that finished loading something new, such as a page an agent drives, gets a new picture. */
        const offLoads = useBrowser.subscribe((state, previous) => {
            for (const [key, row] of Object.entries(state.byKey)) {
                if (!row.loading && previous.byKey[key]?.loading === true && pageSnapshots.of(key).far) {
                    pageSnapshots.refresh(key);
                }
            }
        });
        // The grid moves with the window as well, and a resize moves no state at all.
        window.addEventListener('resize', relayout);
        return () => {
            frame.dispose();
            rootObserver.disconnect();
            offCanvas();
            offDocument();
            offCells();
            offSpace();
            offDistance();
            offSnapshots();
            offLoads();
            if (wake !== null) {
                clearTimeout(wake);
            }
            for (const off of offGuests) {
                off();
            }
            window.removeEventListener('resize', relayout);
        };
    }, [keys]);

    // A page that closed lets go of its picture.
    useEffect(() => pageSnapshots.keep(keys), [keys]);

    useEffect(() => {
        const offs: Array<() => void> = [];
        for (const key of keys) {
            const element = browserRegistry.get(key);
            if (!element) {
                continue;
            }
            offs.push(
                watchGuestFocus(element, () => {
                    const view = pageViewOf(splitKey(key).id, shownViewIds());
                    if (view !== null) {
                        focusCellOfView(view.viewId);
                    }
                })
            );
        }
        return () => {
            for (const off of offs) {
                off();
            }
        };
    }, [keys]);

    const adopt = (key: string, host: HTMLDivElement | null): void => {
        if (!host) {
            hosts.current.delete(key);
            return;
        }
        hosts.current.set(key, host);
        const element = browserRegistry.get(key);
        if (element && element.parentElement !== host) {
            host.appendChild(element);
        }
    };

    return (
        <>
            {keys.length > 0 && (
                <div ref={root} className="pointer-events-none absolute inset-0 overflow-hidden">
                    {keys.map((key) => (
                        /* Two boxes per page. The outer one is the cell and clips; the inner one is
                           the node. The outer box never changes parent, so a page that moves to
                           another cell keeps its session instead of reloading. */
                        <div
                            key={key}
                            ref={(clip) => {
                                if (clip) {
                                    clips.current.set(key, clip);
                                } else {
                                    clips.current.delete(key);
                                }
                            }}
                            className="absolute top-0 left-0 origin-top-left overflow-hidden"
                            style={{ visibility: 'hidden' }}
                        >
                            <div
                                ref={(host) => {
                                    adopt(key, host);
                                }}
                                className="browser-host absolute top-0 left-0 origin-top-left overflow-hidden bg-bg"
                                style={{ visibility: 'hidden' }}
                            />
                        </div>
                    ))}
                </div>
            )}
            {/* One menu for every page. A right-click in a page reaches the app as an event from the
                shell, not a click in this tree, so there is nothing per host to hang a menu on. */}
            <BrowserContextMenu />
        </>
    );
}
