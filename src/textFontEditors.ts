/**
 * textFontEditors.ts — Designer-aligned QFont / QKeySequence / QString helpers
 * for the extension host (compiled to out/textFontEditors.js).
 *
 * Everything here complements src/uiXml.ts without touching it: uiXml keeps the
 * eight `<font>` fields it already edits (family, pointsize, bold, italic,
 * underline, strikeout, kerning, stylestrategy); this module adds the verified
 * missing Designer piece — `<weight>` — plus catalog-backed family options, the
 * stale-alias cleanup on write/reset, and the `<string notr/comment/id>`
 * translation markers Designer writes next to QString values.
 *
 * Qt 5.15.14 ground truth (probes with uic.exe and QKeySequence, see
 * media/textFontEditors.js for the key tables):
 *  - uic accepts exactly family, pointsize, weight, italic, underline, strikeout,
 *    bold, kerning, stylestrategy and the legacy antialiasing inside `<font>`;
 *    pixelsize / styleName / overline / fixedpitch / capitalization /
 *    hintingpreference are REJECTED by the uic DTD, so they must never be written.
 *  - `<weight>` is a plain integer on the Qt 5.15 QFont scale (0..99:
 *    Thin=0, Light=25, Normal=57, Bold=87, Black=99). uic applies bold first and
 *    weight after, so a written weight overrides `<bold>` and vice versa the
 *    stale alias must be dropped — see fontStaleTags().
 *  - legacy `<antialiasing>true|false</antialiasing>` maps to QFont::PreferDefault
 *    / QFont::NoAntialias and must be removed whenever a modern stylestrategy is
 *    written (and vice versa; uiXml's resetProperty already removes the pair).
 *  - stylestrategy text becomes `QFont::<name>` in uic output: an unknown name is
 *    a compile error, so STYLE_STRATEGIES is the whitelist of verified names.
 *  - uic drops a decimal `<pointsize>` (setPointSizeF is never emitted); we still
 *    accept decimals because QUiLoader preview honors them, but fontFieldWarning()
 *    reports the uic caveat.
 *  - uic puts every translatable string (including shortcuts!) into
 *    retranslateUi() through QCoreApplication::translate() unless the `<string>`
 *    carries notr="true" — shortcutNeedsNotr() flags exactly that.
 *
 * Integration contract for src/panel.ts (owned by the coordinator; nothing here
 * modifies panel.ts):
 *  1) Font rows: keep the COMPOUND_FIELDS('font') list exactly as uiXml defines it
 *     — Qt 5 Designer's Font dialog has no standalone weight row, so WEIGHT_ROW is
 *     NOT spliced into the visible UI. It exists only so a host-driven write can
 *     still reach `<weight>` (applyFontField accepts field 'weight'). Pass row
 *     options through fontFamilyOptions(catalog.fonts, currentFamily) for family
 *     and STYLE_STRATEGIES for stylestrategy. `catalog.fonts` comes from
 *     RenderOutput.catalogs (src/render.ts PropertyCatalogs, host-cached per
 *     native kit via the helper's --property-catalogs) — never from a copy here.
 *  2) Font writes: on {type:'setProp', kind:'font'} call
 *     applyFontField(source, widget, prop, field, value, otherValues) instead of
 *     setCompoundField (it delegates to setCompoundField for the 8 existing
 *     fields, writes `<weight>` itself, then removes stale alias tags).
 *  3) Font resets: on {type:'resetProp', kind:'font', field} call
 *     resetFontField(source, widget, prop, field) (extends uiXml.resetProperty
 *     with weight <-> bold staleness).
 *  4) Key sequences: QKeySequence stays kind 'string'; mark the row
 *     { editor:'keySequence' } and give it any current text. media/
 *     createKeySequenceEditor records up to MAX_CHORDS sequential chords in one
 *     capture and REPLACES the previous shortcut (Qt behaviour: a new recording
 *     is not an append), auto-finishes after `timeoutMs` (default 1000 ms,
 *     QKeySequenceEdit's kTimeout), commits on Enter or on the 4th chord,
 *     commits on blur, cancels on Escape, and clears on Backspace or Delete.
 *     Validate shortcut text with normalizeKeySequenceText() before writing and
 *     suggest notr="true" via
 *     shortcutNeedsNotr().
 *  5) QString metadata: readStringMeta(prop) feeds the row hint, applyStringMeta
 *     writes a patch ({ notr?, comment?, id? }) as a dedicated message, and
 *     stringNeedsMultiline() turns row.multiline on for values with newlines so
 *     the webview uses a textarea and stops corrupting \n.
 *  6) Errors and warnings returned here are English strings; wrap them with
 *     vscode.l10n.t() (keys also listed in the task report / panel L10N_KEYS).
 */
import {
    EditResult, UiProp, UiWidget, XmlNode,
    escapeXml, indexUi, parseXml, setCompoundField,
} from './uiXml';

/** The webview module owns the single Qt key-name table; share it in Node too. */
interface KeyTextApi {
    normalizeKeySequence(text: string): { text: string; error?: string; warning?: string };
    MAX_CHORDS: number;
}
// Resolves to <extensionRoot>/media/textFontEditors.js from out/ (and from out/ in tests).
const keyText: KeyTextApi = require('../media/textFontEditors.js');

// ------------------------------------------------------------------- QFont fields

/** The full QFont::StyleStrategy set verified to compile through uic 5.15. */
export const STYLE_STRATEGIES = [
    'PreferDefault', 'PreferBitmap', 'PreferDevice', 'PreferOutline', 'ForceOutline',
    'PreferMatch', 'PreferQuality', 'PreferAntialias', 'NoAntialias',
    'NoSubpixelAntialias', 'PreferNoShaping',
];

/** Optional host-driven row: Qt 5's Font UI has no standalone weight row, so the
 * panel does not render it; applyFontField still accepts field 'weight' so a
 * host-side edit can reach the tag Designer itself writes. */
export const WEIGHT_ROW = { name: 'weight', label: 'Weight', kind: 'number', min: 0, max: 99 } as const;

/** All Designer `<font>` child tags uic 5.15 accepts (legacy antialiasing included). */
export const FONT_TAGS = ['family', 'pointsize', 'weight', 'italic', 'underline',
    'strikeout', 'bold', 'kerning', 'stylestrategy', 'antialiasing'] as const;

/** Aliases whose stale twin must disappear when `field` is written (verified uic order). */
export function fontStaleTags(field: string): string[] {
    if (field === 'bold') { return ['weight']; }
    if (field === 'weight') { return ['bold']; }
    if (field === 'stylestrategy') { return ['antialiasing']; }
    if (field === 'antialiasing') { return ['stylestrategy']; }
    return [];
}

/** Error message (an English L10N key) when `raw` cannot be written as `field`. */
export function validateFontField(field: string, raw: string): string | undefined {
    const value = raw.trim();
    if (field === 'family') {
        return value ? undefined : 'Font family must not be empty';
    }
    if (field === 'pointsize') {
        if (!/^\d+(\.\d+)?$/.test(value) || Number(value) <= 0) {
            return 'Point size must be a positive number';
        }
        return Number(value) > 32767 ? 'Point size is too large' : undefined;
    }
    if (field === 'weight') {
        return /^\d+$/.test(value) && Number(value) <= 99
            ? undefined : 'Font weight must be a whole number between 0 and 99';
    }
    if (field === 'stylestrategy') {
        return STYLE_STRATEGIES.includes(value)
            ? undefined : 'Antialiasing must be a QFont::StyleStrategy value';
    }
    if (['bold', 'italic', 'underline', 'strikeout', 'kerning'].includes(field)) {
        return value === 'true' || value === 'false'
            ? undefined : '{0} must be true or false';
    }
    return 'Unknown property field';
}

/** Non-blocking hint after a valid value (returned with the applied edit). */
export function fontFieldWarning(field: string, raw: string): string | undefined {
    if (field === 'pointsize' && /\./.test(raw)) {
        return 'uic drops the decimal part of this point size';
    }
    if (field === 'weight' && raw.trim() !== '0' && Number(raw) >= 75) {
        return 'The weight overrides bold on this widget';
    }
    return undefined;
}

/**
 * Options for the family row: the host-provided native catalog (catalog.fonts,
 * already delivered by the render host) plus the current value so an
 * uninstalled family in the file stays selectable. [] when the catalog is empty.
 */
export function fontFamilyOptions(catalog: readonly string[] | undefined, current: string): string[] {
    const list = [...(catalog ?? [])];
    if (current && !list.includes(current)) { list.push(current); }
    return list.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

// ---------------------------------------------------------------- XML write helpers

function indentOf(source: string, offset: number): string {
    const line = source.lastIndexOf('\n', offset - 1) + 1;
    return /^[ \t]*/.exec(source.slice(line))?.[0] ?? '';
}

/** Remove nodes line-wise (a node alone on its line takes the line with it). */
function dropNodes(source: string, nodes: XmlNode[]): string {
    let out = source;
    for (const node of [...nodes].sort((a, b) => b.start - a.start)) {
        let from = node.start;
        const lineStart = out.lastIndexOf('\n', from - 1) + 1;
        if (!out.slice(lineStart, from).trim()) { from = lineStart; }
        let to = node.end;
        const lineEnd = out.indexOf('\n', to);
        const rest = out.slice(to, lineEnd < 0 ? out.length : lineEnd);
        if (!rest.trim()) { to = lineEnd < 0 ? out.length : lineEnd + 1; }
        out = out.slice(0, from) + out.slice(to);
    }
    return out;
}

/** Same-name widgets moved; the nearest original line identifies the edited one. */
function findWidget(source: string, name: string, line: number): UiWidget | undefined {
    const root = parseXml(source);
    if (!root) { return undefined; }
    const sameName = indexUi(root).widgets.get(name) ?? [];
    return sameName.reduce<UiWidget | undefined>(
        (best, w) => (!best || Math.abs(w.line - line) < Math.abs(best.line - line) ? w : best), undefined);
}

function fontChildOf(widget: UiWidget, prop: string): { propNode: XmlNode, font: XmlNode } | undefined {
    const propNode = widget.props.get(prop)?.node;
    const font = propNode?.children[0];
    return propNode && font && font.tag === 'font' ? { propNode, font } : undefined;
}

/** Drop stale alias children (or the whole property when the font turns empty). */
function dropFontTags(source: string, widget: UiWidget, prop: string, tags: string[]): string {
    if (!tags.length) { return source; }
    const found = findWidget(source, widget.name, widget.line);
    const fontInfo = found ? fontChildOf(found, prop) : undefined;
    if (!fontInfo) { return source; }
    const removed = fontInfo.font.children.filter((c) => tags.includes(c.tag));
    if (!removed.length) { return source; }
    return dropNodes(source, removed.length === fontInfo.font.children.length
        ? [fontInfo.propNode] : removed);
}

/** Write one `<font>` child tag with a minimal diff (weight and family-safe path). */
function writeFontChild(source: string, widget: UiWidget, prop: string,
    tag: string, value: string): EditResult {
    const escaped = escapeXml(value);
    const info = fontChildOf(widget, prop);
    const propNode = widget.props.get(prop)?.node;
    if (propNode && !info) {
        return { error: 'The XML type of the property changed, refresh and try again' };
    }
    if (info) {
        const child = info.font.children.find((c) => c.tag === tag);
        if (child) {
            const opening = source.slice(child.start, child.openEnd);
            if (opening.endsWith('/>')) {
                return { text: source.slice(0, child.openEnd - 2) + '>' + escaped
                    + '</' + tag + '>' + source.slice(child.end) };
            }
            const close = source.lastIndexOf('</', child.end - 1);
            return close >= child.openEnd
                ? { text: source.slice(0, child.openEnd) + escaped + source.slice(close) }
                : { error: 'The XML of the property field is incomplete' };
        }
        const element = '<' + tag + '>' + escaped + '</' + tag + '>';
        const opening = source.slice(info.font.start, info.font.openEnd);
        if (opening.endsWith('/>')) {
            return { text: source.slice(0, info.font.openEnd - 2) + '>' + element
                + '</font>' + source.slice(info.font.end) };
        }
        const close = source.lastIndexOf('</', info.font.end - 1);
        if (close >= info.font.openEnd) {
            const indent = indentOf(source, info.font.start);
            const line = source.lastIndexOf('\n', close - 1) + 1;
            if (!source.slice(line, close).trim()) {
                return { text: source.slice(0, line) + indent + ' ' + element + '\n' + source.slice(line) };
            }
            return { text: source.slice(0, close) + element + source.slice(close) };
        }
        return { error: 'The XML of the compound property is incomplete' };
    }
    const indent = indentOf(source, widget.node.start) + ' ';
    const block = indent + '<property name="' + prop + '">\n'
        + indent + ' <font>\n'
        + indent + '  <' + tag + '>' + escaped + '</' + tag + '>\n'
        + indent + ' </font>\n'
        + indent + '</property>';
    const children = widget.node.children;
    const props = children.filter((c) => c.tag === 'property');
    if (props.length) {
        const anchor = props[props.length - 1];
        return { text: source.slice(0, anchor.end) + '\n' + block + source.slice(anchor.end) };
    }
    const firstNonProp = children.find((c) => c.tag !== 'attribute');
    if (firstNonProp) {
        const line = source.lastIndexOf('\n', firstNonProp.start - 1) + 1;
        const head = source.slice(line, firstNonProp.start);
        const body = head.trim() ? block.slice(indent.length) : block;
        return { text: source.slice(0, firstNonProp.start) + body + '\n' + head.trim()
            + source.slice(firstNonProp.start) };
    }
    const opening = source.slice(widget.node.start, widget.node.openEnd);
    if (opening.endsWith('/>')) {
        return { text: source.slice(0, widget.node.openEnd - 2) + '>\n' + block + '\n'
            + indentOf(source, widget.node.start) + '</' + widget.node.tag + '>'
            + source.slice(widget.node.openEnd) };
    }
    const closeIdx = source.lastIndexOf('</' + widget.node.tag + '>', widget.node.end - 1);
    return closeIdx >= widget.node.start
        ? { text: source.slice(0, closeIdx) + block + '\n' + source.slice(closeIdx) }
        : { error: 'Could not find an insertion point' };
}

/**
 * Write one font field (the panel's kind:'font' setProp path). Delegates to
 * uiXml.setCompoundField for the 8 fields it already knows, writes weight and
 * the extended stylestrategy values here, then removes the stale alias tag.
 */
export function applyFontField(source: string, widget: UiWidget, prop: string,
    field: string, raw: string, otherValues: Record<string, string>): EditResult & { warning?: string } {
    const value = raw.trim();
    const error = validateFontField(field, value);
    if (error) { return { error }; }
    let res: EditResult;
    if (field === 'weight') {
        res = writeFontChild(source, widget, prop, 'weight', value);
    } else if (field === 'stylestrategy' && !['PreferDefault', 'NoAntialias', 'PreferAntialias'].includes(value)) {
        res = writeFontChild(source, widget, prop, 'stylestrategy', value);
    } else {
        res = setCompoundField(source, widget, prop, 'font', field, raw, otherValues);
    }
    if (res.error || !res.text) { return res; }
    const warning = fontFieldWarning(field, value);
    return { text: dropFontTags(res.text, widget, prop, fontStaleTags(field)), warning };
}

/** Reset one font field, including the alias uiXml.resetProperty does not know. */
export function resetFontField(source: string, widget: UiWidget, prop: string,
    field: string): EditResult {
    const tags = [...fontStaleTags(field), field === 'antialiasing' ? 'stylestrategy' : field];
    return { text: dropFontTags(source, widget, prop, [...new Set(tags)]) };
}

// ---------------------------------------------------------------- QKeySequence glue

/** Normalize typed shortcut text to Qt PortableText ('' = clear). English messages. */
export function normalizeKeySequenceText(text: string): { text: string; error?: string; warning?: string } {
    return keyText.normalizeKeySequence(text);
}

/** uic puts shortcut strings into translate() unless notr="true" (verified). */
export function shortcutNeedsNotr(propName: string, meta: StringMeta): string | undefined {
    return propName === 'shortcut' && !meta.notr
        ? 'Shortcuts should not be translated (notr)' : undefined;
}

// ------------------------------------------------------------- QString translation

export interface StringMeta { notr: boolean; comment: string; id: string; }

function stringNode(prop: UiProp): XmlNode | undefined {
    return prop.kind === 'string' ? prop.node.children.find((c) => c.tag === 'string') : undefined;
}

/** The translation metadata Designer keeps on `<string notr comment id>`. */
export function readStringMeta(prop: UiProp): StringMeta {
    const attrs = stringNode(prop)?.attrs ?? {};
    return { notr: attrs.notr === 'true', comment: attrs.comment ?? '', id: attrs.id ?? '' };
}

function patchAttribute(tag: string, name: string, value: string | undefined): string {
    const pattern = new RegExp('\\s' + name + '\\s*=\\s*("[^"]*"|\'[^\']*\')');
    if (value === undefined) { return tag; }
    if (value === '') { return tag.replace(pattern, ''); }
    const escaped = escapeXml(value);
    return pattern.test(tag)
        ? tag.replace(pattern, (m, quote: string) => ' ' + name + '=' + quote[0] + escaped + quote[0])
        : tag.replace(/(\/?>)$/, ' ' + name + '="' + escaped + '"$1');
}

/**
 * Rewrite the `<string>` attributes in one splice (offsets of `prop` stay valid).
 * patch.notr: true writes notr="true", false removes it; comment/id: '' removes.
 */
export function applyStringMeta(source: string, prop: UiProp,
    patch: Partial<StringMeta>): EditResult {
    const node = stringNode(prop);
    if (!node) { return { error: 'This property has no string value to mark' }; }
    let tag = source.slice(node.start, node.openEnd);
    if (patch.notr !== undefined) { tag = patchAttribute(tag, 'notr', patch.notr ? 'true' : ''); }
    if (patch.comment !== undefined) { tag = patchAttribute(tag, 'comment', patch.comment); }
    if (patch.id !== undefined) { tag = patchAttribute(tag, 'id', patch.id); }
    if (tag === source.slice(node.start, node.openEnd)) { return {}; }
    return { text: source.slice(0, node.start) + tag + source.slice(node.openEnd) };
}

/** The webview only gets a textarea for STRUCTURED_KINDS; newlines need one too. */
export function stringNeedsMultiline(kind: string | undefined, value: string): boolean {
    return kind === 'string' && /[\r\n]/.test(value);
}
