import { DEFAULT_FONT_STACKS } from '@adecore/drawing';
import { DRAWING_COLORS, type DrawingColor, type DrawingFont } from '@ruimte/contracts';

export type DrawingPalette = Record<DrawingColor, string>;

/*
 * What every palette name is right now. A drawing names colors and the theme owns the values, so
 * the painter reads them once per render and again whenever the theme changes.
 */
function readColors(prefix: string, scope?: Element): DrawingPalette {
    const colors = resolveColors(
        DRAWING_COLORS.map((name) => `--${prefix}-${name}`),
        scope
    );
    return Object.fromEntries(DRAWING_COLORS.map((name, i) => [name, colors[i]!])) as DrawingPalette;
}

function resolveColors(tokens: readonly string[], scope: Element = document.body): string[] {
    const probe = document.createElement('span');
    probe.style.display = 'none';
    scope.append(probe);
    // Through `color` rather than the custom property itself: this way the value comes back resolved,
    // whatever chain of `var()` or `color-mix()` the token sits behind.
    const colors = tokens.map((token) => {
        probe.style.color = `var(${token})`;
        return getComputedStyle(probe).color;
    });
    probe.remove();
    return colors;
}

/*
 * An element in `theme` whatever the window's, under which the readers below resolve the tokens of that theme: what an
 * export in a theme the window does not wear reads its colors from. Hidden, and gone once `read` returns.
 */
export function inTheme<T>(theme: 'light' | 'dark', read: (scope: Element) => T): T {
    const scope = document.createElement('div');
    scope.setAttribute('data-theme', theme);
    scope.style.display = 'none';
    document.body.append(scope);
    try {
        return read(scope);
    } finally {
        scope.remove();
    }
}

export function readPalette(scope?: Element): DrawingPalette {
    return readColors('draw', scope);
}

/* The sheet a sticky note is written on, per palette name. */
export function readPaper(scope?: Element): DrawingPalette {
    return readColors('draw-paper', scope);
}

/* The edge of that sheet: the same paper, a step deeper into its own color. */
export function readEdge(scope?: Element): DrawingPalette {
    return readColors('draw-edge', scope);
}

function tokenValue(name: string, scope: Element = document.documentElement): string {
    return getComputedStyle(scope).getPropertyValue(name).trim();
}

/* The ground an export is filled with. Resolved like the palette: the raw token may be a mix that a
   canvas's `fillStyle` and an SVG's background do not take. */
export function readCanvasBackground(scope?: Element): string {
    return resolveColors(['--canvas-bg'], scope)[0]!;
}

/* The three faces a text may be set in. A canvas needs a real stack, not the token that holds one. */
export function readFontStacks(scope?: Element): Record<DrawingFont, string> {
    return {
        hand: DEFAULT_FONT_STACKS.hand,
        sans: tokenValue('--font-sans', scope) || DEFAULT_FONT_STACKS.sans,
        mono: tokenValue('--font-mono', scope) || DEFAULT_FONT_STACKS.mono
    };
}

/* What a canvas is drawn in around its drawings: its ground, its lines and the frame, title and border of a node. */
export interface CanvasColors {
    ground: string;
    line: string;
    frame: string;
    border: string;
    text: string;
    muted: string;
    accent: string;
}

export function readCanvasColors(scope?: Element): CanvasColors {
    const [ground, line, frame, border, text, muted, accent] = resolveColors(
        ['--canvas-bg', '--edge-line', '--surface-raised', '--separator', '--text', '--text-muted', '--accent'],
        scope
    );

    return { ground: ground!, line: line!, frame: frame!, border: border!, text: text!, muted: muted!, accent: accent! };
}
