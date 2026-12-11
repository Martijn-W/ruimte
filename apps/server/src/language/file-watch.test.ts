import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { FakeWatch } from '@adecore/agents/testing';
import { ProjectFileWatcher, type FileChange } from './file-watch.ts';

const folder = resolve('/work');

test('a later deletion cannot reach the language server before a slow creation', async () => {
    const seams = new FakeWatch();
    const created = Promise.withResolvers<'file'>();
    const changes: FileChange[] = [];
    let reads = 0;
    const watcher = new ProjectFileWatcher({
        folder,
        seams,
        wants: () => true,
        stat: async () => (reads++ === 0 ? created.promise : null),
        onChanges: (batch) => changes.push(...batch)
    });

    seams.on(folder).emit('index.ts', 'rename');
    const first = seams.settle();
    seams.on(folder).emit('index.ts', 'rename');
    await seams.settle();
    created.resolve('file');
    await first;
    watcher.close();

    expect(changes.map((change) => change.type)).toEqual([1, 3]);
});

test('closing a project during a checkout skips the remaining file reads', async () => {
    const seams = new FakeWatch();
    const read = Promise.withResolvers<'file'>();
    const changes: FileChange[] = [];
    let reads = 0;
    const watcher = new ProjectFileWatcher({
        folder,
        seams,
        wants: () => true,
        stat: () => {
            reads++;

            return read.promise;
        },
        onChanges: (batch) => changes.push(...batch)
    });
    const directory = seams.on(folder);

    for (let i = 0; i < 5000; i++) {
        directory.emit(`file-${i}.ts`);
    }

    const pending = seams.settle();
    const started = reads;
    watcher.close();
    read.resolve('file');
    await pending;

    expect(started).toBeGreaterThan(0);
    expect(started).toBeLessThanOrEqual(32);
    expect(reads).toBe(started);
    expect(changes).toEqual([]);
});
