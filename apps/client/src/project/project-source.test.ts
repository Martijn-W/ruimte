import { describe, expect, test } from 'bun:test';
import { sameProjectSource, subscribeProjectSource, type ProjectSourceNode, type ProjectSource } from '@/project/project-source';
import { defaultCanvases } from '@/state/canvas';

function chat(patch: Partial<ProjectSourceNode> = {}): ProjectSourceNode {
    return { id: 'chat', kind: 'chat', title: 'Plan', ...patch };
}

const views: ProjectSource['views'] = [];

function source(nodes: ProjectSourceNode[]): ProjectSource {
    return { views, activeViewId: null, openViewIds: [], nodes: { canvas: nodes }, nodesOf: () => nodes };
}

describe('the sidebar source', () => {
    test('is the same for a canvas whose nodes only moved, which is every frame of a drag', () => {
        const before = source([chat()]);
        expect(sameProjectSource(before, source([chat()]))).toBe(true);
    });

    test('changes with what a row shows', () => {
        const before = source([chat()]);
        expect(sameProjectSource(before, source([chat({ title: 'Ship' })]))).toBe(false);
        expect(sameProjectSource(before, source([chat({ provider: 'codex' })]))).toBe(false);
        expect(sameProjectSource(before, source([chat(), chat({ id: 'other' })]))).toBe(false);
        expect(sameProjectSource(before, source([]))).toBe(false);
    });
});

describe('the sidebar source subscription', () => {
    test('only changes to the rows and text references wake readers of a canvas', () => {
        const store = defaultCanvases.of('canvas');
        let heard = 0;
        const off = subscribeProjectSource(() => {
            heard += 1;
        });

        try {
            store.getState().panBy(10, 0);
            store.getState().zoomTo(2);
            store.getState().select(['chat']);
            store.getState().setViewport({ w: 800, h: 600 });

            expect(heard).toBe(0);

            store.setState({ order: ['chat'] });
            expect(heard).toBe(1);
            store.setState({ texts: { label: { id: 'label', text: 'Start here', size: 18, x: 0, y: 0 } } });
            expect(heard).toBe(2);
            store.setState({ nodes: { chat: { kind: 'chat', id: 'chat', title: 'Review', x: 0, y: 0, w: 640, h: 480 } } });
            expect(heard).toBe(3);
        } finally {
            off();
            defaultCanvases.release('canvas');
        }
    });
});
