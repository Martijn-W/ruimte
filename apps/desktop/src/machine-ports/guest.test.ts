import { expect, test } from 'bun:test';
import { guardMachineGuest, type MachineGuestContents } from './guest';

type Listener = (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => void;

function fakeGuest() {
    const listeners = new Map<string, Listener>();
    const calls = { webRtc: [] as string[], windowOpen: 0 };
    const guest: MachineGuestContents = {
        id: 7,
        on: (event, listener) => void listeners.set(event, listener),
        setWindowOpenHandler: () => void (calls.windowOpen += 1),
        setWebRTCIPHandlingPolicy: (policy) => void calls.webRtc.push(policy)
    };

    return { guest, calls, listeners };
}

test('keeps WebRTC off this computer network, so STUN, TURN and UDP cannot go around the proxy, and opens no window', () => {
    const { guest, calls } = fakeGuest();

    guardMachineGuest(guest, { owned: () => true, blocked: () => undefined });

    expect(calls.webRtc).toEqual(['disable_non_proxied_udp']);
    expect(calls.windowOpen).toBe(1);
});

test('stops a navigation to another site and hands the main frame back to the window', () => {
    const { guest, listeners } = fakeGuest();
    const blocked: Array<{ webContentsId: number; url: string }> = [];

    guardMachineGuest(guest, { owned: () => true, blocked: (message) => blocked.push(message) });

    let prevented = 0;
    const ask = (url: string, isMainFrame: boolean): void =>
        listeners.get('will-frame-navigate')!({ url, isMainFrame, preventDefault: () => void (prevented += 1) });

    ask('http://localhost:3000/ok', true);
    ask('http://localhost:8080/other-port', true);
    ask('https://example.com/', true);
    ask('https://example.com/frame', false);

    expect(prevented).toBe(2);
    expect(blocked).toEqual([{ webContentsId: 7, url: 'https://example.com/' }]);
});
