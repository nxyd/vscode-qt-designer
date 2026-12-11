/**
 * Geometry helpers for multi-selection align / distribute / same-size.
 * Only absolutely positioned widgets are handled: widgets inside a layout get
 * their position from the layout, and Qt Designer does not align them either.
 */
function localize(message: string, ...args: (string | number | boolean)[]): string {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const vscode = require('vscode') as typeof import('vscode');
        return vscode.l10n.t(message, ...args);
    } catch {
        return message;
    }
}

export interface Rect {
    x: number;
    y: number;
    w: number;
    h: number;
}

export type AlignMode =
    | 'left' | 'hcenter' | 'right'
    | 'top' | 'vcenter' | 'bottom'
    | 'sameWidth' | 'sameHeight' | 'sameSize'
    | 'hdistribute' | 'vdistribute'
    | 'hspaceEven' | 'vspaceEven';

export const ALIGN_MODES: AlignMode[] = [
    'left', 'hcenter', 'right',
    'top', 'vcenter', 'bottom',
    'sameWidth', 'sameHeight', 'sameSize',
    'hdistribute', 'vdistribute',
    'hspaceEven', 'vspaceEven',
];

export interface Container {
    w: number;
    h: number;
}

/** Minimum number of selected widgets for each mode */
export function minSelection(mode: AlignMode): number {
    return (mode === 'hdistribute' || mode === 'vdistribute') ? 3 : 2;
}

/** Modes that also need the parent size */
export function needsContainer(mode: AlignMode): boolean {
    return mode === 'hspaceEven' || mode === 'vspaceEven';
}

export interface AlignError {
    error: string;
}

/**
 * Returns a new rect array in input order, or { error } when the arguments are invalid.
 * Centering uses the centre of the selection bounding box (same as Qt Designer).
 */
export function alignRects(rects: Rect[], mode: AlignMode, container?: Container): Rect[] | AlignError {
    const n = rects.length;
    if (n < minSelection(mode)) {
        return { error: localize('This operation needs at least {0} widgets', minSelection(mode)) };
    }

    const out = rects.map((r) => ({ ...r }));

    const minX = Math.min(...rects.map((r) => r.x));
    const maxRight = Math.max(...rects.map((r) => r.x + r.w));
    const minY = Math.min(...rects.map((r) => r.y));
    const maxBottom = Math.max(...rects.map((r) => r.y + r.h));

    switch (mode) {
        case 'left':
            for (const r of out) { r.x = minX; }
            break;
        case 'right':
            for (const r of out) { r.x = maxRight - r.w; }
            break;
        case 'hcenter': {
            const cx = (minX + maxRight) / 2;
            for (const r of out) { r.x = Math.round(cx - r.w / 2); }
            break;
        }
        case 'top':
            for (const r of out) { r.y = minY; }
            break;
        case 'bottom':
            for (const r of out) { r.y = maxBottom - r.h; }
            break;
        case 'vcenter': {
            const cy = (minY + maxBottom) / 2;
            for (const r of out) { r.y = Math.round(cy - r.h / 2); }
            break;
        }
        case 'sameWidth': {
            const w = Math.max(...rects.map((r) => r.w));
            for (const r of out) { r.w = w; }
            break;
        }
        case 'sameHeight': {
            const h = Math.max(...rects.map((r) => r.h));
            for (const r of out) { r.h = h; }
            break;
        }
        case 'sameSize': {
            const w = Math.max(...rects.map((r) => r.w));
            const h = Math.max(...rects.map((r) => r.h));
            for (const r of out) { r.w = w; r.h = h; }
            break;
        }
        case 'hdistribute': {
            // Sort by x; the first and last stay put, the ones in between get equal gaps
            const order = out.map((_, i) => i).sort((a, b) => rects[a].x - rects[b].x);
            const span = maxRight - minX;
            const sumW = rects.reduce((s, r) => s + r.w, 0);
            const gap = (span - sumW) / (n - 1);
            if (gap < 0) { return { error: localize('The widgets are wider than the available space, cannot distribute') }; }
            let pos = minX;
            for (const idx of order) {
                out[idx].x = Math.round(pos);
                pos += out[idx].w + gap;
            }
            break;
        }
        case 'vdistribute': {
            const order = out.map((_, i) => i).sort((a, b) => rects[a].y - rects[b].y);
            const span = maxBottom - minY;
            const sumH = rects.reduce((s, r) => s + r.h, 0);
            const gap = (span - sumH) / (n - 1);
            if (gap < 0) { return { error: localize('The widgets are taller than the available space, cannot distribute') }; }
            let pos = minY;
            for (const idx of order) {
                out[idx].y = Math.round(pos);
                pos += out[idx].h + gap;
            }
            break;
        }
        case 'hspaceEven': {
            // Distribute inside the parent: equal gaps between widgets and at both edges
            if (!container) { return { error: localize('This operation needs the parent size') }; }
            const order = out.map((_, i) => i).sort((a, b) => rects[a].x - rects[b].x);
            const sumW = rects.reduce((s, r) => s + r.w, 0);
            const gap = (container.w - sumW) / (n + 1);
            if (gap < 0) { return { error: localize('The widgets are wider than the parent, cannot distribute') }; }
            let pos = gap;
            for (const idx of order) {
                out[idx].x = Math.round(pos);
                pos += out[idx].w + gap;
            }
            break;
        }
        case 'vspaceEven': {
            if (!container) { return { error: localize('This operation needs the parent size') }; }
            const order = out.map((_, i) => i).sort((a, b) => rects[a].y - rects[b].y);
            const sumH = rects.reduce((s, r) => s + r.h, 0);
            const gap = (container.h - sumH) / (n + 1);
            if (gap < 0) { return { error: localize('The widgets are taller than the parent, cannot distribute') }; }
            let pos = gap;
            for (const idx of order) {
                out[idx].y = Math.round(pos);
                pos += out[idx].h + gap;
            }
            break;
        }
        default:
            return { error: localize('Unknown align mode: {0}', String(mode)) };
    }

    return out;
}

export function rectToString(r: Rect): string {
    return `${r.x},${r.y},${r.w},${r.h}`;
}
