import type { TerminalViewHandle } from '@adecore/terminal';
import { Button, copyText, Icon, ContextMenu, ErrorBoundary, prefetcher, messageOf } from '@adecore/ui';
import clsx from 'clsx';
import i18next from 'i18next';
import { Eye, Play, RotateCw } from 'lucide-react';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { clearTerminalAction, restartTerminalAction, resumeTerminalAgentAction } from '@/action-port/person-actions';
import { lastScreenOf, registerTerminal } from '@/clients/terminal/registry';
import { TerminalDictation } from '@/dictation/TerminalDictation';
import { nodeInfoOf } from '@/extensions/slots';
import { SlotMenuItems } from '@/extensions/SlotSurfaces';
import { FindBar } from '@/find/FindBar';
import { openFocusedFind } from '@/find/hosts';
import { useFind } from '@/find/use-find';
import { useMountCount } from '@/measure/mounts';
import { MissingProviderNote } from '@/nodes/MissingProviderNote';
import { canvasOfNode, useCanvas } from '@/state/canvas';
import { useEndpointId } from '@/state/current-endpoint';
import { useDocument } from '@/state/document';
import { useProject } from '@/state/project';
import { serverInfoOf } from '@/state/server';
import { useSessionRestarts, useSessionRow } from '@/state/sessions';
import { useSettings } from '@/state/settings';
import { useToasts } from '@/state/toasts';
import { carriesFiles } from '@/surface/canvas/drop';
import { finderPaths } from '@/surface/canvas/finder-drop';
import { closeHost, readNodeHost, useNodeHost, useSuggestedTitle } from '@/surface/nodes/node-host';
import { ConnectionNotice, NodeNotice } from '@/surface/nodes/NodeNotice';
import { openFileLink } from '@/surface/panels/file-links';
import { hasControlCharacter, shellQuotedPaths } from '@/terminal/drop-path';
import type { TerminalFileLink } from '@/terminal/file-links';
import { MachineTerminal } from '@/terminal/MachineTerminal';
import { osc52Text } from '@/terminal/osc52';
import { SessionPortMonitor } from '@/terminal/SessionPorts';
import { TerminalMenuItems } from '@/terminal/TerminalMenu';
import { useTerminalFind } from '@/terminal/use-terminal-find';
import { bindTerminalKeys, drawSession, fittedGrid } from '@/terminal/xterm';
import { fireAndForget } from '@/transport-api/transport';
import { useTransportStatus } from '@/transport/status';
import { sessionClientFor } from '@/workspace/connections';

// A terminal loads the WebGL addon on its first context; prefetched, it is there by then.
prefetcher.register(() => import('@xterm/addon-webgl'));

export function TerminalPlate({ id }: { id: string }) {
    useMountCount('terminal-plate');
    const ref = useRef<HTMLDivElement>(null);
    const endpointId = useEndpointId();
    // Filled from a passive effect, not during render: the live node captures its screen in its own
    // passive cleanup, which React runs earlier in the same flush.
    useEffect(() => {
        if (ref.current) {
            ref.current.textContent = lastScreenOf(endpointId, id).join('\n');
        }
    }, [endpointId, id]);
    return (
        <div
            ref={ref}
            className="absolute inset-0 overflow-hidden whitespace-pre pt-1.5 pl-2 bg-term-bg font-mono text-code leading-[1.2] text-term-dim"
            aria-hidden="true"
        />
    );
}

export function TerminalBody({ id, focused }: { id: string; focused: boolean }) {
    useMountCount('terminal');
    const { t } = useTranslation(['canvas', 'common']);
    const viewRef = useRef<TerminalViewHandle>(null);
    const dictationRoot = useRef<HTMLDivElement>(null);
    const surfaceRef = useRef<HTMLDivElement>(null);
    // A retry counts here and a restart in the sessions store. Both only go up, so their sum keys a fresh session.
    const [generation, setGeneration] = useState(0);
    const builds = generation + useSessionRestarts(id);
    const [failure, setFailure] = useState<string | null>(null);
    const [selected, setSelected] = useState(false);
    const fileHover = useRef<TerminalFileLink | null>(null);
    const [menuLink, setMenuLink] = useState<TerminalFileLink | null>(null);
    const [dropping, setDropping] = useState(false);
    const onCanvas = useCanvas((s) => s.nodes[id] !== undefined);
    const onFileLinkHover = (link: TerminalFileLink | null) => {
        fileHover.current = link;
    };
    const status = useTransportStatus();
    const endpointId = useEndpointId();
    const exited = useSessionRow(id, (row) => row?.exited);
    const attached = useSessionRow(id, (row) => row?.attached);
    const agentRecord = useSessionRow(id, (row) => row?.agent);
    const heldCommand = useSessionRow(id, (row) => row?.heldCommand);
    const shell = useSessionRow(id, (row) => row?.shell);
    const provider = useNodeHost(id)?.provider;
    const find = useFind(surfaceRef, failure === null);
    const terminalFind = useTerminalFind(find, viewRef, builds);
    // Claude Code and Codex write a name down; the daemon sends none for the other CLIs.
    useSuggestedTitle(id, agentRecord?.kind === 'claude' || agentRecord?.kind === 'codex' ? agentRecord.suggestedTitle : undefined);

    useEffect(() => {
        if (focused) {
            viewRef.current?.focus();
        } else {
            viewRef.current?.blur();
        }
    }, [endpointId, id, focused, builds]);

    const rebuild = (): void => {
        setFailure(null);
        setGeneration((g) => g + 1);
    };

    // A terminal that has ended or failed has no program to type to; the drop is still claimed (the canvas leaves a claimed drag alone), or it would make nodes of it.
    const takesDrop = exited === undefined && failure === null;

    const onDragOver = (e: React.DragEvent): void => {
        if (!carriesFiles(e.dataTransfer.types)) {
            return;
        }
        e.preventDefault();
        e.dataTransfer.dropEffect = takesDrop ? 'copy' : 'none';
        setDropping(takesDrop);
    };

    const onDragLeave = (e: React.DragEvent): void => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDropping(false);
        }
    };

    // Typed after the prompt and never sent, so the person reads the line and presses Enter.
    const onDrop = (e: React.DragEvent): void => {
        setDropping(false);
        if (!carriesFiles(e.dataTransfer.types)) {
            return;
        }
        e.preventDefault();
        if (!takesDrop) {
            return;
        }
        const paths = finderPaths(e.dataTransfer, endpointId, { folders: true, refusal: 'terminal' });
        if (paths.length === 0) {
            return;
        }
        if (paths.some(hasControlCharacter)) {
            useToasts.getState().show({
                kind: 'error',
                title: i18next.t('canvas:drop.controlCharacter.title'),
                description: i18next.t('canvas:drop.controlCharacter.description')
            });
            return;
        }
        const typed = shellQuotedPaths(paths, serverInfoOf(endpointId).platform, shell);
        if (typed === null) {
            useToasts.getState().show({
                kind: 'error',
                title: i18next.t('canvas:drop.unquotable.title'),
                description: i18next.t('canvas:drop.unquotable.description')
            });
            return;
        }
        viewRef.current?.paste(typed);
        const canvas = canvasOfNode(id);
        if (canvas === null) {
            useDocument.getState().setBodyFocused(true);
        } else {
            canvas.getState().activateNode(id);
        }
        viewRef.current?.focus();
    };

    return (
        <ContextMenu.Root
            onOpenChange={(open) => {
                setSelected(open && (viewRef.current?.selection() ?? '') !== '');
                if (open) {
                    setMenuLink(fileHover.current);
                }
            }}
        >
            <ContextMenu.Trigger
                className="absolute inset-0 bg-term-bg"
                data-takes-drop="files"
                onDragOver={onDragOver}
                onDragLeave={onDragLeave}
                onDrop={onDrop}
            >
                <div ref={dictationRoot} className="absolute inset-0 flex min-h-0 flex-col">
                    <div ref={surfaceRef} className="relative min-h-0 flex-1">
                        <TerminalSession
                            key={`${endpointId}:${id}:${builds}`}
                            id={id}
                            endpointId={endpointId}
                            viewRef={viewRef}
                            onFileLinkHover={onFileLinkHover}
                            onFailure={setFailure}
                        />
                        <ConnectionNotice status={status} />
                        {status === 'open' && !failure && exited === undefined && <MissingProviderNote endpointId={endpointId} kind={provider} />}
                        {failure && (
                            <NodeNotice tone="error" onRetry={rebuild}>
                                {failure}
                            </NodeNotice>
                        )}
                        {heldCommand !== undefined && exited === undefined && <HeldCommandBar id={id} endpointId={endpointId} command={heldCommand} />}
                        {exited !== undefined && <ExitBar id={id} code={exited} resumable={agentRecord?.status === 'exited'} />}
                    </div>
                    {attached && exited === undefined && status === 'open' && (
                        <ErrorBoundary label={t('terminal.ports.label')} resetKeys={[endpointId, id, builds]} compact>
                            <SessionPortMonitor key={`${endpointId}:${id}:${builds}`} id={id} endpointId={endpointId} />
                        </ErrorBoundary>
                    )}
                    <TerminalDictation
                        terminalId={id}
                        key={builds}
                        targetRef={dictationRoot}
                        disabled={status !== 'open' || exited !== undefined || failure !== null}
                        paste={(text) => {
                            viewRef.current?.paste(text);
                            viewRef.current?.focus();
                        }}
                    />
                </div>
                {dropping && (
                    <div
                        className={clsx('pointer-events-none absolute inset-0 ring-2 ring-accent ring-inset', onCanvas && 'rounded-b-xl')}
                        aria-hidden="true"
                    />
                )}
            </ContextMenu.Trigger>
            <ContextMenu.Popup>
                {menuLink !== null && (
                    <>
                        <ContextMenu.Item onClick={() => void openFileLink(null, menuLink.ref)}>
                            <Icon icon={Eye} size={14} /> {t('terminal.links.previewFile')}
                        </ContextMenu.Item>
                        <ContextMenu.Separator />
                    </>
                )}
                <TerminalMenuItems view={viewRef} selected={selected} onClear={() => clearTerminalAction(id)} />
                <SlotMenuItems place="terminalMenu" context={{ node: nodeInfoOf(id) }} />
            </ContextMenu.Popup>
            {/* Outside the trigger, so a right click in the field is the field's own menu and not the terminal's. */}
            {find.open && (
                <FindBar
                    find={find}
                    total={terminalFind.total}
                    current={terminalFind.current}
                    invalid={terminalFind.invalid}
                    limited={terminalFind.limited}
                    disabledReason={terminalFind.disabledReason}
                    onStep={terminalFind.step}
                />
            )}
        </ContextMenu.Root>
    );
}

const BAR = 'absolute inset-x-0 bottom-0 z-10 flex items-center gap-2 border-t border-border bg-surface-raised/90 px-3 py-1.5 font-mono text-xs';

function HeldCommandBar({ id, endpointId, command }: { id: string; endpointId: string; command: string }) {
    const { t } = useTranslation('canvas');
    return (
        <div className={clsx(BAR, 'text-text')}>
            <span className="grow truncate">{t('terminal.held', { command })}</span>
            <Button size="sm" onClick={() => void fireAndForget('sessionClientFor', sessionClientFor(endpointId)?.runHeld(id))}>
                <Icon icon={Play} size={12} /> {t('terminal.run')}
            </Button>
        </div>
    );
}

/* `resumable`: the shell is gone but the CLI's session is not, since the daemon kept the id its own resume takes. */
function ExitBar({ id, code, resumable }: { id: string; code: number; resumable: boolean }) {
    const { t } = useTranslation(['canvas', 'common']);
    return (
        <div className={clsx(BAR, 'text-term-dim')}>
            {/* A shell that ended on its own reads as a footnote; a non-zero code is news. */}
            {resumable ? (
                <span className="grow">{t('terminal.sessionEnded')}</span>
            ) : (
                <span className={clsx('grow', code !== 0 && 'text-status-error')}>{t('terminal.exited', { code })}</span>
            )}
            {resumable && (
                <Button size="sm" onClick={() => resumeTerminalAgentAction(id)}>
                    <Icon icon={Play} size={12} /> {t('terminal.resume')}
                </Button>
            )}
            <Button size="sm" variant="secondary" onClick={() => restartTerminalAction(id)}>
                <Icon icon={RotateCw} size={12} /> {t('terminal.restart')}
            </Button>
            <Button size="sm" onClick={() => closeHost(id)}>
                {t('common:action.close')}
            </Button>
        </div>
    );
}

interface TerminalSessionProps {
    id: string;
    endpointId: string;
    viewRef: RefObject<TerminalViewHandle | null>;
    onFileLinkHover(link: TerminalFileLink | null): void;
    onFailure(message: string): void;
}

/* The terminal and its session, keyed as one: React cleans a removed tree up from the top, so the screen is read before the terminal is disposed. */
function TerminalSession({ id, endpointId, viewRef, onFileLinkHover, onFailure }: TerminalSessionProps) {
    // Taken once, so a node that leaves after the window moved to another machine still detaches from its own.
    const [sessions] = useState(() => sessionClientFor(endpointId));
    const [spec] = useState(() => readNodeHost(id));
    const [cwd] = useState(() => spec?.cwd ?? useProject.getState().current?.folder ?? undefined);
    const fontSize = useSettings((s) => s.fontSize);
    const lineHeight = useSettings((s) => s.terminalLineHeight);

    useEffect(() => {
        const view = viewRef.current;
        const term = view?.terminal;
        if (!view || !term || !sessions) {
            return;
        }
        const element = term.element;
        // Every client attached to a session sees the sequence; only the node a person works in writes this machine's clipboard.
        term.parser.registerOscHandler(52, (data) => {
            const text = osc52Text(data);
            if (text !== null && document.hasFocus() && element?.contains(document.activeElement)) {
                copyText(text);
            }
            return true;
        });
        bindTerminalKeys(term, {
            write: (data) => sessions.write(id, data),
            clear: () => clearTerminalAction(id),
            find: () => openFocusedFind(),
            leaves: true
        });

        let cancelled = false;
        const unregister = registerTerminal(endpointId, id, term);
        // A client elsewhere that types into the same terminal sizes the PTY; this one draws that grid until a resize here claims it back.
        const stopDrawing = drawSession(sessions, id, view);

        // An agent says which CLI and how; the daemon turns that into the line the shell gets.
        const agent = spec?.provider ? { kind: spec.provider, runtimeMode: spec.runtimeMode, resume: spec.resume, account: spec.account } : undefined;
        sessions
            .open(id, { cwd, command: spec?.command, agent }, fittedGrid(view))
            .then((result) => {
                if (!cancelled && result) {
                    view.followGrid({ cols: result.cols, rows: result.rows });
                    view.write(result.screen);
                }
            })
            .catch((e: unknown) => {
                if (!cancelled) {
                    // Not the hook's `t`: the effect would then depend on it and rebuild the terminal on a language change.
                    onFailure(messageOf(e, i18next.t('canvas:terminal.startFailed')));
                }
            });

        // Selecting copies; the platform's paste shortcut lands in xterm's own textarea.
        const copySelection = (): void => {
            if (term.hasSelection()) {
                void copyText(term.getSelection());
            }
        };
        element?.addEventListener('pointerup', copySelection);

        return () => {
            cancelled = true;
            element?.removeEventListener('pointerup', copySelection);
            stopDrawing();
            unregister();
            void sessions.detach(id);
        };
    }, [sessions, endpointId, id, viewRef, onFailure, spec, cwd]);

    if (!sessions) {
        return null;
    }
    // A camera zoom is a transform on an ancestor, so it never changes the grid: the body is sized in world units.
    return (
        <MachineTerminal
            ref={viewRef}
            endpointId={endpointId}
            sourceId={id}
            onFileLinkHover={onFileLinkHover}
            className="absolute inset-0"
            fontSize={fontSize}
            lineHeight={lineHeight}
            webgl
            scaledByAncestor
            onData={(data) => sessions.write(id, data)}
            onResize={(cols, rows) => sessions.resize(id, cols, rows)}
        />
    );
}
