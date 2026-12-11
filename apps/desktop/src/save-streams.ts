import { randomUUID } from 'node:crypto';
import { open, rename, rm, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/* Four times the largest piece of a `bytes.read`, so a page cannot hand the main process a whole file at once. */
export const SAVE_STREAM_PIECE_MAX = 1024 * 1024;

type SaveFile = Pick<FileHandle, 'close' | 'writeFile'>;

interface OpenSave {
    owner: number;
    target: string;
    partial: string;
    file: Promise<SaveFile>;
    /* Every write, end and abort waits on the one before, so pieces land in the order they were sent. */
    tail: Promise<SaveFile>;
}

/*
 * Files a page writes piece by piece to a place a person picked. The bytes go to a hidden file beside
 * the target, which takes the target's name only at the end, so a save that breaks off never leaves a
 * half file under the name a person chose. An id answers only the owner (a window) that began it.
 */
export class SaveStreams {
    private readonly saves = new Map<string, OpenSave>();
    private readonly create: (path: string) => Promise<SaveFile>;

    constructor(create: (path: string) => Promise<SaveFile> = (path) => open(path, 'wx')) {
        this.create = create;
    }

    async begin(owner: number, target: string): Promise<string> {
        const id = randomUUID();
        const partial = join(dirname(target), `.${basename(target)}.${id}.part`);
        // A window can close before the disk answers. Its cleanup must see the pending open too.
        const file = this.create(partial);
        this.saves.set(id, { owner, target, partial, file, tail: file });

        try {
            await file;
        } catch (error) {
            this.saves.delete(id);

            throw error;
        }

        if (!this.saves.has(id)) {
            throw new Error('Save canceled');
        }

        return id;
    }

    write(owner: number, id: string, bytes: Uint8Array): Promise<void> {
        const save = this.owned(owner, id);
        if (!(bytes instanceof Uint8Array) || bytes.length > SAVE_STREAM_PIECE_MAX) {
            return this.abort(owner, id).then(() => {
                throw new Error(`A piece holds at most ${SAVE_STREAM_PIECE_MAX} bytes`);
            });
        }

        // writeFile handles short writes. Keep failures on the chain so a queued end cannot rename a partial file.
        save.tail = save.tail.then(async (file) => {
            await file.writeFile(bytes);

            return file;
        });

        return save.tail.then(() => undefined);
    }

    async end(owner: number, id: string): Promise<string> {
        const save = this.owned(owner, id);
        this.saves.delete(id);
        try {
            const file = await save.tail;
            await file.close();
            await rename(save.partial, save.target);
        } catch (error: unknown) {
            await this.discard(save);

            throw error;
        }
        return save.target;
    }

    async abort(owner: number, id: string): Promise<void> {
        const save = this.saves.get(id);
        if (save === undefined || save.owner !== owner) {
            return;
        }
        this.saves.delete(id);
        await this.discard(save);
    }

    /* Everything a window still had open, when it goes or loads another page. */
    async abortOwner(owner: number): Promise<void> {
        const saves = [...this.saves.entries()].filter(([, save]) => save.owner === owner);
        for (const [id] of saves) {
            this.saves.delete(id);
        }
        await Promise.all(saves.map(([, save]) => this.discard(save)));
    }

    private owned(owner: number, id: string): OpenSave {
        const save = this.saves.get(id);
        if (save === undefined || save.owner !== owner) {
            throw new Error('No such save');
        }
        return save;
    }

    private async discard(save: OpenSave): Promise<void> {
        const file = await save.file.catch(() => null);

        if (file === null) {
            // An exclusive open that failed never gave us a file to remove.
            return;
        }

        await Promise.allSettled([save.tail]);
        await file.close().catch(() => undefined);
        await rm(save.partial, { force: true });
    }
}
