import { ModelViewer } from '@/surface/panels/model-viewer';

type Report = { kind: 'ready'; animated: boolean } | { kind: 'failed'; reason: string };

interface ModelHost {
    webkit: { messageHandlers: { model: { postMessage(report: Report): void } } };
    ruimteModel: { resetCamera(): void; setDark(dark: boolean): void; setPlaying(playing: boolean): void };
}

const host = window as unknown as ModelHost;
let viewer: ModelViewer | null = null;

async function open(): Promise<boolean> {
    const response = await fetch('model');
    const bytes = await response.arrayBuffer();
    viewer = new ModelViewer(document.getElementById('host')!);
    viewer.setDark(new URLSearchParams(location.search).has('dark'));
    // A glTF names nothing outside itself that this page would fetch, so the words for a refused USDZ are never read.
    const loaded = await viewer.load(bytes, response.headers.get('content-type') ?? '', '');
    return loaded.animated;
}

host.ruimteModel = {
    resetCamera: () => viewer?.resetCamera(),
    setDark: (dark) => viewer?.setDark(dark),
    setPlaying: (playing) => viewer?.setPlaying(playing)
};

open().then(
    (animated) => host.webkit.messageHandlers.model.postMessage({ kind: 'ready', animated }),
    (e: unknown) => host.webkit.messageHandlers.model.postMessage({ kind: 'failed', reason: e instanceof Error ? e.message : String(e) })
);
