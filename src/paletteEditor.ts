/**
 * QPalette editing for the `.ui` property `palette`.
 *
 * Mirrors Qt Designer 5.15:
 *  - `paletteeditor.cpp` / `paletteview.cpp` (qttools/src/designer/src/lib/shared): the dialog that
 *    edits one QPalette and returns it through `palette()`, with the three sections Active,
 *    Inactive and Disabled and one swatch per `QPalette::ColorRole`;
 *  - `designerpropertymanager.cpp` (`PaletteProperty`): the palette row of the property sheet is
 *    edited by a dialog, and its reset arrow drops the whole `<property name="palette">` so the
 *    widget inherits the palette again.
 *
 * The XML shape is the one `QFormBuilder` reads and writes (`DomPalette` / `DomColorrole` /
 * `DomBrush` / `DomColor` in ui4.cpp):
 *
 *     <palette>
 *      <active>
 *       <colorrole role="WindowText">
 *        <brush brushstyle="SolidPattern">
 *         <color alpha="255">
 *          <red>0</red>
 *          <green>0</green>
 *          <blue>0</blue>
 *         </color>
 *        </brush>
 *       </colorrole>
 *      </active>
 *      <inactive>...</inactive>
 *      <disabled>...</disabled>
 *     </palette>
 *
 * Only roles whose brush is set are written, which is why most .ui files list a handful of
 * colorroles and not all twenty. A missing colorrole means "inherited", so the editor never
 * invents a value for it: the swatch of an unset role shows the value the helper read from the
 * live QPalette (see helper/paletteeditor.h), and nothing at all when the helper did not run.
 *
 * Pure logic (no `vscode` import), so test/paletteEditor.js can drive it under plain Node.
 * The dialog itself is media/paletteEditor.js; the two files share the role list below.
 */
import { EditResult, UiProp, UiWidget, resetProperty, setWidgetProperty } from './uiXml';

/** Localization helper; `vscode` is resolved lazily because the tests load this file without it. */
function localize(message: string, ...args: (string | number | boolean)[]): string {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const vscode = require('vscode') as typeof import('vscode');
        return vscode.l10n.t(message, ...args);
    } catch {
        return message;
    }
}

export const PALETTE_GROUPS = ['active', 'inactive', 'disabled'] as const;
export type PaletteGroup = typeof PALETTE_GROUPS[number];

/** `QPalette::ColorRole` in declaration order, without NoRole (NoRole is not a color). */
export const PALETTE_ROLES = [
    'WindowText', 'Button', 'Light', 'Midlight', 'Dark', 'Mid', 'Text', 'BrightText',
    'ButtonText', 'Base', 'Window', 'Shadow', 'Highlight', 'HighlightedText', 'Link',
    'LinkVisited', 'AlternateBase', 'ToolTipBase', 'ToolTipText', 'PlaceholderText',
] as const;
export type PaletteRole = typeof PALETTE_ROLES[number];

export interface PaletteColor { r: number; g: number; b: number; a: number }

export interface PaletteStop { position: number; color: PaletteColor }

/**
 * One brush as the helper reports it (`helper/paletteeditor.h`): the QBrush style key plus the
 * payload Qt would serialize for it. `gradient` and `texture` are reported, never edited.
 */
export interface PaletteBrush {
    /** QBrush::BrushStyle key, e.g. `SolidPattern` or `LinearGradientPattern`. */
    style: string;
    color?: PaletteColor;
    gradient?: { type?: string; spread?: string; stops?: PaletteStop[] };
    /** True for a texture brush (the image itself is not transferred). */
    texture?: boolean;
}

/** Resolved runtime palette of one widget: group -> role -> brush. */
export type PaletteDefaults = Record<PaletteGroup, Record<string, PaletteBrush>>;

/** The palette element XML of a widget, exactly as it appears in the .ui source ('' if unset). */
export function paletteXml(widget: Pick<UiWidget, 'props'>): string {
    const prop: UiProp | undefined = widget.props.get('palette');
    if (!prop || prop.kind !== 'palette') { return ''; }
    // `rawValue` is only filled when the index was built with the source text, which panel.ts does.
    return prop.rawValue ?? '';
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function channel(value: unknown, fallback: number): number {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? Math.min(255, Math.max(0, Math.round(n))) : fallback;
}

function readColor(value: unknown): PaletteColor | undefined {
    if (!isRecord(value)) { return undefined; }
    if (value.r === undefined && value.g === undefined && value.b === undefined) { return undefined; }
    return {
        r: channel(value.r, 0), g: channel(value.g, 0), b: channel(value.b, 0),
        a: channel(value.a === undefined ? 255 : value.a, 255),
    };
}

function readStops(value: unknown): PaletteStop[] {
    if (!Array.isArray(value)) { return []; }
    const stops: PaletteStop[] = [];
    for (const stop of value) {
        if (!isRecord(stop)) { continue; }
        const color = readColor(stop.color);
        const position = Number(stop.position);
        if (color) { stops.push({ position: Number.isFinite(position) ? position : 0, color }); }
    }
    return stops;
}

/** One brush reference: a pool index (`paletteRecords`) or an already expanded record. */
function readBrush(value: unknown, pool: unknown[]): PaletteBrush | undefined {
    let raw = value;
    if (typeof raw === 'number') { raw = pool[raw]; }
    else if (typeof raw === 'string' && /^\d+$/.test(raw)) { raw = pool[Number(raw)]; }
    if (!isRecord(raw)) { return undefined; }
    const brush: PaletteBrush = { style: typeof raw.style === 'string' ? raw.style : 'SolidPattern' };
    const color = readColor(raw.color);
    if (color) { brush.color = color; }
    if (isRecord(raw.gradient)) {
        const stops = readStops(raw.gradient.stops);
        brush.gradient = {
            type: typeof raw.gradient.type === 'string' ? raw.gradient.type : 'LinearGradient',
            spread: typeof raw.gradient.spread === 'string' ? raw.gradient.spread : 'PadSpread',
            stops,
        };
    }
    if (raw.texture === true || typeof raw.texture === 'string') { brush.texture = true; }
    return brush;
}

/**
 * Hydrate the native palette metadata into plain brush records.
 *
 * `meta` is the `palette` payload of the widget's `palette` property entry
 * (`{active: {WindowText: 7, ...}, inactive: {...}, disabled: {...}}`); `records` is the shared,
 * deduplicated `paletteRecords` array of the same render result. Records may also be inlined in
 * `meta.records`, and a role may already hold an expanded record instead of an index.
 */
export function hydratePalette(meta: unknown, records?: unknown): PaletteDefaults {
    const out: PaletteDefaults = { active: {}, inactive: {}, disabled: {} };
    if (!isRecord(meta)) { return out; }
    const source = isRecord(meta.palette) ? meta.palette : meta;
    const pool = Array.isArray(records) ? records : Array.isArray(meta.records) ? meta.records : [];
    for (const group of PALETTE_GROUPS) {
        const roles = source[group];
        if (!isRecord(roles)) { continue; }
        for (const [role, value] of Object.entries(roles)) {
            const brush = readBrush(value, pool);
            if (brush) { out[group][role] = brush; }
        }
    }
    return out;
}

/**
 * Write the edited palette element back into the .ui text.
 *
 * `value` is the `<palette>` element as media/paletteEditor.js returns it; an empty value removes
 * the property, which is Designer's reset (the widget inherits the parent / application palette).
 */
export function writeWidgetPalette(text: string, widget: UiWidget, value: string): EditResult {
    const palette = value.trim();
    const existing = widget.props.get('palette');
    if (!palette) {
        return existing ? { text: resetProperty(text, existing.node) } : { text };
    }
    if (existing && existing.kind !== 'palette') {
        return { error: localize('The palette property changed type, refresh and try again') };
    }
    if (palette === existing?.rawValue) { return { text }; }
    return setWidgetProperty(text, widget, 'palette', 'palette', palette);
}
