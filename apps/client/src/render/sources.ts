import { BYTES_READ_MAX_BYTES, extensionErrorCodeOf, extensionProjectPath, type ExtensionErrorCode } from '@ruimte/contracts';
import { createContext, useContext } from 'react';
import { RenderError } from '@/render-port/render-port';
import { TransportError } from '@/transport';
import { FileBytesError, readFileWithin } from '@/transport-api/file-bytes';
import type { Transport } from '@/transport-api/transport';

/* Where what the stage draws reads its files: the machine the call began on, inside the project folder. */
export interface StageSources {
    link: Transport;
    within: string;
}

export const StageSourcesContext = createContext<StageSources | null>(null);

export function useStageSources(): StageSources {
    const sources = useContext(StageSourcesContext);

    if (sources === null) {
        throw new Error('Something of the render stage is drawn outside it');
    }

    return sources;
}

export interface Failure {
    code: ExtensionErrorCode;
    message: string;
}

export function failureOf(e: unknown): Failure {
    if (e instanceof RenderError || e instanceof FileBytesError) {
        return { code: e.code, message: e.message };
    }

    if (e instanceof TransportError) {
        return { code: extensionErrorCodeOf(e.code), message: e.message };
    }

    return { code: 'failed', message: e instanceof Error ? e.message : String(e) };
}

/*
 * The bytes of a file inside the project, read whole over `fs.readBytes`, never from an open editor. The machine holds
 * the real path to the real project folder, and a path that leaves it is refused here before anything is asked.
 */
export async function readStageFile(sources: StageSources, path: string): Promise<{ bytes: Uint8Array; mime: string }> {
    const full = extensionProjectPath(sources.within, path);

    if (full === null) {
        throw new RenderError('outside-project', `${path} is outside the project folder`);
    }

    return readFileWithin(sources.link, { path: full, within: sources.within }, { maxBytes: BYTES_READ_MAX_BYTES });
}
