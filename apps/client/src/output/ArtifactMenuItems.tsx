import { Icon, Menu } from '@adecore/ui';
import type { Artifact, ArtifactVersion } from '@ruimte/contracts';
import { Download, FilePlus, MonitorDown, PanelLeft, Pin, SquareArrowOutUpRight, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { pinArtifact, useCanRemove, useCopyToThisMachine, usePinCanvases } from '@/output/artifact-actions';
import { addArtifactToSidebar } from '@/output/artifact-drag';

interface ArtifactMenuItemsProps {
    endpointId: string;

    /* Set for an artifact another machine of the account keeps, which is only opened and copied here. */
    machineId: string | undefined;

    artifact: Artifact;

    /* The version a copy to this machine takes. */
    version: ArtifactVersion;

    /* The version a node on a canvas stays on; null follows the latest. */
    pinVersion: string | null;

    /* Off where the artifact already is a view of the sidebar. */
    sidebar?: boolean;

    onOpen?: () => void;
    onCopy?: () => void;
    onDownload?: () => void;
    onRemove?: () => void;
}

/*
 * One list for an artifact's "…" menu, a right-click on its row and one on its text; `ContextMenu`
 * draws a `Menu.Item` as its own.
 */
export function ArtifactMenuItems({
    endpointId,
    machineId,
    artifact,
    version,
    pinVersion,
    sidebar = true,
    onOpen,
    onCopy,
    onDownload,
    onRemove
}: ArtifactMenuItemsProps) {
    const { t } = useTranslation('output');
    const canvases = usePinCanvases();
    const canRemove = useCanRemove(endpointId, machineId);

    const open = onOpen !== undefined && (
        <Menu.Item onClick={onOpen}>
            <Icon icon={SquareArrowOutUpRight} size={14} /> {t('menu.open')}
        </Menu.Item>
    );

    if (machineId !== undefined) {
        return (
            <>
                {open}
                <CopyHereItem machineId={machineId} artifact={artifact} version={version} separated={onOpen !== undefined} />
            </>
        );
    }

    return (
        <>
            {open}
            {onOpen !== undefined && <Menu.Separator />}
            {onCopy !== undefined && (
                <Menu.Item onClick={onCopy}>
                    <Icon icon={FilePlus} size={14} /> {t('menu.copyToProject')}
                </Menu.Item>
            )}
            <Menu.SubmenuRoot disabled={canvases.length === 0}>
                <Menu.SubmenuTrigger disabled={canvases.length === 0}>
                    <Icon icon={Pin} size={14} /> <span className="grow">{t('view.pinToCanvas')}</span>
                </Menu.SubmenuTrigger>
                <Menu.Popup className="min-w-48">
                    {canvases.map((view) => (
                        <Menu.Item key={view.id} onClick={() => void pinArtifact(artifact, pinVersion, view.id)}>
                            <span className="truncate">{view.name}</span>
                        </Menu.Item>
                    ))}
                </Menu.Popup>
            </Menu.SubmenuRoot>
            {sidebar && (
                <Menu.Item onClick={() => void addArtifactToSidebar(artifact)}>
                    <Icon icon={PanelLeft} size={14} /> {t('menu.addToSidebar')}
                </Menu.Item>
            )}
            {onDownload !== undefined && (
                <Menu.Item onClick={onDownload}>
                    <Icon icon={Download} size={14} /> {t('view.download')}
                </Menu.Item>
            )}
            {canRemove && onRemove !== undefined && (
                <>
                    <Menu.Separator />
                    <Menu.Item className="text-status-error" onClick={onRemove}>
                        <Icon icon={Trash2} size={14} /> {t('remove.action')}
                    </Menu.Item>
                </>
            )}
        </>
    );
}

function CopyHereItem({ machineId, artifact, version, separated }: { machineId: string; artifact: Artifact; version: ArtifactVersion; separated: boolean }) {
    const { t } = useTranslation('output');
    const machineCopy = useCopyToThisMachine(machineId, artifact);

    if (machineCopy === null) {
        return null;
    }

    return (
        <>
            {separated && <Menu.Separator />}
            <Menu.Item disabled={machineCopy.copying} onClick={() => machineCopy.copy(version)}>
                <Icon icon={MonitorDown} size={14} /> {machineCopy.copying ? t('copyHere.copying') : t('copyHere.action')}
            </Menu.Item>
        </>
    );
}
