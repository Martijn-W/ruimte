import { describe, expect, test } from 'bun:test';
import { createStore } from 'zustand';
import { createCameraSlice, onlyCameraMoved, type CameraSlice } from '@/canvas-model/camera-slice';

test('a view opens at its saved camera in the first measured viewport', () => {
    const store = createStore<CameraSlice>((set, get) => createCameraSlice(set, get, { boundsOfAll: () => null, boundsOfSelection: () => null }));
    const view = { center: { x: 2000, y: 4000 }, zoom: 0.1 };
    store.setState({ pendingCamera: { kind: 'view', view } });
    store.getState().setViewport({ w: 0, h: 0 });
    const seen: CameraSlice['camera'][] = [];
    store.subscribe((state) => seen.push(state.camera));

    store.getState().setViewport({ w: 800, h: 600 });

    expect(seen).toEqual([{ x: 200, y: -100, zoom: 0.1 }]);
    expect(store.getState().viewportHidden).toBe(false);
    expect(store.getState().pendingCamera).toBeNull();
});

describe('onlyCameraMoved', () => {
    const before = { camera: { x: 0, y: 0, zoom: 1 }, nodes: {}, selection: [] as string[] };

    test('is true only when the camera alone changed', () => {
        expect(onlyCameraMoved({ ...before, camera: { x: 0, y: 0, zoom: 1.1 } }, before)).toBe(true);
        expect(onlyCameraMoved({ ...before, camera: { x: 5, y: 0, zoom: 1 }, selection: ['note-a'] }, before)).toBe(false);
        expect(onlyCameraMoved({ ...before, nodes: {} }, before)).toBe(false);
    });
});
