import { CodeBlock } from '@adecore/agents-react/chat/ui';
import type { ProjectText } from '@ruimte/contracts';
import { Component, lazy, Suspense, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { accentColor, lineStroke } from '@/canvas-model/accents';
import { DocumentImageContext, type DocumentImageProps } from '@/files/document-image';
import { MarkdownDocument } from '@/files/MarkdownDocument';
import { FOREIGN_SCOPE_ATTRIBUTE, foreignHtmlFragment } from '@/foreign-html';
import { basenameOf } from '@/paths/file-path';
import type { RenderTarget, SceneBody, SceneNodePart, SceneTarget } from '@/render-port/render-port';
import { drawsImageMime, extensionOf, isHtmlName, isMarkdownName } from '@/surface/panels/file-kind';
import { StageImage } from './images';
import { MemberBoundary, Omitted } from './member';
import { useMemberOmits } from './member-failure';
import { RENDER_ERROR, RENDER_ERROR_CODE, RENDER_PENDING } from './ready';
import { failureOf, readStageFile, StageSourcesContext, type Failure } from './sources';

/*
 * What each target draws on the stage. A file is drawn as a document: markdown as the files panel reads it, code as a code
 * block and an image as itself, and any other kind of file is unavailable. A component of an extension draws inside a
 * boundary that turns a throw into a failure, and foreign HTML is drawn once it is cleaned. A scene is a canvas: each node
 * a frame with its title where it stands, back to front, and groups under the lines and texts and every other node over
 * them, as on the canvas.
 */

function drawStageImage(props: DocumentImageProps) {
    return <StageImage {...props} />;
}

function drawForeignAsPlaceholder(props: DocumentImageProps) {
    return <StageImage {...props} foreign="placeholder" />;
}

function Failed({ failure }: { failure: Failure }) {
    const omitted = useMemberOmits(failure);

    if (omitted) {
        return null;
    }

    return <div {...{ [RENDER_ERROR]: failure.message, [RENDER_ERROR_CODE]: failure.code }} />;
}

function Pending({ what }: { what: string }) {
    return <span {...{ [RENDER_PENDING]: what }} />;
}

/* A throw of what it holds, or of a lazy import that failed, as a failure the stage reads. */
class StageBoundary extends Component<{ children: ReactNode }, { failure: Failure | null }> {
    override state: { failure: Failure | null } = { failure: null };

    static getDerivedStateFromError(error: unknown) {
        return { failure: { ...failureOf(error), code: 'failed' } };
    }

    override render() {
        return this.state.failure === null ? this.props.children : <Failed failure={this.state.failure} />;
    }
}

type FileState = { status: 'reading' } | { status: 'read'; bytes: Uint8Array; mime: string } | ({ status: 'failed' } & Failure);

function FileImage({ bytes, mime, name }: { bytes: Uint8Array; mime: string; name: string }) {
    const [url] = useState(() => URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime })));

    useEffect(() => () => URL.revokeObjectURL(url), [url]);

    return <img src={url} alt={name} decoding="sync" className="block max-w-full" />;
}

/* Text that is UTF-8, or null for bytes that are not, which no code block can show. */
function textOf(bytes: Uint8Array): string | null {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return null;
    }
}

function FileDocument({ path, bytes, mime }: { path: string; bytes: Uint8Array; mime: string }) {
    const name = basenameOf(path);

    if (drawsImageMime(mime)) {
        return <FileImage bytes={bytes} mime={mime} name={name} />;
    }

    const text = isHtmlName(name) ? null : textOf(bytes);

    if (text === null) {
        return <Failed failure={{ code: 'unavailable', message: `${name} is no document, code or image that can be rendered` }} />;
    }

    if (isMarkdownName(name)) {
        return (
            <DocumentImageContext.Provider value={drawStageImage}>
                <MarkdownDocument path={path} text={text} />
            </DocumentImageContext.Provider>
        );
    }

    return <CodeBlock code={text.replace(/\n$/, '')} lang={extensionOf(name) || 'text'} />;
}

/* The file as the machine holds it now, so an edit not saved yet is not drawn. */
function FileTarget({ path }: { path: string }) {
    const sources = useContext(StageSourcesContext);
    const [state, setState] = useState<FileState>({ status: 'reading' });

    useEffect(() => {
        if (sources === null) {
            return;
        }

        let live = true;

        readStageFile(sources, path).then(
            ({ bytes, mime }) => live && setState({ status: 'read', bytes, mime }),
            (e: unknown) => live && setState({ status: 'failed', ...failureOf(e) })
        );

        return () => {
            live = false;
        };
    }, [sources, path]);

    if (state.status === 'failed') {
        return <Failed failure={state} />;
    }

    if (state.status === 'reading') {
        return <Pending what={`the file ${path}`} />;
    }

    return <FileDocument path={path} bytes={state.bytes} mime={state.mime} />;
}

function ComponentTarget({ load, props }: { load: () => Promise<{ default: ComponentType<object> }>; props: object }) {
    const [Loaded] = useState(() => lazy(load));

    return (
        <Suspense fallback={<Pending what="the component" />}>
            <Loaded {...props} />
        </Suspense>
    );
}

/*
 * Foreign HTML, cleaned of scripts, handlers, frames and anything it would fetch, and put in as nodes, so its markup is
 * never parsed again in the page of the client. Its styles hold only inside this element (`scopeForeignCss`).
 */
function HtmlTarget({ html }: { html: string }) {
    const holder = useRef<HTMLDivElement>(null);

    useLayoutEffect(() => {
        const element = holder.current;

        element?.replaceChildren(foreignHtmlFragment(html, element.ownerDocument));
    }, [html]);

    return <div ref={holder} {...{ [FOREIGN_SCOPE_ATTRIBUTE]: '' }} />;
}

function SceneNodeBody({ body, title }: { body: SceneBody; title: string }) {
    if (body.kind === 'picture') {
        // Inline, since the print rules give every picture `height: auto` outside a layer, which beats `h-full`: the picture
        // would take its own proportions at the node's width and spill out of its box.
        return <img src={body.url} alt={title} decoding="sync" className="block object-contain" style={{ width: '100%', height: '100%' }} />;
    }

    if (body.kind === 'document') {
        return (
            <div className={body.end === true ? 'flex h-full flex-col justify-end px-3 pb-3' : 'px-3 pb-3'}>
                <TargetBody target={body.target} />
            </div>
        );
    }

    return body.omitted === undefined ? null : <Omitted code={body.omitted} />;
}

function SceneNode({ part, scene }: { part: SceneNodePart; scene: SceneTarget }) {
    const group = part.kind === 'group';
    const place = {
        left: part.x - scene.x,
        top: part.y - scene.y,
        width: part.w,
        height: part.h,
        ...(part.ground === undefined ? {} : { backgroundColor: part.ground })
    };

    return (
        <div
            data-scene-node={part.id}
            style={place}
            className={
                group
                    ? 'absolute flex flex-col overflow-hidden rounded-lg border border-dashed border-separator'
                    : 'absolute flex flex-col overflow-hidden rounded-lg border border-separator bg-surface-raised'
            }
        >
            <div className="flex h-7 shrink-0 items-center gap-1.5 px-3 text-xs">
                <span className="min-w-0 truncate font-medium text-text">{part.title}</span>
                <span className="shrink-0 text-text-muted">{part.kind}</span>
            </div>
            <div className="min-h-0 grow overflow-hidden">
                <MemberBoundary>
                    <SceneNodeBody body={part.body} title={part.title} />
                </MemberBoundary>
            </div>
        </div>
    );
}

function decorationOf(text: ProjectText): string | undefined {
    const lines = [text.underline === true ? 'underline' : null, text.strikethrough === true ? 'line-through' : null].filter((line) => line !== null);

    return lines.length === 0 ? undefined : lines.join(' ');
}

/* A free text as the canvas sets it (`TextElementView`), where it stands in the box. */
function SceneText({ text, scene }: { text: ProjectText; scene: SceneTarget }) {
    return (
        <div
            data-scene-text={text.id}
            className={`absolute rounded-sm px-1 py-0.5 leading-tight text-text ${text.bold === true ? 'font-bold' : 'font-medium'} ${text.italic === true ? 'italic' : ''}`}
            style={{
                left: text.x - scene.x,
                top: text.y - scene.y,
                fontSize: text.size,
                color: accentColor(text.color),
                fontFamily: `var(--font-${text.font ?? 'sans'})`,
                width: text.maxWidth,
                maxWidth: text.maxWidth,
                whiteSpace: text.maxWidth === undefined ? 'pre' : 'pre-wrap',
                overflowWrap: 'anywhere',
                textAlign: text.align ?? 'left',
                textDecorationLine: decorationOf(text)
            }}
        >
            {text.text}
        </div>
    );
}

/*
 * One world unit is one CSS pixel, so the box is as wide as the canvas it shows, whatever the camera. A scene with a
 * `fit` below 1 is drawn the same and shrunk as a whole, in a box of its shrunk size, so the document is no taller.
 */
function SceneTargetBody({ scene }: { scene: SceneTarget }) {
    const fit = scene.fit ?? 1;

    if (fit >= 1) {
        return <SceneBox scene={scene} />;
    }

    return (
        <div data-scene-fit={fit} className="overflow-hidden" style={{ width: Math.round(scene.width * fit), height: Math.ceil(scene.height * fit) }}>
            <div style={{ transform: `scale(${fit})`, transformOrigin: '0 0' }}>
                <SceneBox scene={scene} />
            </div>
        </div>
    );
}

function SceneBox({ scene }: { scene: SceneTarget }) {
    return (
        <div data-scene="" className="relative overflow-hidden bg-canvas-bg" style={{ width: scene.width, height: scene.height }}>
            {scene.nodes
                .filter((part) => part.kind === 'group')
                .map((part) => (
                    <SceneNode key={part.id} part={part} scene={scene} />
                ))}
            <svg
                className="absolute left-0 top-0"
                width={scene.width}
                height={scene.height}
                viewBox={`${scene.x} ${scene.y} ${scene.width} ${scene.height}`}
                aria-hidden
            >
                {scene.edges.map((edge) => (
                    <path key={edge.id} d={edge.d} fill="none" stroke="var(--edge-line)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                ))}
                {scene.marks.map((mark) => (
                    <g key={mark.id} data-scene-mark={mark.id} stroke={lineStroke(mark.stroke)} strokeWidth={mark.width} fill="none" strokeLinecap="round">
                        <path d={mark.d} strokeDasharray={mark.dash} />
                        {mark.arrows.map((arrow) => (
                            <path key={arrow} d={arrow} strokeLinejoin="round" />
                        ))}
                    </g>
                ))}
            </svg>
            {scene.texts.map((text) => (
                <SceneText key={text.id} text={text} scene={scene} />
            ))}
            {scene.nodes
                .filter((part) => part.kind !== 'group')
                .map((part) => (
                    <SceneNode key={part.id} part={part} scene={scene} />
                ))}
        </div>
    );
}

function TargetBody({ target }: { target: RenderTarget }) {
    if (target.kind === 'scene') {
        return <SceneTargetBody scene={target} />;
    }

    if (target.kind === 'file') {
        return <FileTarget path={target.path} />;
    }

    if (target.kind === 'html') {
        return <HtmlTarget html={target.html} />;
    }

    if (target.kind === 'markdown') {
        return (
            <DocumentImageContext.Provider value={target.foreign === 'placeholder' ? drawForeignAsPlaceholder : drawStageImage}>
                <MarkdownDocument path={target.path} text={target.text} />
            </DocumentImageContext.Provider>
        );
    }

    return <ComponentTarget load={target.load} props={target.props ?? {}} />;
}

export function StagedContent({ target }: { target: RenderTarget }) {
    return (
        <StageBoundary>
            <TargetBody target={target} />
        </StageBoundary>
    );
}
