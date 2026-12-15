import { useChats, type ChatStatuses } from '@adecore/agents-react/state';
import { Segmented, Switch, Button, Dialog, Field, FieldHint, Input } from '@adecore/ui';
import type { Worktree, WorktreeMergeStrategy } from '@ruimte/contracts';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { agentsEndedWith } from '@/agents/end-children';
import { useProjectNodes, worktreeLists, type WorktreeNode } from '@/controllers/worktrees';
import { nodeWorking } from '@/state/agent-work';
import { useEndpointId } from '@/state/current-endpoint';
import { endpointKey } from '@/state/keys';
import { useSessions } from '@/state/sessions';
import { useSettings } from '@/state/settings';
import { useTransport } from '@/workspace/context';
import { nodesInWorktree, worktreeSessionsOf } from '@/worktree-rules/worktree-rows';
import type { WorktreeMergeRequest } from '@/worktrees/dialogs';
import { worktreeMergeDialog } from '@/worktrees/dialogs';
import { mergeWithToasts } from '@/worktrees/merge-toasts';
import { inspectWorktrees, nodeNames } from '@/worktrees/worktree-inspection';
import {
    defaultSubject,
    hasLooseWork,
    MERGE_STRATEGIES,
    mergeStrategyLabel,
    mergeStrategyLine,
    mergeContents,
    mergeTitle,
    type MergeRun
} from '@/worktrees/worktree-merge';

type Reading = { request: WorktreeMergeRequest; worktrees: Worktree[]; error: { message: string | null } | null };

/*
 * The one question before worktrees are merged, one or a group's at once. It counts the work again when
 * it opens, remembers the strategy on this client, and stops an agent still working in one first.
 */
export function MergeWorktreeDialog() {
    const { t } = useTranslation(['shell', 'common']);
    const request = worktreeMergeDialog.useRequest((request) => request);
    const endpointId = useEndpointId();
    const transport = useTransport();
    const strategy = useSettings((s) => s.worktreeMergeStrategy);
    // Per chat of a design, so the one working in a worktree is the one stopped.
    const nodes = worktreeSessionsOf(useProjectNodes());
    const sessions = useSessions((s) => s.byKey);
    const chats = useChats((s) => s.statusByKey);
    const [reading, setReading] = useState<Reading | null>(null);
    const [draft, setDraft] = useState<{ request: WorktreeMergeRequest | null; commitFirst: boolean; subject: string | null; remove: boolean }>({
        request: null,
        commitFirst: true,
        subject: null,
        remove: true
    });
    const [ended, setEnded] = useState(0);

    // A new question starts from its own defaults in the render that shows it.
    if (draft.request !== request) {
        setDraft({ request, commitFirst: true, subject: null, remove: request?.remove ?? true });
    }

    useEffect(() => {
        if (request === null) {
            return;
        }
        let cancelled = false;
        inspectWorktrees(transport, request.folder, request.paths)
            .then((found) => {
                if (!cancelled) {
                    setReading({ request, worktrees: found.filter((entry) => !entry.missing), error: null });
                }
            })
            .catch((error: unknown) => {
                if (!cancelled) {
                    setReading({ request, worktrees: [], error: { message: error instanceof Error ? error.message : null } });
                }
            });
        return () => {
            cancelled = true;
        };
    }, [transport, request]);

    const shown = reading !== null && reading.request === request ? reading : null;
    const worktrees = shown?.worktrees ?? [];
    const failure =
        shown === null
            ? null
            : shown.error !== null
              ? (shown.error.message ?? t('merge.unreadable'))
              : shown.worktrees.length === 0
                ? t('merge.nothingLeft')
                : null;
    const working = worktrees.flatMap((worktree) => nodesInWorktree(nodes, worktree)).filter((node) => nodeWorking(node, sessions, chats, endpointId));
    const live = worktrees
        .flatMap((worktree) => nodesInWorktree(nodes, worktree))
        .filter((node) => nodeLive(node, sessions, chats, endpointId) || nodeWorking(node, sessions, chats, endpointId));
    const workingIds = working.map((node) => node.id).join('\u0000');

    useEffect(() => {
        if (workingIds === '') {
            return;
        }
        let cancelled = false;
        void agentsEndedWith(transport, workingIds.split('\u0000')).then((count) => {
            if (!cancelled) {
                setEnded(count);
            }
        });
        return () => {
            cancelled = true;
        };
    }, [transport, workingIds]);

    const loose = worktrees.some(hasLooseWork);
    const single = worktrees.length === 1 ? worktrees[0] : undefined;
    const singleNode = single === undefined ? null : (nodesInWorktree(nodes, single)[0] ?? null);
    const subject = draft.subject ?? (single === undefined ? '' : defaultSubject(singleNode?.title ?? null, single.branch));
    // Stopping is needed for an agent in a turn, and for any agent still open in a worktree that goes afterwards.
    const stopAgent = working.length > 0 || (draft.remove && live.length > 0);
    const blocked =
        shown === null || failure !== null || (loose && !draft.commitFirst) || (loose && single !== undefined && draft.commitFirst && subject.trim() === '');

    const close = (): void => {
        setReading(null);
        worktreeMergeDialog.set(null);
    };

    const confirm = (): void => {
        if (request === null || blocked) {
            return;
        }
        const runs: MergeRun[] = worktrees.map((worktree) => {
            const node = nodesInWorktree(nodes, worktree)[0] ?? null;
            const message = single !== undefined ? subject.trim() : defaultSubject(node?.title ?? null, worktree.branch);
            return {
                worktree,
                payload: {
                    repo: request.folder,
                    path: worktree.path,
                    strategy,
                    subject: message,
                    ...(hasLooseWork(worktree) && draft.commitFirst ? { commitFirst: true } : {}),
                    ...(draft.remove ? { remove: true } : {}),
                    ...(stopAgent ? { stopAgent: true } : {})
                }
            };
        });
        close();
        void mergeWithToasts(transport, request.folder, runs, () => worktreeLists.reload(endpointId, request.folder));
    };

    // The agents a stop takes along are a clause inside the sentence, so the two counts each pick their own wording.
    const endedClause = ended === 0 ? '' : working.length === 1 ? t('merge.endedByIt', { count: ended }) : t('merge.endedByThem', { count: ended });
    const agentLine =
        working.length > 0
            ? t('merge.working', { count: working.length, names: nodeNames(working), ended: endedClause })
            : draft.remove && live.length > 0
              ? t('merge.live', { count: live.length, names: nodeNames(live) })
              : null;

    return (
        <Dialog.Root open={request !== null} onOpenChange={(next) => !next && close()}>
            <Dialog.Popup size="sm">
                <Dialog.Title>{worktrees.length > 0 ? mergeTitle(worktrees) : t('merge.title')}</Dialog.Title>
                <Dialog.Text className="mt-1">
                    {shown === null ? t('removeWorktree.counting') : (failure ?? t('merge.holds', { contents: mergeContents(worktrees) }))}
                </Dialog.Text>
                {agentLine !== null && <p className="mt-2 text-sm text-status-needs-you">{agentLine}</p>}
                {shown !== null && failure === null && (
                    <>
                        {loose && (
                            <div className="mt-4">
                                <label className="flex items-center justify-between gap-3">
                                    <span className="text-sm text-text">{t('merge.commitFirst')}</span>
                                    <Switch
                                        label={t('merge.commitFirst')}
                                        checked={draft.commitFirst}
                                        onCheckedChange={(commitFirst) => setDraft({ ...draft, commitFirst })}
                                    />
                                </label>
                                {!draft.commitFirst && <FieldHint>{t('merge.commitFirstHint')}</FieldHint>}
                            </div>
                        )}
                        {single !== undefined && ((loose && draft.commitFirst) || strategy === 'squash') && (
                            <Field label={t('merge.commitMessage')} className="mt-3">
                                <Input mono spellCheck={false} value={subject} onChange={(event) => setDraft({ ...draft, subject: event.target.value })} />
                            </Field>
                        )}
                        <Field group label={t('merge.strategy')} hint={mergeStrategyLine(strategy)} className="mt-4">
                            <Segmented
                                label={t('merge.strategy')}
                                value={strategy}
                                options={MERGE_STRATEGIES.map((value) => ({ id: value, label: mergeStrategyLabel(value) }))}
                                onValueChange={(value: WorktreeMergeStrategy) => useSettings.getState().update({ worktreeMergeStrategy: value })}
                            />
                        </Field>
                        <label className="mt-4 flex items-center justify-between gap-3">
                            <span className="text-sm text-text">{t('merge.removeAfterwards', { count: worktrees.length })}</span>
                            <Switch
                                label={t('merge.removeAfterwardsShort')}
                                checked={draft.remove}
                                onCheckedChange={(remove) => setDraft({ ...draft, remove })}
                            />
                        </label>
                    </>
                )}
                <Dialog.Footer>
                    <Button onClick={close}>{t('common:action.cancel')}</Button>
                    <Button variant="primary" disabled={blocked} onClick={confirm}>
                        {stopAgent ? t('merge.stopAndMerge') : t('merge.merge')}
                    </Button>
                </Dialog.Footer>
            </Dialog.Popup>
        </Dialog.Root>
    );
}

/* A terminal whose shell still runs or a chat whose CLI is up, in a turn or not. */
function nodeLive(node: WorktreeNode, sessions: ReturnType<typeof useSessions.getState>['byKey'], chats: ChatStatuses, endpointId: string): boolean {
    const key = endpointKey(endpointId, node.id);
    if (node.kind === 'terminal') {
        const session = sessions[key];
        return session !== undefined && session.exited === undefined;
    }
    return node.kind === 'chat' && chats[key]?.info.running === true;
}
