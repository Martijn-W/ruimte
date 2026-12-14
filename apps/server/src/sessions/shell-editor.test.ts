import { expect, spyOn, test } from 'bun:test';
import { existsSync, rmdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { openShellEditor } from './shell-editor.ts';
import { ShellPrompt } from './shell-prompt.ts';

test.skipIf(process.platform === 'win32')('a failed editor socket leaves no session directory', () => {
    let directory = '';

    const listen = spyOn(Bun, 'listen').mockImplementation((options) => {
        if ('unix' in options && typeof options.unix === 'string') {
            directory = dirname(options.unix);
        }

        throw new Error('Socket refused');
    });

    try {
        expect(() => openShellEditor({}, new ShellPrompt())).toThrow('Socket refused');
        expect(directory).toStartWith('/tmp/ruimte-zle-');
        expect(existsSync(directory)).toBe(false);
    } finally {
        listen.mockRestore();

        if (directory.startsWith('/tmp/ruimte-zle-') && existsSync(directory)) {
            rmdirSync(directory);
        }
    }
});
