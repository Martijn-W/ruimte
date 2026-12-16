import { CodeBlock } from '@adecore/agents-react/chat/ui';
import { Component, lazy, Suspense, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { DocumentImageContext, type DocumentImageProps } from '@/files/document-image';
import { MarkdownDocument } from '@/files/MarkdownDocument';
import { FOREIGN_SCOPE_ATTRIBUTE, foreignHtmlFragment } from '@/foreign-html';
import { basenameOf } from '@/paths/file-path';
import type { RenderTarget } from '@/render-port/render-port';
import { drawsImageMime, extensionOf, isHtmlName, isMarkdownName } from '@/surface/panels/file-kind';
import { StageImage } from './images';
import { RENDER_ERROR, RENDER_ERROR_CODE, RENDER_PENDING } from './ready';
import { failureOf, readStageFile, StageSourcesContext, type Failure } from './sources';

/*
 * What each target draws on the stage. A file is drawn as a document: markdown as the files panel reads it, code as a code
 * block and an image as itself, and any other kind of file is unavailable. A component of an extension draws inside a
 * boundary that turns a throw into a failure, and foreign HTML is drawn once it is cleaned.
 */

function drawStageImage(props: DocumentImageProps) {
    return <StageImage {...props} />;
}

function Failed({ failure }: { failure: Failure }) {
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

function TargetBody({ target }: { target: RenderTarget }) {
    if (target.kind === 'file') {
        return <FileTarget path={target.path} />;
    }

    if (target.kind === 'html') {
        return <HtmlTarget html={target.html} />;
    }

    if (target.kind === 'markdown') {
        return (
            <DocumentImageContext.Provider value={drawStageImage}>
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
