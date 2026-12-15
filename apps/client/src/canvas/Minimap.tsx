import { useChats } from '@adecore/agents-react/state';
import { ContextMenu, Icon, Surface } from '@adecore/ui';
import { nodeColorOf } from '@ruimte/contracts';
import clsx from 'clsx';
import { EyeOff, Maximize } from 'lucide-react';
import { memo, useEffect, useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { StoreApi } from 'zustand';
import { fitAction } from '@/action-port/person-actions';
import { accentColor } from '@/canvas-model/accents';
import { unionOf, visibleRect, type Point, type Rect } from '@/canvas-model/math';
import {
    cameraLookingAt,
    mappedCards,
    mappedNodes,
    MINIMAP_SIZE,
    minimapFits,
    minimapScale,
    minimapWorld,
    rectOnMap,
    worldOnMap,
    type MinimapScale
} from '@/canvas/minimap-geometry';
import { CANVAS_FLOOR_ATTRIBUTE } from '@/canvas/overlay-attributes';
import { waitingShown } from '@/canvas/use-group-waits';
import { maximizedNodeOf, useCanvas, useCanvasStore, type CanvasNode, type CanvasState } from '@/state/canvas';
import { useEndpointId } from '@/state/current-endpoint';
import { useSessions } from '@/state/sessions';
import { useSettings } from '@/state/settings';
import { useSnoozes } from '@/state/snooze';

interface MapDrag {
    pointerId: number;
    // Where in the frame the pointer took hold, so the frame does not jump under it.
    grab: Point;
    // The map holds still under a drag, or the frame would run away from the pointer as the world grows.
    scale: MinimapScale;
}

/* A node in the color a person gave it (a note in its paper's), and its cards with it; the faint neutral without one. */
function mapColor(node: CanvasNode): string {
    return accentColor(nodeColorOf(node)) ?? 'var(--text-faint)';
}

interface WaitingScope {
    readonly nodes: Readonly<Record<string, CanvasNode>>;
    readonly hidden: ReadonlySet<string>;
}

const waitingScopes = new WeakMap<StoreApi<CanvasState>, { key: string; scope: WaitingScope }>();

/* Geometry never changes whether a node waits on a person; only status-bearing fields and group hiding do. */
function waitingTopologyKey(nodes: Readonly<Record<string, CanvasNode>>, hidden: ReadonlySet<string>): string {
    let key = '';

    for (const id in nodes) {
        if (!Object.hasOwn(nodes, id)) {
            continue;
        }

        const node = nodes[id]!;
        const group = node.kind === 'group' ? `${node.collapsed ? 'c' : 'o'}:${node.memberIds?.join(',') ?? ''}` : '';
        key += `${id}\0${node.kind}\0${node.status ?? ''}\0${node.machine ?? ''}\0${hidden.has(id) ? '1' : '0'}\0${group}\n`;
    }

    return key;
}

function selectWaitingScope(store: StoreApi<CanvasState>, state: CanvasState): WaitingScope {
    const key = waitingTopologyKey(state.nodes, state.hidden);
    const cached = waitingScopes.get(store);

    if (cached !== undefined && cached.key === key) {
        return cached.scope;
    }

    const scope: WaitingScope = { nodes: state.nodes, hidden: state.hidden };
    waitingScopes.set(store, { key, scope });

    return scope;
}

function paintMap(state: CanvasState, bounds: Rect | null, drag: MapDrag | null, layer: SVGGElement | null, frameEl: SVGRectElement | null): MinimapScale {
    const visible = visibleRect(state.camera, state.viewport);
    const scale = drag?.scale ?? minimapScale(minimapWorld(bounds, visible));
    layer?.setAttribute('transform', `translate(${scale.x} ${scale.y}) scale(${scale.scale})`);
    const frame = rectOnMap(scale, visible);
    frameEl?.setAttribute('x', String(frame.x));
    frameEl?.setAttribute('y', String(frame.y));
    frameEl?.setAttribute('width', String(frame.w));
    frameEl?.setAttribute('height', String(frame.h));

    return scale;
}

// Kept by hand: a row of a long list; unchanged nodes keep their reference during a drag.
const MinimapNodeRect = memo(function MinimapNodeRect({ node }: { readonly node: CanvasNode }) {
    const color = mapColor(node);
    const isGroup = node.kind === 'group';

    return (
        <rect
            data-minimap-node={node.id}
            x={node.x}
            y={node.y}
            width={node.w}
            height={node.h}
            rx={16}
            fill={isGroup ? 'none' : color}
            fillOpacity={isGroup ? undefined : 0.5}
            stroke={isGroup ? color : undefined}
            strokeWidth={isGroup ? 1 : undefined}
            vectorEffect={isGroup ? 'non-scaling-stroke' : undefined}
        />
    );
});

// Kept by hand: tracks one waiting node's center so dragging it moves only its dot without re-running attention.
const NeedsYouDot = memo(function NeedsYouDot({ id }: { readonly id: string }) {
    const cx = useCanvas((s) => {
        const node = s.nodes[id];

        return node === undefined ? null : node.x + node.w / 2;
    });
    const cy = useCanvas((s) => {
        const node = s.nodes[id];

        return node === undefined ? null : node.y + node.h / 2;
    });

    if (cx === null || cy === null) {
        return null;
    }

    return (
        /* A path of no length with a round cap draws a dot the size of its stroke, which keeps its
           screen size under the layer's scale where a circle's radius would not. */
        <path
            data-minimap-waiting={id}
            d={`M${cx} ${cy}h0`}
            stroke="var(--status-needs-you)"
            strokeWidth={6}
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
        />
    );
});

// Kept by hand: decoupled from `Minimap` so dragging a node does not re-run `groupAttention` on every frame.
const NeedsYouDots = memo(function NeedsYouDots() {
    const canvasStore = useCanvasStore();
    const scope = useCanvas((s) => selectWaitingScope(canvasStore, s));
    const endpointId = useEndpointId();
    const sessions = useSessions((s) => s.byKey);
    const chats = useChats((s) => s.statusByKey);
    const snoozes = useSnoozes((s) => s.byKey);
    const waiting = waitingShown(scope.nodes, scope.hidden, sessions, chats, endpointId, snoozes);

    return waiting.map((node) => <NeedsYouDot key={node.id} id={node.id} />);
});

/*
 * A map of the whole canvas in the bottom right corner of its cell, which a person turns on in
 * Settings, Views. A click looks at that spot and a drag of the frame pans, at the zoom the view has.
 * The camera moves it by hand, the way the canvas moves its world, so a pan renders nothing here.
 */
export function Minimap() {
    const { t } = useTranslation('canvas');
    const canvasStore = useCanvasStore();
    const on = useSettings((s) => s.canvasMinimap);
    const fits = useCanvas((s) => minimapFits(s.viewport));
    // A maximized node is all the canvas shows, and it covers the corner.
    const maximized = useCanvas((s) => maximizedNodeOf(s) !== null);
    const panLocked = useCanvas((s) => s.locks.pan);
    const nodes = useCanvas((s) => s.nodes);
    const hidden = useCanvas((s) => s.hidden);
    const layerRef = useRef<SVGGElement>(null);
    const frameRef = useRef<SVGRectElement>(null);
    const scaleRef = useRef<MinimapScale | null>(null);
    const dragRef = useRef<MapDrag | null>(null);
    const boundsRef = useRef<Rect | null>(null);

    const derivedCards = useCanvas((s) => s.derivedCards);
    const mapped = mappedNodes(nodes, hidden);
    const cards = mappedCards(derivedCards, nodes, hidden);
    const bounds = unionOf([...mapped, ...cards]);
    const shown = on && fits && !maximized && bounds !== null;
    const boundsX = bounds?.x ?? null;
    const boundsY = bounds?.y ?? null;
    const boundsW = bounds?.w ?? null;
    const boundsH = bounds?.h ?? null;

    useLayoutEffect(() => {
        const nextBounds =
            boundsX !== null && boundsY !== null && boundsW !== null && boundsH !== null ? { x: boundsX, y: boundsY, w: boundsW, h: boundsH } : null;
        boundsRef.current = nextBounds;

        if (!shown) {
            return;
        }

        scaleRef.current = paintMap(canvasStore.getState(), nextBounds, dragRef.current, layerRef.current, frameRef.current);
    }, [shown, boundsX, boundsY, boundsW, boundsH, canvasStore]);

    useLayoutEffect(() => {
        if (!shown) {
            return;
        }

        return canvasStore.subscribe((state, previous) => {
            if (state.camera !== previous.camera || state.viewport !== previous.viewport) {
                scaleRef.current = paintMap(state, boundsRef.current, dragRef.current, layerRef.current, frameRef.current);
            }
        });
    }, [shown, canvasStore]);

    // The map can go mid-drag (the cell narrows, a node is maximized, the setting goes off), and no pointer up reaches it then.
    useEffect(() => {
        if (!shown) {
            return;
        }
        return () => {
            if (dragRef.current !== null) {
                dragRef.current = null;
                canvasStore.getState().setPanning(false);
            }
        };
    }, [shown, canvasStore]);

    if (!shown) {
        return null;
    }

    const pointOf = (event: ReactPointerEvent<SVGSVGElement>): Point => {
        const box = event.currentTarget.getBoundingClientRect();
        return { x: event.clientX - box.left, y: event.clientY - box.top };
    };

    const lookAt = (point: Point, drag: MapDrag): void => {
        const state = canvasStore.getState();
        const world = worldOnMap(drag.scale, { x: point.x - drag.grab.x, y: point.y - drag.grab.y });
        const target = cameraLookingAt(state.camera, state.viewport, world);
        // Through the pan, so the camera's history counts the jump and the drag as one move it can step back from.
        state.panBy(target.x - state.camera.x, target.y - state.camera.y);
    };

    const endDrag = (event: ReactPointerEvent<SVGSVGElement>): void => {
        const drag = dragRef.current;
        if (drag === null || drag.pointerId !== event.pointerId) {
            return;
        }
        dragRef.current = null;
        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
        canvasStore.getState().setPanning(false);
        scaleRef.current = paintMap(canvasStore.getState(), boundsRef.current, dragRef.current, layerRef.current, frameRef.current);
    };

    const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>): void => {
        const scale = scaleRef.current;
        if (event.button !== 0 || panLocked || scale === null || dragRef.current !== null) {
            return;
        }
        event.preventDefault();
        const point = pointOf(event);
        const state = canvasStore.getState();
        const frame = rectOnMap(scale, visibleRect(state.camera, state.viewport));
        const inFrame = point.x >= frame.x && point.x <= frame.x + frame.w && point.y >= frame.y && point.y <= frame.y + frame.h;
        const drag: MapDrag = {
            pointerId: event.pointerId,
            grab: inFrame ? { x: point.x - (frame.x + frame.w / 2), y: point.y - (frame.y + frame.h / 2) } : { x: 0, y: 0 },
            scale
        };
        dragRef.current = drag;
        event.currentTarget.setPointerCapture?.(event.pointerId);
        state.setPanning(true);
        lookAt(point, drag);
    };

    const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>): void => {
        const drag = dragRef.current;
        if (drag !== null && drag.pointerId === event.pointerId) {
            lookAt(pointOf(event), drag);
        }
    };

    const card = (
        <Surface
            {...{ [CANVAS_FLOOR_ATTRIBUTE]: 'wall' }}
            className="pointer-events-auto absolute right-4 bottom-4 rounded-xl p-1"
            // The card stands over the canvas, which would read a press, a move or a click on it as its own.
            onPointerDown={(event) => event.stopPropagation()}
            onPointerMove={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onContextMenu={(event) => event.stopPropagation()}
        />
    );

    return (
        <ContextMenu.Root>
            <ContextMenu.Trigger render={card}>
                <svg
                    role="img"
                    aria-label={t('minimap.label')}
                    width={MINIMAP_SIZE.w}
                    height={MINIMAP_SIZE.h}
                    className={clsx('block touch-none overflow-hidden rounded-lg', !panLocked && 'cursor-pointer')}
                    onPointerDown={onPointerDown}
                    onPointerMove={onPointerMove}
                    onPointerUp={endDrag}
                    onPointerCancel={endDrag}
                    onLostPointerCapture={endDrag}
                >
                    <g ref={layerRef}>
                        {mapped.map((node) => (
                            <MinimapNodeRect key={node.id} node={node} />
                        ))}
                        {/* A card beside a node is drawn as its node is, and the map only pans. */}
                        {cards.map((derived) => (
                            <rect
                                key={derived.id}
                                data-minimap-card={derived.id}
                                x={derived.x}
                                y={derived.y}
                                width={derived.w}
                                height={derived.h}
                                rx={16}
                                fill={mapColor(derived.owner)}
                                fillOpacity={0.5}
                            />
                        ))}
                        <NeedsYouDots />
                    </g>
                    <rect ref={frameRef} data-minimap-frame rx={2} fill="var(--text)" fillOpacity={0.06} stroke="var(--text-muted)" strokeWidth={1} />
                </svg>
            </ContextMenu.Trigger>
            <ContextMenu.Popup>
                <ContextMenu.Item onClick={() => fitAction()}>
                    <Icon icon={Maximize} size={14} /> {t('canvasMenu.zoomToFit')}
                </ContextMenu.Item>
                <ContextMenu.Separator />
                <ContextMenu.Item onClick={() => useSettings.getState().update({ canvasMinimap: false })}>
                    <Icon icon={EyeOff} size={14} /> {t('minimap.hide')}
                </ContextMenu.Item>
            </ContextMenu.Popup>
        </ContextMenu.Root>
    );
}
