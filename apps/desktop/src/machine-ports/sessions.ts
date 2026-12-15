/* The sessions the shell made for other machines' local servers, so the guards of the other browser pages can tell their pages apart. */
const sessions = new WeakSet<object>();

export function markMachineSession(session: object): void {
    sessions.add(session);
}

export function isMachineSession(session: object): boolean {
    return sessions.has(session);
}
