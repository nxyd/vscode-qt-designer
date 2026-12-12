/**
 * Qt resource file (.qrc) reading and editing with a byte-preserving diff.
 *
 * The resource editor is a pure function of the text: a change touches only the
 * element it names, so comments, attribute order, indentation, blank lines and the
 * line endings of everything else survive untouched (a file written on Windows keeps
 * its CRLF). Repeated identical edits are no-ops instead of growing the file.
 *
 * Parsing goes through the strict `parseXml` of `uiXml`. Allow the standard
 * Qt Designer `<!DOCTYPE RCC>` header, but not custom DTDs or entity declarations.
 *
 * Runtime paths are computed exactly like `qrcEntries` in `uiXml` (`:/prefix/alias`,
 * backslashes normalized, `.`/`..` collapsed) so the two never disagree.
 */
import {
    escapeXml, parseXml, qrcResourcePath, removeXmlNodeAttribute, setXmlNodeAttribute, XmlNode,
} from './uiXml';

/**
 * Localization helper.
 *
 * This module is pure logic and is also loaded by the tests without the `vscode`
 * module, so `vscode.l10n` is resolved lazily and the English source is used as the
 * fallback.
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

export interface QrcFileEntry {
    /** `<file>` text: the path relative to the .qrc file */
    file: string;
    /** Effective alias: the `alias` attribute, or the file path when there is none */
    alias: string;
    /** Runtime path the file is reachable at, `:/prefix/alias` */
    resource: string;
}

export interface QrcGroup {
    prefix: string;
    /** `lang` attribute, empty for the default (untranslated) variant */
    lang: string;
    files: QrcFileEntry[];
}

export interface QrcDocument {
    groups: QrcGroup[];
}

export type QrcChange =
    | { kind: 'addGroup'; prefix: string; lang: string }
    | { kind: 'editGroup'; group: number; prefix: string; lang: string }
    | { kind: 'removeGroup'; group: number }
    | { kind: 'addFiles'; group: number; files: string[] }
    | { kind: 'editAlias'; group: number; file: number; alias: string }
    | { kind: 'removeFiles'; group: number; files: number[] };

export interface QrcEditResult {
    text?: string;
    error?: string;
}

const GROUP_TAG = 'qresource';
const FILE_TAG = 'file';
/** One indentation step used when the file has no sibling to copy it from */
const STEP = '    ';
const CONTROL = /[\u0000-\u001f\u007f]/;
const LANG_PATTERN = /^[A-Za-z0-9_@.\-]*$/;
const ENTITIES: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
};

/** Escape a value for a double-quoted XML attribute (uiXml keeps its own private). */
function escapeAttribute(value: string): string {
    return escapeXml(value).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// ---------------------------------------------------------------------- parsing

function hasUnsupportedDeclaration(source: string): boolean {
    const markup = source.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '');
    return /<!/.test(markup.replace(/^\uFEFF?\s*(?:<\?xml\s[^?]*\?>\s*)?<!DOCTYPE\s+RCC\s*>/, ''));
}

/** The `<RCC>` root of a well-formed resource file; `undefined` for anything else. */
function qrcRoot(source: string): XmlNode | undefined {
    if (!source || hasUnsupportedDeclaration(source)) { return undefined; }
    const root = parseXml(source, true);
    if (root?.tag !== 'RCC') { return undefined; }
    const outside = (text: string) => text.replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>/g, '').trim();
    const before = outside(source.slice(0, root.start));
    if ((before && !/^<!DOCTYPE\s+RCC\s*>$/.test(before)) || outside(source.slice(root.end))) { return undefined; }
    return root;
}

function groupNodes(root: XmlNode): XmlNode[] {
    return root.children.filter((node) => node.tag === GROUP_TAG);
}

function fileNodes(group: XmlNode): XmlNode[] {
    return group.children.filter((node) => node.tag === FILE_TAG);
}

/** The `<file>` entries the editor shows: document order, empty entries are no rows. */
function visibleFiles(group: XmlNode): XmlNode[] {
    return fileNodes(group).filter((node) => !!node.text.trim());
}

/**
 * Read the groups of a resource file.
 *
 * `undefined` means "this is not an editable .qrc": malformed XML, a root other than
 * `<RCC>`, or a custom DTD.
 */
export function readQrc(source: string): QrcDocument | undefined {
    const root = qrcRoot(source);
    if (!root) { return undefined; }
    return {
        groups: groupNodes(root).map((group) => {
            const prefix = group.attrs.prefix ?? '';
            return {
                prefix,
                lang: group.attrs.lang ?? '',
                files: visibleFiles(group).map((node) => {
                    const file = node.text.trim();
                    const alias = node.attrs.alias ?? file;
                    return { file, alias, resource: qrcResourcePath(prefix, alias) };
                }),
            };
        }),
    };
}

// ---------------------------------------------------------------------- layout

function newlineOf(source: string): string {
    return source.includes('\r\n') ? '\r\n' : '\n';
}

function lineStartOf(source: string, offset: number): number {
    return source.lastIndexOf('\n', offset - 1) + 1;
}

/** Leading whitespace of the line the offset sits on (empty when text precedes it) */
function indentAt(source: string, offset: number): string {
    const match = /^[ \t]*/.exec(source.slice(lineStartOf(source, offset), offset));
    return match ? match[0] : '';
}

/** The whole line(s) an element occupies, including its line break */
function lineRange(source: string, node: XmlNode): { start: number; end: number } {
    const first = lineStartOf(source, node.start);
    const start = source.slice(first, node.start).trim() ? node.start : first;
    const eol = /^[ \t]*(?:\r?\n)/.exec(source.slice(node.end));
    return { start, end: node.end + (eol ? eol[0].length : 0) };
}

function rewriteRanges(
    source: string, ranges: Array<{ start: number; end: number; replacement?: string }>,
): string {
    let cursor = 0;
    const parts: string[] = [];
    for (const { start, end, replacement } of ranges.slice().sort((a, b) => a.start - b.start || b.end - a.end)) {
        if (end <= cursor) { continue; }
        if (start > cursor) { parts.push(source.slice(cursor, start)); }
        if (replacement !== undefined) { parts.push(replacement); }
        cursor = end;
    }
    parts.push(source.slice(cursor));
    return parts.join('');
}

function isSelfClosing(source: string, node: XmlNode): boolean {
    return node.openEnd === node.end && source.slice(node.openEnd - 2, node.openEnd) === '/>';
}

/** Indentation of the children of `parent`: copied from a sibling, else one step in */
function childIndentOf(source: string, parent: XmlNode): string {
    const first = parent.children[0];
    if (first) { return indentAt(source, first.start); }
    if (!isSelfClosing(source, parent)) {
        const close = source.lastIndexOf('</' + parent.tag + '>', parent.end - 1);
        if (close >= parent.openEnd) {
            const lead = source.slice(lineStartOf(source, close), close);
            if (!lead.trim()) { return lead; }
        }
    }
    return indentAt(source, parent.start) + STEP;
}

/** Append `xml` (already indented) as the last child of `parent`. */
function insertChild(source: string, parent: XmlNode, xml: string): string | undefined {
    const eol = newlineOf(source);
    if (isSelfClosing(source, parent)) {
        const opening = source.slice(parent.start, parent.openEnd - 2).replace(/\s+$/, '');
        return source.slice(0, parent.start) + opening + '>' + eol + xml + eol
            + indentAt(source, parent.start) + '</' + parent.tag + '>' + source.slice(parent.openEnd);
    }
    const close = source.lastIndexOf('</' + parent.tag + '>', parent.end - 1);
    if (close < parent.openEnd) { return undefined; }
    const lineStart = lineStartOf(source, close);
    if (!source.slice(lineStart, close).trim()) {
        return source.slice(0, lineStart) + xml + eol + source.slice(lineStart);
    }
    // The closing tag shares its line with content: open a line for the child.
    return source.slice(0, close) + eol + xml + eol + indentAt(source, parent.start) + source.slice(close);
}

/** Insert `xml` (already indented) on its own line right after `node`. */
function insertAfter(source: string, node: XmlNode, xml: string): string {
    const eol = newlineOf(source);
    const rest = /^[ \t]*(?:\r\n|\n)/.exec(source.slice(node.end));
    if (rest) {
        const at = node.end + rest[0].length;
        return source.slice(0, at) + xml + eol + source.slice(at);
    }
    return source.slice(0, node.end) + eol + xml + source.slice(node.end);
}

// -------------------------------------------------------------------- validation

/** `/app/` -> `/app`, `app` -> `/app`, `` -> `` (Qt always writes a leading slash). */
function normalizePrefix(raw: string): string {
    let prefix = raw.trim().replace(/\\/g, '/');
    if (!prefix) { return ''; }
    if (!prefix.startsWith('/')) { prefix = '/' + prefix; }
    while (prefix.length > 1 && prefix.endsWith('/')) { prefix = prefix.slice(0, -1); }
    return prefix;
}

function groupError(prefix: string, lang: string): string | undefined {
    if (CONTROL.test(prefix)) { return localize('Enter a valid resource prefix'); }
    if (!LANG_PATTERN.test(lang)) { return localize('Enter a valid language code'); }
    return undefined;
}

function staleError(): string {
    return localize('The resource file changed, refresh and try again');
}

// ----------------------------------------------------------------------- editing

/** Set or remove several attributes of one opening tag; the offsets stay valid while it grows. */
function setNodeAttributes(source: string, node: XmlNode, values: Record<string, string>): string {
    let text = source;
    let openEnd = node.openEnd;
    for (const [name, value] of Object.entries(values)) {
        const target = { ...node, openEnd };
        const next = value
            ? setXmlNodeAttribute(text, target, name, value)
            : removeXmlNodeAttribute(text, target, name);
        openEnd += next.length - text.length;
        text = next;
    }
    return text;
}

function groupAttributes(prefix: string, lang: string): string {
    return (prefix ? ' prefix="' + escapeAttribute(prefix) + '"' : '')
        + (lang ? ' lang="' + escapeAttribute(lang) + '"' : '');
}

function addGroup(source: string, root: XmlNode, rawPrefix: string, rawLang: string): QrcEditResult {
    const prefix = normalizePrefix(rawPrefix);
    const lang = rawLang.trim();
    const invalid = groupError(prefix, lang);
    if (invalid) { return { error: invalid }; }
    const xml = childIndentOf(source, root) + '<' + GROUP_TAG + groupAttributes(prefix, lang) + '/>';
    const groups = groupNodes(root);
    const last = groups[groups.length - 1];
    if (last) { return { text: insertAfter(source, last, xml) }; }
    const text = insertChild(source, root, xml);
    return text === undefined ? { error: localize('Could not find an insertion point') } : { text };
}

function editGroup(
    source: string, root: XmlNode, index: number, rawPrefix: string, rawLang: string,
): QrcEditResult {
    const group = groupNodes(root)[index];
    if (!group) { return { error: staleError() }; }
    const prefix = normalizePrefix(rawPrefix);
    const lang = rawLang.trim();
    const invalid = groupError(prefix, lang);
    if (invalid) { return { error: invalid }; }
    // The stored value may be unnormalized (`/app/`): an edit that keeps the meaning
    // must not rewrite the file.
    if (normalizePrefix(group.attrs.prefix ?? '') === prefix && (group.attrs.lang ?? '') === lang) {
        return { text: source };
    }
    return { text: setNodeAttributes(source, group, { prefix, lang }) };
}

function removeGroup(source: string, root: XmlNode, index: number): QrcEditResult {
    const group = groupNodes(root)[index];
    if (!group) { return { error: staleError() }; }
    return { text: rewriteRanges(source, [lineRange(source, group)]) };
}

function addFiles(source: string, root: XmlNode, index: number, rawFiles: string[]): QrcEditResult {
    const group = groupNodes(root)[index];
    if (!group) { return { error: staleError() }; }
    const files = rawFiles.map((file) => file.trim()).filter((file) => !!file);
    if (!files.length) { return { text: source }; }
    if (files.some((file) => CONTROL.test(file))) { return { error: localize('Enter a valid file path') }; }
    const indent = childIndentOf(source, group);
    const block = files.map((file) => indent + '<' + FILE_TAG + '>' + escapeXml(file) + '</' + FILE_TAG + '>')
        .join(newlineOf(source));
    const entries = fileNodes(group);
    const last = entries[entries.length - 1];
    const text = last ? insertAfter(source, last, block) : insertChild(source, group, block);
    return text === undefined ? { error: localize('Could not find an insertion point') } : { text };
}

function editAlias(
    source: string, root: XmlNode, groupIndex: number, fileIndex: number, rawAlias: string,
): QrcEditResult {
    const group = groupNodes(root)[groupIndex];
    if (!group) { return { error: staleError() }; }
    const node = visibleFiles(group)[fileIndex];
    if (!node) { return { error: staleError() }; }
    const alias = rawAlias.trim();
    if (alias && CONTROL.test(alias)) { return { error: localize('Enter a valid file path') }; }
    const file = node.text.trim();
    if (alias === (node.attrs.alias ?? file)) { return { text: source }; }
    // An empty alias means "use the file path": drop the attribute instead of writing alias="".
    return {
        text: alias
            ? setXmlNodeAttribute(source, node, 'alias', alias)
            : removeXmlNodeAttribute(source, node, 'alias'),
    };
}

function removeFiles(source: string, root: XmlNode, groupIndex: number, indices: number[]): QrcEditResult {
    const group = groupNodes(root)[groupIndex];
    if (!group) { return { error: staleError() }; }
    const entries = visibleFiles(group);
    const unique = [...new Set(indices)];
    if (!unique.length) { return { text: source }; }
    if (unique.some((i) => !Number.isInteger(i) || i < 0 || i >= entries.length)) {
        return { error: staleError() };
    }
    return { text: rewriteRanges(source, unique.map((i) => lineRange(source, entries[i]))) };
}

// ------------------------------------------------------------------- duplicates

const KEY_SEPARATOR = '\u0000';

/**
 * How often every (language, runtime path) pair occurs.
 *
 * The language is part of the key on purpose: `<qresource lang="fr">` next to the
 * untranslated group is a locale variant, not a duplicate - Qt picks one at runtime.
 */
function pathCounts(source: string): Map<string, number> {
    const counts = new Map<string, number>();
    for (const group of readQrc(source)?.groups ?? []) {
        for (const entry of group.files) {
            const key = group.lang + KEY_SEPARATOR + entry.resource;
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
    }
    return counts;
}

/**
 * The runtime path of a duplicate this edit *introduces*, or `undefined`.
 *
 * Comparing the counts before and after keeps established duplicates (a file that
 * already lists the same path twice, or two groups of the same language that collide)
 * editable: an unrelated change never reports them, only a new collision does.
 */
function introducedDuplicate(before: string, after: string): string | undefined {
    const counts = pathCounts(before);
    for (const [key, count] of pathCounts(after)) {
        if (count > 1 && count > (counts.get(key) ?? 0)) {
            return key.slice(key.indexOf(KEY_SEPARATOR) + 1);
        }
    }
    return undefined;
}

// ------------------------------------------------------------------------ entry

function applyChange(source: string, root: XmlNode, change: QrcChange): QrcEditResult {
    switch (change.kind) {
        case 'addGroup':
            return addGroup(source, root, change.prefix, change.lang);
        case 'editGroup':
            return editGroup(source, root, change.group, change.prefix, change.lang);
        case 'removeGroup':
            return removeGroup(source, root, change.group);
        case 'addFiles':
            return addFiles(source, root, change.group, change.files);
        case 'editAlias':
            return editAlias(source, root, change.group, change.file, change.alias);
        case 'removeFiles':
            return removeFiles(source, root, change.group, change.files);
        default:
            return { error: staleError() };
    }
}

/** Apply one change to the text of a resource file. */
export function editQrc(source: string, change: QrcChange): QrcEditResult {
    const root = qrcRoot(source);
    if (!root) { return { error: localize('This file is not a Qt resource file') }; }
    const result = applyChange(source, root, change);
    if (result.text === undefined) { return result; }
    if (!qrcRoot(result.text)) {
        return { error: localize('The XML of the resource file is incomplete') };
    }
    const duplicate = introducedDuplicate(source, result.text);
    if (duplicate) {
        return { error: localize('The resource path {0} already exists in this resource file', duplicate) };
    }
    return { text: result.text };
}

// ------------------------------------------------------------------ path helpers

/**
 * Runtime paths that disappeared entirely: present in `before` and in no language
 * variant of `after`. Unreadable input returns no paths (nothing is claimed gone).
 */
export function removedQrcPaths(before: string, after: string): string[] {
    const from = readQrc(before);
    const to = readQrc(after);
    if (!from || !to) { return []; }
    const remaining = new Set<string>();
    for (const group of to.groups) {
        for (const entry of group.files) { remaining.add(entry.resource); }
    }
    return [...new Set(from.groups.flatMap((group) => group.files.map((entry) => entry.resource)))]
        .filter((resource) => !remaining.has(resource));
}

/** `qrc:/a/b.png`, `:/a/b.png`, `a/b.png` -> `:/a/b.png` */
function canonicalPath(path: string): string {
    let value = path.trim().replace(/\\/g, '/');
    value = value.replace(/^qrc:/i, '').replace(/^:/, '');
    if (!value.startsWith('/')) { value = '/' + value; }
    return ':' + value.replace(/\/{2,}/g, '/');
}

function decodeEntities(text: string): string {
    return text.replace(/&(#(?:[0-9]+|[xX][0-9a-fA-F]+)|[a-zA-Z]+);/g, (match, body: string) => {
        if (body[0] === '#') {
            const code = body[1] === 'x' || body[1] === 'X'
                ? parseInt(body.slice(2), 16)
                : parseInt(body.slice(1), 10);
            return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
        }
        return ENTITIES[body] ?? match;
    });
}

/** Characters that continue a path: `:/a/b.png` must not match inside `:/a/b.png.bak`. */
const PATH_CHAR = /[\p{L}\p{N}_./\\&\-+~%$@!]/u;

function referenced(text: string, needle: string): boolean {
    for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
        // `qrc:/a` puts three letters in front of the ':' of the needle.
        const start = /^qrc$/i.test(text.slice(Math.max(0, at - 3), at)) ? at - 3 : at;
        const before = start > 0 ? text[start - 1] : '';
        const after = text[at + needle.length] ?? '';
        if ((!before || !PATH_CHAR.test(before)) && (!after || !PATH_CHAR.test(after))) {
            return true;
        }
    }
    return false;
}

/**
 * Which of `paths` the text references.
 *
 * Approximate and conservative on purpose. Results are hints in a confirmation,
 * not evidence that it is safe to remove resources:
 *  - `:/a/b.png` and `qrc:/a/b.png` are recognized, not relative paths;
 *  - XML entities in the source (`&amp;`, `&#38;`, `&quot;`, ...) are decoded first;
 *  - a path must stand alone: `:/a/b.png.bak`, `:/a/b2.png` and `myqrc:/a/b.png`
 *    do not count as a reference to `:/a/b.png`;
 *  - not recognized: percent-encoded paths (`%20`), Windows separators (`:\a\b.png`),
 *    and paths that contain whitespace (the scan stops at the space, so only a quoted
 *    or otherwise delimited occurrence matches).
 *
 * The returned strings are the entries of `paths` as given, in input order.
 */
export function findResourceReferences(source: string, paths: readonly string[]): string[] {
    if (!source || !paths.length) { return []; }
    const text = decodeEntities(source);
    const found: string[] = [];
    const seen = new Set<string>();
    for (const path of paths) {
        const needle = canonicalPath(path);
        if (needle === ':/' || seen.has(needle)) { continue; }
        if (referenced(text, needle)) {
            seen.add(needle);
            found.push(path);
        }
    }
    return found;
}
