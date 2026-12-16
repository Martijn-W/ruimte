import { describe, expect, test } from 'bun:test';
import { RENDER_MARGINS, RENDER_ORIENTATIONS, RENDER_PAPER_SIZES } from '@ruimte/contracts';
import { RENDER_PAPER_SIZES as SHELL_PAPER_SIZES } from '@ruimte/desktop-bridge';
import { DEFAULT_MARGIN_MM, PAGE_MARGINS, PAGE_ORIENTATIONS, PAPER_SIZES, pageLayout, pageOptionsProblem, rowsTallerThanPage } from './page';

describe('a page', () => {
    test('knows the paper, orientations and margins the API takes and the shell prints on', () => {
        expect([...PAPER_SIZES]).toEqual([...RENDER_PAPER_SIZES]);
        expect([...PAPER_SIZES]).toEqual([...SHELL_PAPER_SIZES]);
        expect([...PAGE_ORIENTATIONS]).toEqual([...RENDER_ORIENTATIONS]);
        expect([...PAGE_MARGINS]).toEqual([...RENDER_MARGINS]);
    });

    test('is A4 portrait with the default margin unless asked otherwise', () => {
        const page = pageLayout();

        expect(page).toMatchObject({ size: 'A4', orientation: 'portrait', margins: 'default', widthMm: 210, heightMm: 297, marginMm: DEFAULT_MARGIN_MM });
        // 210 mm at 96 dpi.
        expect(page.widthPx).toBe(793.701);
        expect(page.heightPx).toBe(1122.52);
        expect(page.contentWidthPx).toBe(680);
        expect(page.contentHeightPx).toBe(1009);
        expect(page.widthInches).toBe(8.268);
        expect(page.marginInches).toBe(0.591);
    });

    test.each([
        ['A3', 297, 420],
        ['Letter', 215.9, 279.4],
        ['Legal', 215.9, 355.6]
    ] as const)('knows %s in millimeters and inches', (size, width, height) => {
        const page = pageLayout({ size });

        expect(page.widthMm).toBe(width);
        expect(page.heightMm).toBe(height);
        expect(page.widthInches).toBeCloseTo(width / 25.4, 3);
    });

    test('Letter is 8.5 by 11 inches, so 816 by 1056 pixels', () => {
        const page = pageLayout({ size: 'Letter', margins: 'none' });

        expect([page.widthInches, page.heightInches]).toEqual([8.5, 11]);
        expect([page.widthPx, page.heightPx]).toEqual([816, 1056]);
        expect([page.contentWidthPx, page.contentHeightPx]).toEqual([816, 1056]);
    });

    test('turns on its side in landscape, margins and all', () => {
        const page = pageLayout({ orientation: 'landscape' });

        expect([page.widthMm, page.heightMm]).toEqual([297, 210]);
        expect(page.contentWidthPx).toBe(Math.floor(((297 - 30) / 25.4) * 96));
    });

    test('writes an @page rule and the content box for the print stylesheet', () => {
        expect(pageLayout({ size: 'A3', orientation: 'landscape', margins: 'none' }).css).toBe(
            '@page { size: 420mm 297mm; margin: 0mm; }\n:root { --render-page-content-width: 1587px; --render-page-content-height: 1122px; }'
        );
        expect(pageLayout().css).toContain('@page { size: 210mm 297mm; margin: 15mm; }');
    });

    test('takes only the sizes, sides and margins it knows', () => {
        expect(pageOptionsProblem(undefined)).toBeNull();
        expect(pageOptionsProblem({ size: 'Letter', orientation: 'landscape', margins: 'none' })).toBeNull();
        expect(pageOptionsProblem({ size: 'A5' })).toBe(`page.size is one of ${PAPER_SIZES.join(', ')}`);
        expect(pageOptionsProblem({ orientation: 'sideways' })).toContain('page.orientation');
        expect(pageOptionsProblem({ margins: 10 })).toContain('page.margins');
        expect(pageOptionsProblem('A4')).toBe('page must be an object');
    });
});

describe('rows taller than a page', () => {
    test('are the table rows whose height runs past the content box', () => {
        const rowOf = (height: number) => ({ getBoundingClientRect: () => ({ height }) });
        const short = rowOf(400);
        const exact = rowOf(1009);
        const tall = rowOf(1010);
        const container = { querySelectorAll: (selector: string) => (selector === 'tr' ? [short, exact, tall] : []) };

        expect(rowsTallerThanPage(container as unknown as Element, pageLayout())).toEqual([tall as unknown as Element]);
    });
});
