import { boundsOfElements, elementAt, resizeRect, scaleElement, type ResizeHandle } from '@adecore/drawing';
import { EmptyState, isInFloatingLayer, Kbd, isModHeld, ContextMenu, isApplePlatform } from '@adecore/ui';
import { rectFromPoints, type Point, type Rect } from '@adecore/utils/geometry';
import type { DrawingElement } from '@ruimte/contracts';
import { useEffect, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { fitTextBox } from '@/canvas-model/drawing-measure';
import { groundPlacement, toWorld } from '@/canvas-model/math';
import { DrawingDock } from '@/drawing/DrawingDock';
import { DrawingMenuPopup } from '@/drawing/DrawingMenu';
import { DrawingOverlay } from '@/drawing/DrawingOverlay';
import { loadDrawingFont } from '@/drawing/fonts';
import {
    DRAG_THRESHOLD,
    DEFAULT_NOTE,
    DEFAULT_SHAPE,
    constrainAngle,
    lineElement,
    scaledTextSize,
    settleStroke,
    shapeElement,
    shapeRect,
    snapPoint,
    textElement
} from '@/drawing/gestures';
import { applyCamera, clearPathCache, paintElements, paintOptions } from '@/drawing/paint';
import { DRAWING_SHORTCUTS } from '@/drawing/shortcuts';
import { useDrawingKeys } from '@/drawing/use-drawing-keys';
import { useViewportSize } from '@/drawing/use-viewport-size';
import { nextId } from '@/state/canvas';
import { useDocument } from '@/state/document';
import { isWritten, newSeed, useDrawing, useDrawingStore } from '@/state/drawing';
import { useSettings } from '@/state/settings';
import { usePaletteKey } from '@/state/theme';
import { isSpaceDown } from '@/surface/canvas/space-pan';
import { isTypingTarget } from '@/surface/canvas/typing-target';
import { useWheelCamera } from '@/surface/canvas/use-wheel-camera';
import { DrawingScene } from '@/ui/EmptyScenes';
import { nearestHandle } from './handle-hit';

/*
 * The dock's menus portal out to <body>, where React still routes their events through the surface.
 * A press on the dock or a menu is never a gesture, or the marquee would capture the pointer and eat the click.
 */
function isChrome(target: EventTarget | null): boolean {
    return isInFloatingLayer(target) || (target instanceof Element && target.closest('[data-drawing-chrome]') !== null);
}

/* How far from a line or an outline a click still lands on it, before the zoom is taken out. */
const HIT_TOLERANCE = 10;

/* What one press started. Not in the store: it ends with the pointer and nothing outside this view reads it. */
type Gesture =
    | { kind: 'pan'; last: Point }
    | { kind: 'draft'; start: Point }
    | { kind: 'marquee'; origin: Point; additive: boolean }
    | { kind: 'move'; last: Point; first: boolean }
    | { kind: 'resize'; handle: ResizeHandle; from: Rect; elements: DrawingElement[]; first: boolean }
    | { kind: 'rotate'; center: Point; id: string; first: boolean }
    | { kind: 'erase' };

/* The letters of the tools a first stroke usually starts with, as the keys in `use-drawing-keys.ts` read them. */
const FIRST_TOOLS: readonly { key: string; name: string }[] = [
    { key: 'R', name: 'rect' },
    { key: 'O', name: 'ellipse' },
    { key: 'A', name: 'arrow' },
    { key: 'P', name: 'freehand' },
    { key: 'T', name: 'text' }
];

/* A word on an empty drawing about how to begin; it goes with the first element, and with a stroke on its way. */
function EmptyDrawing({ id }: { id: string }) {
    const { t } = useTranslation('drawing');
    const empty = useDrawing((s) => s.viewId === id && !s.loading && s.elements.length === 0 && s.draft === null && s.editingTextId === null);
    if (!empty) {
        return null;
    }
    return (
        <div className="pointer-events-none absolute inset-0 grid place-items-center px-6 pt-6 pb-20">
            <EmptyState scene={<DrawingScene />} title={t('empty.title')}>
                <Trans
                    t={t}
                    i18nKey="empty.description"
                    components={{
                        tools: (
                            <span>
                                {FIRST_TOOLS.map((tool, at) => (
                                    <span key={tool.key}>
                                        <Kbd variant="inline">{tool.key}</Kbd> {t(`tools.${tool.name}`)}
                                        {at < FIRST_TOOLS.length - 1 ? ', ' : ''}
                                    </span>
                                ))}
                            </span>
                        ),
                        paste: <Kbd shortcut={DRAWING_SHORTCUTS.paste} variant="inline" />
                    }}
                />
            </EmptyState>
        </div>
    );
}

/*
 * A drawing on screen: one canvas for what is drawn, a second for the stroke in the making, and a
 * DOM layer above them for the handles and the text editor, which stay whole pixels at any zoom.
 */
export function DrawingView({ id }: { id: string }) {
    /* The editor of this cell, never the focused one: two drawings can stand side by side. */
    const drawingStore = useDrawingStore();
    const rootRef = useRef<HTMLDivElement>(null);
    const sceneRef = useRef<HTMLCanvasElement>(null);
    const draftRef = useRef<HTMLCanvasElement>(null);
    const camera = useDrawing(useShallow((s) => s.camera));
    const tool = useDrawing((s) => s.tool);
    const paletteKey = usePaletteKey();
    const [fontReady, setFontReady] = useState(false);
    const [marquee, setMarquee] = useState<Rect | null>(null);
    const gesture = useRef<Gesture | null>(null);
    const [gestureKind, setGestureKind] = useState<Gesture['kind'] | null>(null);
    const snapSetting = useSettings((s) => s.drawingSnap);
    /* One keyboard: the tools answer for the drawing in the focused cell, not for one beside it. */
    useDrawingKeys(
        drawingStore,
        useDocument((s) => s.activeViewId === id)
    );

    // The hand of a drawing arrives with the first one that is opened, never with the app.
    useEffect(() => {
        let alive = true;
        void loadDrawingFont().then(() => {
            if (alive) {
                setFontReady(true);
            }
        });
        return () => {
            alive = false;
        };
    }, []);

    useEffect(() => clearPathCache, [id]);

    useViewportSize(rootRef, drawingStore);

    useEffect(() => {
        let frame = 0;
        const draw = (): void => {
            frame = 0;
            const scene = sceneRef.current;
            const draft = draftRef.current;
            const ctx = scene?.getContext('2d');
            const draftCtx = draft?.getContext('2d');
            if (!scene || !draft || !ctx || !draftCtx) {
                return;
            }
            const state = drawingStore.getState();
            const dpr = window.devicePixelRatio || 1;
            const width = Math.round(state.viewport.w * dpr);
            const height = Math.round(state.viewport.h * dpr);
            for (const canvas of [scene, draft]) {
                if (canvas.width !== width || canvas.height !== height) {
                    canvas.width = width;
                    canvas.height = height;
                }
            }
            const options = { ...paintOptions(), fading: new Set(state.erasing), writing: state.editingTextId };
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, width, height);
            applyCamera(ctx, state.camera, dpr);
            paintElements(ctx, state.elements, options);

            draftCtx.setTransform(1, 0, 0, 1, 0, 0);
            draftCtx.clearRect(0, 0, width, height);
            if (state.draft) {
                applyCamera(draftCtx, state.camera, dpr);
                paintElements(draftCtx, [state.draft], options);
            }
        };
        const schedule = (): void => {
            if (frame === 0) {
                frame = requestAnimationFrame(draw);
            }
        };
        schedule();
        const unsubscribe = drawingStore.subscribe((state, previous) => {
            if (
                state.elements !== previous.elements ||
                state.camera !== previous.camera ||
                state.viewport !== previous.viewport ||
                state.draft !== previous.draft ||
                state.erasing !== previous.erasing ||
                state.editingTextId !== previous.editingTextId
            ) {
                schedule();
            }
        });
        return () => {
            unsubscribe();
            if (frame) {
                cancelAnimationFrame(frame);
            }
        };
        // The palette and the font change what the same elements look like, so both force a repaint.
    }, [drawingStore, paletteKey, fontReady, id]);

    useWheelCamera(rootRef, drawingStore);

    const screenPoint = (e: { clientX: number; clientY: number }): Point => {
        const rect = rootRef.current!.getBoundingClientRect();
        return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };

    const worldPoint = (e: { clientX: number; clientY: number }): Point => toWorld(drawingStore.getState().camera, screenPoint(e));

    /* The setting says whether a drawing snaps; Cmd (Ctrl off macOS) turns it around for as long as it is held. */
    const snapping = (e: { metaKey: boolean; ctrlKey: boolean }): boolean => snapSetting !== isModHeld(e, isApplePlatform());

    /* A right-click selects what it lands on, or clears the selection on the paper, so the menu speaks about what is under the pointer. */
    const onContextMenu = (e: React.MouseEvent): void => {
        const state = drawingStore.getState();
        // A text being typed keeps its own field's menu, which the trigger leaves to the platform.
        if (isTypingTarget(e.target)) {
            e.stopPropagation();
            return;
        }
        // The drawing's menu would act on the element behind the text being typed.
        if (isChrome(e.target) || state.editingTextId !== null) {
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        const hit = elementAt(state.elements, worldPoint(e), HIT_TOLERANCE / state.camera.zoom);
        if (hit === undefined) {
            state.clearSelection();
            return;
        }
        if (!state.selection.includes(hit.id)) {
            state.select([hit.id]);
        }
    };

    const start = (next: Gesture, e: React.PointerEvent): void => {
        gesture.current = next;
        setGestureKind(next.kind);
        e.currentTarget.setPointerCapture(e.pointerId);
    };

    const onPointerDown = (e: React.PointerEvent): void => {
        if ((e.button !== 0 && e.button !== 1) || isChrome(e.target)) {
            return;
        }
        const state = drawingStore.getState();
        // A text being typed commits by losing focus, which the press it takes does for it.
        if (state.editingTextId !== null) {
            return;
        }
        if (state.tool === 'hand' || isSpaceDown() || e.button === 1) {
            start({ kind: 'pan', last: { x: e.clientX, y: e.clientY } }, e);
            return;
        }
        const handles = [...(rootRef.current?.querySelectorAll<HTMLElement>('[data-handle]') ?? [])].map((element) => {
            const rect = element.getBoundingClientRect();
            return { kind: element.dataset.handle!, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        });
        const handle = nearestHandle({ x: e.clientX, y: e.clientY }, handles);
        const selected = state.elements.filter((element) => state.selection.includes(element.id));
        if (handle && selected.length > 0) {
            const bounds = boundsOfElements(selected)!;
            if (handle === 'rotate') {
                start({ kind: 'rotate', center: { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 }, id: selected[0]!.id, first: true }, e);
                return;
            }
            start({ kind: 'resize', handle: handle as ResizeHandle, from: bounds, elements: selected, first: true }, e);
            return;
        }
        const point = worldPoint(e);
        const snap = snapping(e);
        if (state.tool === 'eraser') {
            state.beginErase();
            eraseAt(point);
            start({ kind: 'erase' }, e);
            return;
        }
        if (state.tool === 'select') {
            const hit = elementAt(state.elements, point, HIT_TOLERANCE / state.camera.zoom);
            if (!hit) {
                if (!e.shiftKey) {
                    state.clearSelection();
                }
                start({ kind: 'marquee', origin: screenPoint(e), additive: e.shiftKey }, e);
                return;
            }
            if (e.shiftKey) {
                state.select([hit.id], true);
            } else if (!state.selection.includes(hit.id)) {
                state.select([hit.id]);
            }
            start({ kind: 'move', last: point, first: true }, e);
            return;
        }
        const from = snapPoint(point, snap);
        const style = state.style;
        const id = nextId('el');
        const seed = newSeed();
        if (state.tool === 'text') {
            // The editor takes focus during this press; without this the press's own default
            // action moves focus back to the surface and the editor commits empty at once.
            e.preventDefault();
            const element = textElement(from, style, id, seed);
            state.addElement(element);
            state.setEditingText(id);
            state.settleTool();
            return;
        }
        if (state.tool === 'freehand') {
            state.beginDraft({
                kind: 'freehand',
                id,
                seed,
                x: from.x,
                y: from.y,
                w: 0,
                h: 0,
                stroke: style.stroke,
                strokeWidth: style.strokeWidth,
                roughness: style.roughness,
                points: [[0, 0, ...(e.pointerType === 'mouse' ? [] : [e.pressure])] as [number, number, number?]]
            });
            start({ kind: 'draft', start: from }, e);
            return;
        }
        const draft =
            state.tool === 'line' || state.tool === 'arrow'
                ? lineElement(state.tool, from, from, style, id, seed)
                : shapeElement(state.tool, { ...from, w: 0, h: 0 }, style, id, seed);
        if (!draft) {
            return;
        }
        state.beginDraft(draft);
        start({ kind: 'draft', start: from }, e);
    };

    const eraseAt = (point: Point): void => {
        const state = drawingStore.getState();
        const hit = elementAt(state.elements, point, HIT_TOLERANCE / state.camera.zoom);
        if (hit) {
            state.eraseElement(hit.id);
        }
    };

    const onPointerMove = (e: React.PointerEvent): void => {
        const active = gesture.current;
        if (!active) {
            return;
        }
        const state = drawingStore.getState();
        const point = worldPoint(e);
        const snap = snapping(e);
        switch (active.kind) {
            case 'pan':
                state.panBy(e.clientX - active.last.x, e.clientY - active.last.y);
                active.last = { x: e.clientX, y: e.clientY };
                return;
            case 'erase':
                eraseAt(point);
                return;
            case 'marquee': {
                const rect = rectFromPoints(active.origin, screenPoint(e));
                setMarquee(rect);
                const world = rectFromPoints(toWorld(state.camera, active.origin), point);
                state.selectInRect(world, active.additive);
                return;
            }
            case 'move': {
                const to = snapPoint(point, snap);
                state.moveSelected(to.x - active.last.x, to.y - active.last.y, active.first);
                active.last = to;
                active.first = false;
                return;
            }
            case 'resize': {
                const to = resizeRect(active.from, active.handle, snapPoint(point, snap), e.shiftKey);
                // A note dragged by a corner scales what it says along with the paper; every other
                // handle only makes the box wider or taller, and the wrapped lines follow.
                const corner = active.handle.length === 2;
                const factor = active.from.w === 0 ? 1 : Math.abs(to.w / active.from.w);
                const moved = new Map(
                    active.elements.map((element) => {
                        const scaled = scaleElement(element, active.from, to);
                        const grown = scaled.kind === 'note' && corner ? { ...scaled, size: scaledTextSize(scaled.size, factor) } : scaled;
                        return [element.id, isWritten(grown) ? { ...grown, ...fitTextBox(grown) } : grown];
                    })
                );
                state.replaceElements(
                    state.elements.map((element) => moved.get(element.id) ?? element),
                    active.first
                );
                active.first = false;
                return;
            }
            case 'rotate': {
                const angle = Math.atan2(point.y - active.center.y, point.x - active.center.x) + Math.PI / 2;
                // A quarter turn at a time while Shift is held, the way a shape usually wants to sit.
                const settled = e.shiftKey ? Math.round(angle / (Math.PI / 4)) * (Math.PI / 4) : angle;
                state.updateElement(active.id, { angle: settled }, active.first);
                active.first = false;
                return;
            }
            case 'draft': {
                const draft = state.draft;
                if (!draft) {
                    return;
                }
                if (draft.kind === 'freehand') {
                    const events = 'getCoalescedEvents' in e.nativeEvent ? e.nativeEvent.getCoalescedEvents() : [e.nativeEvent];
                    const root = rootRef.current!.getBoundingClientRect();
                    const points = events.map((event) => {
                        const world = toWorld(state.camera, { x: event.clientX - root.left, y: event.clientY - root.top });
                        return [world.x - draft.x, world.y - draft.y, ...(e.pointerType === 'mouse' ? [] : [event.pressure])] as [number, number, number?];
                    });
                    state.updateDraft({ points: [...draft.points, ...points] });
                    return;
                }
                if (draft.kind === 'line') {
                    const to = e.shiftKey ? constrainAngle(active.start, point) : snapPoint(point, snap);
                    state.updateDraft({
                        w: to.x - draft.x,
                        h: to.y - draft.y,
                        points: [
                            [0, 0],
                            [to.x - draft.x, to.y - draft.y]
                        ]
                    });
                    return;
                }
                state.updateDraft(shapeRect(active.start, snapPoint(point, snap), { square: e.shiftKey, fromCenter: e.altKey }));
            }
        }
    };

    const onPointerUp = (e: React.PointerEvent): void => {
        const active = gesture.current;
        gesture.current = null;
        setGestureKind(null);
        setMarquee(null);
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
        }
        if (!active) {
            return;
        }
        const state = drawingStore.getState();
        if (active.kind === 'erase') {
            state.commitErase();
            return;
        }
        if (active.kind !== 'draft') {
            return;
        }
        const draft = state.draft;
        if (!draft) {
            return;
        }
        if (draft.kind === 'freehand') {
            state.updateDraft(settleStroke(draft));
            state.commitDraft();
            state.settleTool();
            return;
        }
        const tiny = Math.abs(draft.w) < DRAG_THRESHOLD && Math.abs(draft.h) < DRAG_THRESHOLD;
        if (tiny && draft.kind === 'line') {
            // A click is not a line; there is nothing between the two points.
            state.cancelDraft();
            state.settleTool();
            return;
        }
        if (tiny) {
            state.updateDraft(draft.kind === 'note' ? DEFAULT_NOTE : DEFAULT_SHAPE);
        }
        const id = state.commitDraft();
        state.settleTool();
        // A note is made to be written on, so it comes up with the caret already in it.
        if (draft.kind === 'note' && id) {
            state.setEditingText(id);
        }
    };

    const onDoubleClick = (e: React.MouseEvent): void => {
        if (isChrome(e.target)) {
            return;
        }
        const state = drawingStore.getState();
        if (state.tool !== 'select') {
            return;
        }
        const point = worldPoint(e);
        const hit = elementAt(state.elements, point, HIT_TOLERANCE / state.camera.zoom);
        if (hit && isWritten(hit)) {
            state.select([hit.id]);
            state.setEditingText(hit.id);
            return;
        }
        if (hit) {
            return;
        }
        const id = nextId('el');
        state.addElement(textElement(point, state.style, id, newSeed()));
        state.setEditingText(id);
    };

    return (
        <div
            ref={rootRef}
            className="canvas-ground relative h-full w-full touch-none overflow-hidden"
            style={{
                ...groundPlacement(camera),
                // Space is held in a ref so a key does not repaint the drawing; the cursor catches
                // up on the next render, which the pointer move right after it always brings.
                // oxlint-disable-next-line react/refs
                cursor: cursorFor(tool, gestureKind, isSpaceDown())
            }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onDoubleClick={onDoubleClick}
        >
            <ContextMenu.Root>
                <ContextMenu.Trigger className="absolute inset-0" onContextMenu={onContextMenu}>
                    <canvas ref={sceneRef} className="absolute inset-0 h-full w-full" />
                    <canvas ref={draftRef} className="absolute inset-0 h-full w-full" />
                    <DrawingOverlay marquee={marquee} />
                </ContextMenu.Trigger>
                <DrawingMenuPopup />
            </ContextMenu.Root>
            <EmptyDrawing id={id} />
            <DrawingDock />
        </div>
    );
}

function cursorFor(tool: string, gesture: Gesture['kind'] | null, space: boolean): string {
    if (gesture === 'pan') {
        return 'grabbing';
    }
    if (tool === 'hand' || space) {
        return 'grab';
    }
    if (tool === 'text') {
        return 'text';
    }
    return tool === 'select' ? 'default' : 'crosshair';
}
