import { FileLinkContext } from '@adecore/agents-react/chat/ui';
import { FileMarkdown } from '@/files/FileMarkdown';
import { dirnameOf } from '@/paths/file-path';

/*
 * A markdown file as a document: its frontmatter, its body and its images, with nothing of the panel around it. The files
 * panel puts its toolbar, find and scroller around it, and an export draws it alone.
 */
export function MarkdownDocument({ path, text }: { path: string; text: string }) {
    return (
        // A link in a document counts from the folder that document sits in, the way it would on a forge.
        <FileLinkContext.Provider value={dirnameOf(path)}>
            <FileMarkdown text={text} />
        </FileLinkContext.Provider>
    );
}
