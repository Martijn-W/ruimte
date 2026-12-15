import { describe, expect, test } from 'bun:test';
import type { AuthSession } from '@ruimte/contracts';
import { clientsSince } from '@/machine-ui/new-clients';

function session(id: string, createdAt: number, extra: Partial<AuthSession> = {}): AuthSession {
    return { id, label: id, createdAt, lastSeenAt: createdAt, current: false, ...extra };
}

describe('clientsSince', () => {
    const sessions = [session('Mac', 10, { current: true }), session('iPhone', 20), session('Studio', 30, { machineId: 'm-2' }), session('iPad', 40)];

    test('names nobody on the first look, and takes the newest client as the watermark', () => {
        expect(clientsSince(sessions, null)).toEqual({ fresh: [], watermark: 40 });
    });

    test('names the clients that came in after the watermark, oldest first, never itself or another machine', () => {
        expect(clientsSince(sessions, 15)).toEqual({ fresh: [sessions[1], sessions[3]], watermark: 40 });
        expect(clientsSince(sessions, 40)).toEqual({ fresh: [], watermark: 40 });
    });

    test('keeps its watermark when the newest client was revoked', () => {
        expect(clientsSince([session('iPhone', 20)], 40)).toEqual({ fresh: [], watermark: 40 });
    });
});
