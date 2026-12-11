import clsx from 'clsx';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { ResizeEdge } from '@/canvas-model/derived-frame';
import { useWorldPointer } from '@/canvas/use-world-pointer';
import { useCanvas, useCanvasCamera } from '@/state/canvas';
import { selectedIds } from '@/state/selection';
import { HINT_HOT } from '@/surface/canvas/port-hints';
import { handleRail, heldHandle, RESIZE_CORNER, resizeHandle, type HandleRail, type ResizeCandidate, type ResizeHandle } from '@/surface/canvas/resize-handles';
import { stackingOrder } from '@/surface/canvas/stacking';

const FOLDED_EDGES: readonly ResizeEdge[] = ['e', 'w'];

/* As long as `duration-150` on the path and the fades. */
const MORPH_MS = 150;

interface Shown {
    handle: ResizeHandle;
    rail: HandleRail;
    zoom: number;
}

const CURSOR: Record<ResizeEdge, string> = {
    n: 'cursor-ns-resize',
    s: 'cursor-ns-resize',
    e: 'cursor-ew-resize',
    w: 'cursor-ew-resize',
    ne: 'cursor-nesw-resize',
    sw: 'cursor-nesw-resize',
    nw: 'cursor-nwse-resize',
    se: 'cursor-nwse-resize'
};

/*
 * The resize handle a node offers the pointer that comes near it, outside its frame so the content
 * keeps every pixel. Like a port it belongs to the canvas: one handle at a time, on the nearest node.
 * A card beside a node (`derivedCards`) is offered the same way, on the edges it names.
 */
export function ResizeHandles({ rootRef }: { rootRef: RefObject<HTMLDivElement | null> }) {
    const nodes = useCanvas((s) => s.nodes);
    const order = useCanvas((s) => s.order);
    const selection = useCanvas((s) => selectedIds(s.selection));
    const hidden = useCanvas((s) => s.hidden);
    const locked = useCanvas((s) => s.locks.resize);
    const cards = useCanvas((s) => s.derivedCards);
    const resizing = useCanvas((s) => s.resizing);
    const quiet = useCanvas((s) => (s.gesturing && s.resizing === null) || s.linkDraft !== null);
    const point = useWorldPointer(rootRef, !quiet && !locked);
    const active = point !== null && !quiet && !locked;
    const zoom = useCanvasCamera((s) => (active ? s.camera.zoom : 1));
    // The edge a press took, so a running resize keeps it whatever the pointer passes over.
    const [grabbed, setGrabbed] = useState<{ nodeId: string; edge: ResizeEdge } | null>(null);

    // Kept by hand: an effect depends on it, through `handle` and `current`.
    const candidates = useMemo<ResizeCandidate[]>(() => {
        if (quiet || locked || resizing !== null) {
            return [];
        }

        const stacking = stackingOrder(nodes, order);

        return [
            ...Object.values(nodes)
                .filter((node) => !hidden.has(node.id) && !(node.kind === 'group' && node.collapsed === true))
                // A folded node keeps its header's height and changes only its width.
                .map(({ id, x, y, w, h, kind, collapsed }) => ({
                    id,
                    x,
                    y,
                    w,
                    h,
                    group: kind === 'group',
                    stack: stacking[id] ?? 1,
                    selected: selection.has(id),
                    ...(collapsed === true ? { edges: FOLDED_EDGES } : {})
                })),
            ...Object.entries(cards).map(([id, card]) => ({
                id,
                ...card.rect,
                group: false,
                stack: stacking[card.owner] ?? 1,
                selected: selection.has(card.owner),
                edges: card.resize?.edges ?? []
            }))
        ];
    }, [cards, hidden, locked, nodes, order, quiet, resizing, selection]);

    // Kept by hand: an effect depends on it, through `current`.
    const handle = useMemo(() => {
        if (locked || point === null) {
            return null;
        }
        if (resizing !== null) {
            const frame = nodes[resizing] ?? cards[resizing]?.rect;
            return grabbed?.nodeId === resizing && frame !== undefined ? heldHandle({ ...frame, id: resizing }, grabbed.edge, point, zoom) : null;
        }
        return quiet ? null : resizeHandle(candidates, point, zoom);
    }, [candidates, cards, grabbed, locked, nodes, point, quiet, resizing, zoom]);

    /* Only a change of shape glides: a pill following the pointer along an edge would trail behind it. */
    const shape = handle === null ? null : `${handle.nodeId}:${handle.edge}`;
    const [lastShape, setLastShape] = useState(shape);
    const [morphing, setMorphing] = useState(false);
    if (shape !== lastShape) {
        setLastShape(shape);
        setMorphing(shape !== null && lastShape !== null && shape.split(':')[0] === lastShape.split(':')[0]);
    }
    useEffect(() => {
        if (!morphing) {
            return;
        }
        const timer = window.setTimeout(() => setMorphing(false), MORPH_MS);
        return () => window.clearTimeout(timer);
    }, [morphing, lastShape]);

    // Kept by hand: an effect depends on it.
    const current = useMemo(
        () => (handle === null ? null : { handle, rail: handleRail((nodes[handle.nodeId] ?? cards[handle.nodeId]?.rect)!, handle, zoom), zoom }),
        [cards, handle, nodes, zoom]
    );

    /* A handle that jumps to the node beside it fades out where it was while the new one fades in. */
    const previous = useRef<Shown | null>(null);
    const [leaving, setLeaving] = useState<Shown | null>(null);
    useLayoutEffect(() => {
        const last = previous.current;
        previous.current = current;
        if (last !== null && current !== null && last.handle.nodeId !== current.handle.nodeId) {
            setLeaving(last);
        }
    }, [current]);
    useEffect(() => {
        if (leaving === null) {
            return;
        }
        const timer = window.setTimeout(() => setLeaving(null), MORPH_MS);
        return () => window.clearTimeout(timer);
    }, [leaving]);

    if (current === null && leaving === null) {
        return null;
    }
    return (
        <svg className="pointer-events-none absolute left-0 top-0 overflow-visible" width="1" height="1">
            {leaving !== null && (
                <g key={`leaving:${leaving.handle.nodeId}`} style={{ opacity: leaving.handle.strength }}>
                    <g className="opacity-0 transition-opacity duration-150 ease-out starting:opacity-100 motion-reduce:transition-none">
                        <HandleStroke shown={leaving} morphing={false} />
                    </g>
                </g>
            )}
            {current !== null && (
                <g
                    key={current.handle.nodeId}
                    style={{ opacity: current.handle.strength }}
                    onPointerDown={() => setGrabbed({ nodeId: current.handle.nodeId, edge: current.handle.edge })}
                >
                    <g className="transition-opacity duration-150 ease-out starting:opacity-0 motion-reduce:transition-none">
                        {current.handle.edge.length === 2 ? (
                            <CornerArea handle={current.handle} zoom={current.zoom} />
                        ) : (
                            <PillArea handle={current.handle} zoom={current.zoom} />
                        )}
                        <HandleStroke shown={current} morphing={morphing} />
                    </g>
                </g>
            )}
        </svg>
    );
}

/* The whole rail, of which only the handle's stretch is drawn: a change of shape slides along it.
   Keyed on the zoom, or a zoom step would glide where it should jump. */
function HandleStroke({ shown, morphing }: { shown: Shown; morphing: boolean }) {
    const { handle, rail, zoom } = shown;
    return (
        <path
            key={zoom}
            d={rail.path}
            fill="none"
            stroke={handle.hot ? 'var(--accent)' : 'var(--edge-line)'}
            strokeWidth={4 / zoom}
            strokeLinecap="round"
            // In style and not as attributes, so a change is one a transition sees.
            style={{ strokeDasharray: `${rail.length} ${rail.perimeter - rail.length}`, strokeDashoffset: -rail.from }}
            className={clsx(
                morphing ? 'transition-[stroke-dasharray,stroke-dashoffset,stroke]' : 'transition-[stroke]',
                'duration-150 ease-out motion-reduce:transition-none'
            )}
        />
    );
}

function PillArea({ handle, zoom }: { handle: ResizeHandle; zoom: number }) {
    const horizontal = handle.edge === 'n' || handle.edge === 's';
    const band = HINT_HOT / zoom;
    const along = handle.length;
    return (
        <rect
            data-resize={handle.edge}
            data-resize-node={handle.nodeId}
            x={handle.at.x - (horizontal ? along : band) / 2}
            y={handle.at.y - (horizontal ? band : along) / 2}
            width={horizontal ? along : band}
            height={horizontal ? band : along}
            fill="transparent"
            className={`pointer-events-auto ${CURSOR[handle.edge]}`}
        />
    );
}

function CornerArea({ handle, zoom }: { handle: ResizeHandle; zoom: number }) {
    const sx = handle.edge.includes('w') ? -1 : 1;
    const sy = handle.edge.includes('n') ? -1 : 1;
    const { x, y } = handle.at;
    const band = HINT_HOT / zoom;
    const reach = RESIZE_CORNER / zoom;
    // An L around the outside of the corner: a press beside either edge near it, or past the corner itself.
    const area = [
        [x + sx * band, y + sy * band],
        [x - sx * reach, y + sy * band],
        [x - sx * reach, y],
        [x, y],
        [x, y - sy * reach],
        [x + sx * band, y - sy * reach]
    ]
        .map(([px, py]) => `${px},${py}`)
        .join(' ');
    return (
        <polygon
            data-resize={handle.edge}
            data-resize-node={handle.nodeId}
            points={area}
            fill="transparent"
            className={`pointer-events-auto ${CURSOR[handle.edge]}`}
        />
    );
}
