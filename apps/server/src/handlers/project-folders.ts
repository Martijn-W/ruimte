import { CodedError } from '@adecore/agents';
import type { Area } from '../area.ts';
import type { Dispatcher } from '../dispatcher.ts';
import type { AddedFolders } from '../projects/added-folders.ts';
import { workspaceSuggestions } from '../projects/code-workspace.ts';

export interface ProjectFolderDeps {
    folders: AddedFolders;
    folderOf(projectId: string): string | null;
    /* Called once a project's folders changed, so the lists of its repositories are read again. */
    changed(): void;
}

export function projectFoldersArea(deps: ProjectFolderDeps): Area {
    return {
        name: 'project-folders',
        sources: [deps.folders],
        handlers: (dispatcher) => registerRequests(dispatcher, deps)
    };
}

/*
 * The folders outside a project a person hands its agents. Only the machine's own client changes them, as it does the
 * worktree folder: each one widens what every agent of the project reaches.
 */
function registerRequests(dispatcher: Dispatcher, { folders, folderOf, changed }: ProjectFolderDeps): void {
    const projectFolder = (projectId: string): string => {
        const folder = folderOf(projectId);

        if (folder === null) {
            throw new CodedError('unknown-project', `${projectId} is no project of this machine.`);
        }

        return folder;
    };

    dispatcher.register('project.folders', async ({ projectId }) => {
        const added = folders.of(projectId);
        const suggestions = await workspaceSuggestions(projectFolder(projectId));

        return { folders: [...added], suggestions: suggestions.filter((folder) => !added.includes(folder)) };
    });

    dispatcher.register(
        'project.addFolder',
        async ({ projectId, path }) => {
            const added = await folders.add(projectId, projectFolder(projectId), path);
            changed();

            return { folders: [...added] };
        },
        { owner: true }
    );

    dispatcher.register(
        'project.removeFolder',
        async ({ projectId, path }) => {
            const left = await folders.remove(projectId, projectFolder(projectId), path);
            changed();

            return { folders: [...left] };
        },
        { owner: true }
    );
}
