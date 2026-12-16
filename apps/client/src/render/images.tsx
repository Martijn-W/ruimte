import { useEffect, useState } from 'react';
import type { DocumentImageProps } from '@/files/document-image';
import { drawsImageMime } from '@/surface/panels/file-kind';
import { useMemberOmits } from './member-failure';
import { RENDER_ERROR, RENDER_ERROR_CODE, RENDER_PENDING } from './ready';
import { failureOf, readStageFile, useStageSources, type Failure } from './sources';

type ImageState = { status: 'reading' } | { status: 'ready'; url: string } | ({ status: 'failed' } & Failure);

/*
 * An image a document names, as the stage draws it. A file of the project is read within it and shown from memory for as
 * long as the stage stands; an image written into the document as a data URL is drawn as it is. Anything else, a path
 * outside the project or an address on the web, is a failure: an export loads nothing from outside the project.
 */
/* Marks a picture an export leaves out on purpose, in its place. */
const RENDER_PLACEHOLDER = 'data-render-placeholder';

function useStageImage(src: string, path: string | null): ImageState {
    const sources = useStageSources();
    const [state, setState] = useState<ImageState>(() => immediateImage(src, path));

    useEffect(() => {
        if (path === null) {
            return;
        }

        let url: string | null = null;
        let live = true;

        readStageFile(sources, path).then(
            ({ bytes, mime }) => {
                if (!live) {
                    return;
                }

                if (!drawsImageMime(mime)) {
                    setState({ status: 'failed', code: 'failed', message: `${path} is not an image` });

                    return;
                }

                url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }));
                setState({ status: 'ready', url });
            },
            (e: unknown) => live && setState({ status: 'failed', ...failureOf(e) })
        );

        return () => {
            live = false;

            if (url !== null) {
                URL.revokeObjectURL(url);
            }
        };
    }, [sources, path]);

    return state;
}

function immediateImage(src: string, path: string | null): ImageState {
    if (path !== null) {
        return { status: 'reading' };
    }

    if (/^data:image\//i.test(src)) {
        return { status: 'ready', url: src };
    }

    return src === ''
        ? { status: 'failed', code: 'not-found', message: 'An image of the document names no file' }
        : { status: 'failed', code: 'outside-project', message: `${src} is not a file of the project, and an export loads nothing from outside it` };
}

/*
 * Eager from its first render, and marked while it reads or once it failed, so the stage can tell the two apart. With
 * `foreign`, a picture on the web or outside the project is a placeholder that names it by its alt text, never a failure.
 */
export function StageImage({ src, path, alt, title, width, height, style, foreign }: DocumentImageProps & { foreign?: 'placeholder' }) {
    const state = useStageImage(src ?? '', path);
    const props = { alt, title, width, height, style };
    const placeholder = foreign === 'placeholder' && state.status === 'failed' && state.code === 'outside-project';
    const omitted = useMemberOmits(state.status === 'failed' && !placeholder ? state : null);

    if (omitted) {
        return null;
    }

    if (placeholder) {
        return (
            <span {...{ [RENDER_PLACEHOLDER]: '' }} className="inline-block rounded-sm border border-dashed border-separator px-2 py-1 text-xs text-text-muted">
                {alt ? `Image not included: ${alt}` : 'Image not included'}
            </span>
        );
    }

    if (state.status === 'failed') {
        return <img {...props} {...{ [RENDER_ERROR]: state.message, [RENDER_ERROR_CODE]: state.code }} />;
    }

    if (state.status === 'reading') {
        return <img {...props} {...{ [RENDER_PENDING]: `the image ${path ?? src}` }} />;
    }

    return <img {...props} src={state.url} decoding="sync" referrerPolicy="no-referrer" />;
}
