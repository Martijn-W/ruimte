import { describe, expect, test } from 'bun:test';
import { createDesktopAppScheme } from './app-scheme';
import {
    allowAppPermission,
    allowGuestPermission,
    appSubframeNavigation,
    hardenGuestPreferences,
    isSystemSettingsPane,
    RENDER_PARTITION,
    renderJobToken,
    renderJobUrl,
    renderRequestAllowed,
    type GuestWebPreferences
} from './web-guards';

const APP = createDesktopAppScheme('/client', 'http://127.0.0.1:4210').isAppUrl;
const PACKAGED = createDesktopAppScheme('/client').isAppUrl;

const page = { url: 'http://127.0.0.1:4210/', parent: null };
// A frame of the app's page, before it loaded anything.
const frame = { url: '', parent: page };
const visual = { url: 'http://127.0.0.1:4210/__visual/', parent: page };
const inVisual = { url: '', parent: visual };
const deeper = { url: 'https://cdn.example.com/embed', parent: inVisual };
const preview = { url: 'about:srcdoc', parent: page };

describe('appSubframeNavigation', () => {
    test("a frame of the app's page shows the host page of a visual or an empty document", () => {
        expect(appSubframeNavigation('http://127.0.0.1:4210/__visual/', frame, APP)).toBe('allow');
        expect(appSubframeNavigation('http://127.0.0.1:4210/__visual/#%7B%22theme%22%7D', frame, APP)).toBe('allow');
        expect(appSubframeNavigation('app://ruimte/__visual/', frame, PACKAGED)).toBe('allow');
        expect(appSubframeNavigation('about:blank', frame, APP)).toBe('allow');
        expect(appSubframeNavigation('about:srcdoc', frame, APP)).toBe('allow');
    });

    test('so a page in a visual cannot take its frame anywhere, the app included', () => {
        for (const url of [
            'http://127.0.0.1:4210/',
            'http://127.0.0.1:4210/projects/a',
            'http://127.0.0.1:4210/__visual',
            'http://127.0.0.1:4210/__visual/other',
            'https://example.com/',
            'https://example.com/__visual/',
            'data:text/html,<p>x</p>',
            'file:///etc/hosts'
        ]) {
            expect(appSubframeNavigation(url, visual, APP)).toBe('refuse');
        }
        expect(appSubframeNavigation('app://ruimte/', visual, PACKAGED)).toBe('refuse');
    });

    test("a frame inside a visual's page loads the web as the host page's policy does, never the app", () => {
        expect(appSubframeNavigation('https://www.example.com/embed', inVisual, APP)).toBe('allow');
        expect(appSubframeNavigation('data:text/html,<p>x</p>', inVisual, APP)).toBe('allow');
        expect(appSubframeNavigation('blob:null/1234', inVisual, APP)).toBe('allow');
        expect(appSubframeNavigation('https://other.example.com/', deeper, APP)).toBe('allow');
        expect(appSubframeNavigation('about:blank', inVisual, APP)).toBe('allow');
        for (const url of ['http://example.com/', 'http://127.0.0.1:4210/', 'http://127.0.0.1:4210/__visual/', 'file:///etc/hosts', 'javascript:alert(1)']) {
            expect(appSubframeNavigation(url, inVisual, APP)).toBe('refuse');
        }
    });

    test("a frame of the app's own preview holds nothing of the web", () => {
        expect(appSubframeNavigation('https://example.com/', { url: '', parent: preview }, APP)).toBe('refuse');
    });

    test('a frame Electron no longer knows gets the rule of a frame of the page', () => {
        expect(appSubframeNavigation('http://127.0.0.1:4210/__visual/', null, APP)).toBe('allow');
        expect(appSubframeNavigation('https://example.com/', null, APP)).toBe('refuse');
    });
});

describe('allowAppPermission', () => {
    const main = (permission: string, mediaTypes: string[] = []) => allowAppPermission({ permission, appMainFrame: true, mediaTypes });

    test('the main frame of an app window gets what the page uses', () => {
        for (const permission of ['notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen']) {
            expect(main(permission)).toBe(true);
        }
        expect(main('media', ['audio'])).toBe(true);
    });

    test('and nothing else: no camera, screen capture or other permission', () => {
        expect(main('media', ['video'])).toBe(false);
        expect(main('media', ['audio', 'video'])).toBe(false);
        expect(main('media')).toBe(false);
        for (const permission of ['display-capture', 'geolocation', 'openExternal', 'hid', 'usb', 'serial', 'midi', 'pointerLock', 'fileSystem', 'unknown']) {
            expect(main(permission)).toBe(false);
        }
    });

    test('a subframe or a page outside the app windows gets nothing', () => {
        for (const permission of ['notifications', 'clipboard-sanitized-write', 'fullscreen', 'media']) {
            expect(allowAppPermission({ permission, appMainFrame: false, mediaTypes: ['audio'] })).toBe(false);
        }
    });
});

describe('allowGuestPermission', () => {
    test('a page gets fullscreen, pointer lock and writing to the clipboard', () => {
        expect(allowGuestPermission('fullscreen')).toBe(true);
        expect(allowGuestPermission('pointerLock')).toBe(true);
        expect(allowGuestPermission('clipboard-sanitized-write')).toBe(true);
    });

    test('and nothing else, the microphone and opening another app among them', () => {
        for (const permission of [
            'media',
            'clipboard-read',
            'notifications',
            'geolocation',
            'openExternal',
            'hid',
            'usb',
            'serial',
            'display-capture',
            'midiSysex'
        ]) {
            expect(allowGuestPermission(permission)).toBe(false);
        }
    });
});

describe('isSystemSettingsPane', () => {
    test('opens the Accessibility and Screen Recording panes', () => {
        expect(isSystemSettingsPane('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility')).toBe(true);
        expect(isSystemSettingsPane('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')).toBe(true);
    });

    test('and no other pane, scheme or URL dressed up as one', () => {
        for (const url of [
            'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
            'x-apple.systempreferences:com.apple.preference.security',
            'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility&x=1',
            'X-APPLE.SYSTEMPREFERENCES:com.apple.preference.security?Privacy_Accessibility',
            'https://example.com/?x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
            'file:///System/Applications/System%20Settings.app',
            ''
        ]) {
            expect(isSystemSettingsPane(url)).toBe(false);
        }
    });
});

describe('hardenGuestPreferences', () => {
    test('strips a preload and Node from a browser node or a preview', () => {
        for (const partition of ['persist:ruimte', 'preview']) {
            const preferences: GuestWebPreferences = {
                partition,
                preload: '/tmp/evil.js',
                nodeIntegration: true,
                nodeIntegrationInSubFrames: true,
                contextIsolation: false,
                sandbox: false
            };
            expect(hardenGuestPreferences(preferences)).toBe(true);
            expect(preferences).toEqual({
                partition,
                nodeIntegration: false,
                nodeIntegrationInSubFrames: false,
                contextIsolation: true,
                sandbox: true,
                disableHtmlFullscreenWindowResize: true
            });
        }
    });

    test('a page never takes the window out of fullscreen itself', () => {
        for (const partition of ['persist:ruimte', 'preview']) {
            const asked: GuestWebPreferences = { partition, disableHtmlFullscreenWindowResize: false };
            expect(hardenGuestPreferences(asked)).toBe(true);
            expect(asked.disableHtmlFullscreenWindowResize).toBe(true);

            const missing: GuestWebPreferences = { partition };
            expect(hardenGuestPreferences(missing)).toBe(true);
            expect(missing.disableHtmlFullscreenWindowResize).toBe(true);
        }

        const refused: GuestWebPreferences = { partition: 'persist:other', disableHtmlFullscreenWindowResize: false };
        expect(hardenGuestPreferences(refused)).toBe(false);
        expect(refused).toEqual({ partition: 'persist:other', disableHtmlFullscreenWindowResize: false });
    });

    test("refuses any other session, the app window's own among them", () => {
        expect(hardenGuestPreferences({})).toBe(false);
        expect(hardenGuestPreferences({ partition: '' })).toBe(false);
        expect(hardenGuestPreferences({ partition: 'persist:other' })).toBe(false);
        expect(hardenGuestPreferences({ partition: 'ruimte' })).toBe(false);
    });

    test("takes a machine's partition only when the window made it, whatever the element named", () => {
        const mine = 'ruimte-machine-0123';

        expect(hardenGuestPreferences({ partition: mine }, (partition) => partition === mine)).toBe(true);
        expect(hardenGuestPreferences({ partition: 'ruimte-machine-other' }, (partition) => partition === mine)).toBe(false);
        expect(hardenGuestPreferences({ partition: mine })).toBe(false);
    });
});

const JOB_TOKEN = '0123456789abcdef0123456789abcdef0123456789abcdef';

describe('the render window', () => {
    test('loads its job document on the app scheme and the data URLs inside it', () => {
        expect(renderRequestAllowed(renderJobUrl(JOB_TOKEN))).toBe(true);
        expect(renderRequestAllowed(`app://${JOB_TOKEN}.render/__render/`)).toBe(true);
        expect(renderJobToken(renderJobUrl(JOB_TOKEN))).toBe(JOB_TOKEN);
        expect(renderRequestAllowed('data:image/png;base64,iVBORw0KGgo=')).toBe(true);
        expect(renderRequestAllowed('DATA:font/woff2;base64,d09GMg==')).toBe(true);
    });

    test('loads nothing of the client, another host, the network or the file system', () => {
        for (const url of [
            'app://ruimte/',
            'app://ruimte/assets/app.js',
            'app://ruimte/__visual/',
            'app://ruimte/__extensions/x/index.js',
            `app://ruimte/__render/${JOB_TOKEN}`,
            `app://${JOB_TOKEN}.elsewhere/__render/`,
            `app://${JOB_TOKEN}.render/__render/x`,
            `app://${JOB_TOKEN}.render/__render/?q=1`,
            `app://${JOB_TOKEN.toUpperCase()}x.render/__render/`,
            `http://${JOB_TOKEN}.render/__render/`,
            'http://127.0.0.1:4211/fs/file?path=/etc/hosts',
            'https://example.com/image.png',
            'file:///etc/hosts',
            'blob:app://ruimte/0b4c',
            'javascript:alert(1)',
            'not a url'
        ]) {
            expect(renderRequestAllowed(url)).toBe(false);
        }
    });

    test('gives every job a host of its own, so a zoom Chromium keeps per host never reaches the next job', () => {
        const other = 'fedcba9876543210fedcba9876543210fedcba9876543210';
        expect(new URL(renderJobUrl(JOB_TOKEN)).host).not.toBe(new URL(renderJobUrl(other)).host);
        expect(renderJobToken(renderJobUrl(other))).toBe(other);
    });

    test('has an in-memory partition of its own that no webview may name', () => {
        expect(RENDER_PARTITION.startsWith('persist:')).toBe(false);
        expect(RENDER_PARTITION.startsWith('ruimte-machine-')).toBe(false);
        expect(hardenGuestPreferences({ partition: RENDER_PARTITION })).toBe(false);
        expect(hardenGuestPreferences({ partition: RENDER_PARTITION }, () => true)).toBe(false);
    });
});
