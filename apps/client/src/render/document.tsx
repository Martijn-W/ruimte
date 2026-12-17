import { CodeBlock } from '@adecore/agents-react/chat/ui';
import { useContext, useEffect, useState } from 'react';
import { DocumentImageContext, type DocumentImageProps } from '@/files/document-image';
import { MarkdownDocument } from '@/files/MarkdownDocument';
import { basenameOf } from '@/paths/file-path';
import type { DocumentFileReader, FileDocumentProps } from '@/render-port/render-port';
import { drawsImageMime, extensionOf, isHtmlName, isMarkdownName } from '@/surface/panels/file-kind';
import { StageImage } from './images';
import { useMemberOmits } from './member-failure';
import { RENDER_ERROR, RENDER_ERROR_CODE, RENDER_PENDING } from './ready';
import { failureOf, readStageFile, StageSourcesContext, type Failure } from './sources';

/*
 * A file drawn as a document: markdown as the files panel reads it, code as a code block and an image as itself, and any
 * other kind of file is unavailable. The stage draws a `{ file }` with it, and an extension's `<FileDocument>` draws the
 * same, on the stage and in a surface of its own alike, so what it shows is what it renders.
 */

function drawStageImage(props: DocumentImageProps) {
    return <StageImage {...props} />;
}

/* Why a part of the stage failed, which ends the render under its code; elsewhere, a line that says why. */
export function Failed({ failure, staged = true }: { failure: Failure; staged?: boolean }) {
    const omitted = useMemberOmits(failure);

    if (omitted) {
        return null;
    }

    if (!staged) {
        return <p className="px-3 py-2 text-xs text-status-error">{failure.message}</p>;
    }

    return <div {...{ [RENDER_ERROR]: failure.message, [RENDER_ERROR_CODE]: failure.code }} />;
}

export function Pending({ what }: { what: string }) {
    return <span {...{ [RENDER_PENDING]: what }} />;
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

/*
 * Off the stage a picture comes from the machine as the files panel shows one, never as a blob of read bytes: only an
 * export reads its pictures itself. So an image file is drawn as a document that shows it.
 */
function pictureDocument(name: string): string {
    return `![${name.replace(/[[\]\\]/g, '\\$&')}](<./${name.replace(/[<>]/g, encodeURIComponent)}>)`;
}

function FileBody({ path, bytes, mime, staged }: { path: string; bytes: Uint8Array; mime: string; staged: boolean }) {
    const name = basenameOf(path);

    if (drawsImageMime(mime)) {
        return staged ? <FileImage bytes={bytes} mime={mime} name={name} /> : <MarkdownDocument path={path} text={pictureDocument(name)} />;
    }

    const text = isHtmlName(name) ? null : textOf(bytes);

    if (text === null) {
        return <Failed staged={staged} failure={{ code: 'unavailable', message: `${name} is no document, code or image that can be rendered` }} />;
    }

    if (isMarkdownName(name)) {
        return staged ? (
            <DocumentImageContext.Provider value={drawStageImage}>
                <MarkdownDocument path={path} text={text} />
            </DocumentImageContext.Provider>
        ) : (
            <MarkdownDocument path={path} text={text} />
        );
    }

    return <CodeBlock code={text.replace(/\n$/, '')} lang={extensionOf(name) || 'text'} />;
}

/* The file as the machine holds it now, read once with `read`, so an edit not saved yet is not drawn. */
export function FileRead({ path, read, staged }: { path: string; read: DocumentFileReader; staged: boolean }) {
    const [state, setState] = useState<FileState>({ status: 'reading' });

    useEffect(() => {
        let live = true;

        read(path).then(
            ({ bytes, mime }) => live && setState({ status: 'read', bytes, mime }),
            (e: unknown) => live && setState({ status: 'failed', ...failureOf(e) })
        );

        return () => {
            live = false;
        };
    }, [read, path]);

    if (state.status === 'failed') {
        return <Failed staged={staged} failure={state} />;
    }

    if (state.status === 'reading') {
        return <Pending what={`the file ${path}`} />;
    }

    return <FileBody path={path} bytes={state.bytes} mime={state.mime} staged={staged} />;
}

/*
 * `<FileDocument>` of an extension. On the stage it reads within the project the render began in, as a `{ file }` does,
 * so `render` and `print` wait on it and fail with what it fails with; in a surface it reads with the extension's own
 * reader. Without `files.read` it fails the render with `permission-denied`, and throws in a surface, as a hook does.
 */
export function FileDocumentView({ path, read, denied }: FileDocumentProps) {
    const sources = useContext(StageSourcesContext);
    const [staged] = useState(() => (sources === null ? null : (file: string) => readStageFile(sources, file)));

    if (denied !== null) {
        if (staged === null) {
            throw new Error(denied);
        }

        return <Failed failure={{ code: 'permission-denied', message: denied }} />;
    }

    return <FileRead path={path} read={staged ?? read} staged={staged !== null} />;
}
