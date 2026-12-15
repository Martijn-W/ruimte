import { Button, FormError, useAsyncAction } from '@adecore/ui';
import { SettingsRow, SettingsSection } from '@adecore/ui/settings';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { desktop } from '@/desktop/bridge';
import { basenameOf } from '@/paths/file-path';
import { useProjectSettingsSubject } from '@/project/project-settings-subject';
import { isThisMachine } from '@/state/local-machine';
import { useMachineAnswers } from '@/transport/features';
import { transportFor } from '@/transport/index';

interface Folders {
    projectId: string;
    folders: readonly string[];
    suggestions: readonly string[];
}

/*
 * The repositories outside the project folder a person added for its agents, and the ones a workspace
 * file of the project suggests. Only the app on the machine itself may change them, so every other
 * client reads the list without the buttons.
 */
export function ProjectRepositoriesPane() {
    const { t } = useTranslation('shell');
    const { project, endpointId } = useProjectSettingsSubject();
    const projectId = project.projectId;
    const answers = useMachineAnswers(endpointId, 'project.folders');
    const [read, setRead] = useState<Folders | null>(null);
    const { busy, failure, run } = useAsyncAction(t('projectSettings.repositories.failed'));
    const pickFolder = desktop()?.pickFolder;
    const owner = isThisMachine(endpointId);

    useEffect(() => {
        const transport = transportFor(endpointId);

        if (!answers || transport === null) {
            return;
        }

        let current = true;

        transport
            .request('project.folders', { projectId })
            .then((answer) => {
                if (current) {
                    setRead({ projectId, ...answer });
                }
            })
            .catch(() => {
                if (current) {
                    setRead({ projectId, folders: [], suggestions: [] });
                }
            });

        const off = transport.on('project.foldersChanged', (payload) => {
            if (current && payload.projectId === projectId) {
                setRead((previous) => ({ projectId, folders: payload.folders, suggestions: previous?.suggestions ?? [] }));
            }
        });

        return () => {
            current = false;
            off();
        };
    }, [endpointId, projectId, answers]);

    const shown = read?.projectId === projectId ? read : null;

    if (!answers) {
        return (
            <SettingsSection>
                <SettingsRow muted label={t('projectSettings.repositories.unsupported')} />
            </SettingsSection>
        );
    }

    const change = (type: 'project.addFolder' | 'project.removeFolder', path: string): void => {
        void run(async () => {
            const transport = transportFor(endpointId);

            if (transport === null) {
                throw new Error(t('projectSettings.repositories.failed'));
            }

            const { folders } = await transport.request(type, { projectId, path });

            setRead((previous) => ({ projectId, folders, suggestions: (previous?.suggestions ?? []).filter((entry) => !folders.includes(entry)) }));
        });
    };

    const choose = async (): Promise<void> => {
        const picked = await pickFolder?.();

        if (picked) {
            change('project.addFolder', picked);
        }
    };

    const folders = shown?.folders ?? [];
    const suggestions = (shown?.suggestions ?? []).filter((entry) => !folders.includes(entry));

    return (
        <>
            <SettingsSection
                title={t('projectSettings.repositories.added')}
                description={t('projectSettings.repositories.addedNote')}
                action={
                    owner && pickFolder !== undefined ? (
                        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void choose()}>
                            {t('projectSettings.repositories.add')}
                        </Button>
                    ) : undefined
                }
            >
                {failure !== null && <FormError className="break-words">{failure}</FormError>}
                {shown !== null && folders.length === 0 && <SettingsRow muted label={t('projectSettings.repositories.none')} />}
                {folders.map((path) => (
                    <SettingsRow
                        key={path}
                        label={basenameOf(path)}
                        description={<span className="font-mono break-all">{path}</span>}
                        control={
                            owner ? (
                                <Button size="sm" variant="secondary" disabled={busy} onClick={() => change('project.removeFolder', path)}>
                                    {t('common:action.remove')}
                                </Button>
                            ) : undefined
                        }
                    />
                ))}
                {!owner && <SettingsRow muted label={t('projectSettings.repositories.onlyOnMachine')} />}
            </SettingsSection>
            {suggestions.length > 0 && (
                <SettingsSection title={t('projectSettings.repositories.suggested')} description={t('projectSettings.repositories.suggestedNote')}>
                    {suggestions.map((path) => (
                        <SettingsRow
                            key={path}
                            label={basenameOf(path)}
                            description={<span className="font-mono break-all">{path}</span>}
                            control={
                                owner ? (
                                    <Button size="sm" variant="secondary" disabled={busy} onClick={() => change('project.addFolder', path)}>
                                        {t('projectSettings.repositories.addOne')}
                                    </Button>
                                ) : undefined
                            }
                        />
                    ))}
                </SettingsSection>
            )}
        </>
    );
}
