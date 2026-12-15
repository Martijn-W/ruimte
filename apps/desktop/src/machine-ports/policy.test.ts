import { describe, expect, test } from 'bun:test';
import { parseAuthority } from './http-head';
import { machinePageAllowed, machinePageAllowedFor } from './policy';

describe('machinePageAllowed', () => {
    test('lets a page reach any port of the loopback spellings over http and ws, and what it makes itself', () => {
        for (const url of [
            'http://localhost:5173/',
            'http://localhost/',
            'ws://localhost:5173/@vite',
            'http://127.0.0.1:8000/api',
            'http://[::1]:3000/',
            'http://app.localhost:4321/',
            'about:blank',
            'data:text/html,hi',
            'blob:http://localhost:5173/abc'
        ]) {
            expect(machinePageAllowed(url)).toBe(true);
        }
    });

    test('refuses every other site, https, other addresses of 127/8 and a smuggled authority', () => {
        for (const url of [
            'https://localhost:5173/',
            'wss://localhost:5173/',
            'https://example.com/',
            'http://example.com/',
            'http://127.0.0.2:5173/',
            'http://0.0.0.0:8000/',
            'http://localhost:5173@evil.test/',
            'file:///etc/hosts',
            'http://localhost:99999/'
        ]) {
            expect(machinePageAllowed(url)).toBe(false);
        }
    });

    test('lets a page outside the window that made the session load only the blank document', () => {
        expect(machinePageAllowedFor(false, 'http://localhost:5173/')).toBe(false);
        expect(machinePageAllowedFor(false, 'about:blank')).toBe(true);
    });
});

describe('parseAuthority', () => {
    test('opens [::1] as ::1 and every other spelling as 127.0.0.1, with 80 when no port is named', () => {
        expect(parseAuthority('[::1]:3000')).toMatchObject({ address: '::1', port: 3000 });
        expect(parseAuthority('LOCALHOST')).toMatchObject({ address: '127.0.0.1', port: 80, text: 'localhost' });
        expect(parseAuthority('app.localhost:5173')).toMatchObject({ address: '127.0.0.1', host: 'app.localhost' });
        expect(parseAuthority('localhost.example.com')).toBeNull();
    });
});
