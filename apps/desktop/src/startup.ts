export interface StartupDeps {
    /* False when the person's app runs no machine of its own: nothing starts, nothing waits on a proof. */
    localMachine: boolean;
    /* Brings a daemon up behind the port that proved it holds the local secret; false when the person chose to quit. */
    startMachine(): Promise<boolean>;
    /* Moves what the page kept under its old origin; the answer closes the window that did it. */
    moveStorage(): Promise<() => void>;
    restoreWindows(): void;
    startUpdater(): void;
    /* From here on the page may have the local secret, and a pending restart is watched. */
    machineReady(): void;
    fail(message: string): void;
    quit(): void;
    /* The smoke run's one window, which opens once the machine is ready instead of the last session's. */
    smoke?: () => Promise<void>;
}

/*
 * The windows open while the machine still comes up, since the shell serves the page itself. What a
 * page reads of its storage has to be moved before it loads, and the local secret waits for the proof.
 */
export async function startApp(deps: StartupDeps): Promise<void> {
    let stopped = false;

    // Both the windows and the machine can fail while the other is still starting.
    const stop = (message?: string): false => {
        if (stopped) {
            return false;
        }

        stopped = true;

        if (message !== undefined) {
            deps.fail(message);
        }

        deps.quit();

        return false;
    };

    try {
        const machine = deps.localMachine
            ? deps.startMachine().then(
                  (started) => started || stop(),
                  (error: unknown) => stop(error instanceof Error ? error.message : 'The background service did not start')
              )
            : null;

        if (!deps.smoke) {
            await openWindows(deps, () => stopped);
        }

        if (machine !== null) {
            if (!(await machine)) {
                return;
            }

            deps.machineReady();
        }

        if (deps.smoke) {
            await deps.smoke();
            stop();
        }
    } catch (error) {
        stop(error instanceof Error ? error.message : 'Ruimte could not start');
    }
}

async function openWindows(deps: StartupDeps, stopped: () => boolean): Promise<void> {
    const closeStorageMove = await deps.moveStorage();
    try {
        if (!stopped()) {
            deps.restoreWindows();
        }
    } finally {
        // Only now: the last window closing quits the app on Linux.
        closeStorageMove();
    }

    if (!stopped()) {
        deps.startUpdater();
    }
}

interface SecretGate {
    open(): void;
    /* Settles only once the gate opened, so a window that opened early waits rather than hands the secret to an unproven daemon. */
    read(): Promise<string | null>;
}

export function createSecretGate(readSecret: () => Promise<string | null>): SecretGate {
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => {
        open = resolve;
    });
    return {
        open: () => open(),
        read: async () => {
            await opened;
            return readSecret();
        }
    };
}
