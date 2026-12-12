/**
 * settings.json diagnostics for the qtDesigner.* settings.
 *
 * Every value here is typed by hand, so a mistake is silent: the preview simply does not look
 * like the sheet, the canvas keeps its old colour, the resources are missing. This module reads
 * the open settings.json once and reports only mistakes that are certainly mistakes - a value
 * that cannot be a colour, a font spec the native helper cannot read, a path that cannot be
 * opened, a pasted setStyleSheet("...") wrapper, a rule that starts with a digit. Everything a
 * schema can check (booleans, the array type, the gridSize range) is left to VS Code's own
 * validation of package.json; whether a well formed style sheet matches any widget, whether a
 * style name exists and what Qt makes of the palette are left to the preview, which runs the
 * real Qt code. Nothing here starts Qt, nothing here executes a user supplied program and
 * nothing here edits a file.
 */
import * as fs from 'fs';
import * as path from 'path';

import type { Disposable, TextDocument, Uri, WorkspaceConfiguration } from 'vscode';

import type { StyleSheetIssue } from './render';

/** The setting the style sheet checks belong to; also the diagnostic code the user sees. */
const SETTING_KEY = 'qtDesigner.styleSheet';
const QMAKE_KEY = 'qtDesigner.qmakePath';
const EXTRA_RCC_KEY = 'qtDesigner.extraRcc';
const CANVAS_COLOR_KEY = 'qtDesigner.canvasColor';
const FONT_KEY = 'qtDesigner.font';
/** While typing, a settings.json is small; a short delay keeps the squiggles from flickering. */
const DEBOUNCE_MS = 300;
/** More than a few squiggles on one value only makes noise. */
const MAX_DIAGNOSTICS = 3;

/**
 * Every setting the one scan reads. The keys that only the manifest schema can check (the three
 * booleans, the array type, the gridSize range) are listed too: one list is the place a new
 * setting is added, and the scan stays a single pass over the document.
 */
export const SETTING_KEYS = [
    'qtDesigner.qmakePath',
    'qtDesigner.liveUpdate',
    'qtDesigner.autoDiscoverStyleResources',
    'qtDesigner.extraRcc',
    'qtDesigner.canvasColor',
    'qtDesigner.showGrid',
    'qtDesigner.gridSize',
    'qtDesigner.style',
    'qtDesigner.font',
    'qtDesigner.styleSheet',
    'qtDesigner.paletteFrom',
] as const;

/** One problem of one setting; the same shape the native helper reports for the style sheet. */
export type SettingIssue = StyleSheetIssue;

/** One problem of one setting, with the text range the squiggle covers. */
export interface SettingProblem extends SettingIssue {
    /** The setting the problem belongs to; also the diagnostic code. */
    key: string;
    /** Offset of the value token that is marked in the document. */
    start: number;
    end: number;
}

export interface StyleSheetSetting {
    /** The decoded value, exactly what VS Code hands to the extension. */
    value: string;
    /** Offset of the opening quote of the value in `text`. */
    start: number;
    /** Offset just past the closing quote of the value in `text`. */
    end: number;
}

/** What a JSONC value of a settings.json is, as far as the checks below need to know. */
export interface JsoncValue {
    kind: 'string' | 'number' | 'boolean' | 'null' | 'array' | 'object' | 'invalid';
    /** Offset of the first character of the value. */
    start: number;
    /** Offset just past the last character of the value. */
    end: number;
    /** The decoded text when `kind` is 'string'. */
    text?: string;
    /** The items when `kind` is 'array'. */
    items?: JsoncValue[];
    /** The value as it is written in the document. */
    raw: string;
}

/**
 * Locate `"qtDesigner.styleSheet": "..."` in the text of a settings.json and return the decoded
 * value together with the offsets of the value token (the squiggle range).
 *
 * The text is JSONC, so comments and trailing commas are allowed; keys and values are read with
 * the strict JSON string rules, so an escaped quote never ends a string and a key that only
 * appears inside another string is not mistaken for the setting. Only top level keys count (a
 * settings.json is flat); with duplicate keys the last one wins, like JSON.parse. A value that
 * is not a string, or a file without the setting, gives undefined.
 */
export function findStyleSheetSetting(text: string): StyleSheetSetting | undefined {
    const node = findSettingValues(text, [SETTING_KEY]).get(SETTING_KEY);
    if (!node || node.kind !== 'string') { return undefined; }
    return { value: node.text ?? '', start: node.start, end: node.end };
}

/**
 * The same scan for any number of settings: the top level keys of a JSONC settings.json, last
 * duplicate wins, a value that is not a string kept as it is (array, number, boolean) so that a
 * check can look inside it. A malformed document gives what could be read up to the mistake.
 */
export function findSettingValues(text: string, keys: readonly string[]): Map<string, JsoncValue> {
    const found = new Map<string, JsoncValue>();
    scanSettingValues(text, keys, (key, value) => { found.set(key, value); });
    return found;
}

/** One pass over the top level object, calling `visit` for every wanted key in document order. */
function scanSettingValues(text: string, keys: readonly string[],
    visit: (key: string, value: JsoncValue) => void): void {
    const wanted = new Set(keys);
    let i = skipTrivia(text, 0);
    if (text[i] !== '{') { return; }
    i = skipTrivia(text, i + 1);
    while (i < text.length && text[i] !== '}') {
        const key = readString(text, i);
        if (!key) { return; }
        i = skipTrivia(text, key.end);
        if (text[i] !== ':') { return; }
        const value = readValue(text, i + 1);
        if (!value) { return; }
        if (wanted.has(key.value)) { visit(key.value, value.value); }
        i = skipTrivia(text, value.end);
        if (text[i] !== ',') { break; }
        i = skipTrivia(text, i + 1);
    }
}

/** Whitespace, line comments and block comments. */
function skipTrivia(text: string, from: number): number {
    let i = from;
    while (i < text.length) {
        const c = text[i];
        if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\uFEFF') { i++; continue; }
        if (c === '/' && text[i + 1] === '/') {
            const nl = text.indexOf('\n', i);
            i = nl < 0 ? text.length : nl + 1;
            continue;
        }
        if (c === '/' && text[i + 1] === '*') {
            const close = text.indexOf('*/', i + 2);
            i = close < 0 ? text.length : close + 2;
            continue;
        }
        break;
    }
    return i;
}

/** A JSON string starting at `from` (the opening quote), decoded; undefined when it is broken. */
function readString(text: string, from: number): { value: string; end: number } | undefined {
    if (text[from] !== '"') { return undefined; }
    const end = stringEnd(text, from);
    if (end < 0) { return undefined; }
    try {
        const value: unknown = JSON.parse(text.slice(from, end));
        return typeof value === 'string' ? { value, end } : undefined;
    } catch {
        return undefined;
    }
}

/** Index past the closing quote of the string starting at `from`, -1 when it never closes. */
function stringEnd(text: string, from: number): number {
    let i = from + 1;
    while (i < text.length) {
        const c = text[i];
        if (c === '\\') { i += 2; continue; }
        if (c === text[from]) { return i + 1; }
        i++;
    }
    return -1;
}

/** One value of the top level object, with the offset just past it. */
function readValue(text: string, from: number): { value: JsoncValue; end: number } | undefined {
    const i = skipTrivia(text, from);
    if (i >= text.length) { return undefined; }
    const c = text[i];
    if (c === '"') {
        const s = readString(text, i);
        if (!s) { return undefined; }
        return { value: { kind: 'string', start: i, end: s.end, text: s.value, raw: text.slice(i, s.end) }, end: s.end };
    }
    if (c === '[') {
        const items: JsoncValue[] = [];
        let j = skipTrivia(text, i + 1);
        while (j < text.length && text[j] !== ']') {
            const item = readValue(text, j);
            if (!item) { break; }
            items.push(item.value);
            j = skipTrivia(text, item.end);
            if (text[j] !== ',') { break; }
            j = skipTrivia(text, j + 1);
        }
        const end = text[j] === ']' ? j + 1 : Math.max(j, i + 1);
        return { value: { kind: 'array', start: i, end, items, raw: text.slice(i, end) }, end };
    }
    if (c === '{') {
        const end = skipValue(text, i);
        return { value: { kind: 'object', start: i, end, raw: text.slice(i, end) }, end };
    }
    const scalar = readScalar(text, i);
    return scalar ? { value: scalar, end: scalar.end } : undefined;
}

/** A number, true/false, null, or something that is not JSON at all. */
function readScalar(text: string, from: number): JsoncValue | undefined {
    let i = from;
    while (i < text.length && !/[\s,{}[\]]/.test(text[i])) { i++; }
    if (i === from) { return undefined; }
    const raw = text.slice(from, i);
    const kind: JsoncValue['kind'] = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw) ? 'number'
        : raw === 'true' || raw === 'false' ? 'boolean'
            : raw === 'null' ? 'null' : 'invalid';
    return { kind, start: from, end: i, raw };
}

/** Skip a nested object value (a settings.json object is never checked here). */
function skipValue(text: string, from: number): number {
    let i = from;
    let depth = 0;
    while (i < text.length) {
        const skipped = skipTrivia(text, i);
        if (skipped !== i) { i = skipped; continue; }
        const c = text[i];
        if (c === '"') {
            const end = stringEnd(text, i);
            if (end < 0) { return text.length; }
            i = end;
            continue;
        }
        if (c === '{' || c === '[') { depth++; i++; continue; }
        if (c === '}' || c === ']') {
            if (!depth) { return i; }
            depth--; i++; continue;
        }
        if (c === ',' && !depth) { return i; }
        i++;
    }
    return i;
}

// ------------------------------------------------------------------ style sheet

/**
 * Checks that need no file system: the value as the user pasted it. This mirrors the structure
 * check of the native helper (styleSheetStructureIssues in helper/qtui-render.cpp) so that
 * settings.json and the preview report the same problem with the same words, and so that both
 * stay quiet about everything that is not a certain mistake: ordinary url("..."), a font-family
 * with quotes, a valid rule that simply matches no widget.
 */
export function styleSheetTextIssues(value: string): StyleSheetIssue[] {
    const text = value.trim();
    const issues: StyleSheetIssue[] = [];
    if (!text) { return issues; }
    // The whole sheet kept the quotes of setStyleSheet("..."): one unknown selector, ignored
    const first = text[0];
    if ((first === '"' || first === "'") && text.length >= 2 && text[text.length - 1] === first) {
        issues.push({ code: 'quotedWrapper' });
    }
    // A pasted C++ call, but only where one can really start: at the beginning of the sheet
    // (leading comments allowed) and with an optional receiver such as qApp-> / ui->button->
    const head = text.replace(/^(?:\s+|\/\*[\s\S]*?\*\/)*/, '');
    if (/^(?:[A-Za-z_]\w*(?:::\w+)?\s*(?:\([^()]*\)\s*)?(?:->|\.)\s*)*setStyleSheet\s*\(/.test(head)) {
        issues.push({ code: 'setStyleSheetCall' });
    }
    // Comments and quoted values are masked in one pass: a "/*" inside a string must not eat the
    // real braces after it, and a brace inside either of them is text, not structure
    const scan = text.replace(/\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, ' ');
    let depth = 0;
    let unexpected = false;
    for (const c of scan) {
        if (c === '{') { depth++; }
        else if (c === '}') {
            if (depth === 0) { unexpected = true; } else { depth--; }
        }
    }
    if (unexpected) { issues.push({ code: 'unexpectedBrace' }); }
    if (depth > 0) { issues.push({ code: 'unclosedBrace' }); }
    // A widget selector can only start with a letter, '_', '-' or '*'. "1QCheckBox { }" is not a
    // selector Qt can read, and Qt may then reject the whole sheet - a certain mistake, so it is
    // reported. Only a literal selector at the start of a rule is judged: strings and comments are
    // masked, so #id, [attr], a quoted "1Q" value and a font family in quotes are never touched.
    const selector = digitSelectorIssue(scan);
    if (selector) { issues.push({ code: 'invalidSelector', detail: selector }); }
    // url( without a closing ) at all: Qt drops the declaration. The scan stops at the closing
    // brace of the rule, exactly like the helper reads the declaration: a ')' behind it belongs
    // to the next rule and must not close this url(.
    const urlOpen = /url\(\s*/gi;
    let open: RegExpExecArray | null;
    while ((open = urlOpen.exec(scan)) !== null) {
        let level = 1;
        let i = open.index + open[0].length;
        let closed = false;
        for (; i < scan.length; i++) {
            if (scan[i] === '}') { break; }
            if (scan[i] === '(') { level++; }
            else if (scan[i] === ')' && --level === 0) { closed = true; break; }
        }
        if (!closed) { issues.push({ code: 'unclosedUrl' }); break; }
        urlOpen.lastIndex = i + 1;
    }
    return issues;
}

/** The selector list in front of a `{` at depth 0, when one of its selectors starts with a digit. */
function digitSelectorIssue(scan: string): string | undefined {
    let prelude = '';
    let depth = 0;
    for (const c of scan) {
        if (c === '{') {
            if (depth === 0) {
                const bad = digitSelector(prelude);
                if (bad) { return bad; }
                prelude = '';
            }
            depth++;
            continue;
        }
        if (c === '}') {
            if (depth > 0) { depth--; }
            if (depth === 0) { prelude = ''; }
            continue;
        }
        if (depth === 0) { prelude += c; }
    }
    return undefined;
}

/** The first comma (or semicolon) separated selector that starts with a digit. */
function digitSelector(prelude: string): string | undefined {
    for (const part of prelude.split(/[,;]/)) {
        const match = /^\d[\w-]*/.exec(part.trim());
        if (match) { return match[0].slice(0, 40); }
    }
    return undefined;
}

/**
 * A value that is nothing but complete CSS comments: one or more of them, only whitespace between.
 * Such a value is sheet text, never a file name, however much it looks like one.
 */
const COMMENT_ONLY = /^(?:\s*\/\*[\s\S]*?\*\/)+\s*$/;

/**
 * Whether a `qtDesigner.styleSheet` value names a file instead of holding the sheet text.
 *
 * One predicate for both readers - the settings.json diagnostics (styleSheetPathIssue below) and
 * the preview (lookConfig in panel.ts) - so a value can never be a path in one place and sheet
 * text in the other. A path is a trimmed, non empty value without a brace or a semicolon (a real
 * sheet has at least one of them) that is absolute, starts with a Windows drive letter, carries a
 * directory separator or ends with an extension: `themes/dark`, `dark.txt` and `C:\themes\dark.qss`
 * are files, `color: red` and `QCheckBox { color: red; }` are sheet text.
 *
 * A value that is nothing but complete comments, or a single url(...) token, names no file at all,
 * and a colon that is not a drive letter starts a declaration rather than a file name. Pure: no
 * file system, no VS Code.
 */
export function looksLikeStyleSheetPath(value: string): boolean {
    const raw = value.trim();
    if (!raw) { return false; }
    // Sheet text that only looks like a path: a comment-only sheet, or a url(...) token
    if (COMMENT_ONLY.test(raw) || /^url\s*\(/i.test(raw)) { return false; }
    if (/[{};]/.test(raw)) { return false; }
    // An absolute path and a Windows drive letter are paths on every host
    if (path.isAbsolute(raw) || /^[a-zA-Z]:[\\/]/.test(raw)) { return true; }
    // "color: red" is a declaration, not a file name (a drive letter was handled above)
    if (raw.includes(':')) { return false; }
    return /[\\/]/.test(raw) || /\.[A-Za-z0-9]+$/.test(raw);
}

/**
 * The file check for a value that is a path, not sheet text (looksLikeStyleSheetPath decides
 * that). Parentheses are allowed: "Program Files (x86)" is a folder like any other. `base` is the
 * folder a relative path is resolved against, undefined when it cannot be resolved safely: then
 * nothing is reported rather than a path of the wrong folder.
 */
export function styleSheetPathIssue(value: string, base: string | undefined): StyleSheetIssue | undefined {
    const raw = value.trim();
    if (!raw || !looksLikeStyleSheetPath(raw)) { return undefined; }
    const absolute = path.isAbsolute(raw);
    let file = raw;
    if (!absolute) {
        if (!base) { return undefined; }
        file = path.resolve(base, raw);
    }
    let stat: fs.Stats | undefined;
    try { stat = fs.statSync(file); } catch { stat = undefined; }
    if (!stat) { return { code: 'missingPath', detail: file }; }
    if (!stat.isFile()) { return { code: 'notFile', detail: file }; }
    try { fs.accessSync(file, fs.constants.R_OK); } catch { return { code: 'readFailed', detail: file }; }
    return undefined;
}

/** The sheet checks plus the file check, in the order the user reads them. */
export function styleSheetIssues(value: string, base: string | undefined): StyleSheetIssue[] {
    const text = styleSheetTextIssues(value);
    // A value that is not sheet text at all (quoted wrapper, pasted C++) is reported as it is:
    // a file check on top would only add a second, misleading message
    if (text.length) { return text; }
    const pathIssue = styleSheetPathIssue(value, base);
    return pathIssue ? [pathIssue] : [];
}

// ------------------------------------------------------------------ qmakePath

/**
 * qtDesigner.qmakePath: empty means "find qmake on PATH" and is never a mistake. The setting is
 * documented as the full path of qmake (package.nls.json), so a relative value is a certain
 * mistake and is reported as such: the runtime hands the value to the toolchain as it is, which
 * resolves it against the working directory of the extension host - a folder this static check
 * cannot know. Resolving a relative value against the workspace folder here would therefore
 * check a different file than the one that runs, and could stay silent about a broken setting.
 * A value is only looked at, never run: an absolute path that cannot be opened, that is a folder
 * or that cannot be executed would fail the build with a message far away from the typo. The file
 * name is not checked - a renamed or wrapped qmake is a valid qmake.
 */
export function qmakePathIssues(value: string): SettingIssue[] {
    const raw = value.trim();
    if (!raw) { return []; }
    if (!path.isAbsolute(raw)) { return [{ code: 'qmakeAbsolute', detail: raw }]; }
    let stat: fs.Stats | undefined;
    try { stat = fs.statSync(raw); } catch { stat = undefined; }
    if (!stat) { return [{ code: 'qmakeMissing', detail: raw }]; }
    if (!stat.isFile()) { return [{ code: 'qmakeNotFile', detail: raw }]; }
    try { fs.accessSync(raw, fs.constants.X_OK); } catch { return [{ code: 'qmakeNotExecutable', detail: raw }]; }
    return [];
}

// ------------------------------------------------------------------ extraRcc

/**
 * One entry of qtDesigner.extraRcc. The renderer registers a .qrc (compiled with rcc first) or an
 * already compiled .rcc; anything else is silently ignored there, which is exactly the mistake
 * worth reporting. An absolute path is fine, a relative one belongs to the folder of the
 * settings.json (the folder that owns the .vscode directory).
 */
export function extraRccEntryIssues(value: string, base: string | undefined): SettingIssue[] {
    const raw = value.trim();
    if (!raw) { return [{ code: 'rccEmpty' }]; }
    if (!/\.(?:qrc|rcc)$/i.test(raw)) { return [{ code: 'rccExtension', detail: raw }]; }
    const absolute = path.isAbsolute(raw);
    if (!absolute && !base) { return []; }
    const file = absolute ? raw : path.resolve(base!, raw);
    let stat: fs.Stats | undefined;
    try { stat = fs.statSync(file); } catch { stat = undefined; }
    if (!stat) { return [{ code: 'rccMissing', detail: file }]; }
    if (!stat.isFile()) { return [{ code: 'rccNotFile', detail: file }]; }
    try { fs.accessSync(file, fs.constants.R_OK); } catch { return [{ code: 'rccUnreadable', detail: file }]; }
    return [];
}

// ------------------------------------------------------------------ font

export interface FontSpec {
    /** The family as the native helper reads it (trimmed, empty when the setting has none). */
    family: string;
    /** The point size; 0 when the setting has none, which keeps the default size of the app. */
    pointSize: number;
}

/**
 * Read `family[,pointSize]` exactly like the native helper does (helper/qtui-render.cpp, the
 * `--font` argument): split on the first comma, trim both halves, and read the size with the
 * rules of QString::toInt - a whole number only, so "12.5" and "12pt" fall back to the default
 * size. A family alone is valid and keeps the default size. Pure: no Qt, no file system.
 */
export function parseFontSpec(value: string): FontSpec {
    const parts = value.split(',');
    const family = (parts[0] ?? '').trim();
    const size = (parts[1] ?? '').trim();
    const number = /^[+-]?\d+$/.test(size) ? Number.parseInt(size, 10) : 0;
    return { family, pointSize: number > 0 && Number.isFinite(number) ? number : 0 };
}

/**
 * qtDesigner.font: only the syntax the helper can read is accepted. Empty means the Qt default
 * font and is never a mistake; a family alone is valid. A quoted family never matches an installed
 * font, a size that is not a positive whole number of points silently falls back to the default
 * size, and a non empty third part is ignored by the helper.
 */
export function fontSpecIssues(value: string): SettingIssue[] {
    const raw = value.trim();
    if (!raw) { return []; }
    const issues: SettingIssue[] = [];
    const parts = raw.split(',');
    const family = parts[0].trim();
    if (!family) {
        issues.push({ code: 'fontFamily' });
    } else if (/^["']|["']$/.test(family)) {
        issues.push({ code: 'fontFamilyQuoted', detail: family });
    }
    // Only a non empty part after the size is ignored by the helper: "Arial,10," and "Arial,10, "
    // are the same setting as "Arial,10" and must stay quiet
    const extra = parts.slice(2);
    if (extra.some((part) => part.trim())) {
        issues.push({ code: 'fontParts', detail: extra.join(',').trim() });
    }
    if (parts.length >= 2) {
        const size = parts[1].trim();
        if (!size) {
            issues.push({ code: 'fontSizeMissing' });
        } else if (!/^[+]?\d+$/.test(size) || Number.parseInt(size, 10) <= 0) {
            issues.push({ code: 'fontSize', detail: size });
        }
    }
    return issues;
}

// ------------------------------------------------------------------ canvasColor

/**
 * The CSS named colours (the SVG names Qt knows too) plus the keywords that are a colour value.
 * A light list is enough: it is only used to recognise a typo, never to prove that a value is a
 * colour, and a name that is missing here is reported as unknown rather than silently accepted.
 */
const NAMED_COLORS = new Set((
    'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet '
    + 'brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan '
    + 'darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen '
    + 'darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey '
    + 'darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite '
    + 'forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew '
    + 'hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue '
    + 'lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon '
    + 'lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen '
    + 'linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen '
    + 'mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose '
    + 'moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen '
    + 'paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red '
    + 'rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue '
    + 'slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white '
    + 'whitesmoke yellow yellowgreen transparent currentcolor inherit initial unset revert revert-layer'
).split(' '));

/**
 * The CSS system colours: a browser resolves them against the user's theme, so they are valid in
 * the style attribute the canvas colour is pasted into and must not be reported as unknown.
 * The second line is the deprecated set CSS still accepts.
 */
const SYSTEM_COLORS = new Set((
    'accentcolor accentcolortext activetext buttonborder buttonface buttontext canvas canvastext '
    + 'field fieldtext graytext highlight highlighttext linktext mark marktext selecteditem '
    + 'selecteditemtext visitedtext '
    + 'activeborder activecaption appworkspace background buttonhighlight buttonshadow captiontext '
    + 'inactiveborder inactivecaption inactivecaptiontext infobackground infotext menu menutext '
    + 'scrollbar threeddarkshadow threedface threedhighlight threedlightshadow threedshadow window '
    + 'windowframe windowtext'
).split(' '));

/** The functions that produce a colour value; anything else in front of a "(" is a typo. */
const COLOR_FUNCTIONS = new Set([
    'rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color', 'color-mix',
    'light-dark', 'device-cmyk', 'var', 'env', 'calc', 'min', 'max', 'clamp',
]);

/**
 * qtDesigner.canvasColor is pasted into the webview as `--qtui-canvas:<value>`, so only a single
 * CSS colour is usable there. This reports the mistakes that are certainly mistakes - a pasted
 * declaration ("color: red"), a broken hex, a misspelled name or function, a quote that would
 * break out of the attribute - and accepts everything that could be a colour, including the
 * syntax this list does not know in detail. It is not a CSS validator and never claims to be.
 * Pure: no DOM, no Qt.
 */
export function canvasColorIssue(value: string): SettingIssue | undefined {
    const raw = value.trim();
    if (!raw) { return undefined; }
    // A colon is a declaration, a quote breaks out of the style attribute, a brace or a semicolon
    // is a second declaration: none of them can be a colour
    if (/["'{};:!]/.test(raw) || /[\r\n]/.test(raw)) { return { code: 'colorSyntax', detail: raw }; }
    if (raw.startsWith('#')) {
        return /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(raw)
            ? undefined : { code: 'colorHex', detail: raw };
    }
    const call = /^([A-Za-z][A-Za-z0-9-]*)\(([\s\S]*)\)$/.exec(raw);
    if (call) {
        const name = call[1].toLowerCase();
        if (!COLOR_FUNCTIONS.has(name)) { return { code: 'colorFunction', detail: call[1] }; }
        const inner = call[2];
        if (!balancedParens(inner)) { return { code: 'colorSyntax', detail: raw }; }
        if (name === 'var' && !/^\s*--[A-Za-z0-9_-]+/.test(inner)) {
            return { code: 'colorSyntax', detail: raw };
        }
        return undefined;
    }
    if (/^[A-Za-z][A-Za-z0-9-]*$/.test(raw)) {
        const name = raw.toLowerCase();
        return NAMED_COLORS.has(name) || SYSTEM_COLORS.has(name) ? undefined : { code: 'colorName', detail: raw };
    }
    return { code: 'colorSyntax', detail: raw };
}

/** Whether the parentheses inside an already opened call are balanced. */
function balancedParens(text: string): boolean {
    let level = 0;
    for (const c of text) {
        if (c === '(') { level++; }
        else if (c === ')') { if (--level < 0) { return false; } }
    }
    return level === 0;
}

// ------------------------------------------------------------------ showGrid

/**
 * qtDesigner.showGrid decides no pixel Qt draws (the webview paints the dots), but it still comes
 * out of a hand-typed settings.json where `"false"`, `0` or `"0"` are common mistakes for a
 * boolean - and `false` must never be read as "unset". Only those four spellings mean off;
 * everything else, including a missing key, null or a stray object, keeps the grid on like the
 * schema default. One reader for the render payload and the saved-change path (applyCanvasSettings
 * in panel.ts), so the two can never disagree about what the setting says.
 * Pure apart from the settings object it is handed.
 */
export function configuredShowGrid(cfg: Pick<WorkspaceConfiguration, 'get'>): boolean {
    const value = cfg.get<unknown>('showGrid', true);
    if (value === false || value === 0) { return false; }
    if (typeof value === 'string') {
        const text = value.trim().toLowerCase();
        return !(text === 'false' || text === '0');
    }
    return true;
}

// ------------------------------------------------------------------ report

/**
 * Every static problem of the settings in the text of a settings.json, in one pass. `base` is the
 * folder a relative path is resolved against (the folder that owns the .vscode directory), or
 * undefined when it cannot be resolved safely - then only the checks that need no folder run. It
 * is only used by the settings that accept a relative path (styleSheet, extraRcc): qmakePath is
 * a full path, so a relative value is reported instead of being resolved.
 * Pure apart from reading the file system: no VS Code API, so it is the same in a test.
 */
export function settingsProblems(text: string, base: string | undefined): SettingProblem[] {
    const values = findSettingValues(text, SETTING_KEYS);
    const problems: SettingProblem[] = [];
    const report = (key: string, node: JsoncValue, issues: SettingIssue[],
        start = node.start, end = node.end): void => {
        for (const issue of issues) { problems.push({ key, code: issue.code, detail: issue.detail, start, end }); }
    };
    const sheet = values.get(SETTING_KEY);
    if (sheet?.kind === 'string') { report(SETTING_KEY, sheet, styleSheetIssues(sheet.text ?? '', base)); }
    const qmake = values.get(QMAKE_KEY);
    if (qmake?.kind === 'string') { report(QMAKE_KEY, qmake, qmakePathIssues(qmake.text ?? '')); }
    const font = values.get(FONT_KEY);
    if (font?.kind === 'string') { report(FONT_KEY, font, fontSpecIssues(font.text ?? '')); }
    const canvas = values.get(CANVAS_COLOR_KEY);
    if (canvas?.kind === 'string') {
        const issue = canvasColorIssue(canvas.text ?? '');
        if (issue) { report(CANVAS_COLOR_KEY, canvas, [issue]); }
    }
    const rcc = values.get(EXTRA_RCC_KEY);
    if (rcc?.kind === 'array') {
        for (const item of rcc.items ?? []) {
            // a non string entry is a type mistake, and the manifest schema already marks it
            if (item.kind !== 'string') { continue; }
            report(EXTRA_RCC_KEY, rcc, extraRccEntryIssues(item.text ?? '', base), item.start, item.end);
        }
    }
    // qtDesigner.style and qtDesigner.paletteFrom are style names: whether Qt has one is decided
    // by the runtime (the helper lists the styles it really has), so no name list lives here.
    // liveUpdate, showGrid, autoDiscoverStyleResources, the array type and the gridSize range are
    // checked by the schema in package.json.
    return problems;
}

/**
 * The user facing text of one issue. The codes and the wording of the style sheet are the ones
 * the preview already uses (styleSheetWarningText in panel.ts), so the same problem reads the
 * same in settings.json and in the warning strip of the preview.
 */
export function settingIssueText(key: string, issue: SettingIssue): string {
    const detail = issue.detail ?? '';
    switch (issue.code) {
        case 'qmakeAbsolute':
            return localize('qtDesigner.qmakePath needs the full path to the qmake file, not a relative one: {0}', detail);
        case 'qmakeMissing':
            return localize('The qmake path does not exist: {0}', detail);
        case 'qmakeNotFile':
            return localize('The qmake path is not a file: {0}', detail);
        case 'qmakeNotExecutable':
            return localize('The qmake file cannot be executed: {0}', detail);
        case 'rccEmpty':
            return localize('An empty entry in qtDesigner.extraRcc is ignored, remove it or name a .qrc or .rcc file');
        case 'rccExtension':
            return localize('Only .qrc and .rcc files are supported in qtDesigner.extraRcc: {0}', detail);
        case 'rccMissing':
            return localize('Resource file not found: {0}', detail);
        case 'rccNotFile':
            return localize('The resource path is not a file: {0}', detail);
        case 'rccUnreadable':
            return localize('The resource file could not be read: {0}', detail);
        case 'fontFamily':
            return localize('The font setting needs a family name, like "Segoe UI,10"');
        case 'fontFamilyQuoted':
            return localize('The font family must not be quoted, write it without quotes: {0}', detail);
        case 'fontParts':
            return localize('Only "family,pointSize" is supported in qtDesigner.font, this part is ignored: {0}', detail);
        case 'fontSize':
            return localize('The font size must be a positive whole number of points, not {0}', detail);
        case 'fontSizeMissing':
            return localize('The font size after the comma is missing, use family,10');
        case 'colorHex':
            return localize('This is not a valid hex colour: {0}', detail);
        case 'colorName':
            return localize('Unknown colour name: {0}', detail);
        case 'colorFunction':
            return localize('Unknown colour function: {0}', detail);
        case 'colorSyntax':
            return localize('This is not a colour: {0}', detail);
        default:
            // the style sheet codes (and their wording) are the ones of the preview
            return key === SETTING_KEY
                ? styleSheetIssueText(issue)
                : (detail ? `${issue.code}: ${detail}` : issue.code);
    }
}

/** The user facing text of one style sheet issue. */
export function styleSheetIssueText(issue: StyleSheetIssue): string {
    const detail = issue.detail ?? '';
    switch (issue.code) {
        case 'missingPath':
            return localize('Style sheet file not found: {0}', detail);
        case 'notFile':
            return localize('The style sheet path is not a file: {0}', detail);
        case 'readFailed':
            return localize('The style sheet file could not be read: {0}', detail);
        case 'quotedWrapper':
            return localize('The whole style sheet is wrapped in quotes, Qt ignores it. Paste the text without the outer quotes of setStyleSheet("...")');
        case 'setStyleSheetCall':
            return localize('The style sheet looks like C++ code (setStyleSheet(...)), paste only the sheet text');
        case 'unclosedBrace':
            return localize('The style sheet has a rule that is never closed with }');
        case 'unexpectedBrace':
            return localize('The style sheet has a } without a matching {');
        case 'unclosedUrl':
            return localize('The style sheet has an unclosed url(');
        case 'invalidSelector':
            return localize('The widget selector {0} starts with a digit and can prevent Qt from parsing the style sheet. Use a class name such as QCheckBox', detail);
        default:
            return detail ? `${issue.code}: ${detail}` : issue.code;
    }
}

function localize(message: string, ...args: (string | number | boolean)[]): string {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const vscode = require('vscode') as typeof import('vscode');
        return vscode.l10n.t(message, ...args);
    } catch {
        return message;
    }
}

/**
 * settings.json is a plain jsonc file and the extension is now activated for every jsonc file, so
 * the document has to be filtered strictly: only the settings VS Code itself owns may get a Qt
 * diagnostic. A project's own data/settings.json, a fixture or a .code-workspace stays untouched.
 *
 * Accepted: the workspace settings of a folder (<folder>/.vscode/settings.json) and the user
 * settings (scheme vscode-userdata, which covers the default profile, named profiles and the
 * portable data/user-data/User/settings.json of the Insiders build).
 */
function settingsKind(uri: Uri): 'workspace' | 'user' | undefined {
    if (path.basename(uri.fsPath).toLowerCase() !== 'settings.json') { return undefined; }
    if (uri.scheme === 'vscode-userdata') { return 'user'; }
    if (uri.scheme !== 'file') { return undefined; }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const vscode = require('vscode') as typeof import('vscode');
    const folder = vscode.workspace.getWorkspaceFolder?.(uri);
    if (!folder) { return undefined; }
    // only <folder>/.vscode/settings.json, not any settings.json somewhere in the project
    const dir = path.relative(folder.uri.fsPath, path.dirname(uri.fsPath)).split(path.sep).join('/');
    return dir.toLowerCase() === '.vscode' ? 'workspace' : undefined;
}

function isSettingsDocument(doc: TextDocument): boolean {
    const language = doc.languageId;
    if (language && language !== 'jsonc' && language !== 'json') { return false; }
    return settingsKind(doc.uri) !== undefined;
}

/**
 * The folder a relative path is resolved against. Workspace settings use the folder that owns
 * the .vscode folder, which is the only correct answer in a multi root window. User settings
 * have no folder of their own: like the preview (lookConfig) they fall back to the first folder
 * of the window, but only when there is exactly one; with several folders the path cannot be
 * located safely, so nothing is reported.
 */
function baseDirectory(uri: Uri): string | undefined {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const vscode = require('vscode') as typeof import('vscode');
    if (settingsKind(uri) === 'workspace') {
        return vscode.workspace.getWorkspaceFolder?.(uri)?.uri.fsPath;
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    return folders.length === 1 ? folders[0].uri.fsPath : undefined;
}

/**
 * Watch the open settings.json documents and keep a Warning diagnostic on every broken qtDesigner
 * value. Returns undefined when the host has no diagnostic API (old smoke stubs); the caller then
 * simply does not register anything.
 */
export function registerStyleSheetSettingDiagnostics(): Disposable | undefined {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const vscode = require('vscode') as typeof import('vscode');
    const languages = vscode.languages;
    if (typeof languages?.createDiagnosticCollection !== 'function') { return undefined; }
    const collection = languages.createDiagnosticCollection('qtDesigner');
    const timers = new Map<string, ReturnType<typeof setTimeout>>();

    const check = (doc: TextDocument): void => {
        if (!isSettingsDocument(doc)) { return; }
        const text = doc.getText();
        const problems = settingsProblems(text, baseDirectory(doc.uri));
        if (!problems.length) {
            // fixed (or no longer a problem): the squiggle has to disappear at once
            collection.delete(doc.uri);
            return;
        }
        // A noisy setting must not hide the squiggle of another one: the limit is per setting
        const byKey = new Map<string, SettingProblem[]>();
        for (const problem of problems) {
            const list = byKey.get(problem.key);
            if (list) { list.push(problem); } else { byKey.set(problem.key, [problem]); }
        }
        const diagnostics: import('vscode').Diagnostic[] = [];
        for (const [key, list] of byKey) {
            for (const problem of list.slice(0, MAX_DIAGNOSTICS)) {
                // TextDocument.positionAt is the host's own conversion, the same one every other
                // extension uses for a diagnostic range
                const range = new vscode.Range(doc.positionAt(problem.start), doc.positionAt(problem.end));
                const diagnostic = new vscode.Diagnostic(
                    range, settingIssueText(key, problem), vscode.DiagnosticSeverity.Warning);
                diagnostic.source = 'Qt Designer';
                diagnostic.code = key;
                diagnostics.push(diagnostic);
            }
        }
        collection.set(doc.uri, diagnostics);
    };

    const forget = (doc: TextDocument): void => {
        const key = doc.uri.toString();
        const timer = timers.get(key);
        if (timer) { clearTimeout(timer); timers.delete(key); }
        collection.delete(doc.uri);
    };

    const schedule = (doc: TextDocument): void => {
        if (!isSettingsDocument(doc)) { return; }
        const key = doc.uri.toString();
        const timer = timers.get(key);
        if (timer) { clearTimeout(timer); }
        timers.set(key, setTimeout(() => {
            timers.delete(key);
            check(doc);
        }, DEBOUNCE_MS));
    };

    const listeners: Disposable[] = [];
    if (typeof vscode.workspace.onDidChangeTextDocument === 'function') {
        listeners.push(vscode.workspace.onDidChangeTextDocument((e) => schedule(e.document)));
    }
    if (typeof vscode.workspace.onDidOpenTextDocument === 'function') {
        listeners.push(vscode.workspace.onDidOpenTextDocument((doc) => schedule(doc)));
    }
    if (typeof vscode.workspace.onDidCloseTextDocument === 'function') {
        listeners.push(vscode.workspace.onDidCloseTextDocument((doc) => forget(doc)));
    }
    // A settings.json that is already open when the extension activates (a .ui file opened it)
    for (const editor of vscode.window.visibleTextEditors ?? []) { check(editor.document); }

    return {
        dispose(): void {
            for (const timer of timers.values()) { clearTimeout(timer); }
            timers.clear();
            for (const listener of listeners) { listener.dispose(); }
            collection.dispose();
        },
    };
}
