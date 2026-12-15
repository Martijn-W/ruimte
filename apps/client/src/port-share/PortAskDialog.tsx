import { Button, Dialog, FormError, messageOf } from '@adecore/ui';
import type { FromMachine, PortAsk } from '@ruimte/contracts';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LOCAL_ENDPOINT_ID } from '@/state/endpoints';
import { usePortShares } from '@/state/port-shares';
import { useProjectList } from '@/state/project-list';
import { transportFor } from '@/transport';

/*
 * A phone of the account asked to open a dev port of this machine and waits for a person here. Sharing gives that phone
 * the whole dev server, so the dialog names the port, the project and the device, and only one ask shows at a time.
 */
export function PortAskDialog() {
    const { t } = useTranslation('browser');
    const waiting = usePortShares((s) => s.asks);
    const projects = useProjectList((s) => s.projects);
    // The ask on screen stays until its popup has faded out, after it left the list; only then does the next one open.
    const [shown, setShown] = useState<FromMachine<PortAsk> | null>(null);
    const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
    const open = shown !== null && waiting.some((entry) => entry.id === shown.id);

    if (shown === null && waiting[0] !== undefined) {
        setShown(waiting[0]);
    }

    const project = projects.find((row) => row.endpointId === LOCAL_ENDPOINT_ID && row.summary.projectId === shown?.projectId)?.summary.name;
    const others = waiting.length - (open ? 1 : 0);

    const answer = async (share: boolean): Promise<void> => {
        if (shown === null) {
            return;
        }

        const transport = transportFor(LOCAL_ENDPOINT_ID);

        try {
            if (share) {
                await transport?.request('port.share', { projectId: shown.projectId, port: shown.port });
            } else {
                await transport?.request('port.decline', { id: shown.id });
            }

            setFailure(null);
        } catch (e) {
            setFailure({ id: shown.id, message: messageOf(e, t('portShare.ask.failed')) });
        }
    };

    return (
        <Dialog.Root
            open={open}
            onOpenChange={(next) => (next ? undefined : void answer(false))}
            onOpenChangeComplete={(next) => (next ? undefined : setShown(null))}
        >
            <Dialog.Popup size="sm">
                {shown !== null && (
                    <>
                        <Dialog.Title>{t('portShare.ask.title', { port: shown.port, device: shown.from ?? t('portShare.ask.someDevice') })}</Dialog.Title>
                        <Dialog.Description className="mt-1 break-words">
                            {project === undefined ? t('portShare.ask.descriptionNoProject') : t('portShare.ask.description', { project })}
                        </Dialog.Description>
                        <p className="mt-3 text-sm text-text">{t('portShare.ask.access')}</p>
                        {failure?.id === shown.id && <FormError className="mt-3">{failure.message}</FormError>}
                        {others > 0 && <p className="mt-3 text-xs text-text-muted">{t('portShare.ask.others', { count: others })}</p>}
                        <Dialog.Footer>
                            <Button onClick={() => void answer(false)}>{t('portShare.ask.decline')}</Button>
                            <Button variant="primary" onClick={() => void answer(true)}>
                                {t('portShare.ask.share')}
                            </Button>
                        </Dialog.Footer>
                    </>
                )}
            </Dialog.Popup>
        </Dialog.Root>
    );
}
