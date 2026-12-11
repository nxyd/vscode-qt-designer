/**
 * Structured property editors for the inspector: QBrush / QColor, QPointF / QSizeF / QRectF,
 * QChar, QStringList and QUrl.
 *
 * Those properties used to be edited as a raw XML textarea (`<brush brushstyle=...>`), which is
 * exactly what Qt Designer never shows. This module turns one `PropRow` of such a kind into the
 * Designer style "summary + children" pair and writes a child edit back with a minimal diff, so
 * everything the edit does not touch (translation markers, gradient / texture payloads, list entry
 * attributes, unknown attributes) stays byte identical.
 *
 * The XML shapes are the ones Qt's `uic` reads and writes (Qt 5.15, ui4.cpp):
 *   <brush brushstyle="SolidPattern"><color alpha="255"><red>0</red><green>0</green><blue>0</blue></color></brush>
 *   <brush brushstyle="LinearGradientPattern"><gradient>...</gradient></brush>   (kept untouched)
 *   <brush brushstyle="TexturePattern"><texture>:/img.png</texture></brush>      (kept untouched)
 *   <color alpha="128"><red>255</red><green>0</green><blue>0</blue></color>
 *   <pointf><x>1.5</x><y>2</y></pointf>   <sizef><width>10</width><height>4</height></sizef>
 *   <rectf><x>0</x><y>0</y><width>10</width><height>4</height></rectf>
 *   <char><unicode>65</unicode></char>
 *   <stringlist><string>One</string><string notr="true">Two</string></stringlist>
 *   <url><string>https://example.com/</string></url>
 *
 * ------------------------------------------------------------------ integration (src/panel.ts)
 *
 * 1) Rows. In `buildPropRows`, next to the `COMPOUND_FIELDS` branch (same property lookup as the
 *    iconset branch, so `designerAttribute` properties resolve through `xml.attrs`):
 *
 *        if (isStructuredEditorKind(row.kind)) {
 *            return structuredEditorRows(row, (runtime[row.name]?.designerAttribute ? xml?.attrs : xmlProps)?.get(row.name),
 *                runtime[row.name]?.parts);
 *        }
 *
 *    The returned array is `[summary, ...children]`; the summary keeps the row name, so
 *    `resetProp` still removes the whole `<property>` through the existing `resetProperty` path
 *    (the children are `resettable: false`, Designer has no per-field reset either).
 *
 * 2) Field edits. In `applyPropertyEdit` (and `applyManyPropertyEdit`), BEFORE the
 *    `typeof msg.field === 'string'` compound branch:
 *
 *        } else if (isStructuredEditorKind(kind)) {
 *            const parts = widget?.properties?.[prop]?.parts;
 *            result = typeof msg.field === 'string'
 *                ? applyStructuredFieldEdit(text, xml, prop, kind, msg.field, value, parts)
 *                : applyStructuredValueEdit(text, xml, prop, kind, value);
 *
 *    Client message (unchanged `setProp` shape): `{ type:'setProp', path, prop, kind, value, field? }`.
 *    `field` is one of the field names below; without `field` the row itself was edited and
 *    `value` is the plain value of the kind (`url` text, `stringlist` text, `color` hex).
 *    Field names: brush `style|red|green|blue|alpha`, color `hex|red|green|blue|alpha`,
 *    pointf `x|y`, sizef `width|height`, rectf `x|y|width|height`, char `unicode|char`,
 *    stringlist `entry:<index>`.
 *
 * 3) Localization. `STRUCTURED_EDITOR_L10N_KEYS` must be appended to the `L10N_KEYS` array in
 *    `Panel.html()`, otherwise the webview bundle misses the new strings.
 *
 * ---------------------------------------------------------------- native values (helper)
 *
 * `HelperProp.parts` (`Record<string, string | number | boolean>`) is only a fallback for values
 * that are not (yet) stored in the .ui file, e.g. a brush inherited from the style. Keys:
 *   brush      { style, red, green, blue, alpha, hasGradient, texture }
 *   color      { red, green, blue, alpha }
 *   pointf     { x, y }        sizef { width, height }        rectf { x, y, width, height }
 *   char       { unicode }     stringlist { count }           url (the value is plain text already)
 * `style` is a Qt::BrushStyle name (`SolidPattern`, `DiagCrossPattern`, ...), the RGBA channels are
 * 0..255 numbers. The helper writes them; this module only reads them as a fallback.
 *
 * The module is pure logic (no `vscode` import at load time) so `test/structuredEditors.js` can
 * require the compiled file directly.
 */
import type { PropRow } from './panel';
import { escapeXml, parseXml } from './uiXml';
import type { EditResult, UiProp, UiWidget, XmlNode } from './uiXml';

/** Localization helper: `uiXml` style lazy require so the tests run without the vscode module. */
function localize(message: string, ...args: (string | number | boolean)[]): string {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const vscode = require('vscode') as typeof import('vscode');
        return vscode.l10n.t(message, ...args);
    } catch {
        // English fallback for the tests: same `{0}` substitution as vscode.l10n.t
        return message.replace(/\{(\d+)\}/g, (match, index: string) =>
            args[Number(index)] === undefined ? match : String(args[Number(index)]));
    }
}

/** Webview strings this module produces; merge into the panel's `L10N_KEYS`. */
export const STRUCTURED_EDITOR_L10N_KEYS: readonly string[] = [
    'X', 'Y', 'Width', 'Height',
    'Style', 'Hex color', 'Red', 'Green', 'Blue', 'Alpha', 'Gradient', 'Texture',
    'Unicode', 'Character', 'Entry {0}', '{0} (one entry per line)',
    'Brush style',
    '{0} has an invalid value', 'Unknown property field',
    'The XML type of the property changed, refresh and try again',
    'The XML of the property field is incomplete', 'Could not find an insertion point',
    'Unsupported property type {0} ({1})', 'This property field is not editable',
    'Enter a color as #RRGGBB or #AARRGGBB',
    'Enter a single UTF-16 character',
    'A gradient brush needs its gradient data; keep the current style or edit the .ui file in Qt Designer',
    'A texture brush needs its texture; keep the current style or edit the .ui file in Qt Designer',
];

export type StructuredEditorKind =
    'brush' | 'color' | 'pointf' | 'sizef' | 'rectf' | 'char' | 'stringlist' | 'url';

export const STRUCTURED_EDITOR_KINDS: readonly StructuredEditorKind[] = [
    'brush', 'color', 'pointf', 'sizef', 'rectf', 'char', 'stringlist', 'url',
];

export function isStructuredEditorKind(kind: unknown): kind is StructuredEditorKind {
    return typeof kind === 'string' && (STRUCTURED_EDITOR_KINDS as readonly string[]).indexOf(kind) >= 0;
}

/** `HelperProp.parts`: string | number | boolean values keyed by field name. */
export type StructuredNative = Record<string, string | number | boolean> | undefined;

/**
 * The 15 pattern styles Qt Designer offers for a brush (Qt::BrushStyle, NoBrush .. DiagCrossPattern).
 * The advanced styles (gradient, texture) are deliberately absent: this editor cannot create their
 * payload, so they are only ever displayed (the client keeps the current value selectable) and are
 * preserved byte for byte when the brush is edited in another field.
 */
export const BRUSH_STYLES: readonly string[] = [
    'NoBrush', 'SolidPattern',
    'Dense1Pattern', 'Dense2Pattern', 'Dense3Pattern', 'Dense4Pattern', 'Dense5Pattern',
    'Dense6Pattern', 'Dense7Pattern',
    'HorPattern', 'VerPattern', 'CrossPattern', 'BDiagPattern', 'FDiagPattern', 'DiagCrossPattern',
];

const GRADIENT_STYLES = ['LinearGradientPattern', 'RadialGradientPattern', 'ConicalGradientPattern'];
const TEXTURE_STYLE = 'TexturePattern';
/** Styles that need data this editor cannot create; accepted only when the brush already has it. */
const ADVANCED_BRUSH_STYLES = [...GRADIENT_STYLES, TEXTURE_STYLE];
const FLOAT_FIELDS: Record<'pointf' | 'sizef' | 'rectf', readonly string[]> = {
    pointf: ['x', 'y'],
    sizef: ['width', 'height'],
    rectf: ['x', 'y', 'width', 'height'],
};

interface Rgba { red: number; green: number; blue: number; alpha: number }

const DEFAULT_COLOR: Rgba = { red: 0, green: 0, blue: 0, alpha: 255 };

// ------------------------------------------------------------------------ XML helpers

function escapeXmlAttribute(value: string): string {
    return escapeXml(value).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function indentOf(source: string, offset: number): string {
    const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
    const m = /^[ \t]*/.exec(source.slice(lineStart, offset));
    return m ? m[0] : '';
}

function elementXml(tag: string, attrs: Record<string, string>, content: string): string {
    const attributes = Object.entries(attrs)
        .map(([key, value]) => ` ${key}="${escapeXmlAttribute(value)}"`).join('');
    return content ? `<${tag}${attributes}>${content}</${tag}>` : `<${tag}${attributes}/>`;
}

/** Serialize a parsed node back to XML (used when no source slice is available). */
function nodeToXml(node: XmlNode): string {
    const attributes = Object.entries(node.attrs)
        .map(([key, value]) => ` ${key}="${escapeXmlAttribute(value)}"`).join('');
    if (node.children.length === 0) {
        return node.text ? `<${node.tag}${attributes}>${escapeXml(node.text)}</${node.tag}>`
            : `<${node.tag}${attributes}/>`;
    }
    return `<${node.tag}${attributes}>${node.children.map(nodeToXml).join('')}</${node.tag}>`;
}

function then(result: EditResult, next: (text: string) => EditResult): EditResult {
    if (result.error || result.text === undefined) { return result; }
    return next(result.text);
}

function selfClosing(source: string, node: XmlNode): boolean {
    return source.slice(node.openEnd - 2, node.openEnd) === '/>';
}

/** Replace the text of an element, keeping its attributes (`<string notr="true">`). */
function setNodeText(source: string, node: XmlNode, text: string): EditResult {
    const escaped = escapeXml(text);
    if (selfClosing(source, node)) {
        return { text: source.slice(0, node.openEnd - 2) + '>' + escaped + '</' + node.tag + '>'
            + source.slice(node.end) };
    }
    const close = source.lastIndexOf('</', node.end - 1);
    if (close < node.openEnd) { return { error: localize('The XML of the property field is incomplete') }; }
    return { text: source.slice(0, node.openEnd) + escaped + source.slice(close) };
}

/** Replace the whole content of an element; `children` are complete elements. */
function writeChildren(source: string, parent: XmlNode, children: string[]): EditResult {
    const indent = indentOf(source, parent.start);
    const multiline = /[\r\n]/.test(source.slice(parent.start, parent.end));
    const content = children.length === 0 ? ''
        : multiline ? '\n' + children.map((child) => indent + '  ' + child).join('\n') + '\n' + indent
            : children.join('');
    if (selfClosing(source, parent)) {
        return { text: source.slice(0, parent.openEnd - 2) + '>' + content + '</' + parent.tag + '>'
            + source.slice(parent.end) };
    }
    const close = source.lastIndexOf('</', parent.end - 1);
    if (close < parent.openEnd) { return { error: localize('The XML of the property field is incomplete') }; }
    return { text: source.slice(0, parent.openEnd) + content + source.slice(close) };
}

/** Add one child element at the end of an element, leaving the existing children untouched. */
function appendChildElement(source: string, parent: XmlNode, element: string): string | undefined {
    if (selfClosing(source, parent)) {
        return source.slice(0, parent.openEnd - 2) + '>' + element + '</' + parent.tag + '>'
            + source.slice(parent.end);
    }
    const close = source.lastIndexOf('</', parent.end - 1);
    if (close < parent.openEnd) { return undefined; }
    const indent = indentOf(source, parent.start);
    const line = source.lastIndexOf('\n', close - 1) + 1;
    if (!source.slice(line, close).trim()) {
        return source.slice(0, line) + indent + ' ' + element + '\n' + source.slice(line);
    }
    return source.slice(0, close) + element + source.slice(close);
}

/** Set or add one attribute of an element (only the opening tag changes). */
function setNodeAttribute(source: string, node: XmlNode, name: string, value: string): EditResult {
    const opening = source.slice(node.start, node.openEnd);
    const escaped = escapeXmlAttribute(value);
    const pattern = new RegExp('(\\s' + name + '\\s*=\\s*)(["\'])(.*?)\\2');
    const updated = pattern.test(opening)
        ? opening.replace(pattern, (_match, prefix: string, quote: string) => prefix + quote + escaped + quote)
        : opening.replace(/(\/?>)$/, ' ' + name + '="' + escaped + '"$1');
    if (updated === opening) { return { text: source }; }
    return { text: source.slice(0, node.start) + updated + source.slice(node.openEnd) };
}

function replaceNode(source: string, node: XmlNode, xml: string): EditResult {
    return { text: source.slice(0, node.start) + xml + source.slice(node.end) };
}

/** Insert a complete `<property>` into a widget (same insertion points as `uiXml`). */
function insertProperty(
    source: string, widget: Pick<UiWidget, 'node'>, prop: string, valueXml: string,
): EditResult {
    const indent = indentOf(source, widget.node.start) + ' ';
    const replacement = `${indent}<property name="${prop}">\n${indent} ${valueXml}\n${indent}</property>`;
    const properties = widget.node.children.filter((child) => child.tag === 'property');
    if (properties.length > 0) {
        const anchor = properties[properties.length - 1];
        return { text: source.slice(0, anchor.end) + '\n' + replacement + source.slice(anchor.end) };
    }
    const firstNonAttribute = widget.node.children.find((child) => child.tag !== 'attribute');
    if (firstNonAttribute) {
        const stripped = replacement.startsWith(indent) ? replacement.slice(indent.length) : replacement;
        return { text: source.slice(0, firstNonAttribute.start) + stripped + '\n' + source.slice(firstNonAttribute.start) };
    }
    if (selfClosing(source, widget.node)) {
        return {
            text: source.slice(0, widget.node.openEnd - 2) + '>\n' + replacement + '\n'
                + indentOf(source, widget.node.start) + '</' + widget.node.tag + '>' + source.slice(widget.node.end),
        };
    }
    const close = source.lastIndexOf('</' + widget.node.tag + '>', widget.node.end - 1);
    if (close >= widget.node.start) {
        return { text: source.slice(0, close) + replacement + '\n' + source.slice(close) };
    }
    return { error: localize('Could not find an insertion point') };
}

// ------------------------------------------------------------------- value parsing

function nativeText(native: StructuredNative, key: string): string | undefined {
    const value = native?.[key];
    return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

function nativeNumber(native: StructuredNative, key: string, fallback: number): number {
    const value = Number(native?.[key]);
    return Number.isFinite(value) ? value : fallback;
}

function clampByte(value: number): number {
    return Math.max(0, Math.min(255, Math.round(value)));
}

/** Shortest round-trip decimal, never exponential: Qt reads back the same double. */
function formatNumber(value: number): string {
    if (!Number.isFinite(value) || Object.is(value, -0)) { return '0'; }
    const text = String(value);
    return /e/i.test(text) ? expandExponential(text) : text;
}

function expandExponential(text: string): string {
    const m = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text);
    if (!m) { return text; }
    const sign = m[1];
    const digits = m[2] + (m[3] ?? '');
    const point = m[2].length + Number(m[4]);
    let body: string;
    if (point <= 0) { body = '0.' + '0'.repeat(-point) + digits; }
    else if (point >= digits.length) { body = digits + '0'.repeat(point - digits.length); }
    else { body = digits.slice(0, point) + '.' + digits.slice(point); }
    body = body.includes('.') ? body.replace(/0+$/, '').replace(/\.$/, '') : body;
    return sign + body;
}

function parseDouble(text: string): number | undefined {
    const value = text.trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) { return undefined; }
    const number = Number(value);
    return Number.isFinite(number) ? number : undefined;
}

function parseByte(text: string): number | undefined {
    const value = text.trim();
    if (!/^\d{1,3}$/.test(value)) { return undefined; }
    const number = Number(value);
    return number <= 255 ? number : undefined;
}

function parseUnicode(text: string): number | undefined {
    const value = text.trim();
    if (!/^\d{1,5}$/.test(value)) { return undefined; }
    const number = Number(value);
    return number <= 0xffff ? number : undefined;
}

function parseCharText(text: string): number | undefined {
    if (text === '') { return 0; }
    return text.length === 1 ? text.charCodeAt(0) : undefined;
}

function parseHexColor(text: string): Rgba | undefined {
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(text.trim());
    if (!m) { return undefined; }
    const digits = m[1];
    if (digits.length === 3) {
        const [red, green, blue] = [...digits].map((digit) => parseInt(digit + digit, 16));
        return { red, green, blue, alpha: 255 };
    }
    const at = (index: number): number => parseInt(digits.slice(index, index + 2), 16);
    return digits.length === 6
        ? { red: at(0), green: at(2), blue: at(4), alpha: 255 }
        : { alpha: at(0), red: at(2), green: at(4), blue: at(6) };
}

function colorToHex(color: Rgba): string {
    const hex = (value: number): string => clampByte(value).toString(16).padStart(2, '0');
    const rgb = '#' + hex(color.red) + hex(color.green) + hex(color.blue);
    return color.alpha === 255 ? rgb : '#' + hex(color.alpha) + hex(color.red) + hex(color.green) + hex(color.blue);
}

function readColor(node: XmlNode | undefined, native: StructuredNative): Rgba {
    const text = node && node.children.length === 0 ? node.text.trim() : '';
    if (text.startsWith('#')) {
        const parsed = parseHexColor(text);
        if (parsed) { return parsed; }
    }
    const channel = (tag: 'red' | 'green' | 'blue', fallback: number): number => {
        const child = node?.children.find((candidate) => candidate.tag === tag);
        const value = child && child.text.trim() !== '' ? Number(child.text.trim()) : nativeNumber(native, tag, fallback);
        return clampByte(value);
    };
    const alphaText = node?.attrs.alpha?.trim();
    const alpha = alphaText ? Number(alphaText) : nativeNumber(native, 'alpha', DEFAULT_COLOR.alpha);
    return {
        red: channel('red', DEFAULT_COLOR.red),
        green: channel('green', DEFAULT_COLOR.green),
        blue: channel('blue', DEFAULT_COLOR.blue),
        alpha: clampByte(alpha),
    };
}

interface BrushState { style: string; color: Rgba; gradient?: XmlNode; texture?: XmlNode }

function readBrush(node: XmlNode | undefined, native: StructuredNative): BrushState {
    const style = node?.attrs.brushstyle ?? nativeText(native, 'style') ?? 'NoBrush';
    return {
        style,
        color: readColor(node?.children.find((candidate) => candidate.tag === 'color'), native),
        gradient: node?.children.find((candidate) => candidate.tag === 'gradient'),
        texture: node?.children.find((candidate) => candidate.tag === 'texture'),
    };
}

function readFloatFields(
    kind: 'pointf' | 'sizef' | 'rectf', node: XmlNode | undefined, native: StructuredNative,
): Record<string, string> {
    const values: Record<string, string> = {};
    for (const field of FLOAT_FIELDS[kind]) {
        const child = node?.children.find((candidate) => candidate.tag === field);
        const text = child?.text.trim();
        values[field] = text ? text : nativeText(native, field) ?? '0';
    }
    return values;
}

/** Entries from the .ui, or from the runtime value (`parts.entries`, a JSON array of strings). */
function readStringList(node: XmlNode | undefined, native: StructuredNative): string[] {
    if (node) {
        return node.children.filter((child) => child.tag === 'string').map((child) => child.text);
    }
    const entries = nativeText(native, 'entries');
    if (!entries) { return []; }
    try {
        const parsed: unknown = JSON.parse(entries);
        return Array.isArray(parsed) ? parsed.map((entry) => String(entry)) : [];
    } catch {
        return [];
    }
}

function readUrl(node: XmlNode | undefined, fallback: string): string {
    if (!node) { return fallback; }
    const string = node.children.find((child) => child.tag === 'string');
    if (string) { return string.text; }
    return node.children.length === 0 ? node.text : fallback;
}

function readChar(node: XmlNode | undefined, native: StructuredNative): number {
    const unicode = node?.children.find((child) => child.tag === 'unicode');
    const text = unicode?.text.trim();
    if (text) {
        const parsed = parseUnicode(text);
        if (parsed !== undefined) { return parsed; }
    }
    if (node && node.children.length === 0 && node.text) { return node.text.charCodeAt(0); }
    return parseUnicode(nativeText(native, 'unicode') ?? '') ?? 0;
}

// -------------------------------------------------------------------- value writing

function colorXml(color: Rgba, attrs: Record<string, string> = {}): string {
    return elementXml('color', { ...attrs, alpha: String(clampByte(color.alpha)) },
        `<red>${clampByte(color.red)}</red><green>${clampByte(color.green)}</green><blue>${clampByte(color.blue)}</blue>`);
}

function brushXml(style: string, color: Rgba, attrs: Record<string, string> = {}): string {
    const plain = GRADIENT_STYLES.indexOf(style) < 0 && style !== TEXTURE_STYLE;
    return elementXml('brush', { ...attrs, brushstyle: style }, plain ? colorXml(color) : '');
}

function floatXml(kind: 'pointf' | 'sizef' | 'rectf', values: Record<string, string>): string {
    return elementXml(kind, {}, FLOAT_FIELDS[kind].map((field) => `<${field}>${escapeXml(values[field] ?? '0')}</${field}>`).join(''));
}

function charXml(code: number): string {
    return elementXml('char', {}, `<unicode>${code}</unicode>`);
}

function urlXml(url: string): string {
    return elementXml('url', {}, elementXml('string', {}, url ? escapeXml(url) : ''));
}

function stringEntryXml(text: string, attrs: Record<string, string>): string {
    return elementXml('string', attrs, text ? escapeXml(text) : '');
}

function stringListXml(entries: string[]): string {
    return elementXml('stringlist', {}, entries.map((entry) => stringEntryXml(entry, {})).join(''));
}

/**
 * Rewrite the channels of a `<color>` element in one step: the inner content is replaced, the
 * attributes of the element (`alpha` and anything unknown) survive. Unknown children survive too.
 */
function writeColorElement(source: string, node: XmlNode, color: Rgba): EditResult {
    const extras = node.children
        .filter((child) => child.tag !== 'red' && child.tag !== 'green' && child.tag !== 'blue')
        .map(nodeToXml);
    const children = [
        `<red>${clampByte(color.red)}</red>`,
        `<green>${clampByte(color.green)}</green>`,
        `<blue>${clampByte(color.blue)}</blue>`,
        ...extras,
    ];
    // The attribute sits before the content, so it has to be written last (offsets stay valid).
    return then(writeChildren(source, node, children),
        (text) => setNodeAttribute(text, node, 'alpha', String(clampByte(color.alpha))));
}

function fieldLabel(field: string): string {
    switch (field) {
        case 'x': return 'X';
        case 'y': return 'Y';
        case 'width': return localize('Width');
        case 'height': return localize('Height');
        case 'red': return localize('Red');
        case 'green': return localize('Green');
        case 'blue': return localize('Blue');
        case 'alpha': return localize('Alpha');
        case 'style': return localize('Brush style');
        case 'hex': return localize('Hex color');
        case 'unicode': return localize('Unicode');
        case 'char': return localize('Character');
        default: return field;
    }
}

function invalid(field: string): EditResult {
    return { error: localize('{0} has an invalid value', fieldLabel(field)) };
}

function writeBrushField(
    source: string, widget: Pick<UiWidget, 'node' | 'props'>, prop: string, node: XmlNode | undefined,
    field: string, value: string, native: StructuredNative,
): EditResult {
    const brush = readBrush(node, native);
    if (field === 'style') {
        const known = BRUSH_STYLES.indexOf(value) >= 0 || ADVANCED_BRUSH_STYLES.indexOf(value) >= 0;
        if (!known) { return invalid('style'); }
        // A gradient / texture brush is only ever preserved, never invented from a style name.
        if (GRADIENT_STYLES.indexOf(value) >= 0 && !brush.gradient) {
            return { error: localize('A gradient brush needs its gradient data; keep the current style or edit the .ui file in Qt Designer') };
        }
        if (value === TEXTURE_STYLE && !brush.texture) {
            return { error: localize('A texture brush needs its texture; keep the current style or edit the .ui file in Qt Designer') };
        }
        if (!node) { return insertProperty(source, widget, prop, brushXml(value, brush.color)); }
        const plain = ADVANCED_BRUSH_STYLES.indexOf(value) < 0;
        if (selfClosing(source, node)) {
            return replaceNode(source, node, brushXml(value, brush.color, node.attrs));
        }
        // The color child is added first: appending keeps `node.start`/`node.openEnd` valid, while
        // rewriting the attribute would move every offset behind the opening tag.
        if (plain && !node.children.some((child) => child.tag === 'color')) {
            const inserted = appendChildElement(source, node, colorXml(brush.color));
            if (inserted === undefined) {
                return { error: localize('The XML of the property field is incomplete') };
            }
            return setNodeAttribute(inserted, node, 'brushstyle', value);
        }
        return setNodeAttribute(source, node, 'brushstyle', value);
    }
    if (field !== 'red' && field !== 'green' && field !== 'blue' && field !== 'alpha') {
        return { error: localize('Unknown property field') };
    }
    const number = parseByte(value);
    if (number === undefined) { return invalid(field); }
    const color: Rgba = { ...brush.color, [field]: number };
    if (!node) { return insertProperty(source, widget, prop, brushXml(brush.style, color)); }
    const colorNode = node.children.find((child) => child.tag === 'color');
    if (!colorNode) {
        const inserted = appendChildElement(source, node, colorXml(color));
        return inserted === undefined
            ? { error: localize('The XML of the property field is incomplete') } : { text: inserted };
    }
    if (field === 'alpha') { return setNodeAttribute(source, colorNode, 'alpha', String(number)); }
    const child = colorNode.children.find((candidate) => candidate.tag === field);
    return child ? setNodeText(source, child, String(number)) : writeColorElement(source, colorNode, color);
}

function writeColorField(
    source: string, widget: Pick<UiWidget, 'node' | 'props'>, prop: string, node: XmlNode | undefined,
    field: string, value: string, native: StructuredNative,
): EditResult {
    const current = readColor(node, native);
    if (field === 'hex') {
        const color = parseHexColor(value);
        if (!color) { return { error: localize('Enter a color as #RRGGBB or #AARRGGBB') }; }
        if (!node) { return insertProperty(source, widget, prop, colorXml(color)); }
        return writeColorElement(source, node, color);
    }
    if (field !== 'red' && field !== 'green' && field !== 'blue' && field !== 'alpha') {
        return { error: localize('Unknown property field') };
    }
    const number = parseByte(value);
    if (number === undefined) { return invalid(field); }
    const color: Rgba = { ...current, [field]: number };
    if (!node) { return insertProperty(source, widget, prop, colorXml(color)); }
    if (field === 'alpha') { return setNodeAttribute(source, node, 'alpha', String(number)); }
    const child = node.children.find((candidate) => candidate.tag === field);
    return child ? setNodeText(source, child, String(number)) : writeColorElement(source, node, color);
}

function writeFloatField(
    source: string, widget: Pick<UiWidget, 'node' | 'props'>, prop: string,
    kind: 'pointf' | 'sizef' | 'rectf', node: XmlNode | undefined, field: string, value: string,
    native: StructuredNative,
): EditResult {
    if (FLOAT_FIELDS[kind].indexOf(field) < 0) { return { error: localize('Unknown property field') }; }
    const number = parseDouble(value);
    if (number === undefined) { return invalid(field); }
    const text = formatNumber(number);
    if (!node) {
        return insertProperty(source, widget, prop, floatXml(kind, { ...readFloatFields(kind, node, native), [field]: text }));
    }
    const child = node.children.find((candidate) => candidate.tag === field);
    if (child) { return setNodeText(source, child, text); }
    const inserted = appendChildElement(source, node, `<${field}>${text}</${field}>`);
    return inserted === undefined
        ? { error: localize('The XML of the property field is incomplete') } : { text: inserted };
}

function writeStringListField(
    source: string, node: XmlNode | undefined, field: string, value: string,
): EditResult {
    const m = /^entry:(\d+)$/.exec(field);
    if (!m) { return { error: localize('Unknown property field') }; }
    const entries = node?.children.filter((child) => child.tag === 'string') ?? [];
    const index = Number(m[1]);
    const entry = entries[index];
    if (!node || !entry) { return { error: localize('The list entry no longer exists, refresh and try again') }; }
    return setNodeText(source, entry, value);
}

function writeStringList(
    source: string, widget: Pick<UiWidget, 'node' | 'props'>, prop: string, node: XmlNode | undefined,
    text: string,
): EditResult {
    const entries = decodeStringList(text);
    if (!node) { return insertProperty(source, widget, prop, stringListXml(entries)); }
    const previous = node.children.filter((child) => child.tag === 'string');
    const used = new Set<number>();
    // Keep `notr` (and any other attribute) of an entry that survived the edit, also after reordering.
    const children = entries.map((entry) => {
        const at = previous.findIndex((candidate, index) => !used.has(index) && candidate.text === entry);
        if (at < 0) { return stringEntryXml(entry, {}); }
        used.add(at);
        return stringEntryXml(entry, previous[at].attrs);
    });
    return writeChildren(source, node, children);
}

function writeCharField(
    source: string, widget: Pick<UiWidget, 'node' | 'props'>, prop: string, node: XmlNode | undefined,
    field: string, value: string, native: StructuredNative,
): EditResult {
    let code: number | undefined;
    if (field === 'unicode') { code = parseUnicode(value); }
    else if (field === 'char') { code = parseCharText(value); }
    else { return { error: localize('Unknown property field') }; }
    if (code === undefined) {
        return field === 'char' ? { error: localize('Enter a single UTF-16 character') } : invalid(field);
    }
    if (!node) {
        return insertProperty(source, widget, prop, charXml(code === undefined ? readChar(node, native) : code));
    }
    const unicode = node.children.find((child) => child.tag === 'unicode');
    if (unicode) { return setNodeText(source, unicode, String(code)); }
    const extras = node.children.map(nodeToXml);
    return writeChildren(source, node, [`<unicode>${code}</unicode>`, ...extras]);
}

function writeUrl(
    source: string, widget: Pick<UiWidget, 'node' | 'props'>, prop: string, node: XmlNode | undefined,
    url: string,
): EditResult {
    if (!node) { return insertProperty(source, widget, prop, urlXml(url)); }
    const string = node.children.find((child) => child.tag === 'string');
    if (string) { return setNodeText(source, string, url); }
    if (node.children.length === 0) { return setNodeText(source, node, url); }
    const inserted = appendChildElement(source, node, elementXml('string', {}, url ? escapeXml(url) : ''));
    return inserted === undefined
        ? { error: localize('The XML of the property field is incomplete') } : { text: inserted };
}

// ------------------------------------------------------------------- string list text

/**
 * One entry per line. `\n`, `\r` and `\\` are escapes, so an entry can contain a line break
 * without becoming two entries; a single empty entry is written as `\e`, an empty text is the
 * empty list. Adding, removing and reordering entries is therefore just adding, removing and
 * moving lines.
 */
export function encodeStringList(entries: string[]): string {
    return entries.map((entry) => entry === ''
        ? '\\e'
        : entry.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r')).join('\n');
}

export function decodeStringList(text: string): string[] {
    const normalized = text.replace(/\r\n?/g, '\n');
    if (normalized === '') { return []; }
    return normalized.split('\n').map((line) => {
        if (line === '\\e') { return ''; }
        return line.replace(/\\([\\nr])/g, (_match, escape: string) =>
            escape === 'n' ? '\n' : escape === 'r' ? '\r' : '\\');
    });
}

// ---------------------------------------------------------------------------- rows

interface ChildSpec {
    field: string;
    label: string;
    kind: string;
    value: string;
    options?: string[];
    min?: number;
    max?: number;
    editable?: boolean;
}

function childRow(row: PropRow, spec: ChildSpec): PropRow {
    return {
        name: row.name + '.' + spec.field,
        parent: row.name,
        prop: row.name,
        field: spec.field,
        label: spec.label,
        type: row.type,
        kind: spec.kind,
        value: spec.value,
        options: spec.options,
        min: spec.min,
        max: spec.max,
        indent: 1,
        editable: spec.editable !== false && row.editable && !row.disabled,
        disabled: row.disabled,
        modified: !!row.modified,
        resettable: false,
        declaringClass: row.declaringClass,
        section: row.section,
    };
}

function rgbaRows(row: PropRow, color: Rgba): PropRow[] {
    return (['red', 'green', 'blue', 'alpha'] as const).map((field) => childRow(row, {
        field, label: fieldLabel(field), kind: 'number', value: String(color[field]), min: 0, max: 255,
    }));
}

function brushSummary(brush: BrushState): string {
    if (brush.style === 'NoBrush') { return brush.style; }
    if (brush.texture) { return brush.style + ' ' + brush.texture.text.trim(); }
    if (brush.gradient) { return brush.style; }
    return brush.style + ' ' + colorToHex(brush.color);
}

function charSummary(code: number): string {
    const hex = 'U+' + code.toString(16).toUpperCase().padStart(4, '0');
    const printable = code >= 0x20 && code !== 0x7f && !(code >= 0xd800 && code <= 0xdfff);
    return printable ? `${hex} '${String.fromCharCode(code)}'` : hex;
}

/** The value element of a property: source slice, parsed node, or nothing (not in the .ui yet). */
function valueElement(row: PropRow, prop?: UiProp): { node?: XmlNode; raw: string } {
    const node = prop?.node.children[0];
    if (prop?.rawValue) { return { node, raw: prop.rawValue }; }
    if (node) { return { node, raw: nodeToXml(node) }; }
    const value = String(row.value ?? '').trim();
    if (!value.startsWith('<')) { return { raw: '' }; }
    return { node: parseXml(value, true) ?? undefined, raw: value };
}

/**
 * One structured `PropRow` -> `[summary, ...children]`, the shape Qt Designer's property sheet
 * shows: the summary row is read only and expandable, the children carry the editable fields.
 * `url` and `stringlist` are edited on the row itself (plain value / one entry per line).
 */
export function structuredEditorRows(
    row: PropRow, prop?: UiProp, native?: StructuredNative,
): PropRow[] {
    if (!isStructuredEditorKind(row.kind)) { return [row]; }
    const kind = row.kind;
    const { node, raw } = valueElement(row, prop);
    const summary: PropRow = { ...row, declared: undefined, resourcePath: undefined, multiline: false };
    if (row.mixed) {
        return [{ ...summary, editable: false, expandable: false }];
    }
    const editable = row.editable && !row.disabled;
    switch (kind) {
        case 'url': {
            return [{ ...summary, value: readUrl(node, raw || String(row.value ?? '')), editable, expandable: false }];
        }
        case 'stringlist': {
            const entries = readStringList(node, native);
            const children = entries.map((entry, index) => childRow(row, {
                field: `entry:${index}`, label: localize('Entry {0}', index + 1), kind: 'string', value: entry,
            }));
            return [{
                ...summary,
                value: encodeStringList(entries),
                label: localize('{0} (one entry per line)', row.label ?? row.name),
                editable,
                multiline: true,
                expandable: entries.length > 0,
            }, ...children];
        }
        case 'brush': {
            const brush = readBrush(node, native);
            const children: PropRow[] = [
                childRow(row, {
                    field: 'style', label: localize('Style'), kind: 'enum', value: brush.style,
                    options: [...BRUSH_STYLES],
                }),
                ...rgbaRows(row, brush.color),
            ];
            if (brush.gradient) {
                children.push(childRow(row, {
                    field: 'gradient', label: localize('Gradient'), kind: 'string',
                    value: brush.gradient.attrs.type ?? '', editable: false,
                }));
            }
            if (brush.texture) {
                children.push(childRow(row, {
                    field: 'texture', label: localize('Texture'), kind: 'string',
                    value: brush.texture.text.trim(), editable: false,
                }));
            }
            return [{ ...summary, value: brushSummary(brush), editable: false, expandable: true }, ...children];
        }
        case 'color': {
            const color = readColor(node, native);
            return [{
                ...summary, value: colorToHex(color), editable: false, expandable: true,
            }, childRow(row, {
                field: 'hex', label: localize('Hex color'), kind: 'string', value: colorToHex(color),
            }), ...rgbaRows(row, color)];
        }
        case 'char': {
            const code = readChar(node, native);
            return [{
                ...summary, value: charSummary(code), editable: false, expandable: true,
            }, childRow(row, {
                field: 'unicode', label: localize('Unicode'), kind: 'number', value: String(code), min: 0, max: 65535,
            }), childRow(row, {
                field: 'char', label: localize('Character'), kind: 'string',
                value: code === 0 ? '' : String.fromCharCode(code),
            })];
        }
        default: {
            const values = readFloatFields(kind, node, native);
            const children = FLOAT_FIELDS[kind].map((field) => childRow(row, {
                field, label: fieldLabel(field), kind: 'number', value: values[field],
            }));
            const value = kind === 'pointf' ? `${values.x}, ${values.y}`
                : kind === 'sizef' ? `${values.width}×${values.height}`
                    : `${values.x}, ${values.y} ${values.width}×${values.height}`;
            return [{ ...summary, value, editable: false, expandable: true }, ...children];
        }
    }
}

// --------------------------------------------------------------------------- edits

/**
 * Write one child field of a structured property. `source` and `widget` must come from the same
 * (fresh) parse, exactly like `setCompoundField`.
 */
export function applyStructuredFieldEdit(
    source: string, widget: Pick<UiWidget, 'node' | 'props'>, prop: string, kind: string,
    field: string, value: string, native?: StructuredNative,
): EditResult {
    if (!isStructuredEditorKind(kind)) {
        return { error: localize('Unsupported property type {0} ({1})', kind, prop) };
    }
    const node = widget.props.get(prop)?.node.children[0];
    if (node && node.tag !== kind) {
        return { error: localize('The XML type of the property changed, refresh and try again') };
    }
    switch (kind) {
        case 'brush': return writeBrushField(source, widget, prop, node, field, value, native);
        case 'color': return writeColorField(source, widget, prop, node, field, value, native);
        case 'pointf':
        case 'sizef':
        case 'rectf': return writeFloatField(source, widget, prop, kind, node, field, value, native);
        case 'char': return writeCharField(source, widget, prop, node, field, value, native);
        case 'stringlist': return writeStringListField(source, node, field, value);
        case 'url': return writeUrl(source, widget, prop, node, value);
    }
}

/**
 * Write the whole value of a structured property (the row itself was edited):
 * `url` plain text, `stringlist` one entry per line, `color` `#RRGGBB` / `#AARRGGBB`.
 */
export function applyStructuredValueEdit(
    source: string, widget: Pick<UiWidget, 'node' | 'props'>, prop: string, kind: string, value: string,
): EditResult {
    if (!isStructuredEditorKind(kind)) {
        return { error: localize('Unsupported property type {0} ({1})', kind, prop) };
    }
    const node = widget.props.get(prop)?.node.children[0];
    if (node && node.tag !== kind) {
        return { error: localize('The XML type of the property changed, refresh and try again') };
    }
    switch (kind) {
        case 'url': return writeUrl(source, widget, prop, node, value);
        case 'stringlist': return writeStringList(source, widget, prop, node, value);
        case 'color': return writeColorField(source, widget, prop, node, 'hex', value, undefined);
        case 'char': return writeCharField(source, widget, prop, node, 'char', value, undefined);
        default: return { error: localize('This property field is not editable') };
    }
}
