/*
 * The one source of paper sizes and margins for a rendered document: the stage lays its content out at the width this
 * gives, the snapshot writes its `@page` rule, and the shell's `printToPDF` takes the same sizes in inches, so the three
 * never disagree on where a page ends.
 */

export const PAPER_SIZES = ['A4', 'A3', 'Letter', 'Legal'] as const;
export type PaperSize = (typeof PAPER_SIZES)[number];

export const PAGE_ORIENTATIONS = ['portrait', 'landscape'] as const;
export type PageOrientation = (typeof PAGE_ORIENTATIONS)[number];

export const PAGE_MARGINS = ['default', 'none'] as const;
export type PageMargins = (typeof PAGE_MARGINS)[number];

export interface PageOptions {
    size?: PaperSize;
    orientation?: PageOrientation;
    margins?: PageMargins;
}

const MM_PER_INCH = 25.4;

// CSS pixels per inch, which is what a browser lays out in and what `printToPDF` assumes.
export const CSS_PX_PER_INCH = 96;

// Portrait, in millimeters: ISO 216 for the A sizes, and the US sizes from their inches.
const PAPER_MM: Readonly<Record<PaperSize, { width: number; height: number }>> = {
    A4: { width: 210, height: 297 },
    A3: { width: 297, height: 420 },
    Letter: { width: 8.5 * MM_PER_INCH, height: 11 * MM_PER_INCH },
    Legal: { width: 8.5 * MM_PER_INCH, height: 14 * MM_PER_INCH }
};

// The same margin on every side, wide enough for a printer's unprintable edge.
export const DEFAULT_MARGIN_MM = 15;

export interface PageLayout {
    size: PaperSize;
    orientation: PageOrientation;
    margins: PageMargins;
    widthMm: number;
    heightMm: number;
    marginMm: number;
    widthPx: number;
    heightPx: number;
    marginPx: number;
    // Whole pixels, rounded down, so content laid out at this width never runs past the margin.
    contentWidthPx: number;
    contentHeightPx: number;
    // What the shell hands `printToPDF`: its `pageSize` and `margins` are in inches.
    widthInches: number;
    heightInches: number;
    marginInches: number;
    // `@page` with the size and margin, and the content height as a custom property the print stylesheet scales a tall picture to.
    css: string;
}

function pxOf(mm: number): number {
    return (mm / MM_PER_INCH) * CSS_PX_PER_INCH;
}

function round(value: number): number {
    return Math.round(value * 1000) / 1000;
}

/* A4 portrait with the default margin unless the options say otherwise. */
export function pageLayout(options: PageOptions = {}): PageLayout {
    const size = options.size ?? 'A4';
    const orientation = options.orientation ?? 'portrait';
    const margins = options.margins ?? 'default';
    const portrait = PAPER_MM[size];
    const widthMm = orientation === 'portrait' ? portrait.width : portrait.height;
    const heightMm = orientation === 'portrait' ? portrait.height : portrait.width;
    const marginMm = margins === 'default' ? DEFAULT_MARGIN_MM : 0;
    const contentWidthPx = Math.floor(pxOf(widthMm - 2 * marginMm));
    const contentHeightPx = Math.floor(pxOf(heightMm - 2 * marginMm));

    return {
        size,
        orientation,
        margins,
        widthMm: round(widthMm),
        heightMm: round(heightMm),
        marginMm,
        widthPx: round(pxOf(widthMm)),
        heightPx: round(pxOf(heightMm)),
        marginPx: round(pxOf(marginMm)),
        contentWidthPx,
        contentHeightPx,
        widthInches: round(widthMm / MM_PER_INCH),
        heightInches: round(heightMm / MM_PER_INCH),
        marginInches: round(marginMm / MM_PER_INCH),
        css: `@page { size: ${round(widthMm)}mm ${round(heightMm)}mm; margin: ${marginMm}mm; }\n:root { --render-page-content-width: ${contentWidthPx}px; --render-page-content-height: ${contentHeightPx}px; }`
    };
}

/* Why page options are of the wrong shape, or null when they are right, for the API to throw on before a render starts. */
export function pageOptionsProblem(options: unknown): string | null {
    if (options === undefined) {
        return null;
    }

    if (typeof options !== 'object' || options === null) {
        return 'page must be an object';
    }

    const { size, orientation, margins } = options as Record<string, unknown>;

    if (size !== undefined && !(PAPER_SIZES as readonly unknown[]).includes(size)) {
        return `page.size is one of ${PAPER_SIZES.join(', ')}`;
    }

    if (orientation !== undefined && !(PAGE_ORIENTATIONS as readonly unknown[]).includes(orientation)) {
        return `page.orientation is one of ${PAGE_ORIENTATIONS.join(', ')}`;
    }

    if (margins !== undefined && !(PAGE_MARGINS as readonly unknown[]).includes(margins)) {
        return `page.margins is one of ${PAGE_MARGINS.join(', ')}`;
    }

    return null;
}

/*
 * The table rows of a laid-out container that are taller than the content box of a page: a row never breaks and does not
 * shrink, so one of these would be cut off. A render reports them instead of printing a page that loses part of one.
 */
export function rowsTallerThanPage(container: Element, layout: Pick<PageLayout, 'contentHeightPx'>): Element[] {
    return [...container.querySelectorAll('tr')].filter((row) => row.getBoundingClientRect().height > layout.contentHeightPx);
}
