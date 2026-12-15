import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processAlive } from '../process-test-helpers.ts';
import { expectProcessTerminated, killFromPidFile } from './process-test-helpers.ts';
import { streamCommand, streamWithTimeout } from './run.ts';

let root: string;
let pidFile: string;

beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ruimte-stream-timeout-')));
    pidFile = join(root, 'child.pid');
});

afterEach(async () => {
    jest.useRealTimers();
    await killFromPidFile(pidFile);
    await rm(root, { recursive: true, force: true });
});

// A background job of Git Bash is no descendant taskkill can walk to; the hook tests in actions and worktree-merge hold the tree on Windows.
test.skipIf(process.platform === 'win32')('a timeout ends the children that keep the output open, not only the command', async () => {
    // The background sleep inherits stdout, the way an MCP server a CLI started does.
    const script = `sleep 30 & echo child-ready; { cat /proc/$!/winpid 2>/dev/null || echo $!; } > '${pidFile}'; wait`;
    jest.useFakeTimers();
    const running = streamWithTimeout('sh', ['-c', script], root, 100);
    let pid = NaN;
    while (!Number.isSafeInteger(pid)) {
        pid = Number.parseInt(await readFile(pidFile, 'utf8').catch(() => ''), 10);
    }
    expect(processAlive(pid)).toBe(true);
    jest.advanceTimersByTime(100);
    const result = await running;
    expect(result.stdout).toBe('child-ready\n');
    // taskkill ends a process with 1 on Windows.
    expect(result.code).toBe(process.platform === 'win32' ? 1 : 143);
    jest.useRealTimers();
    await expectProcessTerminated(pid, 'SIGTERM');
});

test('a command reads what it is handed on stdin', async () => {
    const result = await streamCommand('git', ['hash-object', '--stdin'], root, { stdin: 'hello\n' });
    expect(result.stdout.trim()).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
});

test('a command keeps only the end of its output when asked to', async () => {
    const result = await streamCommand('git', ['hash-object', '--stdin'], root, { stdin: 'hello\n', keepTail: 5 });
    expect(result.stdout).toBe('464a\n');
});
