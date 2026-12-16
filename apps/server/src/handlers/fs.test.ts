import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import { BYTES_READ_MAX_BYTES, FS_WRITE_PIECE_BYTES, type FsListResult, type ServerFrame } from '@ruimte/contracts';
import { MachineHome } from '../disk/machine-home.ts';
import { Dispatcher } from '../dispatcher.ts';
import { readServedFile } from '../fs/read.ts';
import { FolderWatcher } from '../fs/watch.ts';
import { realTimers } from '../timers.ts';
import { bytesArea } from './bytes.ts';
import { fsArea } from './fs.ts';
import { askOnce, NO_LANGUAGE_SERVERS } from './test-helpers.ts';

const GIF = new TextEncoder().encode('GIF89a and then some');

let root: string;
let home: string;
let dispatcher: Dispatcher;
let watches: FakeWatch;
let folders: FolderWatcher;

beforeEach(async () => {
    // The project folder holds the home, the way a person who opens their own home folder has it.
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-fs-handlers-')));
    home = join(root, 'ruimte-home');
    await mkdir(join(home, 'scratch'), { recursive: true });
    await mkdir(join(home, 'screenshots'));
    await mkdir(join(home, 'command-approvals'));
    await writeFile(join(home, 'local.key'), 'the local secret');
    await writeFile(join(home, 'endpoint.json'), '{"version":1,"id":"machine"}');
    await writeFile(join(home, 'command-approvals', 'approval.json'), '{}');
    await writeFile(join(home, 'portrait.gif'), GIF);
    await writeFile(join(home, 'scratch', 'notes.md'), '# Notes');
    await writeFile(join(home, 'screenshots', 'shot.gif'), GIF);
    await mkdir(join(home, 'chats', 'chat-1.visuals'), { recursive: true });
    await writeFile(join(home, 'chats', 'chat-1.json'), '{}');
    await writeFile(join(home, 'chats', 'chat-1.visuals', 'report.html'), '<p>Report</p>');
    await symlink(home, join(root, 'linked'));
    dispatcher = new Dispatcher();
    watches = new FakeWatch();
    folders = new FolderWatcher('darwin', watches, 0);
    const machineHome = new MachineHome(home);
    fsArea({
        watcher: folders,
        boundaryOf: async () => ({ folders: [root], worktreesOf: async () => [], worktreesRoot: join(home, 'worktrees') }),
        machineHome,
        language: NO_LANGUAGE_SERVERS,
        timers: realTimers
    }).handlers?.(dispatcher);
    bytesArea({ sources: { attachment: async () => null, projectIcon: async () => null, file: readServedFile }, machineHome }).handlers?.(dispatcher);
});

afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

function request(type: string, payload: unknown): Promise<ServerFrame> {
    return askOnce(dispatcher, { id: 'paired' }, type, payload);
}

const refused = { ok: false, error: { code: 'machine-state' } };

describe('the machine home', () => {
    test('fs.read refuses the local secret and the key pair, also through a symlink into the home', async () => {
        expect(await request('fs.read', { path: join(home, 'local.key') })).toMatchObject(refused);
        expect(await request('fs.read', { path: join(home, 'endpoint.json') })).toMatchObject(refused);
        expect(await request('fs.read', { path: join(root, 'linked', 'local.key') })).toMatchObject(refused);
    });

    test('the Chats project and the shots agents take still read', async () => {
        expect(await request('fs.read', { path: join(home, 'scratch', 'notes.md') })).toMatchObject({ ok: true, result: { kind: 'text', text: '# Notes' } });
        expect(await request('fs.read', { path: join(home, 'screenshots', 'shot.gif') })).toMatchObject({ ok: true, result: { kind: 'binary' } });
    });

    test('a visual of a chat reads, the thread beside it does not', async () => {
        expect(await request('fs.read', { path: join(home, 'chats', 'chat-1.visuals', 'report.html') })).toMatchObject({
            ok: true,
            result: { kind: 'text', text: '<p>Report</p>' }
        });
        expect(await request('fs.read', { path: join(home, 'chats', 'chat-1.json') })).toMatchObject(refused);
        expect(await request('fs.read', { path: join(home, 'chats') })).toMatchObject(refused);
    });

    test('bytes.read serves a shot but no other picture of the home', async () => {
        const piece = (path: string) => request('bytes.read', { resource: { kind: 'file', path }, offset: 0, length: 6 });
        expect(await piece(join(home, 'portrait.gif'))).toMatchObject(refused);
        expect(await piece(join(home, 'screenshots', 'shot.gif'))).toMatchObject({ ok: true, result: { mime: 'image/gif' } });
    });

    test('fs.grep does not search the home', async () => {
        expect(await request('fs.grep', { cwd: home, query: 'secret' })).toMatchObject(refused);
    });

    test('fs.list names nothing of the home, but lists the folders it lets through', async () => {
        expect(await request('fs.list', { path: home })).toMatchObject(refused);
        expect(await request('fs.list', { path: join(home, 'chats') })).toMatchObject(refused);
        expect(await request('fs.list', { path: join(root, 'linked') })).toMatchObject(refused);
        expect(await request('fs.list', { path: join(home, 'scratch') })).toMatchObject({ ok: true, result: { entries: [{ name: 'notes.md' }] } });
        expect(await request('fs.list', { path: join(home, 'chats', 'chat-1.visuals') })).toMatchObject({
            ok: true,
            result: { entries: [{ name: 'report.html' }] }
        });
    });

    test('fs.list of a folder around the home does not descend into it', async () => {
        const reply = await request('fs.list', { path: root, depth: 3, hidden: true });
        const paths = (reply as { result: FsListResult }).result.entries.map((entry) => entry.path);

        expect(paths).toContain(home);
        expect(paths.filter((path) => path.startsWith(`${home}/`))).toEqual([]);
    });

    test('fs.watch refuses the home, and a watch around it hears nothing from inside', async () => {
        const changed: unknown[] = [];
        folders.subscribe('paired', (event) => {
            changed.push(event.payload);
        });

        expect(await request('fs.watch', { path: join(home, 'command-approvals') })).toMatchObject(refused);
        expect(await request('fs.watch', { path: root })).toMatchObject({ ok: true });

        watches.on(root).emit(join('ruimte-home', 'command-approvals', 'approval.json'));
        await watches.settle();
        expect(changed).toEqual([]);

        watches.on(root).emit(join('ruimte-home', 'scratch', 'notes.md'));
        await watches.settle();
        expect(changed).toEqual([{ root, paths: [join(home, 'scratch')], changedPaths: [join(home, 'scratch', 'notes.md')] }]);
    });

    test('a client that closed while its fs.watch was judged leaves no watcher behind', async () => {
        const client = { id: 'phone', closed: false, send: (_frame: ServerFrame) => undefined };

        const handled = dispatcher.handle(client, JSON.stringify({ id: 'watch', type: 'fs.watch', payload: { path: root } }));
        // The socket goes before the path was judged, and its cleanup ran with nothing to clean yet.
        client.closed = true;
        folders.detachAll('phone');
        await handled;

        expect(watches.openOn(root)).toHaveLength(0);
    });

    test('fs.browse completes nothing in the home, neither by its path nor from its cwd', async () => {
        expect(await request('fs.browse', { partialPath: `${home}/` })).toMatchObject(refused);
        expect(await request('fs.browse', { partialPath: join(home, 'cha') })).toMatchObject(refused);
        expect(await request('fs.browse', { partialPath: './', cwd: join(home, 'chats') })).toMatchObject(refused);
        expect(await request('fs.browse', { partialPath: root, cwd: join(home, 'chats') })).toMatchObject(refused);
        expect(await request('fs.browse', { partialPath: '../', cwd: join(home, 'scratch') })).toMatchObject(refused);
        expect(await request('fs.browse', { partialPath: './', cwd: join(home, 'scratch') })).toMatchObject({ ok: true, result: { entries: [] } });
        expect(await request('fs.browse', { partialPath: `${root}/ruimte` })).toMatchObject({ ok: true, result: { entries: [{ name: 'ruimte-home' }] } });
    });

    test('fs.reveal shows nothing of the home', async () => {
        expect(await request('fs.reveal', { path: home })).toMatchObject(refused);
        expect(await request('fs.reveal', { path: join(home, 'local.key') })).toMatchObject(refused);
        expect(await request('fs.reveal', { path: join(root, 'linked', 'command-approvals') })).toMatchObject(refused);
    });

    test('a project folder around the home does not open it to a save, a create, a delete or a move out of it or into it', async () => {
        const approval = join(home, 'command-approvals', 'approval.json');
        const { mtimeMs } = await stat(approval);
        expect(await request('fs.write', { path: approval, text: '{"approved":true}', expectedMtime: Math.round(mtimeMs) })).toMatchObject(refused);
        expect(await request('fs.create', { path: join(home, 'command-approvals', 'new.json'), kind: 'file' })).toMatchObject(refused);
        expect(await request('fs.delete', { path: approval })).toMatchObject(refused);
        expect(await request('fs.rename', { path: approval, to: join(root, 'taken.json') })).toMatchObject(refused);
        expect(await request('fs.rename', { path: join(home, 'portrait.gif'), to: join(home, 'command-approvals', 'portrait.gif') })).toMatchObject(refused);
    });

    test('a symlink in the project to the local secret is refused to a read and a write', async () => {
        const link = join(root, 'key-link');
        await symlink(join(home, 'local.key'), link);
        const { mtimeMs } = await stat(link);

        expect(await request('fs.read', { path: link })).toMatchObject(refused);
        expect(await request('bytes.read', { resource: { kind: 'file', path: link }, offset: 0, length: 6 })).toMatchObject(refused);
        expect(await request('fs.write', { path: link, text: 'taken', expectedMtime: Math.round(mtimeMs) })).toMatchObject(refused);
        expect(await readFile(join(home, 'local.key'), 'utf8')).toBe('the local secret');
    });

    test('a path that is not there yet is judged by where its folder really leads', async () => {
        const through = join(root, 'linked', 'command-approvals', 'new.json');

        expect(await request('fs.create', { path: through, kind: 'file' })).toMatchObject(refused);
        expect(await request('fs.rename', { path: join(home, 'portrait.gif'), to: join(root, 'linked', 'command-approvals', 'moved.gif') })).toMatchObject(
            refused
        );
        expect(await stat(join(home, 'command-approvals', 'new.json')).catch(() => null)).toBeNull();
    });

    // APFS, as macOS sets it up, finds a file by any case of its name.
    test.skipIf(process.platform !== 'darwin')('nor by another case of the home on a volume that ignores case', async () => {
        expect(await request('fs.create', { path: join(root, 'RUIMTE-HOME', 'command-approvals', 'new.json'), kind: 'file' })).toMatchObject(refused);
        expect(await stat(join(home, 'command-approvals', 'new.json')).catch(() => null)).toBeNull();
    });
});

describe('a read within a folder', () => {
    const outside = { ok: false, error: { code: 'outside-project' } };
    let project: string;

    beforeEach(async () => {
        project = join(root, 'project');
        await mkdir(join(root, 'private'), { recursive: true });
        await mkdir(project);
        await writeFile(join(root, 'private', 'secret.txt'), 'secret');
        await writeFile(join(project, 'notes.md'), '# Notes');
        await symlink(join(root, 'private', 'secret.txt'), join(project, 'secret.txt'));
        await symlink(join(root, 'private'), join(project, 'private'));
    });

    test('follows no symlink out of the folder', async () => {
        expect(await request('fs.read', { path: join(project, 'secret.txt'), within: project })).toMatchObject(outside);
        expect(await request('fs.list', { path: join(project, 'private'), within: project })).toMatchObject(outside);
    });

    test('reads what is really inside it, and leaves a read without one as it was', async () => {
        expect(await request('fs.read', { path: join(project, 'notes.md'), within: project })).toMatchObject({ ok: true, result: { text: '# Notes' } });
        expect(await request('fs.list', { path: project, within: project })).toMatchObject({ ok: true });
        expect(await request('fs.read', { path: join(project, 'secret.txt') })).toMatchObject({ ok: true, result: { text: 'secret' } });
    });

    test('fs.read answers unchanged to the version it gave, and the contents to any other', async () => {
        const target = join(project, 'notes.md');
        setSystemTime(new Date((await stat(target)).ctimeMs + 60_000));

        try {
            const initial = (await request('fs.read', { path: target, within: project })) as {
                ok: true;
                result: { kind: 'text'; mtime: number; size: number; version: string };
            };
            const { mtime, size, version } = initial.result;

            expect(initial).toMatchObject({ ok: true, result: { kind: 'text', text: '# Notes', version: expect.any(String) } });
            expect(await request('fs.read', { path: target, within: project, knownVersion: version })).toEqual({
                id: expect.any(String),
                ok: true,
                result: { kind: 'unchanged', mtime, size }
            });
            expect(await request('fs.read', { path: target, within: project, knownVersion: `${version}0` })).toMatchObject({
                ok: true,
                result: { kind: 'text', text: '# Notes', version }
            });
        } finally {
            setSystemTime();
        }
    });
});

describe('a write within a folder', () => {
    const outside = { ok: false, error: { code: 'outside-project' } };
    let project: string;

    beforeEach(async () => {
        // The sibling is inside the client's boundary, as another open project or a worktree is, but not inside the project.
        project = join(root, 'project');
        await mkdir(join(root, 'sibling'), { recursive: true });
        await mkdir(project);
        await writeFile(join(root, 'sibling', 'notes.md'), 'sibling');
        await symlink(join(root, 'sibling'), join(project, 'sibling'));
    });

    test('follows no symlink out of the folder, into the rest of the boundary', async () => {
        const mtime = Math.round((await stat(join(root, 'sibling', 'notes.md'))).mtimeMs);

        expect(await request('fs.write', { path: join(project, 'sibling', 'notes.md'), text: 'changed', expectedMtime: mtime, within: project })).toMatchObject(
            outside
        );
        expect(await request('fs.create', { path: join(project, 'sibling', 'new.md'), kind: 'file', text: 'new', within: project })).toMatchObject(outside);
        expect(await readFile(join(root, 'sibling', 'notes.md'), 'utf8')).toBe('sibling');
        expect(await stat(join(root, 'sibling', 'new.md')).catch(() => null)).toBeNull();
    });

    test('refuses a folder outside the boundary itself', async () => {
        const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-fs-elsewhere-')));

        try {
            expect(await request('fs.create', { path: join(elsewhere, 'new.md'), kind: 'file', within: elsewhere })).toMatchObject(outside);
        } finally {
            await rm(elsewhere, { recursive: true, force: true });
        }
    });

    test('writes and creates what is really inside it', async () => {
        expect(await request('fs.create', { path: join(project, 'notes.md'), kind: 'file', text: 'a', within: project })).toMatchObject({ ok: true });

        const mtime = Math.round((await stat(join(project, 'notes.md'))).mtimeMs);

        expect(await request('fs.write', { path: join(project, 'notes.md'), text: 'b', expectedMtime: mtime, within: project })).toMatchObject({ ok: true });
        expect(await readFile(join(project, 'notes.md'), 'utf8')).toBe('b');
    });
});

describe('files that go past the language servers', () => {
    function withLanguage(): { calls: string[]; edits: boolean[] } {
        const calls: string[] = [];
        const edits: boolean[] = [];
        const language = {
            renameFiles: async (_client: string, _project: string, from: string, to: string, withEdits: boolean, file: { move(): Promise<void> }) => {
                calls.push(`rename ${from} ${to}`);
                edits.push(withEdits);
                await file.move();
                return [];
            },
            createFiles: async (_client: string, _project: string, path: string, directory: boolean, withEdits: boolean, file: { move(): Promise<void> }) => {
                calls.push(`create ${path} ${directory}`);
                edits.push(withEdits);
                await file.move();
                return ['/edited.ts'];
            },
            deleteFiles: async (_client: string, _project: string, path: string, withEdits: boolean, file: { move(): Promise<void> }) => {
                calls.push(`delete ${path}`);
                edits.push(withEdits);
                expect(await Bun.file(path).exists()).toBe(true);
                await file.move();
                return [];
            },
            saved: async (path: string, text: string) => {
                calls.push(`saved ${path} ${text}`);
            }
        };
        dispatcher = new Dispatcher();
        fsArea({
            watcher: new FolderWatcher('linux', new FakeWatch(), 0),
            boundaryOf: async () => ({ folders: [root], worktreesOf: async () => [], worktreesRoot: join(home, 'worktrees') }),
            machineHome: new MachineHome(home),
            language: language as never,
            timers: realTimers
        }).handlers?.(dispatcher);
        return { calls, edits };
    }

    test('creates a file through the servers of the project and names the files they edited', async () => {
        const { calls, edits } = withLanguage();
        const path = join(root, 'made.ts');
        const reply = await request('fs.create', { path, kind: 'file', text: 'x', projectId: 'p1' });
        expect(reply).toMatchObject({ ok: true, result: { size: 1, edited: ['/edited.ts'] } });
        expect(calls).toEqual([`create ${path} false`]);
        expect(edits).toEqual([true]);
        expect(await Bun.file(path).text()).toBe('x');
    });

    test('asks the servers nothing of a create without a project, and passes edits false on', async () => {
        const { calls, edits } = withLanguage();
        await request('fs.create', { path: join(root, 'plain.ts'), kind: 'file' });
        expect(calls).toEqual([]);
        await request('fs.create', { path: join(root, 'quiet.ts'), kind: 'file', projectId: 'p1', edits: false });
        expect(edits).toEqual([false]);
    });

    test('tells the servers a file was written with the text it was written with', async () => {
        const { calls } = withLanguage();
        const path = join(root, 'saved.ts');
        await writeFile(path, 'old');
        const { mtimeMs } = await stat(path);

        expect(await request('fs.write', { path, text: 'new', expectedMtime: Math.round(mtimeMs) })).toMatchObject({ ok: true });
        expect(calls).toEqual([`saved ${path} new`]);
    });

    test('takes a save past one frame in pieces, tells the servers once and keeps a stale check', async () => {
        const { calls } = withLanguage();
        const path = join(root, 'large.txt');

        await writeFile(path, 'old');

        const { mtimeMs } = await stat(path);
        const text = 'é'.repeat(100_000);
        const bytes = Buffer.from(text);
        const upload = async (expectedMtime: number): Promise<ServerFrame> => {
            const started = await request('fs.writeStart', { path, size: bytes.byteLength, expectedMtime });
            const { uploadId } = (started as { result: { uploadId: string } }).result;

            for (let offset = 0; offset < bytes.byteLength; offset += FS_WRITE_PIECE_BYTES) {
                await request('fs.writePiece', { uploadId, offset, data: bytes.subarray(offset, offset + FS_WRITE_PIECE_BYTES).toString('base64') });
            }

            return request('fs.writeCommit', { uploadId });
        };

        expect(await upload(Math.round(mtimeMs))).toMatchObject({ ok: true });
        expect(await readFile(path, 'utf8')).toBe(text);
        expect(calls).toEqual([`saved ${path} ${text}`]);
        expect(await upload(Math.round(mtimeMs))).toMatchObject({ ok: false, error: { code: 'stale' } });
    });

    test('refuses overlapping upload pieces without counting a hole as received bytes, and writes nothing of an incomplete upload', async () => {
        const path = join(root, 'overlap.txt');
        await writeFile(path, 'old');
        const { mtimeMs } = await stat(path);
        const started = await request('fs.writeStart', { path, size: 6, expectedMtime: Math.round(mtimeMs) });
        const { uploadId } = (started as { result: { uploadId: string } }).result;
        const piece = (offset: number, text: string) => request('fs.writePiece', { uploadId, offset, data: Buffer.from(text).toString('base64') });

        expect(await piece(0, 'abcd')).toMatchObject({ ok: true });
        expect(await piece(2, 'XY')).toMatchObject({ ok: false, error: { code: 'upload-invalid' } });
        expect(await request('fs.writeCommit', { uploadId })).toMatchObject({ ok: false, error: { code: 'upload-incomplete' } });
        expect(await readFile(path, 'utf8')).toBe('old');
    });

    test('accepts out of order upload pieces and identical retries, but refuses changed retries', async () => {
        const path = join(root, 'retry.txt');
        await writeFile(path, 'old');
        const { mtimeMs } = await stat(path);
        const started = await request('fs.writeStart', { path, size: 6, expectedMtime: Math.round(mtimeMs) });
        const { uploadId } = (started as { result: { uploadId: string } }).result;
        const piece = (offset: number, text: string) => request('fs.writePiece', { uploadId, offset, data: Buffer.from(text).toString('base64') });

        expect(await piece(4, 'ef')).toMatchObject({ ok: true });
        expect(await piece(0, 'abcd')).toMatchObject({ ok: true });
        expect(await piece(0, 'abcd')).toMatchObject({ ok: true });
        expect(await piece(0, 'XY')).toMatchObject({ ok: false, error: { code: 'upload-invalid' } });
        expect(await request('fs.writeCommit', { uploadId })).toMatchObject({ ok: true });
        expect(await readFile(path, 'utf8')).toBe('abcdef');
    });

    test('does not tell the servers about a write that is refused', async () => {
        const { calls } = withLanguage();

        expect(await request('fs.write', { path: join(home, 'command-approvals', 'approval.json'), text: 'x', expectedMtime: 0 })).toMatchObject({ ok: false });
        expect(calls).toEqual([]);
    });

    test('does not ask the servers about a delete that is refused', async () => {
        const { calls } = withLanguage();
        const reply = await request('fs.delete', { path: join(root, 'missing.ts'), projectId: 'p1' });
        expect(reply).toMatchObject({ ok: false, error: { code: 'not-found' } });
        expect(calls).toEqual([]);
    });
});

describe('a read for a client whose channel says how full it is', () => {
    test('ends its turn once it is answered, also when the file is not there', async () => {
        const frames: ServerFrame[] = [];
        const drains = new Set<() => void>();
        const client = {
            id: 'paired',
            send: (frame: ServerFrame) => void frames.push(frame),
            bufferedAmount: () => 0,
            onDrain: (listener: () => void) => {
                drains.add(listener);

                return () => void drains.delete(listener);
            }
        };
        const read = (id: string, path: string) => dispatcher.handle(client, JSON.stringify({ id, type: 'fs.read', payload: { path } }));

        await read('found', join(home, 'scratch', 'notes.md'));
        expect(frames).toMatchObject([{ id: 'found', ok: true }]);
        expect(drains.size).toBe(0);

        await read('missing', join(home, 'scratch', 'gone.md'));
        expect(frames[1]).toMatchObject({ id: 'missing', ok: false, error: { code: 'not-found' } });
        expect(drains.size).toBe(0);
    });
});

describe('bytes within a project', () => {
    // Not UTF-8, so a byte upload that went through the text path would fail as `not-text`.
    const BINARY = Uint8Array.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0x0a]);
    let project: string;

    beforeEach(async () => {
        project = join(root, 'project');
        await mkdir(join(root, 'private'), { recursive: true });
        await mkdir(join(project, '.git'), { recursive: true });
        await mkdir(join(project, '.ruimte'), { recursive: true });
        await writeFile(join(root, 'private', 'secret.bin'), BINARY);
        await writeFile(join(project, 'image.bin'), BINARY);
        await writeFile(join(project, 'empty.bin'), new Uint8Array());
        await writeFile(join(project, '.git', 'config'), '[core]');
        await writeFile(join(project, '.ruimte', 'project.json'), '{}');
        await symlink(join(root, 'private', 'secret.bin'), join(project, 'secret.bin'));
        await symlink(join(project, 'image.bin'), join(project, 'alias.bin'));
    });

    const readBytes = (path: string, extra: object = {}) =>
        request('fs.readBytes', { path: join(project, path), within: project, offset: 0, length: 1024, ...extra });

    function bytesOf(frame: ServerFrame): Uint8Array {
        return Buffer.from((frame as { result: { data: string } }).result.data, 'base64');
    }

    async function upload(path: string, bytes: Uint8Array, options: { replace?: boolean; client?: string; before?: () => Promise<void> } = {}) {
        const client = { id: options.client ?? 'paired' };
        const started = await request('fs.writeBytesStart', {
            path: join(project, path),
            within: project,
            size: bytes.byteLength,
            ...(options.replace === undefined ? {} : { replace: options.replace })
        });

        if (!('ok' in started) || !started.ok) {
            return started;
        }

        const { uploadId } = (started as { result: { uploadId: string } }).result;

        for (let offset = 0; offset < bytes.byteLength; offset += FS_WRITE_PIECE_BYTES) {
            await request('fs.writePiece', { uploadId, offset, data: Buffer.from(bytes.subarray(offset, offset + FS_WRITE_PIECE_BYTES)).toString('base64') });
        }

        await options.before?.();

        return askOnce(dispatcher, client, 'fs.writeCommit', { uploadId });
    }

    test('reads bytes that are no text as they are, and an empty file as nothing', async () => {
        const read = await readBytes('image.bin');

        expect(read).toMatchObject({ ok: true, result: { size: BINARY.byteLength, offset: 0, version: expect.any(String) } });
        expect(bytesOf(read)).toEqual(Buffer.from(BINARY));
        expect(await readBytes('empty.bin')).toMatchObject({ ok: true, result: { size: 0, data: '' } });
    });

    test('reads past a symlink that stays inside, and never one that leads out', async () => {
        expect(bytesOf(await readBytes('alias.bin'))).toEqual(Buffer.from(BINARY));
        expect(await readBytes('secret.bin')).toMatchObject({ ok: false, error: { code: 'outside-project' } });
    });

    test('keeps .git and .ruimte closed, and a folder that is not a file', async () => {
        expect(await readBytes('.git/config')).toMatchObject({ ok: false, error: { code: 'git-state' } });
        expect(await readBytes('.ruimte/project.json')).toMatchObject({ ok: false, error: { code: 'ruimte-state' } });
        expect(await readBytes('.')).toMatchObject({ ok: false, error: { code: 'not-a-file' } });
        expect(await readBytes('missing.bin')).toMatchObject({ ok: false, error: { code: 'not-found' } });
    });

    test('refuses a folder outside every project open here, and the machine home inside one', async () => {
        const elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-fs-elsewhere-')));

        try {
            await writeFile(join(elsewhere, 'a.bin'), BINARY);
            expect(await request('fs.readBytes', { path: join(elsewhere, 'a.bin'), within: elsewhere, offset: 0, length: 4 })).toMatchObject({
                ok: false,
                error: { code: 'outside-project' }
            });
            expect(await request('fs.writeBytesStart', { path: join(elsewhere, 'b.bin'), within: elsewhere, size: 1 })).toMatchObject({
                ok: false,
                error: { code: 'outside-project' }
            });
        } finally {
            await rm(elsewhere, { recursive: true, force: true });
        }

        expect(await request('fs.readBytes', { path: join(home, 'local.key'), within: root, offset: 0, length: 4 })).toMatchObject(refused);
        expect(await request('fs.writeBytesStart', { path: join(home, 'stolen.key'), within: root, size: 1 })).toMatchObject(refused);
    });

    test('refuses a piece of a file that changed since the first piece', async () => {
        const first = (await readBytes('image.bin', { length: 2 })) as { result: { version: string } };

        expect(await readBytes('image.bin', { offset: 2, length: 2, version: first.result.version })).toMatchObject({ ok: true });

        await writeFile(join(project, 'image.bin'), Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]));

        expect(await readBytes('image.bin', { offset: 2, length: 2, version: first.result.version })).toMatchObject({
            ok: false,
            error: { code: 'conflict' }
        });
    });

    test('refuses a file past what one read holds', async () => {
        const large = join(project, 'large.bin');

        await writeFile(large, '');
        await truncate(large, BYTES_READ_MAX_BYTES + 1);

        expect(await readBytes('large.bin')).toMatchObject({ ok: false, error: { code: 'too-large' } });
    });

    test('makes a new file of bytes that are no text, in folders it makes, and an empty one', async () => {
        expect(await upload('out/deep/image.bin', BINARY)).toMatchObject({ ok: true, result: { size: BINARY.byteLength } });
        expect(new Uint8Array(await readFile(join(project, 'out', 'deep', 'image.bin')))).toEqual(BINARY);
        expect(await upload('nothing.bin', new Uint8Array())).toMatchObject({ ok: true, result: { size: 0 } });
        expect((await stat(join(project, 'nothing.bin'))).size).toBe(0);
    });

    test('takes many pieces as one file', async () => {
        const bytes = Uint8Array.from({ length: FS_WRITE_PIECE_BYTES * 3 + 17 }, (_, i) => (i * 31) % 256);

        expect(await upload('pieces.bin', bytes)).toMatchObject({ ok: true, result: { size: bytes.byteLength } });
        expect(new Uint8Array(await readFile(join(project, 'pieces.bin')))).toEqual(bytes);
    });

    test('makes only a new file unless asked to replace, and replaces a whole file in its place', async () => {
        expect(await upload('image.bin', Uint8Array.from([1]))).toMatchObject({ ok: false, error: { code: 'exists' } });
        expect(new Uint8Array(await readFile(join(project, 'image.bin')))).toEqual(BINARY);

        expect(await upload('image.bin', Uint8Array.from([1, 2, 3]), { replace: true })).toMatchObject({ ok: true, result: { size: 3 } });
        expect(new Uint8Array(await readFile(join(project, 'image.bin')))).toEqual(Uint8Array.from([1, 2, 3]));
        expect(await upload('fresh.bin', Uint8Array.from([4]), { replace: true })).toMatchObject({ ok: true });
    });

    test('refuses to replace a file that changed after the start, and leaves the change', async () => {
        const changed = Uint8Array.from([9, 9, 9, 9, 9, 9, 9, 9, 9]);
        const reply = await upload('image.bin', Uint8Array.from([1, 2, 3]), {
            replace: true,
            before: () => writeFile(join(project, 'image.bin'), changed)
        });

        expect(reply).toMatchObject({ ok: false, error: { code: 'conflict' } });
        expect(new Uint8Array(await readFile(join(project, 'image.bin')))).toEqual(changed);
    });

    test('refuses a new file whose name was taken after the start, and leaves what took it', async () => {
        const reply = await upload('race.bin', Uint8Array.from([1, 2, 3]), { before: () => writeFile(join(project, 'race.bin'), 'theirs') });

        expect(reply).toMatchObject({ ok: false, error: { code: 'exists' } });
        expect(await readFile(join(project, 'race.bin'), 'utf8')).toBe('theirs');
    });

    test('writes through no symlink, also one swapped in after the start', async () => {
        expect(await upload('alias.bin', Uint8Array.from([1]), { replace: true })).toMatchObject({ ok: false, error: { code: 'not-a-file' } });

        const reply = await upload('swap.bin', Uint8Array.from([1, 2]), {
            before: () => symlink(join(root, 'private', 'secret.bin'), join(project, 'swap.bin'))
        });

        expect(reply).toMatchObject({ ok: false });
        expect(new Uint8Array(await readFile(join(root, 'private', 'secret.bin')))).toEqual(BINARY);
    });

    test('keeps .git and .ruimte closed to a byte upload', async () => {
        expect(await upload('.git/hooks/pre-commit', Uint8Array.from([1]))).toMatchObject({ ok: false, error: { code: 'git-state' } });
        expect(await upload('.ruimte/project.json', Uint8Array.from([1]), { replace: true })).toMatchObject({ ok: false, error: { code: 'ruimte-state' } });
    });

    test('lets no other client commit an upload, and leaves nothing of one that is aborted', async () => {
        expect(await upload('theirs.bin', BINARY, { client: 'stranger' })).toMatchObject({ ok: false, error: { code: 'upload-gone' } });

        const started = (await request('fs.writeBytesStart', { path: join(project, 'aborted.bin'), within: project, size: 2 })) as {
            result: { uploadId: string };
        };

        await request('fs.writePiece', { uploadId: started.result.uploadId, offset: 0, data: Buffer.from([1, 2]).toString('base64') });
        expect(await request('fs.writeAbort', { uploadId: started.result.uploadId })).toMatchObject({ ok: true });
        expect(await request('fs.writeCommit', { uploadId: started.result.uploadId })).toMatchObject({ ok: false, error: { code: 'upload-gone' } });

        const left = await readdir(project);

        expect(left.filter((name) => name.endsWith('.part') || name === 'aborted.bin' || name === 'theirs.bin')).toEqual([]);
    });

    test('ends the uploads of a client whose channel closed', async () => {
        const own = new Dispatcher();
        const area = fsArea({
            watcher: folders,
            boundaryOf: async () => ({ folders: [root], worktreesOf: async () => [], worktreesRoot: join(home, 'worktrees') }),
            machineHome: new MachineHome(home),
            language: NO_LANGUAGE_SERVERS,
            timers: realTimers
        });

        area.handlers?.(own);

        const started = (await askOnce(own, { id: 'leaving' }, 'fs.writeBytesStart', { path: join(project, 'left.bin'), within: project, size: 1 })) as {
            result: { uploadId: string };
        };

        await askOnce(own, { id: 'leaving' }, 'fs.writePiece', { uploadId: started.result.uploadId, offset: 0, data: 'AQ==' });
        await area.closed?.('leaving', { reachability: 'loopback', sessionId: null });

        expect(await askOnce(own, { id: 'leaving' }, 'fs.writeCommit', { uploadId: started.result.uploadId })).toMatchObject({
            ok: false,
            error: { code: 'upload-gone' }
        });
    });
});
