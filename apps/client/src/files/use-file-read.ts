import type { FsReadContent, FsReadText } from '@ruimte/contracts';
import i18next from 'i18next';
import { useEffect, useRef, useState } from 'react';
import { folderWatches } from '@/controllers/fs-watch';
import { dirnameOf } from '@/paths/file-path';
import { pathAffected } from '@/state/changed-paths';
import { useEndpointId } from '@/state/current-endpoint';
import { isConnectionError } from '@/transport-api/transport';
import { readFile, readFileContent } from '@/transport/file-content';
import { TransportError } from '@/transport/index';
import { readLargeText } from '@/transport/large-text';
import { useTransport } from '@/workspace/context';

type FileRead = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; read: FsReadContent };

/*
 * One file's contents for as long as anything draws it. A change the daemon reports under the
 * file's own folder re-reads it in place: the state stays `ready` while the new read is on its way,
 * so nothing unmounts and the scroll position lives through a save. Text past `fs.read`'s cap is
 * fetched as bytes behind it. A re-read names the version it holds, so a file that did not change
 * is not sent again.
 */
export function useFileRead(path: string): { state: FileRead; retry(): void } {
    const [state, setState] = useState<FileRead>({ status: 'loading' });
    const [attempt, setAttempt] = useState(0);
    const transport = useTransport();
    const endpointId = useEndpointId();
    const folder = dirnameOf(path);
    const cached = useRef<{ endpointId: string; path: string; read: FsReadContent } | null>(null);
    const large = useRef<{ path: string; read: FsReadText } | null>(null);
    const watched = useRef<{ ready: Promise<void> } | null>(null);

    /* Every reader holds the watch itself rather than leaving it to the files panel: a file node on
       a canvas with that panel closed would otherwise never hear that the file changed. */
    useEffect(() => {
        const watch = folderWatches.watch(endpointId, folder, () => setAttempt((count) => count + 1));
        watched.current = watch;
        return () => {
            if (watched.current === watch) {
                watched.current = null;
            }
            watch.release();
        };
    }, [endpointId, folder]);

    useEffect(() => {
        let cancelled = false;
        const released = new AbortController();
        const known = cached.current?.endpointId === endpointId && cached.current.path === path ? cached.current.read : null;

        const ask = async (): Promise<FsReadContent> => {
            if (known?.version === undefined) {
                return readFileContent(transport, path, released.signal);
            }

            const read = await readFile(transport, { path, knownVersion: known.version }, released.signal);

            return read.kind === 'unchanged' ? known : read;
        };

        const readWhenReady = async (): Promise<FsReadContent | undefined> => {
            while (!cancelled) {
                const watch = watched.current;
                if (watch === null) {
                    return undefined;
                }
                const ready = watch.ready;
                await ready;
                if (cancelled) {
                    return undefined;
                }
                // Closing an ancestor or reconnecting can replace the barrier while this read waits.
                if (watched.current === watch && watch.ready === ready) {
                    const read = await ask();
                    if (!cancelled && watched.current === watch && watch.ready === ready) {
                        return read;
                    }
                }
            }
            return undefined;
        };
        void readWhenReady()
            .then(async (read): Promise<FsReadContent | undefined> => {
                if (cancelled || read === undefined) {
                    return undefined;
                }
                if (read.kind !== 'too-large') {
                    return read;
                }
                const fetched = await readLargeText(endpointId, path, read, large.current?.path === path ? large.current.read : null, {
                    signal: released.signal
                });
                if (fetched.kind === 'text') {
                    large.current = { path, read: fetched };
                }
                return fetched;
            })
            .then((read) => {
                if (!cancelled && read !== undefined) {
                    cached.current = { endpointId, path, read };
                    setState((current) => (current.status === 'ready' && current.read === read ? current : { status: 'ready', read }));
                }
            })
            .catch((error: unknown) => {
                if (cancelled) {
                    return;
                }

                const held = cached.current?.endpointId === endpointId && cached.current.path === path;

                // The watch reads again once the link is back, and asks with the version held here.
                if (held && isConnectionError(error)) {
                    return;
                }

                if (held) {
                    cached.current = null;
                }

                setState({ status: 'error', message: error instanceof TransportError ? error.message : i18next.t('panels:file.readFailed') });
            });
        return () => {
            cancelled = true;
            released.abort();
        };
    }, [transport, endpointId, path, attempt]);

    useEffect(() => {
        return transport.on('fs.changed', (payload) => {
            if (pathAffected(path, payload.changedPaths ?? payload.paths)) {
                setAttempt((count) => count + 1);
            }
        });
    }, [transport, path]);

    const retry = () => {
        cached.current = null;
        setState({ status: 'loading' });
        setAttempt((count) => count + 1);
    };

    return { state, retry };
}
