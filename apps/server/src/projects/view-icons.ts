import { createHash } from 'node:crypto';
import { lstat, lutimes, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { isNotFound } from '@adecore/utils/errors';
import { writeAtomic } from '@adecore/utils/fs';
import { UNKNOWN_KIND, ViewImageSchema, viewImageOf, type ProjectView, type ViewImage, type ViewImageVariant } from '@ruimte/contracts';
import { bestEffort } from '../best-effort.ts';
import { ProjectError } from './project-error.ts';
import { ICON_EXTENSION_BY_MIME, privateDirOf } from './project-files.ts';
import { ICON_MAX_BYTES, readImage, sniffIconMime } from './project-identity.ts';

/*
 * A view's image is a file named by its own digest, under `.ruimte/view-icons/` for a shared view and under
 * `.ruimte/private/view-icons/` for a private one, so a private logo never sits in git and two views with the
 * same bytes share one file. The document names the file, never the other way round: a file a person drops in
 * the folder by hand is not picked up, since no view names its digest.
 */
export const VIEW_ICONS_DIR = 'view-icons';

// An image a write let go of stays this long, so an undo still finds it, also after another client opened and closed the project.
export const VIEW_ICON_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type ViewIconSide = 'shared' | 'private';

// Only the extensions this machine writes: a file under another name is never served, placed or swept, whatever a document names.
const KNOWN_EXTENSIONS: ReadonlySet<string> = new Set(Object.values(ICON_EXTENSION_BY_MIME));

const FILE_PATTERN = /^([0-9a-f]{64})\.([a-z0-9]{1,8})$/;

function knownFile(name: string): ViewImageVariant | null {
    const match = FILE_PATTERN.exec(name);
    return match !== null && KNOWN_EXTENSIONS.has(match[2]!) ? { digest: match[1]!, ext: match[2]! } : null;
}

export function viewIconsDirOf(documentPath: string, side: ViewIconSide): string {
    return join(side === 'shared' ? dirname(documentPath) : privateDirOf(documentPath), VIEW_ICONS_DIR);
}

export function viewIconFileOf(variant: ViewImageVariant): string {
    return `${variant.digest}.${variant.ext}`;
}

export function viewIconPathOf(documentPath: string, side: ViewIconSide, variant: ViewImageVariant): string {
    return join(viewIconsDirOf(documentPath, side), viewIconFileOf(variant));
}

export function variantsOf(image: ViewImage | null): ViewImageVariant[] {
    return image === null ? [] : image.dark === undefined ? [image.light] : [image.light, image.dark];
}

export function sideOf(viewId: string, shared: readonly string[]): ViewIconSide {
    return shared.includes(viewId) ? 'shared' : 'private';
}

/*
 * The image a view keeps on disk, also one of a kind this version cannot read: a newer Ruimte may give such a view
 * an image, and its file must not be swept while the view still names it.
 */
export function storedImageOf(view: ProjectView): ViewImage | null {
    if (view.kind === UNKNOWN_KIND) {
        const parsed = ViewImageSchema.safeParse(view.raw.iconImage);
        return parsed.success ? parsed.data : null;
    }
    return viewImageOf(view);
}

/* The views of a document and which of them are shared, which is what puts an image file on its side. */
export interface ViewIconSides {
    views: readonly ProjectView[];
    shared: readonly string[];
}

/* Every image file the views name, as `<side>:<file>`, with the views that name it there. */
function viewIconUses({ views, shared }: ViewIconSides): Map<string, string[]> {
    const uses = new Map<string, string[]>();
    const sharedIds = new Set(shared);

    for (const view of views) {
        for (const variant of variantsOf(storedImageOf(view))) {
            const key = keyOf(sharedIds.has(view.id) ? 'shared' : 'private', variant);
            const ids = uses.get(key) ?? [];
            ids.push(view.id);
            uses.set(key, ids);
        }
    }

    return uses;
}

export function viewIconKeys(views: readonly ProjectView[], shared: readonly string[]): Set<string> {
    return new Set(viewIconUses({ views, shared }).keys());
}

function keyOf(side: ViewIconSide, variant: ViewImageVariant): string {
    return `${side}:${viewIconFileOf(variant)}`;
}

function parseKey(key: string): { side: ViewIconSide; variant: ViewImageVariant } | null {
    const [side, file] = key.split(':') as [ViewIconSide, string];
    const variant = knownFile(file);
    return variant === null ? null : { side, variant };
}

function otherSide(side: ViewIconSide): ViewIconSide {
    return side === 'shared' ? 'private' : 'shared';
}

export function digestOf(bytes: Uint8Array): string {
    return createHash('sha256').update(bytes).digest('hex');
}

export interface DecodedViewIcon {
    bytes: Uint8Array;
    mime: string;
    variant: ViewImageVariant;
}

// The longest base64 text a file of the cap may be, so an upload is refused before a single byte is allocated for it.
const BASE64_MAX_LENGTH = Math.ceil(ICON_MAX_BYTES / 3) * 4;

/* The bytes of an upload, what they are by their own signature, and the name the machine gives them; never what the client called them. */
export function decodeViewIcon(base64: string): DecodedViewIcon {
    if (base64.length > BASE64_MAX_LENGTH) {
        throw new ProjectError('bad-icon', 'That image is larger than 256 KB');
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
        throw new ProjectError('bad-icon', 'That image is not base64');
    }
    const bytes = new Uint8Array(Buffer.from(base64, 'base64'));
    if (bytes.length === 0 || bytes.length > ICON_MAX_BYTES) {
        throw new ProjectError('bad-icon', 'That image is empty or larger than 256 KB');
    }
    const mime = sniffIconMime(bytes);
    const ext = mime === null ? undefined : ICON_EXTENSION_BY_MIME[mime];
    if (mime === null || ext === undefined) {
        throw new ProjectError('bad-icon', 'That file is not a PNG, JPEG, GIF, WebP, HEIC, HEIF or SVG image');
    }
    return { bytes, mime, variant: { digest: digestOf(bytes), ext } };
}

/*
 * The folder of one side as a real path, only while every folder from the project folder down to it is a plain
 * folder: no symlink anywhere in the chain, not even one from one side to the other, and its real path where the
 * project folder's real path says it is. Null otherwise, and then nothing is read, written, stamped or removed there.
 * With `create` a missing folder of the chain is made, one at a time, and held to the same rule.
 */
async function managedDir(documentPath: string, side: ViewIconSide, create: boolean): Promise<string | null> {
    const folder = dirname(dirname(documentPath));
    let current: string;
    try {
        current = await realpath(folder);
    } catch {
        return null;
    }
    for (const part of relative(folder, viewIconsDirOf(documentPath, side)).split(sep)) {
        const next = join(current, part);
        let info = await lstat(next).catch((e: unknown) => (isNotFound(e) ? null : Promise.reject(e)));
        if (info === null) {
            if (!create) {
                return null;
            }
            await mkdir(next).catch((e: unknown) => ((e as { code?: string }).code === 'EEXIST' ? undefined : Promise.reject(e)));
            info = await lstat(next);
        }
        if (info.isSymbolicLink() || !info.isDirectory()) {
            return null;
        }
        current = next;
    }
    return (await realpath(current)) === current ? current : null;
}

/* The managed folder of a side as `managedDir` holds it, or a refusal for a write that cannot go there. */
async function writableDir(documentPath: string, side: ViewIconSide): Promise<string> {
    const dir = await managedDir(documentPath, side, true);
    if (dir === null) {
        throw new ProjectError(
            'project-invalid',
            `${viewIconsDirOf(documentPath, side)} is not a plain folder inside the project, so no image is written there`
        );
    }
    return dir;
}

/*
 * The file of one variant on one side, only while its bytes are what the document names: in the managed folder of
 * that side, within the cap, of a format this machine writes under the extension it gives that format, and hashing
 * to the digest. A file replaced outside Ruimte, or a folder or file that leads elsewhere, is no image at all.
 */
export async function readViewIcon(documentPath: string, side: ViewIconSide, variant: ViewImageVariant): Promise<{ bytes: Uint8Array; mime: string } | null> {
    if (!KNOWN_EXTENSIONS.has(variant.ext)) {
        return null;
    }
    const dir = await managedDir(documentPath, side, false);
    const read = dir === null ? null : await readImage(dir, viewIconFileOf(variant));
    if (read === null || ICON_EXTENSION_BY_MIME[read.mime] !== variant.ext || digestOf(read.bytes) !== variant.digest) {
        return null;
    }
    return { bytes: read.bytes, mime: read.mime };
}

/*
 * Writes the file of an upload whole before any document names it, and says whether it made one. A file under that
 * name is kept only when its bytes really are these.
 */
export async function writeViewIcon(documentPath: string, side: ViewIconSide, decoded: DecodedViewIcon): Promise<boolean> {
    if ((await readViewIcon(documentPath, side, decoded.variant)) !== null) {
        return false;
    }
    const dir = await writableDir(documentPath, side);
    await writeAtomic(join(dir, viewIconFileOf(decoded.variant)), decoded.bytes, 0o644, { durable: true });
    return true;
}

/* Removes the file of a variant from the managed folder of a side; one that leads elsewhere is left alone. */
export async function removeViewIcon(documentPath: string, side: ViewIconSide, variant: ViewImageVariant): Promise<void> {
    const dir = await managedDir(documentPath, side, false);
    if (dir !== null && knownFile(viewIconFileOf(variant)) !== null) {
        await rm(join(dir, viewIconFileOf(variant)), { force: true });
    }
}

async function stampNow(documentPath: string, side: ViewIconSide, variant: ViewImageVariant, now: number): Promise<void> {
    const dir = await managedDir(documentPath, side, false);
    if (dir === null) {
        return;
    }
    try {
        // `lutimes`, so a symlink put there stamps itself and never the file it points at.
        await lutimes(join(dir, viewIconFileOf(variant)), new Date(now), new Date(now));
    } catch (e) {
        if (!isNotFound(e)) {
            throw e;
        }
    }
}

/* What `GET /projects/<id>/views/<viewId>/icon` and `bytes.read` serve: the variant of the theme, else the light one, and only under the digest asked for. */
export async function servedViewIcon(
    documentPath: string,
    image: ViewImage,
    side: ViewIconSide,
    theme: 'light' | 'dark',
    version: string
): Promise<{ bytes: Uint8Array; mime: string } | null> {
    const variant = theme === 'dark' && image.dark !== undefined ? image.dark : image.light;
    if (variant.digest !== version) {
        return null;
    }
    return readViewIcon(documentPath, side, variant);
}

export interface PlacedViewIcon {
    side: ViewIconSide;
    variant: ViewImageVariant;
}

/*
 * Before a write of this daemon: every file the new document names on a side it did not name there before is put
 * there, copied from the other side when it is only there. A private file reaches the shared folder only for a view in
 * `toShared`: one this write shares, or one whose image a person puts back. A save that only gives a shared view
 * another image copies nothing out of the private folder. Never runs for an open or an outside edit. Answers the files
 * it made, so a write that fails takes them away again.
 */
export async function placeViewIcons(
    documentPath: string,
    before: ViewIconSides,
    after: ViewIconSides,
    toShared: ReadonlySet<string>
): Promise<PlacedViewIcon[]> {
    const had = viewIconUses(before);
    const placed: PlacedViewIcon[] = [];

    try {
        for (const [key, viewIds] of viewIconUses(after)) {
            const parsed = had.has(key) ? null : parseKey(key);

            if (parsed === null || (await readViewIcon(documentPath, parsed.side, parsed.variant)) !== null) {
                continue;
            }

            if (parsed.side === 'shared' && !viewIds.some((id) => toShared.has(id))) {
                continue;
            }

            const source = await readViewIcon(documentPath, otherSide(parsed.side), parsed.variant);

            if (source !== null && (await writeViewIcon(documentPath, parsed.side, { ...source, variant: parsed.variant }))) {
                placed.push({ side: parsed.side, variant: parsed.variant });
            }
        }
    } catch (error) {
        // A later variant can fail before the caller gets the list to roll back.
        await bestEffort('unplaceViewIcons', unplaceViewIcons(documentPath, placed));

        throw error;
    }

    return placed;
}

/* A write that did not land takes the files it placed away again, so a failed share leaves no private logo in git. */
export async function unplaceViewIcons(documentPath: string, placed: readonly PlacedViewIcon[]): Promise<void> {
    for (const file of placed) {
        await removeViewIcon(documentPath, file.side, file.variant);
    }
}

/*
 * After a write of this daemon, for each file a side no longer names. The shared folder keeps only what a shared view
 * wears, so a shared file goes there at once: kept in the private folder, stamped now, unless a private view wears it
 * already. A private file goes at once only when the last view that wore it there moved to the shared side with it;
 * any other is stamped now, so the sweep keeps it for an undo for the retention.
 */
export async function letGoViewIcons(documentPath: string, before: ViewIconSides, after: ViewIconSides, now: number): Promise<void> {
    const had = viewIconUses(before);

    if (had.size === 0) {
        return;
    }

    const has = viewIconUses(after);

    for (const [key, viewIds] of had) {
        const parsed = has.has(key) ? null : parseKey(key);
        if (parsed === null) {
            continue;
        }
        const other = keyOf(otherSide(parsed.side), parsed.variant);
        if (parsed.side === 'shared') {
            if ((await readViewIcon(documentPath, 'private', parsed.variant)) === null) {
                const bytes = await readViewIcon(documentPath, 'shared', parsed.variant);
                if (bytes !== null) {
                    await writeViewIcon(documentPath, 'private', { ...bytes, variant: parsed.variant });
                }
            }
            await removeViewIcon(documentPath, 'shared', parsed.variant);
            if (!has.has(other)) {
                await stampNow(documentPath, 'private', parsed.variant, now);
            }
            continue;
        }
        // A view that named this private file before and names its shared copy now took it along.
        const shared = new Set(has.get(other));
        const followed = viewIds.some((id) => shared.has(id));

        if (followed && (await readViewIcon(documentPath, 'shared', parsed.variant)) !== null) {
            await removeViewIcon(documentPath, 'private', parsed.variant);
        } else {
            await stampNow(documentPath, 'private', parsed.variant, now);
        }
    }
}

/*
 * At open and close: removes the files in the two folders Ruimte keeps that no view names on that side, a view a
 * client keeps in its trash included since it is still in the document, once they are older than the retention.
 * Only files under a digest name with an extension this machine writes, and only in a managed folder.
 */
export async function sweepViewIcons(documentPath: string, views: readonly ProjectView[], shared: readonly string[], now: number): Promise<void> {
    const keys = viewIconKeys(views, shared);
    for (const side of ['shared', 'private'] as const) {
        const dir = await managedDir(documentPath, side, false);
        if (dir === null) {
            continue;
        }
        for (const name of await readdir(dir)) {
            if (knownFile(name) === null || keys.has(`${side}:${name}`)) {
                continue;
            }
            const info = await lstat(join(dir, name)).catch(() => null);
            if (info !== null && !info.isDirectory() && info.mtimeMs <= now - VIEW_ICON_RETENTION_MS) {
                await rm(join(dir, name), { force: true });
            }
        }
    }
}
