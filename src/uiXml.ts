/**
 * .ui (Qt Designer XML) parsing with byte offsets and line numbers, used to
 *   1) map widgets in the render result back to source lines;
 *   2) write property changes back with a minimal diff.
 *
 * The parser has to be forgiving: half-typed XML must never crash the preview.
 */
import { posix } from 'path';

/**
 * Localization helper.
 *
 * `uiXml` is pure logic and is also loaded by the tests without the `vscode`
 * module, so `vscode.l10n` is resolved lazily and the English source is used
 * as the fallback.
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

export interface XmlNode {
    tag: string;
    attrs: Record<string, string>;
    start: number;
    openEnd: number;
    end: number;
    line: number;
    children: XmlNode[];
    text: string;
}

const ENTITIES: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
};

function decode(s: string): string {
    return s.replace(/&(#(?:[0-9]+|[xX][0-9a-fA-F]+)|[a-zA-Z]+);/g, (m, body: string) => {
        if (body[0] === '#') {
            const code = body[1] === 'x' || body[1] === 'X'
                ? parseInt(body.slice(2), 16)
                : parseInt(body.slice(1), 10);
            return code <= 0x10ffff ? String.fromCodePoint(code) : m;
        }
        return ENTITIES[body] ?? m;
    });
}

export function escapeXml(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeXmlAttribute(value: string): string {
    return escapeXml(value).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function parseXml(source: string, strict = false): XmlNode | null {
    const n = source.length;
    let i = 0;
    let line = 1;
    const roots: XmlNode[] = [];
    const stack: XmlNode[] = [];

    const advance = (to: number): void => {
        for (let k = i; k < to && k < n; k++) {
            if (source.charCodeAt(k) === 10) { line++; }
        }
        i = to;
    };

    const current = (): XmlNode | undefined => stack[stack.length - 1];

    while (i < n) {
        const lt = source.indexOf('<', i);
        if (lt < 0) {
            const t = decode(source.slice(i));
            const c = current();
            if (c) { c.text += t; }
            break;
        }
        if (lt > i) {
            const t = decode(source.slice(i, lt));
            const c = current();
            if (c) { c.text += t; }
            advance(lt);
        }

        // comment / declaration / DOCTYPE / CDATA
        if (source.startsWith('<!--', i)) {
            const e = source.indexOf('-->', i + 4);
            advance(e < 0 ? n : e + 3);
            continue;
        }
        if (source.startsWith('<![CDATA[', i)) {
            const e = source.indexOf(']]>', i + 9);
            const c = current();
            if (c) { c.text += source.slice(i + 9, e < 0 ? n : e); }
            advance(e < 0 ? n : e + 3);
            continue;
        }
        if (source.startsWith('<?', i) || source.startsWith('<!', i)) {
            const e = source.indexOf('>', i);
            advance(e < 0 ? n : e + 1);
            continue;
        }

        // closing tag
        if (source.startsWith('</', i)) {
            const e = source.indexOf('>', i);
            const name = source.slice(i + 2, e < 0 ? n : e).trim();
            if (strict && (e < 0 || stack[stack.length - 1]?.tag !== name)) { return null; }
            advance(e < 0 ? n : e + 1);
            // tolerant: walk up until a node with the same tag shows up
            for (let k = stack.length - 1; k >= 0; k--) {
                if (stack[k].tag === name) {
                    stack[k].end = i;
                    stack.length = k;
                    break;
                }
            }
            continue;
        }

        // opening tag
        const node: XmlNode = {
            tag: '', attrs: {}, start: i, openEnd: i, end: i, line,
            children: [], text: '',
        };
        let j = i + 1;
        while (j < n && /[^\s/>]/.test(source[j])) { j++; }
        node.tag = source.slice(i + 1, j);

        // attributes
        for (;;) {
            while (j < n && /\s/.test(source[j])) {
                if (source.charCodeAt(j) === 10) { /* line numbers are tracked in advance() */ }
                j++;
            }
            if (j >= n) { break; }
            if (source[j] === '/' || source[j] === '>') { break; }
            const nameStart = j;
            while (j < n && /[^\s=/>]/.test(source[j])) { j++; }
            const attrName = source.slice(nameStart, j);
            if (!attrName) { j++; continue; }
            while (j < n && /\s/.test(source[j])) { j++; }
            let attrValue = '';
            if (source[j] === '=') {
                j++;
                while (j < n && /\s/.test(source[j])) { j++; }
                const quote = source[j];
                if (quote === '"' || quote === "'") {
                    const close = source.indexOf(quote, j + 1);
                    attrValue = source.slice(j + 1, close < 0 ? n : close);
                    j = close < 0 ? n : close + 1;
                } else {
                    const s0 = j;
                    while (j < n && /[^\s/>]/.test(source[j])) { j++; }
                    attrValue = source.slice(s0, j);
                }
            }
            node.attrs[attrName] = decode(attrValue);
        }

        const selfClose = source[j] === '/';
        if (selfClose) { j++; }
        while (j < n && source[j] !== '>') { j++; }
        node.openEnd = Math.min(j + 1, n);
        advance(node.openEnd);
        node.end = node.openEnd;

        const parent = current();
        if (parent) { parent.children.push(node); } else { roots.push(node); }

        if (!selfClose) {
            stack.push(node);
        }
    }

    if (strict && (stack.length || roots.length !== 1)) { return null; }
    // wrap up: unclosed nodes get their end pushed to the end of the text
    for (const s of stack) { if (s.end < s.openEnd) { s.end = n; } }

    return roots.find((r) => r.tag === 'ui') ?? roots[0] ?? null;
}

// ------------------------------------------------------------------ properties

export interface UiProp {
    rawValue?: string;
    /** Type tag used in the XML: string / number / bool / enum / rect / size / point ... */
    kind: string;
    /** Normalized string value (used for display and editing) */
    value: string;
    node: XmlNode;
    name: string;
}

export interface UiWidget {
    name: string;
    cls: string;
    line: number;
    node: XmlNode;
    props: Map<string, UiProp>;
    /**
     * `<attribute>` node, not a `<property>`.
     * Page titles of QTabWidget / QStackedWidget (title) and QToolBox (label) live here,
     * which is why those widgets have no text property to edit.
     */
    attrs: Map<string, UiProp>;
    /** Inside a <layout>: the layout positions the widget, manual alignment is not allowed */
    inLayout: boolean;
    parent?: XmlNode;
    layoutItem?: XmlNode;
    layout?: XmlNode;
}

function childText(node: XmlNode, tag: string): string {
    const c = node.children.find((x) => x.tag === tag);
    return c ? c.text.trim() : '';
}

const DATE_FIELDS = ['year', 'month', 'day'];
const TIME_FIELDS = ['hour', 'minute', 'second'];

function readCalendarValue(node: XmlNode): string {
    const join = (fields: string[], delimiter: string): string => fields.map((field) =>
        childText(node, field).padStart(field === 'year' ? 4 : 2, '0')).join(delimiter);
    const date = join(DATE_FIELDS, '-');
    const time = join(TIME_FIELDS, ':');
    return node.tag === 'date' ? date : node.tag === 'time' ? time : date + 'T' + time;
}

function calendarParts(kind: string, value: string): [string, number][] | undefined {
    const [date, time] = kind === 'datetime' ? value.split('T')
        : kind === 'date' ? [value, ''] : ['', value];
    const parts: [string, number][] = [];
    if (kind !== 'time') {
        if (!date || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(date)) { return undefined; }
        const [year, month, day] = date.split('-').map(Number);
        const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
        const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
        if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1]) { return undefined; }
        parts.push(['year', year], ['month', month], ['day', day]);
    }
    if (kind !== 'date') {
        if (!time || !/^[0-9]{2}:[0-9]{2}(:[0-9]{2})?$/.test(time)) { return undefined; }
        const [hour, minute, second = 0] = time.split(':').map(Number);
        if (hour > 23 || minute > 59 || second > 59) { return undefined; }
        parts.push(['hour', hour], ['minute', minute], ['second', second]);
    }
    if (kind === 'datetime' && value.split('T').length !== 2) { return undefined; }
    return parts;
}

function isCalendarKind(kind: string): boolean {
    return kind === 'date' || kind === 'time' || kind === 'datetime';
}

function propValue(node: XmlNode): { kind: string; value: string } {
    const c = node.children[0];
    if (!c) { return { kind: 'string', value: '' }; }
    switch (c.tag) {
        case 'date':
        case 'time':
        case 'datetime':
            return { kind: c.tag, value: readCalendarValue(c) };
        case 'rect': {
            const x = childText(c, 'x'), y = childText(c, 'y');
            const w = childText(c, 'width'), h = childText(c, 'height');
            return { kind: 'rect', value: `${x},${y},${w},${h}` };
        }
        case 'size':
            return { kind: 'size', value: `${childText(c, 'width')}x${childText(c, 'height')}` };
        case 'point':
            return { kind: 'point', value: `${childText(c, 'x')},${childText(c, 'y')}` };
        case 'sizepolicy': {
            const hs = childText(c, 'hsizetype'), vs = childText(c, 'vsizetype');
            return { kind: 'sizepolicy', value: `${hs}/${vs}` };
        }
        case 'string':
        case 'cstring':
            return { kind: c.tag, value: c.text };
        case 'font':
            return { kind: 'font', value: c.text.trim() };
        case 'iconset':
        case 'pixmap': {
            const normal = childText(c, 'normaloff') || childText(c, 'normalon') || c.text.trim();
            return { kind: c.tag, value: normal };
        }
        default:
            return { kind: c.tag, value: c.text.trim() };
    }
}

export interface UiIndex {
    widgets: Map<string, UiWidget[]>;
    spacers: Map<string, UiWidget[]>;
    /** All widgets in document order (used to pair same-named widgets by position) */
    ordered: UiWidget[];
    customWidgets: Record<string, string>;
    qrcIncludes: string[];
}

export function indexUi(root: XmlNode | null, source?: string): UiIndex {
    const index: UiIndex = {
        widgets: new Map(), spacers: new Map(), ordered: [], customWidgets: {}, qrcIncludes: [],
    };
    if (!root) { return index; }

    const visit = (node: XmlNode, inLayout: boolean, parent?: XmlNode, layoutItem?: XmlNode, layout?: XmlNode): void => {
        for (const child of node.children) {
            if (child.tag === 'widget' || (child.tag === 'spacer' && layoutItem && layout)) {
                const spacer = child.tag === 'spacer';
                const name = child.attrs['name'] ?? '';
                const cls = spacer ? 'QSpacerItem' : child.attrs['class'] ?? '';
                const props = new Map<string, UiProp>();
                const attrs = new Map<string, UiProp>();
                for (const p of child.children) {
                    if (p.tag !== 'property' && p.tag !== 'attribute') { continue; }
                    const pname = p.attrs['name'] ?? '';
                    if (!pname) { continue; }
                    const { kind, value } = propValue(p);
                    const item: UiProp = { name: pname, kind, value, node: p };
                    const valueNode = p.children[0];
                    if (source && valueNode && STRUCTURED_KINDS.has(kind)) {
                        item.rawValue = source.slice(valueNode.start, valueNode.end);
                    }
                    if (p.tag === 'attribute') { attrs.set(pname, item); }
                    else { props.set(pname, item); }
                }
                const w: UiWidget = {
                    name, cls, line: child.line, node: child, props, attrs, inLayout, parent, layoutItem, layout,
                };
                if (name) {
                    const entries = spacer ? index.spacers : index.widgets;
                    const list = entries.get(name) ?? [];
                    list.push(w);
                    entries.set(name, list);
                }
                if (!spacer) {
                    index.ordered.push(w);
                    visit(child, false, child); // children are absolutely positioned unless they have a layout
                }
            } else if (child.tag === 'layout') {
                visit(child, true, parent, undefined, child);
            } else if (child.tag === 'item') {
                visit(child, inLayout, parent, inLayout ? child : undefined, layout);
            } else if (child.tag === 'customwidget') {
                const cls = childText(child, 'class');
                const ext = childText(child, 'extends');
                if (cls && ext) { index.customWidgets[cls] = ext; }
                visit(child, false);
            } else if (child.tag === 'include' && node.tag === 'resources') {
                const loc = child.attrs['location'];
                if (loc) { index.qrcIncludes.push(loc); }
            } else {
                visit(child, inLayout, parent);
            }
        }
    };
    visit(root, false);
    return index;
}

// --------------------------------------------------------------------- editing

export const STRUCTURED_KINDS = new Set([
    'iconset', 'pixmap', 'palette', 'cursorShape', 'cursor', 'locale', 'brush', 'color', 'url', 'rectf', 'pointf', 'sizef', 'char', 'stringlist',
]);

export const ICON_FIELDS = {
    theme: 'Theme', normaloff: 'Normal Off', normalon: 'Normal On', disabledoff: 'Disabled Off', disabledon: 'Disabled On',
    activeoff: 'Active Off', activeon: 'Active On', selectedoff: 'Selected Off', selectedon: 'Selected On',
} as const;
export type IconField = keyof typeof ICON_FIELDS;
export type IconState = Exclude<IconField, 'theme'>;
export function isIconField(field: unknown): field is IconField {
    return typeof field === 'string' && Object.prototype.hasOwnProperty.call(ICON_FIELDS, field);
}
function iconFieldValue(node: XmlNode | undefined, field: IconField): string {
    if (field === 'theme') { return node?.attrs.theme ?? ''; }
    return node?.children.find((child) => child.tag === field)?.text.trim()
        ?? (field === 'normaloff' ? node?.text.trim() ?? '' : '');
}
export function iconValues(prop?: UiProp): Record<IconField, string> {
    const node = prop?.node.children[0];
    return Object.fromEntries(Object.keys(ICON_FIELDS).filter(isIconField).map((f) => [f, iconFieldValue(node, f)])) as Record<IconField, string>;
}

/** rcc resolves the alias within the prefix, even for source paths starting with ../. */
export function qrcResourcePath(prefix: string, alias: string): string {
    const clean = (value: string) => posix.normalize('/' + value.replace(/\\/g, '/'));
    return ':' + posix.join(clean(prefix), clean(alias));
}

export function qrcEntries(source: string): { file: string; resource: string }[] {
    const root = parseXml(source);
    if (root?.tag !== 'RCC') { return []; }
    return root.children.filter((node) => node.tag === 'qresource').flatMap((group) =>
        group.children.flatMap((entry) => {
            const file = entry.text.trim();
            if (entry.tag !== 'file' || !file) { return []; }
            const alias = entry.attrs.alias ?? file;
            return [{ file, resource: qrcResourcePath(group.attrs.prefix ?? '', alias) }];
        }));
}

export function imagePropertyValue(source: string, existing: UiProp | undefined, kind: 'iconset' | 'pixmap',
    image: string, state: IconState = 'normaloff', theme?: string): string {
    if (kind === 'pixmap') { return `<pixmap>${escapeXml(image)}</pixmap>`; }
    const node = existing?.node.children[0];
    const attrs = { ...node?.attrs };
    const children = node?.children.map((child) => ({ tag: child.tag, xml: source.slice(child.start, child.end) })) ?? [];
    // The old icon format stores Normal Off as the text of <iconset>.
    if (node?.text.trim() && !children.some((child) => child.tag === 'normaloff')) {
        children.unshift({ tag: 'normaloff', xml: `<normaloff>${escapeXml(node.text.trim())}</normaloff>` });
    }
    if (theme !== undefined) {
        if (theme) { attrs.theme = theme; }
        else { delete attrs.theme; }
    } else {
        const entry = { tag: state, xml: `<${state}>${escapeXml(image)}</${state}>` };
        const at = children.findIndex((child) => child.tag === state);
        if (!image) { if (at >= 0) { children.splice(at, 1); } }
        else if (at < 0) { children.push(entry); }
        else { children[at] = entry; }
        if (state === 'normaloff') { delete attrs.resource; }
    }
    const attributes = Object.entries(attrs).map(([key, value]) => ` ${key}="${escapeXmlAttribute(value)}"`).join('');
    return `<iconset${attributes}>${children.map((child) => child.xml).join('')}</iconset>`;
}

export function includeUiResource(source: string, root: XmlNode, location: string): string {
    const resources = root.children.find((node) => node.tag === 'resources');
    const node = resources ?? root;
    const indent = indentOf(source, node.start);
    const include = `<include location="${escapeXmlAttribute(location)}"/>`;
    const expanded = resources && expandEmptyElement(source, resources, indent + ' ' + include);
    if (expanded) { return expanded; }
    const close = source.lastIndexOf('</', node.end - 1);
    if (close < node.openEnd) { return source; }
    const entry = resources ? ` ${include}` : ` <resources>\n  ${indent}${include}\n ${indent}</resources>`;
    return source.slice(0, close) + entry + '\n' + indent + source.slice(close);
}

/** Remove matching includes without touching other resources or the resource file itself. */
export function removeUiResources(source: string, root: XmlNode, matches: (file: string) => boolean): string {
    const entries = root.children.filter((node) => node.tag === 'resources').flatMap((node) => node.children);
    return rewriteRanges(source, entries.filter((entry) => entry.tag === 'include'
        && entry.attrs.location && matches(entry.attrs.location)).map((entry) => lineRange(source, entry)));
}

const SUPPORTED_KINDS = new Set([
    'string', 'cstring', 'number', 'double', 'bool', 'enum', 'set',
    'size', 'point', 'rect', 'uint', 'longlong', 'ulonglong', 'float', 'date', 'time', 'datetime',
]);

export function isEditableKind(kind: string): boolean {
    return SUPPORTED_KINDS.has(kind) || STRUCTURED_KINDS.has(kind);
}

function structuredValue(kind: string, raw: string): string | undefined {
    const value = raw.trim();
    if (!value.startsWith('<')) {
        if (kind === 'iconset') { return '<iconset><normaloff>' + escapeXml(value) + '</normaloff></iconset>'; }
        if (kind === 'url') { return '<url><string>' + escapeXml(value) + '</string></url>'; }
        if (kind === 'pixmap' || kind === 'cursorShape') {
            return '<' + kind + '>' + escapeXml(value) + '</' + kind + '>';
        }
        return undefined;
    }
    // Preserve XML comments from authored complex brushes/lists, but never allow declarations or processing instructions.
    if (/<[!?]/.test(value.replace(/<!--[\s\S]*?-->/g, ''))) { return undefined; }
    const root = parseXml(value, true);
    if (root?.tag !== kind || root.start !== 0 || root.end !== value.length) { return undefined; }
    if (kind === 'cursorShape' && (root.children.length || Object.keys(root.attrs).length || !/^[A-Za-z]+Cursor$/.test(root.text.trim()))) { return undefined; }
    if (kind === 'locale' && (root.children.length || root.text.trim() || !root.attrs.language)) { return undefined; }
    return value;
}

/** Strip the leading indent of a fragment (the insertion point already carries it) */
function stripLeadingIndent(fragment: string, indent: string): string {
    if (!indent) { return fragment; }
    return fragment.startsWith(indent) ? fragment.slice(indent.length) : fragment;
}

function indentOf(source: string, offset: number): string {
    const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
    const prefix = source.slice(lineStart, offset);
    const m = /^[ \t]*/.exec(prefix);
    return m ? m[0] : '';
}

function renderPropertyXml(
    name: string, kind: string, rawValue: string, indent: string, tag = 'property',
): string {
    const inner = indent + ' ';
    const v = rawValue;
    if (name === 'styleSheet' && kind === 'string' && tag === 'property') {
        return `${indent}<property name="styleSheet">\n${inner}<string notr="true">${escapeXml(v)}</string>\n${indent}</property>`;
    }
    if (STRUCTURED_KINDS.has(kind)) {
        return `${indent}<${tag} name="${name}">\n${inner}${structuredValue(kind, v)}\n${indent}</${tag}>`;
    }
    switch (kind) {
        case 'date':
        case 'time':
        case 'datetime': {
            const fields = calendarParts(kind, v) ?? [];
            return [
                indent + '<' + tag + ' name="' + name + '">',
                inner + '<' + kind + '>',
                ...fields.map(([field, value]) => inner + ' <' + field + '>' + value + '</' + field + '>'),
                inner + '</' + kind + '>',
                indent + '</' + tag + '>',
            ].join('\n');
        }
        case 'rect': {
            const [x = '0', y = '0', w = '0', h = '0'] = v.split(',');
            return `${indent}<${tag} name="${name}">\n`
                + `${inner}<rect>\n`
                + `${inner} <x>${escapeXml(x.trim())}</x>\n`
                + `${inner} <y>${escapeXml(y.trim())}</y>\n`
                + `${inner} <width>${escapeXml(w.trim())}</width>\n`
                + `${inner} <height>${escapeXml(h.trim())}</height>\n`
                + `${inner}</rect>\n`
                + `${indent}</${tag}>`;
        }
        case 'size': {
            const m = /^\s*(\d+)\s*[x×,\s]\s*(\d+)\s*$/.exec(v);
            const w = m ? m[1] : '0';
            const h = m ? m[2] : '0';
            return `${indent}<${tag} name="${name}">\n`
                + `${inner}<size>\n`
                + `${inner} <width>${w}</width>\n`
                + `${inner} <height>${h}</height>\n`
                + `${inner}</size>\n`
                + `${indent}</${tag}>`;
        }
        case 'point': {
            const m = /^\s*(-?\d+)\s*[,x\s]\s*(-?\d+)\s*$/.exec(v);
            const x = m ? m[1] : '0';
            const y = m ? m[2] : '0';
            return `${indent}<${tag} name="${name}">\n`
                + `${inner}<point>\n`
                + `${inner} <x>${x}</x>\n`
                + `${inner} <y>${y}</y>\n`
                + `${inner}</point>\n`
                + `${indent}</${tag}>`;
        }
        default:
            return `${indent}<${tag} name="${name}">\n`
                + `${inner}<${kind}>${escapeXml(v)}</${kind}>\n`
                + `${indent}</${tag}>`;
    }
}

export interface EditResult {
    text?: string;
    error?: string;
    /** Object names of the top-level objects a paste inserted (never descendants) */
    names?: string[];
}

/** Write one property of a widget back into the .ui text with a minimal diff. */
/** String values keep Qt translation markers, comments and the property type. */
function replaceString(source: string, node: XmlNode | undefined, kind: string, value: string): string | undefined {
    if (!node || node.tag !== kind || (kind !== 'string' && kind !== 'cstring') || node.children.length) {
        return undefined;
    }
    const escaped = escapeXml(value);
    if (node.openEnd === node.end) {
        const opening = source.slice(node.start, node.openEnd);
        if (!opening.endsWith('/>')) { return undefined; }
        return source.slice(0, node.start) + opening.slice(0, -2) + '>'
            + escaped + '</' + kind + '>' + source.slice(node.end);
    }
    const close = source.lastIndexOf('</', node.end - 1);
    if (close < node.openEnd) { return undefined; }
    return source.slice(0, node.openEnd) + escaped + source.slice(close);
}

function expandEmptyElement(source: string, node: XmlNode, replacement: string): string | undefined {
    if (node.openEnd !== node.end || source.slice(node.openEnd - 2, node.openEnd) !== '/>') {
        return undefined;
    }
    const indent = indentOf(source, node.start);
    return source.slice(0, node.openEnd - 2) + '>\n' + replacement
        + '\n' + indent + '</' + node.tag + '>' + source.slice(node.end);
}

export function setWidgetProperty(
    source: string,
    widget: Pick<UiWidget, "node" | "props">,
    propName: string,
    kind: string,
    value: string,
): EditResult {
    if (isCalendarKind(kind) && !calendarParts(kind, value)) {
        return { error: localize('Invalid date or time') };
    }
    if (!isEditableKind(kind)) {
        return { error: localize('Unsupported property type {0} ({1})', kind, propName) };
    }
    if (STRUCTURED_KINDS.has(kind) && structuredValue(kind, value) === undefined) {
        return { error: localize('Enter a valid <{0}> value', kind) };
    }

    const existing = widget.props.get(propName);
    if (existing) {
        const stringEdit = replaceString(source, existing.node.children[0], kind, value);
        if (stringEdit !== undefined) { return { text: stringEdit }; }
        const indent = indentOf(source, existing.node.start);
        // `before` already contains this line's indent, so the rendered fragment must not
        // add it again - otherwise every write doubles the indent and the file explodes.
        const replacement = stripLeadingIndent(
            renderPropertyXml(propName, kind, value, indent), indent);
        // A dynamic property can carry stdset="0". Its value changes, not the setter strategy.
        const outer = existing.node.openEnd < existing.node.end ? source.slice(existing.node.start, existing.node.openEnd)
            : replacement.slice(0, replacement.indexOf('>') + 1);
        return { text: source.slice(0, existing.node.start) + outer + replacement.slice(replacement.indexOf('>') + 1)
            + source.slice(existing.node.end) };
    }

    const indent = indentOf(source, widget.node.start) + ' ';
    return insertWidgetProperty(source, widget, renderPropertyXml(propName, kind, value, indent), indent);
}

function insertWidgetProperty(source: string, widget: Pick<UiWidget, "node">, replacement: string, indent: string): EditResult {
    const children = widget.node.children;
    const props = children.filter((c) => c.tag === 'property');
    if (props.length > 0) {
        const anchor = props[props.length - 1];
        return { text: source.slice(0, anchor.end) + '\n' + replacement + source.slice(anchor.end) };
    }
    const firstNonProp = children.find((c) => c.tag !== 'attribute');
    if (firstNonProp) {
        // same thing here: the insertion point already carries the leading indent
        return {
            text: source.slice(0, firstNonProp.start)
                + stripLeadingIndent(replacement, indent) + '\n'
                + source.slice(firstNonProp.start),
        };
    }
    const expanded = expandEmptyElement(source, widget.node, replacement);
    if (expanded !== undefined) { return { text: expanded }; }
    const closeIdx = source.lastIndexOf('</' + widget.node.tag + '>', widget.node.end - 1);
    if (closeIdx >= 0 && closeIdx >= widget.node.start) {
        return { text: source.slice(0, closeIdx) + replacement + '\n' + source.slice(closeIdx) };
    }
    return { error: localize('Could not find an insertion point') };
}

interface CompoundField {
    name: string;
    label: string;
    kind: 'number' | 'bool' | 'string' | 'enum';
    min?: number;
    max?: number;
    options?: string[];
}

const SIZE_POLICY_NAMES = new Map([
    [0, 'Fixed'], [1, 'Minimum'], [4, 'Maximum'], [5, 'Preferred'],
    [3, 'MinimumExpanding'], [7, 'Expanding'], [13, 'Ignored'],
]);
const FONT_ANTIALIASING = ['PreferDefault', 'NoAntialias', 'PreferAntialias'];

const COORDINATE_FIELDS: CompoundField[] = [
    { name: 'x', label: 'X', kind: 'number' },
    { name: 'y', label: 'Y', kind: 'number' },
];

const SIZE_FIELDS: CompoundField[] = [
    { name: 'width', label: localize('Width'), kind: 'number', min: 0 },
    { name: 'height', label: localize('Height'), kind: 'number', min: 0 },
];

export const COMPOUND_FIELDS: ReadonlyMap<string, readonly CompoundField[]> = new Map([
    ['rect', [...COORDINATE_FIELDS, ...SIZE_FIELDS]],
    ['size', SIZE_FIELDS],
    ['point', COORDINATE_FIELDS],
    ['font', [
        { name: 'family', label: localize('Font family'), kind: 'string' },
        { name: 'pointsize', label: localize('Point size'), kind: 'number', min: 1 },
        { name: 'bold', label: localize('Bold'), kind: 'bool' },
        { name: 'italic', label: localize('Italic'), kind: 'bool' },
        { name: 'underline', label: localize('Underline'), kind: 'bool' },
        { name: 'strikeout', label: localize('Strikeout'), kind: 'bool' },
        { name: 'kerning', label: localize('Kerning'), kind: 'bool' },
        { name: 'stylestrategy', label: localize('Antialiasing'), kind: 'enum', options: FONT_ANTIALIASING },
    ]],
    ['sizepolicy', [
        { name: 'hsizetype', label: localize('Horizontal policy'), kind: 'enum', options: [...SIZE_POLICY_NAMES.values()] },
        { name: 'vsizetype', label: localize('Vertical policy'), kind: 'enum', options: [...SIZE_POLICY_NAMES.values()] },
        { name: 'horstretch', label: localize('Horizontal stretch'), kind: 'number', min: 0, max: 255 },
        { name: 'verstretch', label: localize('Vertical stretch'), kind: 'number', min: 0, max: 255 },
    ]],
]);

export function compoundPropertyValues(
    kind: string, value: string, parts: Record<string, string | number | boolean> | undefined, ui?: UiProp,
): Record<string, string> {
    const fields = COMPOUND_FIELDS.get(kind) ?? [];
    const numbers = kind === 'size' ? value.split('x') : value.split(',');
    const node = ui?.node.children[0];
    return Object.fromEntries(fields.map((field, i) => {
        const child = node?.children.find((c) => c.tag === field.name);
        const xml = child?.text.trim() ?? node?.attrs[field.name];
        const runtime = parts?.[field.name] ?? (kind === 'font' || kind === 'sizepolicy' ? '' : numbers[i]);
        let data = String(xml ?? runtime ?? '');
        if (field.name === 'stylestrategy' && !FONT_ANTIALIASING.includes(data)) {
            const legacy = node ? childText(node, 'antialiasing') : '';
            const effective = String(parts?.stylestrategy ?? (legacy === 'false' ? 'NoAntialias' : 'PreferDefault'));
            data = FONT_ANTIALIASING.includes(effective) ? effective : 'PreferDefault';
        } else if (kind === 'sizepolicy' && field.kind === 'enum') {
            data = data && (SIZE_POLICY_NAMES.get(Number(data)) ?? data);
        } else if (field.kind === 'bool') {
            data = /^(true|1)$/i.test(data) ? 'true' : 'false';
        }
        return [field.name, data];
    }));
}

export function fontOverrideFields(field: string): string[] {
    if (field === 'bold') { return ['bold', 'weight']; }
    if (field === 'stylestrategy') { return ['stylestrategy', 'antialiasing']; }
    return [field];
}

export function resetProperty(source: string, property: XmlNode, field?: string): string {
    if (!field) { return withoutNodes(source, [property]); }
    const font = property.children[0];
    if (font?.tag !== 'font') { return source; }
    const tags = fontOverrideFields(field);
    const removed = font.children.filter((node) => tags.includes(node.tag));
    if (!removed.length) { return source; }
    return withoutNodes(source, removed.length === font.children.length ? [property] : removed);
}

export function setCompoundField(
    source: string, widget: UiWidget, prop: string, kind: string, fieldName: string, raw: string,
    otherValues: Record<string, string>,
): EditResult {
    const field = COMPOUND_FIELDS.get(kind)?.find((candidate) => candidate.name === fieldName);
    if (!field) { return { error: localize('Unknown property field') }; }
    const value = raw.trim();
    if ((field.kind === 'number' && (!/^-?\d+$/.test(value) || !Number.isInteger(Number(value))
        || Number(value) < (field.min ?? -2147483648) || Number(value) > (field.max ?? 2147483647)))
        || (field.options && !field.options.includes(value))
        || (field.kind === 'bool' && value !== 'true' && value !== 'false')
        || (field.kind === 'string' && !value)) {
        return { error: localize('{0} has an invalid value', field.label) };
    }

    const existing = widget.props.get(prop);
    const node = existing?.node.children[0];
    if (node && node.tag !== kind) {
        return { error: localize('The XML type of the property changed, refresh and try again') };
    }
    const child = node?.children.find((c) => c.tag === fieldName);
    const attr = kind === 'sizepolicy' && field.kind === 'enum';
    const escaped = escapeXml(value);
    if (child) {
        const childValue = attr
            ? String([...SIZE_POLICY_NAMES].find(([, name]) => name === value)?.[0])
            : escaped;
        const opening = source.slice(child.start, child.openEnd);
        if (opening.endsWith('/>')) {
            return { text: source.slice(0, child.openEnd - 2) + '>' + childValue
                + '</' + fieldName + '>' + source.slice(child.end) };
        }
        const close = source.lastIndexOf('</', child.end - 1);
        if (close >= child.openEnd) {
            return { text: source.slice(0, child.openEnd) + childValue + source.slice(close) };
        }
        return { error: localize('The XML of the property field is incomplete') };
    }

    if (node) {
        const opening = source.slice(node.start, node.openEnd);
        if (attr) {
            const pattern = new RegExp('(\\s' + fieldName + '\\s*=\\s*)(["\'])(.*?)\\2');
            const updated = pattern.test(opening)
                ? opening.replace(pattern, (_, prefix, quote) => prefix + quote + escaped + quote)
                : opening.replace(/(\/?>)$/, ' ' + fieldName + '="' + escaped + '"$1');
            return { text: source.slice(0, node.start) + updated + source.slice(node.openEnd) };
        }
        const element = '<' + fieldName + '>' + escaped + '</' + fieldName + '>';
        if (opening.endsWith('/>')) {
            return { text: source.slice(0, node.openEnd - 2) + '>' + element
                + '</' + kind + '>' + source.slice(node.end) };
        }
        const close = source.lastIndexOf('</', node.end - 1);
        if (close >= node.openEnd) {
            const indent = indentOf(source, node.start);
            const line = source.lastIndexOf('\n', close - 1) + 1;
            if (!source.slice(line, close).trim()) {
                return { text: source.slice(0, line) + indent + ' ' + element + '\n' + source.slice(line) };
            }
            return { text: source.slice(0, close) + element + source.slice(close) };
        }
        return { error: localize('The XML of the compound property is incomplete') };
    }

    const values = { ...otherValues, [fieldName]: value };
    // Unset font fields inherit from the parent or style. Editing one field must
    // not turn the currently inherited values into explicit overrides.
    const fields = kind === 'font' ? [field] : COMPOUND_FIELDS.get(kind) ?? [];
    if (fields.some((part) => !values[part.name])) {
        return { error: localize('Other fields of this property are missing') };
    }
    const attrs = fields.filter((part) => kind === 'sizepolicy' && part.kind === 'enum')
        .map((part) => ' ' + part.name + '="' + escapeXml(values[part.name]) + '"').join('');
    const indent = indentOf(source, existing?.node.start ?? widget.node.start) + (existing ? '' : ' ');
    const children = fields.filter((part) => kind !== 'sizepolicy' || part.kind !== 'enum').map((part) =>
        indent + '  <' + part.name + '>' + escapeXml(values[part.name]) + '</' + part.name + '>').join('\n');
    const replacement = indent + '<property name="' + prop + '">\n'
        + indent + ' <' + kind + attrs + '>\n' + children + '\n'
        + indent + ' </' + kind + '>\n' + indent + '</property>';
    if (existing) {
        return { text: source.slice(0, existing.node.start) + stripLeadingIndent(replacement, indent)
            + source.slice(existing.node.end) };
    }
    return insertWidgetProperty(source, widget, replacement, indent);
}

/**
 * Write back an `<attribute>` (page title of QTabWidget/QStackedWidget, label of QToolBox).
 * Same minimal-diff logic as setWidgetProperty, only the tag name differs.
 */
export function setWidgetAttribute(
    source: string,
    widget: UiWidget,
    name: string,
    kind: string,
    value: string,
): EditResult {
    if (isCalendarKind(kind) && !calendarParts(kind, value)) {
        return { error: localize('Invalid date or time') };
    }
    if (!isEditableKind(kind)) {
        return { error: localize('Unsupported property type {0} ({1})', kind, name) };
    }
    if (STRUCTURED_KINDS.has(kind) && structuredValue(kind, value) === undefined) {
        return { error: localize('Enter a valid <{0}> value', kind) };
    }
    const existing = widget.attrs.get(name);
    if (existing) {
        const stringEdit = replaceString(source, existing.node.children[0], kind, value);
        if (stringEdit !== undefined) { return { text: stringEdit }; }
        const indent = indentOf(source, existing.node.start);
        const replacement = stripLeadingIndent(
            renderPropertyXml(name, kind, value, indent, 'attribute'), indent);
        return {
            text: source.slice(0, existing.node.start) + replacement
                + source.slice(existing.node.end),
        };
    }

    const children = widget.node.children;
    const attrs = children.filter((c) => c.tag === 'attribute');
    const indent = indentOf(source, widget.node.start) + ' ';
    const replacement = renderPropertyXml(name, kind, value, indent, 'attribute');

    if (attrs.length > 0) {
        const anchor = attrs[attrs.length - 1];
        return { text: source.slice(0, anchor.end) + '\n' + replacement + source.slice(anchor.end) };
    }
    const firstNonProp = children.find((c) => c.tag !== 'property');
    if (firstNonProp) {
        return {
            text: source.slice(0, firstNonProp.start)
                + stripLeadingIndent(replacement, indent) + '\n'
                + source.slice(firstNonProp.start),
        };
    }
    const expanded = expandEmptyElement(source, widget.node, replacement);
    if (expanded !== undefined) { return { text: expanded }; }
    const closeIdx = source.lastIndexOf('</widget>', widget.node.end - 1);
    if (closeIdx >= 0 && closeIdx >= widget.node.start) {
        return { text: source.slice(0, closeIdx) + replacement + '\n' + source.slice(closeIdx) };
    }
    return { error: localize('Could not find an insertion point') };
}

export interface GeometryEdit {
    widget: UiWidget;
    /** "x,y,w,h" */
    rect: string;
}

/**
 * Batch-edit the geometry of several widgets (used by multi-selection align).
 *
 * Replace from the end backwards: a replacement only invalidates the offsets *after* it,
 * so processing in reverse keeps the offsets of the earlier widgets valid and all edits
 * can be computed at once and handed to a single WorkspaceEdit (one undo step).
 */
export function applyGeometryEdits(source: string, edits: GeometryEdit[]): EditResult {
    const sorted = [...edits].sort((a, b) => {
        const ao = a.widget.props.get('geometry')?.node.start ?? a.widget.node.start;
        const bo = b.widget.props.get('geometry')?.node.start ?? b.widget.node.start;
        return bo - ao;
    });

    let text = source;
    for (const e of sorted) {
        const r = setWidgetProperty(text, e.widget, 'geometry', 'rect', e.rect);
        if (r.error || r.text === undefined) {
            return { error: r.error ?? localize('Failed to write geometry') };
        }
        text = r.text;
    }
    return { text };
}

export interface PropEdit {
    widget: UiWidget;
    prop: string;
    kind: string;
    value: string;
    attribute?: boolean;
    field?: string;
    otherValues?: Record<string, string>;
}

/**
 * Apply minimal-diff edits to several properties of several widgets at once.
 *
 * Replace from the end backwards by anchor offset so earlier offsets stay valid;
 * the caller puts the result into a single WorkspaceEdit, which is one undo step.
 */
export function applyPropEdits(source: string, edits: PropEdit[]): EditResult {
    const anchor = (e: PropEdit): number =>
        (e.attribute ? e.widget.attrs : e.widget.props).get(e.prop)?.node.start ?? e.widget.node.start;

    const sorted = [...edits].sort((a, b) => anchor(b) - anchor(a));
    let text = source;
    for (const e of sorted) {
        const r = e.attribute ? setWidgetAttribute(text, e.widget, e.prop, e.kind, e.value)
            : e.field ? setCompoundField(text, e.widget, e.prop, e.kind, e.field, e.value, e.otherValues ?? {})
                : setWidgetProperty(text, e.widget, e.prop, e.kind, e.value);
        if (r.error || r.text === undefined) {
            return { error: r.error ?? localize('Failed to write property {0}', e.prop) };
        }
        text = r.text;
    }
    return { text };
}

export const DEFAULT_DIALOG_BUTTONS = 'QDialogButtonBox::Ok|QDialogButtonBox::Cancel';

/** A child widget of a widget-box template (a page, the scroll-area contents, ...) */
export type PaletteChild = { cls: string; name: string; attribute?: [string, string] };

/**
 * Children Qt Designer creates together with the container (widgetbox.xml). A QTabWidget gets
 * two pages with titles, QStackedWidget/QToolBox two pages, and the scroll area / dock widget
 * their contents widget - without them there is nothing to drop a child widget into.
 */
export function paletteChildren(cls: string): PaletteChild[] {
    switch (cls) {
        case 'QTabWidget':
            return [{ cls: 'QWidget', name: 'tab', attribute: ['title', 'Tab 1'] },
                { cls: 'QWidget', name: 'tab', attribute: ['title', 'Tab 2'] }];
        case 'QStackedWidget':
            return [{ cls: 'QWidget', name: 'page' }, { cls: 'QWidget', name: 'page' }];
        case 'QToolBox':
            return [{ cls: 'QWidget', name: 'page', attribute: ['label', 'Page 1'] },
                { cls: 'QWidget', name: 'page', attribute: ['label', 'Page 2'] }];
        case 'QScrollArea':
            return [{ cls: 'QWidget', name: 'scrollAreaWidgetContents' }];
        case 'QDockWidget':
            return [{ cls: 'QWidget', name: 'dockWidgetContents' }];
        default:
            return [];
    }
}

/** One template child; a page title / toolbox label is an `<attribute>`, not a property */
function childBlock(indent: string, child: PaletteChild): string {
    const attribute = child.attribute
        ? `${indent} <attribute name="${child.attribute[0]}">\n`
            + `${indent}  <string>${escapeXml(child.attribute[1])}</string>\n`
            + `${indent} </attribute>\n`
        : '';
    return `${indent}<widget class="${child.cls}" name="${child.name}">\n`
        + attribute
        + `${indent}</widget>`;
}
/** Build the XML block of a widget (including geometry); the caller supplies the indent */
function widgetBlock(indent: string, cls: string, name: string, rect: string,
    defaults?: [string, string, string][], extraProps?: string, children?: PaletteChild[]): string {
    const [x, y, w, h] = rect.split(',');
    // Qt Designer's widgetbox defaults (text, orientation, frameShape, ...) come first.
    const props = defaults?.length
        ? defaults.map(([prop, kind, value]) =>
            renderPropertyXml(prop, kind, value, indent + ' ') + '\n').join('')
        : cls === 'QSlider'
            ? renderPropertyXml('orientation', 'enum', 'Qt::Horizontal', indent + ' ') + '\n'
            : cls === 'QDialogButtonBox'
                ? renderPropertyXml('standardButtons', 'set', DEFAULT_DIALOG_BUTTONS, indent + ' ') + '\n'
                : '';
    return `${indent}<widget class="${cls}" name="${name}">\n`
        + `${indent} <property name="geometry">\n`
        + `${indent}  <rect>\n`
        + `${indent}   <x>${x}</x>\n`
        + `${indent}   <y>${y}</y>\n`
        + `${indent}   <width>${w}</width>\n`
        + `${indent}   <height>${h}</height>\n`
        + `${indent}  </rect>\n`
        + `${indent} </property>\n`
        + props
        + (extraProps ? extraProps + '\n' : '')
        + (children?.length ? children.map((child) => childBlock(indent + ' ', child)).join('\n') + '\n' : '')
        + `${indent}</widget>`;
}

export type FormClass = 'QMainWindow' | 'QDialog' | 'QWidget';

export function newFormUi(cls: FormClass, name: string, width: number, height: number): string {
    let widget = widgetBlock(' ', cls, name, ['0', '0', width, height].join(','));
    if (cls === 'QMainWindow') {
        const closing = ' </widget>';
        const central = name === 'centralwidget' ? 'centralWidget' : 'centralwidget';
        widget = widget.slice(0, -closing.length)
            + '  <widget class="QWidget" name="' + central + '"/>\n' + closing;
    }
    return '<?xml version="1.0" encoding="UTF-8"?>\n<ui version="4.0">\n <class>' + name
        + '</class>\n' + widget + '\n <resources/>\n <connections/>\n</ui>\n';
}

export function singleWidgetUi(cls: string, name: string, width: number, height: number,
    defaults?: [string, string, string][], host = false, extraProps?: string, children?: PaletteChild[]): string {
    const rect = ['0', '0', width, height].join(',');
    const inner = widgetBlock(host ? ' ' : '', cls, name, rect, defaults, host ? undefined : extraProps, children);
    if (!host) {
        return '<ui version="4.0"><class>PalettePreview</class>' + inner + '</ui>';
    }
    // Some classes (QFrame, and Designer's "Line") cannot be the root widget of a loaded form,
    // so the preview nests them inside a plain container of the same size.
    return '<ui version="4.0"><class>PalettePreview</class>'
        + '<widget class="QWidget" name="previewHost">\n'
        + ' <property name="geometry">\n'
        + '  <rect>\n'
        + `   <x>0</x>\n   <y>0</y>\n   <width>${width}</width>\n   <height>${height}</height>\n`
        + '  </rect>\n'
        + ' </property>\n'
        + (extraProps ? extraProps + '\n' : '')
        + inner + '\n'
        + '</widget></ui>';
}

/**
 * Insert a new widget into a container.
 *
 * - container has a `<layout>` -> append an `<item>` (items are required inside a layout)
 * - no layout -> append after the last child widget (absolutely positioned)
 * - keep the same indent as its siblings and insert before the closing tag, no blank line
 */
export const LAYOUT_CLASSES = ['QHBoxLayout', 'QVBoxLayout', 'QGridLayout', 'QFormLayout'] as const;
export type LayoutClass = typeof LAYOUT_CLASSES[number];

export function isLayoutClass(cls: string): cls is LayoutClass {
    return LAYOUT_CLASSES.some((value) => value === cls);
}

export function isSpacerClass(cls: string): boolean {
    return cls === 'HorizontalSpacer' || cls === 'VerticalSpacer';
}

type LayoutItem = { xml: string | ((indent: string) => string); row?: number; column?: number };
export type GridTrack = { axis: 'row' | 'column'; index: number };
export const MAX_GRID_TRACKS = 1024;
export type LayoutPlacement = { row: number; column: number; swap?: XmlNode; insert?: GridTrack } | { before?: XmlNode };

function layoutItemXml(item: LayoutItem, indent: string): string {
    const position = item.row === undefined ? '' : ' row="' + item.row + '" column="' + item.column + '"';
    const childIndent = indent + ' ';
    const xml = typeof item.xml === 'string' ? childIndent + item.xml.trimStart() : item.xml(childIndent);
    return indent + '<item' + position + '>\n' + xml + '\n' + indent + '</item>';
}

function layoutBlock(source: string, indent: string, cls: LayoutClass, stem: string, items: LayoutItem[]): string {
    const names = new Set<string>();
    const visit = (node: XmlNode | null): void => {
        if (!node) { return; }
        if (node.attrs.name) { names.add(node.attrs.name); }
        node.children.forEach(visit);
    };
    visit(parseXml(source));
    const base = /Layout$/.test(stem) ? stem : stem + 'Layout';
    let name = base;
    for (let i = 2; names.has(name); i++) { name = base + '_' + i; }
    const open = indent + '<layout class="' + cls + '" name="' + escapeXml(name) + '">';
    return [open, ...items.map((item) => layoutItemXml(item, indent + ' ')), indent + '</layout>'].join('\n');
}

function layoutContainer(indent: string, name: string, rect: string, layout: string): string {
    const widget = widgetBlock(indent, 'QWidget', name, rect);
    return widget.slice(0, widget.lastIndexOf(indent + '</widget>')) + layout + '\n' + indent + '</widget>';
}

export interface SpacerProperties {
    orientation: string;
    sizeType: string;
    sizeHint: string;
}

export function defaultSpacerProperties(cls: string): SpacerProperties {
    const vertical = cls === 'VerticalSpacer';
    return {
        orientation: vertical ? 'Qt::Vertical' : 'Qt::Horizontal',
        sizeType: 'QSizePolicy::Expanding',
        sizeHint: vertical ? '20,40' : '40,20',
    };
}

function spacerBlock(indent: string, name: string, spacer: SpacerProperties): string {
    return [
        indent + '<spacer name="' + escapeXml(name) + '">',
        renderPropertyXml('orientation', 'enum', spacer.orientation, indent + ' '),
        renderPropertyXml('sizeType', 'enum', spacer.sizeType, indent + ' '),
        renderPropertyXml('sizeHint', 'size', spacer.sizeHint, indent + ' '),
        indent + '</spacer>',
    ].join('\n');
}

export function insertWidget(
    source: string,
    container: UiWidget,
    cls: string,
    name: string,
    rect: string,
    placement?: LayoutPlacement,
    spacer?: SpacerProperties,
    defaults?: [string, string, string][],
    children?: PaletteChild[],
): EditResult {
    if (placement && 'row' in placement && placement.insert) {
        const layout = container.node.children.find((node) => node.tag === 'layout');
        if (!layout) { return {}; }
        const result = insertGridTrack(source, layout, placement.insert);
        if (result.text === undefined) { return result; }
        const next = indexUi(parseXml(result.text)).ordered.find((widget) => widget.node.start === container.node.start);
        return next ? insertWidget(result.text, next, cls, name, rect,
            { row: placement.row, column: placement.column }, spacer, defaults, children) : {};
    }
    const indent = indentOf(source, container.node.start) + ' ';
    let block;
    if (isLayoutClass(cls)) {
        // Designer names the container `<x>LayoutWidget` and the layout itself `<x>Layout`.
        block = layoutContainer(indent, name, rect,
            layoutBlock(source, indent + ' ', cls, name.replace(/Widget$/, ''), []));
    } else if (isSpacerClass(cls)) {
        const layout = container.node.children.find((node) => node.tag === 'layout');
        if (!layout || !isLayoutClass(layout.attrs.class)) { return {}; }
        block = spacerBlock(indent, name, spacer ?? defaultSpacerProperties(cls));
    } else {
        block = widgetBlock(indent, cls, name, rect, defaults, undefined, children);
    }
    return insertWidgetBlocks(source, container, [block], placement);
}

export function trailingSpacerItem(layout: XmlNode): XmlNode | undefined {
    if (layout.attrs.class !== 'QVBoxLayout' && layout.attrs.class !== 'QHBoxLayout') { return; }
    for (let i = layout.children.length - 1; i >= 0; i--) {
        const item = layout.children[i];
        if (item.tag !== 'item') { continue; }
        return item.children.some((node) => node.tag === 'spacer'
            && /^qtuiTrailingSpacer(?:_\d+)?$/.test(node.attrs.name)) ? item : undefined;
    }
    return undefined;
}

export function packBoxLayout(source: string, owner: UiWidget, layout: XmlNode, spacerName: string): EditResult {
    const indent = indentOf(source, layout.start) + '  ';
    const direction = layout.attrs.class === 'QVBoxLayout' ? 'Qt::Vertical' : 'Qt::Horizontal';
    const spacer = [
        indent + '<spacer name="' + spacerName + '">',
        renderPropertyXml('orientation', 'enum', direction, indent + ' '),
        renderPropertyXml('sizeType', 'enum', 'QSizePolicy::Expanding', indent + ' '),
        renderPropertyXml('sizeHint', 'size', '0,0', indent + ' '),
        indent + '</spacer>',
    ].join('\n');
    return insertWidgetBlocks(source, owner, [spacer]);
}

function insertWidgetBlocks(
    source: string, container: UiWidget, blocks: string[], placement?: LayoutPlacement,
): EditResult {
    const layout = container.node.children.find((child) => child.tag === 'layout');
    if (!layout) { return insertChildXml(source, container.node, blocks.join('\n')); }
    const indent = indentOf(source, layout.start) + ' ';
    const grid = ['QGridLayout', 'QFormLayout'].includes(layout.attrs.class);
    const row = layout.children.filter((child) => child.tag === 'item').reduce((next, item) =>
        Math.max(next, (Number(item.attrs.row) || 0) + (Number(item.attrs.rowspan) || 1)), 0);
    const cell = placement && 'row' in placement ? placement : undefined;
    const before = (placement && !('row' in placement) ? placement.before : undefined)
        ?? (!grid ? trailingSpacerItem(layout) : undefined);
    const items = blocks.map((xml, i) => layoutItemXml({
        xml, ...(grid ? { row: (cell?.row ?? row) + i, column: cell?.column ?? (layout.attrs.class === 'QFormLayout' ? 1 : 0) } : {}),
    }, indent));
    const inserted = insertChildXml(source, layout, items.join('\n'), before?.start);
    if (inserted.text === undefined || grid || layout.attrs.stretch === undefined) { return inserted; }
    const prior = layout.children.filter((child) => child.tag === 'item');
    const stretch = layoutStretches(layout, prior.length);
    stretch.splice(before === undefined ? prior.length : prior.indexOf(before),
        0, ...blocks.map(() => '0'));
    return { text: setXmlNodeAttribute(inserted.text, layout, 'stretch', stretch.join(',')) };
}

const clipboardRootName = '__qt_fake_top_level';
const namedObjects = new Set(['widget', 'layout', 'spacer', 'action', 'actiongroup', 'buttongroup']);

function mapClipboardAssets(xml: string, mapPath: (location: string) => string): string {
    const root = parseXml(xml);
    if (!root) { return xml; }
    const ranges: Array<{ start: number; end: number; replacement: string }> = [];
    const visit = (node: XmlNode, parent?: XmlNode) => {
        if ((node.tag === 'pixmap' || node.tag === 'iconset') && node.attrs.resource) {
            ranges.push({ start: node.start, end: node.openEnd, replacement:
                xmlOpeningWithAttribute(xml.slice(node.start, node.openEnd), 'resource', mapPath(node.attrs.resource)) });
        }
        const value = node.text.trim();
        if ((node.tag === 'pixmap' || node.tag === 'iconset' || parent?.tag === 'iconset')
            && !node.children.length && value && !/^(?::\/|[a-z][a-z\d+.-]+:)/i.test(value)) {
            const end = xml.lastIndexOf('</', node.end - 1);
            const mapped = mapPath(value);
            if (end >= node.openEnd && mapped !== value) {
                ranges.push({ start: node.openEnd, end, replacement: escapeXml(mapped) });
            }
        }
        node.children.forEach(child => visit(child, node));
    };
    visit(root);
    return rewriteRanges(xml, ranges);
}

/** Qt Designer's clipboard stores the selected widgets under a synthetic root. */
export function copyWidgets(
    source: string, selection: Array<{ widget: UiWidget; rect?: string }>, resourcePath: (location: string) => string,
): string {
    const root = parseXml(source);
    if (!root) { return ''; }
    const blocks = selection.filter(({ widget }) => !selection.some(({ widget: parent }) =>
        parent !== widget && parent.node.start < widget.node.start && parent.node.end >= widget.node.end));
    if (!blocks.length) { return ''; }
    const widgets = blocks.map(({ widget, rect }) => {
        const fragment = source.slice(widget.node.start, widget.node.end);
        if (!rect) { return mapClipboardAssets(fragment, resourcePath); }
        const wrapped = '<ui>' + fragment + '</ui>';
        const entry = indexUi(parseXml(wrapped)).ordered[0];
        const updated = entry && setWidgetProperty(wrapped, entry, 'geometry', 'rect', rect).text;
        return mapClipboardAssets(updated ? updated.slice(4, -5) : fragment, resourcePath);
    });
    const classes = new Set<string>();
    const visit = (node: XmlNode) => {
        if (node.tag === 'widget') { classes.add(node.attrs.class); }
        node.children.forEach(visit);
    };
    blocks.forEach(({ widget }) => visit(widget.node));
    const customWidgets = root.children.find((node) => node.tag === 'customwidgets')?.children ?? [];
    const custom = customWidgets.filter((node) => classes.has(childText(node, 'class')))
        .map((node) => source.slice(node.start, node.end));
    const resources = widgets.some(xml => xml.includes(':/') || xml.includes('resource='))
        ? root.children.find((node) => node.tag === 'resources')?.children ?? [] : [];
    const qrc = resources.filter((node) => node.tag === 'include' && node.attrs.location)
        .map((node) => '<include location="' + escapeXmlAttribute(resourcePath(node.attrs.location)) + '"/>');
    return [
        '<?xml version="1.0" encoding="UTF-8"?>', '<ui version="4.0">',
        '<widget name="' + clipboardRootName + '">', ...widgets, '</widget>',
        ...(custom.length ? ['<customwidgets>', ...custom, '</customwidgets>'] : []),
        ...(qrc.length ? ['<resources>', ...qrc, '</resources>'] : []),
        '</ui>',
    ].join('\n');
}

export function readWidgetClipboard(source: string): XmlNode | undefined {
    if (!source || /<!DOCTYPE/i.test(source)) { return undefined; }
    const ui = parseXml(source, true);
    const wrapper = ui?.children.find((node) => node.tag === 'widget');
    const widgets = wrapper?.children.filter((node) => node.tag === 'widget') ?? [];
    return ui?.tag === 'ui' && wrapper?.attrs.name === clipboardRootName
        && widgets.length && widgets.every((node) => node.attrs.class && node.attrs.class !== 'Spacer' && node.attrs.name)
        ? ui : undefined;
}

/**
 * Qt Designer's `Grid::snapValue`: the nearest grid line, but a value exactly between two
 * lines stays on the inner one (25 -> 20, -25 -> -20 for a step of 10).
 */
export function snapToGrid(value: number, grid: number): number {
    const step = Math.max(1, Math.round(grid) || 1);
    const rest = value % step;
    return 2 * Math.abs(rest) > step ? value - rest + (rest > 0 ? step : -step) : value - rest;
}

/**
 * Where Qt Designer puts a pasted group: the mouse position inside the container, snapped to
 * the grid. A position outside the container (or no position at all) means the origin.
 */
export interface PastePlacement {
    /** Mouse position in the coordinates of the target container */
    x: number;
    y: number;
    /** Grid step: the snap size and the increment used to shift the group off existing children */
    grid: number;
    /** Size of the target container; a point outside of it falls back to (0, 0) */
    width?: number;
    height?: number;
    /**
     * The position came from the mouse. Qt shifts the group off an existing child, but a paste
     * at the pointer must land at the pointer: with a mouse position the group is placed
     * exactly (grid snapped), without one the old diagonal shift applies.
     */
    pointer?: boolean;
    /**
     * Parent-relative rectangles of the children that are really on screen. The host reads
     * them from the render; the XML alone cannot tell hidden pages or Qt's internal children.
     */
    siblings?: Array<{ x: number; y: number; w: number; h: number }>;
}

/** Safety net for the diagonal shift loop (a container filled with children) */
const MAX_PASTE_STEPS = 10000;

/**
 * Paste a Qt Designer clipboard document into a container.
 *
 * With a `placement` the group is positioned like Designer does (bounding box to the snapped
 * mouse point, diagonal grid shift while the bottom-right corner hits a child); without one
 * the legacy behaviour applies and the widgets are appended to the container's layout.
 * The result carries the object names of the inserted top-level widgets.
 */
export function pasteWidgets(
    source: string, target: UiWidget, clipboard: string, ui: XmlNode, offset: number,
    resourcePath: (location: string) => string, placement?: PastePlacement,
): EditResult {
    const root = parseXml(source, true);
    if (!root) { return {}; }
    const occupied = new Set<string>();
    const visit = (node: XmlNode, callback: (node: XmlNode, parent?: XmlNode) => void, parent?: XmlNode) => {
        callback(node, parent);
        node.children.forEach((child) => visit(child, callback, node));
    };
    visit(root, (node) => { if (namedObjects.has(node.tag) && node.attrs.name) { occupied.add(node.attrs.name); } });
    const widgets = ui.children.find((node) => node.tag === 'widget')!.children
        .filter((node) => node.tag === 'widget' && node.attrs.class && node.attrs.name);
    if (!widgets.length) { return {}; }
    const names = new Map<string, string>();
    const assigned = new Map<XmlNode, string>();
    for (const widget of widgets) {
        visit(widget, (node) => {
            const original = node.attrs.name;
            if (!namedObjects.has(node.tag) || !original) { return; }
            let name = original;
            const base = original.replace(/_\d+$/, '');
            for (let suffix = 2; occupied.has(name); suffix++) { name = base + '_' + suffix; }
            occupied.add(name);
            assigned.set(node, name);
            if (!names.has(original)) { names.set(original, name); }
        });
    }
    const indent = indentOf(source, target.node.start) + ' ';
    const targetLayout = target.node.children.find((node) => node.tag === 'layout');
    // Qt Designer only pastes freely positioned widgets. A layout target is the internal
    // (legacy) call path, which appends the group as layout items.
    if (placement && targetLayout) { return {}; }
    const coords = (widget: XmlNode) => widget.children.find((node) => node.tag === 'property'
        && node.attrs.name === 'geometry')?.children.find((node) => node.tag === 'rect');
    const xy = (rect: XmlNode | undefined, axis: string) => Number(rect ? childText(rect, axis) : '') || 0;
    const box = (widget: XmlNode) => {
        const rect = coords(widget);
        return { x: xy(rect, 'x'), y: xy(rect, 'y'), w: xy(rect, 'width') || 80, h: xy(rect, 'height') || 24 };
    };
    /** `visible` false: Qt does not show the child, so the pasted group cannot hit it */
    const hiddenChild = (node: XmlNode): boolean => {
        const prop = node.children.find((child) => child.tag === 'property' && child.attrs.name === 'visible');
        return prop ? childText(prop, 'bool') === 'false' : false;
    };
    let dx: number;
    let dy: number;
    if (placement) {
        // Qt Designer moves the clipboard group's bounding box to the (grid snapped) mouse
        // position and then shifts it diagonally by the grid while its bottom-right corner
        // still sits on an existing child. It never clamps the group into the container.
        const boxes = widgets.map(box);
        const left = Math.min(...boxes.map((b) => b.x));
        const top = Math.min(...boxes.map((b) => b.y));
        const width = Math.max(...boxes.map((b) => b.x + b.w)) - left;
        const height = Math.max(...boxes.map((b) => b.y + b.h)) - top;
        const grid = Math.max(1, Math.round(placement.grid) || 1);
        // Qt snaps the mouse point first and only then asks the container: a snapped point
        // outside of it means the origin (formwindow.cpp: snapPoint, then rect().contains).
        let x = snapToGrid(Math.round(placement.x), grid);
        let y = snapToGrid(Math.round(placement.y), grid);
        if (!Number.isFinite(x) || !Number.isFinite(y)
            || (placement.width !== undefined && (x < 0 || x >= placement.width))
            || (placement.height !== undefined && (y < 0 || y >= placement.height))) { x = 0; y = 0; }
        const children = placement.siblings ?? target.node.children
            .filter((node) => node.tag === 'widget' && !hiddenChild(node)).map(box);
        const occupied = (px: number, py: number) => children.some((child) =>
            px >= child.x && px < child.x + child.w && py >= child.y && py < child.y + child.h);
        // A paste at the pointer stays at the pointer; only a paste without a mouse position
        // keeps Qt's diagonal shift off an existing child.
        if (!placement.pointer) {
            for (let guard = 0; guard < MAX_PASTE_STEPS; guard++) {
                if (!occupied(x + width - 1, y + height - 1)
                    || (placement.height !== undefined && y + height > placement.height)) { break; }
                x += grid;
                y += grid;
            }
        }
        dx = x - left;
        dy = y - top;
    } else {
        const positions = new Set(target.node.children.filter((node) => node.tag === 'widget').map((node) =>
            xy(coords(node), 'x') + ',' + xy(coords(node), 'y')));
        let shift = Math.max(1, offset);
        while (!targetLayout && widgets.some((widget) =>
            positions.has((xy(coords(widget), 'x') + shift) + ',' + (xy(coords(widget), 'y') + shift)))) {
            shift += Math.max(1, offset);
        }
        dx = shift;
        dy = shift;
    }
    const blocks = widgets.map((widget) => {
        const ranges: Array<{ start: number; end: number; replacement: string }> = [];
        const replace = (start: number, end: number, replacement: string) =>
            ranges.push({ start: start - widget.start, end: end - widget.start, replacement });
        visit(widget, (node, parent) => {
            const name = assigned.get(node) ?? (node.tag === 'addaction' ? names.get(node.attrs.name) : undefined);
            if (name && name !== node.attrs.name) {
                replace(node.start, node.openEnd,
                    xmlOpeningWithAttribute(clipboard.slice(node.start, node.openEnd), 'name', name));
            }
            const reference = node.tag === 'zorder' || node.tag === 'tabstop'
                || (node.tag === 'cstring' && parent?.tag === 'property' && parent.attrs.name === 'buddy');
            const next = reference ? names.get(node.text.trim()) : undefined;
            if (next && next !== node.text.trim()) {
                replace(node.openEnd, clipboard.lastIndexOf('</', node.end - 1), escapeXml(next));
            }
        });
        const xml = mapClipboardAssets(rewriteRanges(clipboard.slice(widget.start, widget.end), ranges), resourcePath);
        if (targetLayout) { return indent + xml; }
        const wrapped = '<ui>' + xml + '</ui>';
        const entry = indexUi(parseXml(wrapped)).ordered[0];
        const rect = coords(widget);
        const value = [xy(rect, 'x') + dx, xy(rect, 'y') + dy, xy(rect, 'width') || 80, xy(rect, 'height') || 24];
        const positioned = setWidgetProperty(wrapped, entry, 'geometry', 'rect', value.join(',')).text;
        return indent + (positioned?.slice(4, -5) ?? xml);
    });
    const inserted = widgets.map((widget) => assigned.get(widget)).filter((name): name is string => !!name);
    let next = insertWidgetBlocks(source, target, blocks).text;
    if (next === undefined) { return {}; }
    const custom = ui.children.find((node) => node.tag === 'customwidgets')?.children ?? [];
    let parsed = parseXml(next, true);
    if (!parsed) { return {}; }
    const customList = parsed.children.find((node) => node.tag === 'customwidgets');
    const existing = new Set(customList?.children.map((node) => childText(node, 'class')));
    const additions = custom.filter((node) => node.tag === 'customwidget' && !existing.has(childText(node, 'class')));
    if (additions.length) {
        const xml = additions.map((node) => clipboard.slice(node.start, node.end)).join('\n');
        next = insertChildXml(next, customList ?? parsed, customList ? xml : '<customwidgets>\n' + xml + '\n</customwidgets>').text;
        if (next === undefined) { return {}; }
    }
    for (const include of ui.children.find((node) => node.tag === 'resources')?.children ?? []) {
        if (include.tag !== 'include' || !include.attrs.location) { continue; }
        parsed = parseXml(next, true);
        if (!parsed) { return {}; }
        const location = resourcePath(include.attrs.location);
        if (!indexUi(parsed).qrcIncludes.includes(location)) { next = includeUiResource(next, parsed, location); }
    }
    return parseXml(next, true) ? { text: next, names: inserted } : {};
}

function xmlOpeningWithAttribute(opening: string, name: string, value: string): string {
    const attribute = new RegExp('(\\s' + name + '\\s*=\\s*)(["\'])(.*?)\\2');
    const escaped = escapeXmlAttribute(value);
    return attribute.test(opening)
        ? opening.replace(attribute, (_, prefix, quote) => prefix + quote + escaped + quote)
        : opening.replace(/(\s*\/?>)$/, (_, end) => ' ' + name + '="' + escaped + '"' + end);
}

export function setXmlNodeAttribute(source: string, node: XmlNode, name: string, value: string): string {
    const opening = xmlOpeningWithAttribute(source.slice(node.start, node.openEnd), name, value);
    return source.slice(0, node.start) + opening + source.slice(node.openEnd);
}

export function removeXmlNodeAttribute(source: string, node: XmlNode, name: string): string {
    const attribute = new RegExp('\\s+' + name + '\\s*=\\s*(["\'])(.*?)\\1');
    const opening = source.slice(node.start, node.openEnd).replace(attribute, '');
    return source.slice(0, node.start) + opening + source.slice(node.openEnd);
}

function layoutStretches(layout: XmlNode, count: number): string[] {
    const values = (layout.attrs.stretch ?? '').split(',');
    return Array.from({ length: count }, (_, i) => values[i]?.trim() || '0');
}

function lineRange(source: string, node: XmlNode): { start: number; end: number } {
    const first = source.lastIndexOf('\n', node.start - 1) + 1;
    const start = source.slice(first, node.start).trim() ? node.start : first;
    const eol = /^[ \t]*(?:\r?\n)/.exec(source.slice(node.end));
    return { start, end: node.end + (eol?.[0].length ?? 0) };
}

function rewriteRanges(source: string, ranges: Array<{ start: number; end: number; replacement?: string }>): string {
    let cursor = 0;
    const parts: string[] = [];
    for (const { start, end, replacement } of ranges.sort((a, b) => a.start - b.start || b.end - a.end)) {
        if (end <= cursor) { continue; }
        if (start > cursor) { parts.push(source.slice(cursor, start)); }
        if (replacement !== undefined) { parts.push(replacement); }
        cursor = end;
    }
    parts.push(source.slice(cursor));
    return parts.join('');
}

export function layoutCell(item: XmlNode) {
    return {
        row: Number(item.attrs.row) || 0, column: Number(item.attrs.column) || 0,
        rows: Math.max(1, Number(item.attrs.rowspan) || 1), columns: Math.max(1, Number(item.attrs.colspan) || 1),
    };
}

function gridTrackValues(layout: XmlNode, prop: string): string[] {
    return layout.attrs[prop]?.trim() ? layout.attrs[prop].split(',') : [];
}

export function gridDimensions(layout: XmlNode) {
    let rows = Math.max(1, gridTrackValues(layout, 'rowstretch').length, gridTrackValues(layout, 'rowminimumheight').length);
    let columns = Math.max(1, gridTrackValues(layout, 'columnstretch').length, gridTrackValues(layout, 'columnminimumwidth').length);
    for (const item of layout.children) {
        if (item.tag !== 'item') { continue; }
        const cell = layoutCell(item);
        rows = Math.max(rows, cell.row + cell.rows);
        columns = Math.max(columns, cell.column + cell.columns);
    }
    return { rows, columns };
}

export function shiftedGridCell(cell: ReturnType<typeof layoutCell>, track: GridTrack) {
    const axis = track.axis;
    const extent = axis === 'row' ? 'rows' : 'columns';
    if (cell[axis] >= track.index) { return { ...cell, [axis]: cell[axis] + 1 }; }
    if (cell[axis] + cell[extent] > track.index) { return { ...cell, [extent]: cell[extent] + 1 }; }
    return cell;
}

export function insertGridTrack(
    source: string, layout: XmlNode, track: GridTrack, minimum = 0, movingItem?: XmlNode,
): EditResult {
    if (layout.attrs.class !== 'QGridLayout') { return {}; }
    const row = track.axis === 'row';
    const count = gridDimensions(layout)[row ? 'rows' : 'columns'];
    if (!Number.isInteger(track.index) || track.index < 0 || track.index > count || count >= MAX_GRID_TRACKS) { return {}; }
    const extent = row ? 'rows' : 'columns';
    const span = row ? 'rowspan' : 'colspan';
    const changes: Array<{ start: number; end: number; replacement: string }> = [];
    let opening = source.slice(layout.start, layout.openEnd);
    const minProp = row ? 'rowminimumheight' : 'columnminimumwidth';
    for (const prop of [minProp, row ? 'rowstretch' : 'columnstretch']) {
        const values = gridTrackValues(layout, prop);
        const inserted = prop === minProp ? minimum : 0;
        if (prop !== minProp && track.index >= values.length) { continue; }
        while (values.length < track.index) { values.push('0'); }
        values.splice(track.index, 0, String(inserted));
        if (prop === minProp) {
            while (values.length < count + 1) { values.push('0'); }
        }
        opening = xmlOpeningWithAttribute(opening, prop, values.join(','));
    }
    changes.push({ start: layout.start, end: layout.openEnd, replacement: opening });
    for (const item of layout.children) {
        if (item.tag !== 'item' || item === movingItem) { continue; }
        const before = layoutCell(item);
        const after = shiftedGridCell(before, track);
        if (before === after) { continue; }
        const moved = before[track.axis] !== after[track.axis];
        changes.push({
            start: item.start, end: item.openEnd,
            replacement: xmlOpeningWithAttribute(source.slice(item.start, item.openEnd),
                moved ? track.axis : span, String(moved ? after[track.axis] : after[extent])),
        });
    }
    return { text: rewriteRanges(source, changes) };
}

function withoutNodes(source: string, nodes: XmlNode[]): string {
    return rewriteRanges(source, nodes.map((node) => lineRange(source, node)));
}

export type LayoutWidget = { x: number; y: number; w: number; h: number } & (
    { widget: UiWidget } | { spacer: SpacerProperties & { name: string } }
);

function layoutRows(widgets: LayoutWidget[]): LayoutWidget[][] {
    const rows: LayoutWidget[][] = [];
    for (const w of widgets.slice().sort((a, b) => a.y - b.y || a.x - b.x)) {
        const last = rows[rows.length - 1];
        const anchor = last?.[0];
        if (anchor && Math.abs(w.y + w.h / 2 - anchor.y - anchor.h / 2) < Math.min(w.h, anchor.h) / 2) {
            last.push(w);
        } else {
            rows.push([w]);
        }
    }
    return rows.map((line) => line.sort((a, b) => a.x - b.x));
}

export function applyWidgetLayout(
    source: string, owner: UiWidget, cls: LayoutClass, widgets: LayoutWidget[], wrapper?: { name: string; rect: string },
): EditResult {
    if (owner.node.children.some((node) => node.tag === 'layout')
        || widgets.some((entry) => 'widget' in entry && (entry.widget.parent !== owner.node || entry.widget.inLayout))) { return {}; }
    const xmlOf = (entry: LayoutWidget): LayoutItem['xml'] => 'spacer' in entry
        ? (indent) => spacerBlock(indent, entry.spacer.name, entry.spacer)
        : source.slice(entry.widget.node.start, entry.widget.node.end);
    const items: LayoutItem[] = [];
    if (cls === 'QHBoxLayout' || cls === 'QVBoxLayout') {
        const ordered = widgets.slice().sort((a, b) => cls === 'QHBoxLayout'
            ? a.x - b.x || a.y - b.y : a.y - b.y || a.x - b.x);
        items.push(...ordered.map((entry) => ({ xml: xmlOf(entry) })));
    } else {
        const rows = layoutRows(widgets);
        let row = 0;
        for (const line of rows) {
            if (cls === 'QFormLayout') {
                line.forEach((entry, column) => items.push({
                    xml: xmlOf(entry), row: row + Math.floor(column / 2),
                    column: line.length === 1 && (!('widget' in entry) || entry.widget.cls !== 'QLabel') ? 1 : column % 2,
                }));
                row += Math.ceil(line.length / 2);
            } else {
                line.forEach((entry, column) => items.push({ xml: xmlOf(entry), row, column }));
                row++;
            }
        }
    }

    const realWidgets = widgets.flatMap((entry) => 'widget' in entry ? [entry.widget] : []);
    const selected = new Set(realWidgets.map((widget) => widget.name));
    const removed = realWidgets.map((widget) => widget.node);
    if (wrapper) {
        removed.push(...owner.node.children.filter((node) => node.tag === 'zorder' && selected.has(node.text.trim())));
    }
    const text = withoutNodes(source, removed);
    const parent = indexUi(parseXml(text)).ordered.find((widget) => widget.node.start === owner.node.start);
    if (!parent) { return {}; }
    const indent = indentOf(text, parent.node.start) + ' ';
    const layout = layoutBlock(source, wrapper ? indent + ' ' : indent, cls, wrapper?.name ?? owner.name, items);
    const block = wrapper ? layoutContainer(indent, wrapper.name, wrapper.rect, layout) : layout;
    return insertChildXml(text, parent.node, block);
}

/** Detach flat widget layouts. The generated packing spacer can be discarded. */
export function detachableLayout(owner: UiWidget): XmlNode | undefined {
    const layout = owner.node.children.find((node) => node.tag === 'layout');
    if (!layout || !isLayoutClass(layout.attrs.class)) { return undefined; }
    const trailing = trailingSpacerItem(layout);
    return layout.children.every((node) => node === trailing || node.tag === 'property' || node.tag === 'attribute'
        || (node.tag === 'item' && node.children.length === 1 && ['widget', 'spacer'].includes(node.children[0].tag)))
        ? layout : undefined;
}

export function detachWidgetLayout(
    source: string, owner: UiWidget, layout: XmlNode, geometries: Map<XmlNode, string>,
): EditResult {
    const trailing = trailingSpacerItem(layout);
    const widgets = layout.children.filter((node) => node.tag === 'item' && node !== trailing
        && node.children[0]?.tag === 'widget').map((node) => node.children[0]);
    const edited: string[] = [];
    const indent = indentOf(source, owner.node.start) + ' ';
    for (const node of widgets) {
        const rect = geometries.get(node);
        if (!rect) { return {}; }
        const fragment = '<ui>' + source.slice(node.start, node.end) + '</ui>';
        const widget = indexUi(parseXml(fragment)).ordered[0];
        if (!widget) { return {}; }
        const result = setWidgetProperty(fragment, widget, 'geometry', 'rect', rect);
        if (result.text === undefined) { return result; }
        edited.push(indent + result.text.slice(4, -5));
    }
    const { start, end } = lineRange(source, layout);
    const replacement = edited.length ? edited.join('\n') + '\n' : '';
    return { text: source.slice(0, start) + replacement + source.slice(end) };
}

/** Move items owned by this layout while preserving their individual XML attributes. */
export function moveLayoutItems(
    source: string, layout: XmlNode, widgets: UiWidget[], placement: LayoutPlacement,
): EditResult {
    const all = layout.children.filter((node) => node.tag === 'item');
    const moving = new Set(widgets.map((widget) => widget.layoutItem));
    const kept = all.filter((item) => !moving.has(item));
    if (all.length - kept.length !== widgets.length) { return {}; }
    const selected = all.filter((item) => moving.has(item));
    const grid = ['QGridLayout', 'QFormLayout'].includes(layout.attrs.class);
    if (grid && 'row' in placement && selected.length === 1) {
        const item = selected[0];
        if (Number(item.attrs.row ?? 0) === placement.row && Number(item.attrs.column ?? 0) === placement.column) {
            return { text: source };
        }
        const targets = [{ node: item, row: placement.row, column: placement.column }];
        if (placement.swap) {
            targets.push({
                node: placement.swap, row: Number(item.attrs.row ?? 0), column: Number(item.attrs.column ?? 0),
            });
        }
        let text = source;
        for (const { node, row, column } of targets.sort((a, b) => b.node.start - a.node.start)) {
            const updated = setXmlNodeAttribute(text, node, 'column', String(column));
            text = setXmlNodeAttribute(updated, { ...node, openEnd: node.openEnd + updated.length - text.length },
                'row', String(row));
        }
        return { text };
    }
    if (grid || 'row' in placement) { return {}; }
    const index = placement.before ? kept.indexOf(placement.before) : -1;
    if (index < 0 && placement.before) { return {}; }
    kept.splice(index < 0 ? kept.length : index, 0, ...selected);
    if (all.every((item, i) => item === kept[i])) { return { text: source }; }
    let text = source;
    for (let i = all.length - 1; i >= 0; i--) {
        if (all[i] !== kept[i]) {
            text = text.slice(0, all[i].start) + source.slice(kept[i].start, kept[i].end) + text.slice(all[i].end);
        }
    }
    if (layout.attrs.stretch !== undefined) {
        const values = new Map(all.map((item, i) => [item, i]));
        const stretch = layoutStretches(layout, all.length);
        text = setXmlNodeAttribute(text, layout, 'stretch', kept.map((item) => stretch[values.get(item)!]).join(','));
    }
    return { text };
}

/** Move existing widget XML as a unit; tab order, connections and resource references stay intact. */
export function reparentWidgets(
    source: string, target: UiWidget, moves: Array<{ widget: UiWidget; rect: string }>, placement?: LayoutPlacement,
): EditResult {
    const layout = target.node.children.find((child) => child.tag === 'layout');
    if (layout && placement && 'row' in placement && placement.insert) {
        const moving = moves.find(({ widget }) => widget.layout === layout)?.widget.layoutItem;
        const changed = insertGridTrack(source, layout, placement.insert, 0, moving);
        if (changed.text === undefined) { return changed; }
        const next = indexUi(parseXml(changed.text));
        const parent = next.widgets.get(target.name)?.[0];
        const remapped = moves.flatMap(({ widget, rect }) => {
            const entry = (widget.node.tag === 'spacer' ? next.spacers : next.widgets).get(widget.name)?.[0];
            return entry ? [{ widget: entry, rect }] : [];
        });
        return parent && remapped.length === moves.length
            ? reparentWidgets(changed.text, parent, remapped, { row: placement.row, column: placement.column })
            : {};
    }
    if (layout && placement && moves.every(({ widget }) => widget.layout === layout)) {
        return moveLayoutItems(source, layout, moves.map(({ widget }) => widget), placement);
    }
    const switched = moves.filter(({ widget }) => widget.parent !== target.node || (!!layout && widget.layout !== layout));
    if (!switched.length || switched.some(({ widget }) => !widget.parent || (widget.inLayout && !widget.layoutItem)
        || (target.node.start >= widget.node.start && target.node.end <= widget.node.end)
        || moves.some((other) => other.widget !== widget && other.widget.node.start > widget.node.start
            && other.widget.node.end <= widget.node.end))) { return {}; }
    // Mixed selections already partly inside the destination use their original layout order.
    if (placement && layout && switched.length !== moves.length) { return {}; }
    const moved = new Set(switched.map(({ widget }) => widget.node));
    const removed = new Set(switched.map(({ widget }) => widget.layoutItem ?? widget.node));
    for (const { widget } of switched) {
        for (const node of widget.parent!.children) {
            if (node.tag === 'zorder' && node.text.trim() === widget.name) { removed.add(node); }
        }
    }
    let text = withoutNodes(source, [...removed]);
    const parse = (value: string) => indexUi(parseXml(value));
    const boxLayouts = new Set(switched.map(({ widget }) => widget.layout).filter((node): node is XmlNode =>
        !!node && ['QHBoxLayout', 'QVBoxLayout'].includes(node.attrs.class) && node.attrs.stretch !== undefined));
    for (const original of [...boxLayouts].sort((a, b) => b.start - a.start)) {
        // The opening tag survives removal. Removed siblings before it may shift its offset.
        const preceding = [...removed].map((node) => lineRange(source, node))
            .filter((range) => range.end <= original.start);
        if ([...removed].some((node) => node.start <= original.start && node.end >= original.end)) { continue; }
        const offset = preceding.reduce((sum, range) => sum + range.end - range.start, 0);
        const items = original.children.filter((child) => child.tag === 'item');
        const stretch = layoutStretches(original, items.length).filter((_, i) => !removed.has(items[i]));
        text = setXmlNodeAttribute(text, { ...original, start: original.start - offset, openEnd: original.openEnd - offset },
            'stretch', stretch.join(','));
    }
    const next = parse(text).widgets.get(target.name)?.[0];
    if (!next) { return {}; }
    const indent = indentOf(text, next.node.start) + ' ';
    const blocks: string[] = [];
    for (const { widget, rect } of switched) {
        if (widget.node.tag === 'spacer') {
            if (!layout || !isLayoutClass(layout.attrs.class)) { return {}; }
            blocks.push(indent + source.slice(widget.node.start, widget.node.end));
            continue;
        }
        const fragment = '<ui>' + source.slice(widget.node.start, widget.node.end) + '</ui>';
        const entry = parse(fragment).ordered[0];
        if (!entry) { return {}; }
        const updated = setWidgetProperty(fragment, entry, 'geometry', 'rect', rect);
        if (updated.text === undefined) { return updated; }
        blocks.push(indent + updated.text.slice(4, -5));
    }
    const nextLayout = next.node.children.find((child) => child.tag === 'layout');
    const before = placement && !('row' in placement) ? placement.before : undefined;
    const mapped = before && nextLayout
        ? { before: nextLayout.children.filter((child) => child.tag === 'item')[
            layout!.children.filter((child) => child.tag === 'item').indexOf(before)] }
        : placement;
    const inserted = insertWidgetBlocks(text, next, blocks, mapped);
    if (inserted.text === undefined) { return inserted; }
    text = inserted.text;
    if (next.node.children.some((node) => node.tag === 'zorder')) {
        const container = parse(text).widgets.get(target.name)?.[0];
        if (!container) { return {}; }
        const tags = switched.map(({ widget }) => indent + '<zorder>' + escapeXml(widget.name) + '</zorder>');
        const raised = insertChildXml(text, container.node, tags.join('\n'));
        if (raised.text === undefined) { return raised; }
        text = raised.text;
    }
    const stayed = moves.filter(({ widget }) => !moved.has(widget.node) && !widget.inLayout);
    if (!stayed.length) { return { text }; }
    const updatedIndex = parse(text);
    const edits = stayed.map(({ widget, rect }) => ({ widget: updatedIndex.widgets.get(widget.name)?.[0], rect }));
    if (edits.some((edit) => !edit.widget)) { return {}; }
    return applyGeometryEdits(text, edits.map((edit) => ({ widget: edit.widget!, rect: edit.rect })));
}

export function changeStackingOrder(
    source: string, parent: UiWidget, names: string[], selection: Set<string>, front: boolean,
): EditResult {
    const selected = names.filter((name) => selection.has(name));
    const rest = names.filter((name) => !selection.has(name));
    if (!selected.length || !rest.length) { return { text: source }; }
    const order = front ? rest.concat(selected) : selected.concat(rest);
    if (order.every((name, i) => name === names[i])) { return { text: source }; }

    const prior = parent.node.children.filter((child) => child.tag === 'zorder');
    const next = withoutNodes(source, prior);
    const owner = indexUi(parseXml(next)).ordered.find((widget) => widget.node.start === parent.node.start);
    if (!owner) { return {}; }
    const indent = indentOf(next, owner.node.start) + ' ';
    const tags = order.map((name) => indent + '<zorder>' + escapeXml(name) + '</zorder>');
    return insertChildXml(next, owner.node, tags.join('\n'));
}

/** Page containers own their pages directly, even when a page has a layout of its own. */
export function insertPage(
    source: string, container: UiWidget, name: string, at: number,
    caption?: { attribute: 'title' | 'label'; text: string },
): EditResult {
    const indent = indentOf(source, container.node.start) + ' ';
    const open = indent + '<widget class="QWidget" name="' + escapeXml(name) + '"';
    const page = caption
        ? open + '>\n' + indent + ' <attribute name="' + caption.attribute + '">\n'
            + indent + '  <string>' + escapeXml(caption.text) + '</string>\n'
            + indent + ' </attribute>\n' + indent + '</widget>'
        : open + '/>';
    const before = container.node.children.filter((child) => child.tag === 'widget')[at];
    return insertChildXml(source, container.node, page, before?.start);
}

export function swapPages(source: string, first: XmlNode, second: XmlNode): EditResult {
    return { text: rewriteRanges(source, [
        { start: first.start, end: first.end, replacement: source.slice(second.start, second.end) },
        { start: second.start, end: second.end, replacement: source.slice(first.start, first.end) },
    ]) };
}

function insertChildXml(source: string, target: XmlNode, item: string, at?: number): EditResult {
    const expanded = expandEmptyElement(source, target, item);
    if (expanded !== undefined) { return { text: expanded }; }
    const closing = '</' + target.tag + '>';
    const anchor = at ?? source.lastIndexOf(closing, target.end - 1);
    if (anchor < target.openEnd) {
        return { error: localize('Could not find the closing tag {0} of the container', closing) };
    }

    const lineStart = source.lastIndexOf('\n', anchor - 1) + 1;
    if (!source.slice(lineStart, anchor).trim()) {
        return { text: source.slice(0, lineStart) + item + '\n' + source.slice(lineStart) };
    }
    const indent = indentOf(source, target.start) + (at === undefined ? '' : ' ');
    return { text: source.slice(0, anchor) + '\n' + item + '\n' + indent + source.slice(anchor) };
}

/** Rename an object and update the Designer references in the same .ui file. */
export function renameWidget(source: string, widget: UiWidget, rawName: string, root = parseXml(source)): EditResult {
    const name = rawName.trim();
    if (!name || /[\u0000-\u001f]/.test(name)) {
        return { error: localize('Enter a valid object name') };
    }
    if (!root || widget.node.tag !== 'widget' || !widget.name) { return {}; }
    if (name === widget.name) { return { text: source }; }

    const ranges: Array<{ start: number; end: number; replacement?: string }> = [];
    const replaceAttribute = (node: XmlNode) => ranges.push({
        start: node.start, end: node.openEnd,
        replacement: xmlOpeningWithAttribute(source.slice(node.start, node.openEnd), 'name', name),
    });
    const replaceReference = (node: XmlNode) => {
        const end = source.lastIndexOf('</', node.end - 1);
        if (end < node.openEnd) { return; }
        const raw = source.slice(node.openEnd, end);
        const leading = raw.match(/^\s*/)?.[0] ?? '';
        const trailing = raw.match(/\s*$/)?.[0] ?? '';
        ranges.push({ start: node.openEnd, end, replacement: leading + escapeXml(name) + trailing });
    };
    let conflict = false;
    let found = false;
    const visit = (node: XmlNode, parent?: XmlNode) => {
        if (node === widget.node) {
            found = true;
            replaceAttribute(node);
        } else if (['widget', 'layout', 'spacer', 'action', 'actiongroup', 'buttongroup'].includes(node.tag)
            && (node.attrs.name === name || node.attrs.name === widget.name)) {
            conflict = true;
        }
        if (parent === widget.node && node.tag === 'property' && node.attrs.name === 'objectName') {
            ranges.push(lineRange(source, node));
            return;
        }
        if (node.text.trim() === widget.name &&
            (node.tag === 'zorder' || node.tag === 'tabstop'
                || (parent?.tag === 'connection' && ['sender', 'receiver'].includes(node.tag))
                || (node.tag === 'cstring' && parent?.tag === 'property' && parent.attrs.name === 'buddy'))) {
            replaceReference(node);
        }
        if (node.tag === 'addaction' && node.attrs.name === widget.name) { replaceAttribute(node); }
        node.children.forEach((child) => visit(child, node));
    };
    visit(root);
    if (conflict) { return { error: localize('Object names must be unique in the form') }; }
    return found ? { text: rewriteRanges(source, ranges) } : {};
}

/** Remove selected objects and their references using offsets from one XML snapshot. */
export function removeWidgets(source: string, widgets: UiWidget[], root = parseXml(source)): EditResult {
    if (!root || !widgets.length) { return {}; }
    const selected = new Set(widgets.map((widget) => widget.layoutItem ?? widget.node));
    const removedNames = new Set<string>();
    const keptNames = new Set<string>();
    const survivors: XmlNode[] = [];
    const cuts: XmlNode[] = [];
    const collect = (node: XmlNode, ancestorRemoved: boolean) => {
        const removed = ancestorRemoved || selected.has(node);
        if (!ancestorRemoved && removed) { cuts.push(node); }
        if (!removed) { survivors.push(node); }
        if (['widget', 'action', 'actiongroup', 'buttongroup'].includes(node.tag) && node.attrs.name) {
            (removed ? removedNames : keptNames).add(node.attrs.name);
        }
        for (const child of node.children) { collect(child, removed); }
    };
    collect(root, false);
    if (!cuts.length) { return {}; }

    const gone = (name: string) => removedNames.has(name) && !keptNames.has(name);
    const ranges: Array<{ start: number; end: number; replacement?: string }> = cuts.map((node) => lineRange(source, node));
    for (const node of survivors) {
        if (((node.tag === 'zorder' || node.tag === 'tabstop') && gone(node.text.trim()))
            || (node.tag === 'connection' && (gone(childText(node, 'sender')) || gone(childText(node, 'receiver'))))
            || (node.tag === 'property' && node.attrs.name === 'buddy' && gone(childText(node, 'cstring')))
            || (node.tag === 'addaction' && gone(node.attrs.name))) {
            ranges.push(lineRange(source, node));
        }
        if (node.tag === 'layout' && node.attrs.stretch !== undefined
            && ['QHBoxLayout', 'QVBoxLayout'].includes(node.attrs.class)) {
            const items = node.children.filter((child) => child.tag === 'item');
            if (items.some((item) => selected.has(item))) {
                const stretch = layoutStretches(node, items.length).filter((_, i) => !selected.has(items[i]));
                ranges.push({
                    start: node.start, end: node.openEnd,
                    replacement: xmlOpeningWithAttribute(source.slice(node.start, node.openEnd), 'stretch', stretch.join(',')),
                });
            }
        }
    }
    return { text: rewriteRanges(source, ranges) };
}

export function removeWidget(source: string, widget: UiWidget): EditResult {
    // Callers may supply an index created separately from the XML tree.
    const root = parseXml(source);
    const index = indexUi(root);
    const indexed = widget.node.tag === 'spacer' ? index.spacers : index.widgets;
    const victim = indexed.get(widget.name)?.find((entry) => entry.node.start === widget.node.start);
    return victim ? removeWidgets(source, [victim], root) : {};
}

// ---------------------------------------------------------------- items (<item>)

/**
 * Items of list widgets. In the .ui file QComboBox / QListWidget keep them as `<item>`
 * children of the widget:
 *     <widget class="ComboBox" name="cbb_">
 *      <property name="geometry">…</property>
 *      <item>
 *       <property name="text">
 *        <string>Continuous</string>
 *       </property>
 *      </item>
 *     </widget>
 *
 * These items hang directly off `<widget>` (not inside a `<layout>`), so node order is fine.
 * An item may carry an icon and other properties, so every change is a **minimal replace**.
 */
export interface UiItem {
    index: number;
    text: string;
    node: XmlNode;
}

/** The node behind `<property name="text">` of an `<item>` (a string or similar) */
function itemTextNode(item: XmlNode): XmlNode | undefined {
    const prop = item.children.find((c) => c.tag === 'property'
        && c.attrs.name === 'text');
    return prop ? prop.children[0] : undefined;
}

function itemTextFields(item: XmlNode): XmlNode[] {
    return item.children.filter((node) => node.tag === 'property' && node.attrs.name === 'text'
        && node.children[0]?.tag === 'string').map((node) => node.children[0]);
}

const ITEM_EDITOR_LIMIT = 64;

export function itemMatrix(widget: UiWidget, cls: string) {
    if (cls !== 'QTreeWidget' && cls !== 'QTableWidget') { return undefined; }
    const tree = cls === 'QTreeWidget';
    const children = (node: XmlNode, tag: string) => node.children.filter((child) => child.tag === tag);
    const columns = children(widget.node, 'column');
    const headers = children(widget.node, 'row');
    const items = children(widget.node, 'item');
    const count = (tag: string, nodes: XmlNode[], fallback: number) => nodes.length
        || Math.max(0, Number(widget.props.get(tag + 'Count')?.value ?? fallback) || 0);
    const width = count('column', columns, tree ? 1 : 0);
    const height = tree ? 0 : count('row', headers, 0);
    const indexes = (length: number) => Array.from({ length: Math.min(length, ITEM_EDITOR_LIMIT) }, (_, i) => i);
    const cellByKey = new Map(items.map((node) => [node.attrs.row + ':' + node.attrs.column, node]));
    const textOf = (node?: XmlNode) => node ? itemTextNode(node)?.text ?? '' : '';
    const treeRows: { path: number[]; cells: string[] }[] = [];
    let cropped = width > ITEM_EDITOR_LIMIT || height > ITEM_EDITOR_LIMIT;
    const visit = (node: XmlNode, path: number[]) => {
        if (treeRows.length >= ITEM_EDITOR_LIMIT) { cropped = true; return; }
        const fields = itemTextFields(node);
        treeRows.push({ path, cells: indexes(width).map((i) => fields[i]?.text ?? '') });
        const nested = children(node, 'item');
        for (let i = 0; i < nested.length && treeRows.length <= ITEM_EDITOR_LIMIT; i++) {
            visit(nested[i], [...path, i]);
            if (treeRows.length >= ITEM_EDITOR_LIMIT && i + 1 < nested.length) { cropped = true; break; }
        }
    };
    if (tree) {
        for (let i = 0; i < items.length; i++) {
            if (treeRows.length >= ITEM_EDITOR_LIMIT) { cropped = true; break; }
            visit(items[i], [i]);
        }
    }
    return {
        tree, width, height, cropped,
        columns: indexes(width).map((i) => textOf(columns[i])),
        headers: indexes(height).map((i) => textOf(headers[i])),
        rows: tree ? treeRows : indexes(height).map((row) => ({
            path: [row], cells: indexes(width).map((col) => textOf(cellByKey.get(row + ':' + col))),
        })),
    };
}

export function editItemMatrix(source: string, widget: UiWidget, cls: string,
    action: string, path: number[], column: number, value: string): EditResult {
    const matrix = itemMatrix(widget, cls);
    if (!matrix || !Array.isArray(path) || path.length > ITEM_EDITOR_LIMIT
        || path.some((n) => !Number.isInteger(n) || n < 0)) { return {}; }
    const childNodes = (node: XmlNode, tag: string) => node.children.filter((child) => child.tag === tag);
    const root = widget.node;
    const textProperty = (value: string) => '<property name="text"><string>' + escapeXml(value) + '</string></property>';
    const append = (node: XmlNode, block: string, before?: XmlNode): EditResult => {
        if (before) { return { text: source.slice(0, before.start) + block + '\n' + source.slice(before.start) }; }
        const expanded = expandEmptyElement(source, node, block);
        if (expanded !== undefined) { return { text: expanded }; }
        const close = source.lastIndexOf('</' + node.tag, node.end - 1);
        return close >= node.openEnd ? { text: source.slice(0, close) + block + '\n' + source.slice(close) } : {};
    };
    const setText = (node: XmlNode) => {
        const field = itemTextNode(node);
        return field ? { text: replaceNodeText(source, field, value) } : append(node, textProperty(value));
    };
    const row = path[0];
    const columnIndex = Number.isInteger(column) && column >= 0 && column < matrix.width;
    const rowIndex = Number.isInteger(row) && row >= 0 && row < matrix.height;
    if (action === 'columnTitle' || action === 'rowTitle') {
        const isColumn = action === 'columnTitle';
        const tag = isColumn ? 'column' : 'row';
        const n = isColumn ? column : row;
        if (isColumn ? !columnIndex : !rowIndex) { return {}; }
        const existing = childNodes(root, tag)[n];
        if (existing) { return setText(existing); }
        if ((isColumn ? matrix.width : matrix.height) > ITEM_EDITOR_LIMIT) { return {}; }
        const entries = Array.from({ length: isColumn ? matrix.width : matrix.height }, (_, i) => i === n
            ? '<' + tag + '>' + textProperty(value) + '</' + tag + '>' : '<' + tag + '/>');
        return append(root, entries.join('\n'), root.children.find((node) => node.tag === 'item'));
    }
    let treeItem: XmlNode | undefined = root;
    if (matrix.tree) {
        for (const i of path) { treeItem = treeItem && childNodes(treeItem, 'item')[i]; }
        if (!treeItem) { return {}; }
        if (action === 'removeNode' && treeItem !== root) { return { text: withoutNodes(source, [treeItem]) }; }
        if (action === 'addNode' && !matrix.cropped && matrix.rows.length < ITEM_EDITOR_LIMIT) {
            return append(treeItem, '<item>' + textProperty(value) + '</item>');
        }
    }
    if (action === 'cell' && columnIndex) {
        if (!matrix.tree && rowIndex) {
            const existing = childNodes(root, 'item').find((node) =>
                Number(node.attrs.row) === row && Number(node.attrs.column) === column);
            return existing ? setText(existing) : append(root,
                `<item row="${row}" column="${column}">${textProperty(value)}</item>`);
        }
        if (matrix.tree && treeItem && treeItem !== root) {
            const fields = itemTextFields(treeItem);
            const field = fields[column];
            if (field) { return { text: replaceNodeText(source, field, value) }; }
            const extra = Array.from({ length: column - fields.length + 1 }, (_, i) =>
                textProperty(i + fields.length === column ? value : '')).join('\n');
            return append(treeItem, extra, treeItem.children.find((node) => node.tag === 'item'));
        }
    }
    if (matrix.cropped || !['addRow', 'addColumn', 'removeRow', 'removeColumn'].includes(action)) { return {}; }
    const isColumn = action.endsWith('Column');
    const tag = isColumn ? 'column' : 'row';
    const count = isColumn ? matrix.width : matrix.height;
    const heads = childNodes(root, tag);
    if (matrix.tree && !isColumn) { return {}; }
    if (action.startsWith('add')) {
        if (count >= ITEM_EDITOR_LIMIT) { return {}; }
        const blocks = Array.from({ length: count - heads.length + 1 }, () => '<' + tag + '/>');
        return append(root, blocks.join('\n'), root.children.find((node) => node.tag === 'item'));
    }
    if (!count || matrix.tree) { return {}; }
    const removed = childNodes(root, 'item').filter((node) => Number(node.attrs[tag]) === count - 1);
    if (heads[count - 1]) { removed.push(heads[count - 1]); }
    const edited = withoutNodes(source, removed);
    const index = indexUi(parseXml(edited));
    const updated = index.widgets.get(widget.name)?.find((entry) => entry.node.start === widget.node.start);
    return updated ? setWidgetProperty(edited, updated, tag + 'Count', 'number', String(count - 1)) : {};
}

export function listItems(widget: UiWidget): UiItem[] {
    const out: UiItem[] = [];
    for (const c of widget.node.children) {
        if (c.tag !== 'item') { continue; }
        const t = itemTextNode(c);
        out.push({ index: out.length, text: t ? t.text : '', node: c });
    }
    return out;
}

/**
 * Replace the text content of a node (keeping attributes like `<string notr="true">`).
 *
 * Note that `node.end` points *after* the closing tag (the parser advances past it), so
 * the content range is `[openEnd, < of the closing tag)` - do not slice to node.end.
 */
function replaceNodeText(source: string, node: XmlNode, text: string): string {
    const open = source.slice(node.start, node.openEnd);
    if (open.endsWith('/>')) {
        return source.slice(0, node.start)
            + `<${node.tag}>${escapeXml(text)}</${node.tag}>` + source.slice(node.end);
    }
    const close = source.lastIndexOf('</' + node.tag, node.end);
    if (close < node.openEnd) { return source; }
    return source.slice(0, node.openEnd) + escapeXml(text) + source.slice(close);
}

/** XML of one `<item>` block (no leading indent, no trailing newline) */
function itemXml(indent: string, text: string): string {
    return `<item>\n`
        + `${indent} <property name="text">\n`
        + `${indent}  <string>${escapeXml(text)}</string>\n`
        + `${indent} </property>\n`
        + `${indent}</item>`;
}

/** Change the text of the item at `index` */
export function setItemText(
    source: string, widget: UiWidget, index: number, text: string,
): EditResult {
    const it = listItems(widget)[index];
    if (!it) { return { error: localize('There is no item #{0}', index + 1) }; }
    const t = itemTextNode(it.node);
    if (t) { return { text: replaceNodeText(source, t, text) }; }
    // this item has no text property: insert one right after <item>
    const indent = indentOf(source, it.node.start) + ' ';
    const block = `\n${indent}<property name="text">\n${indent} <string>`
        + `${escapeXml(text)}</string>\n${indent}</property>`;
    return { text: source.slice(0, it.node.openEnd) + block + source.slice(it.node.openEnd) };
}

/** Append an item (after the last one; on a widget without items, at the end) */
export function addItem(source: string, widget: UiWidget, text: string): EditResult {
    const items = listItems(widget);
    const itemIndent = indentOf(source, widget.node.start) + ' ';
    if (items.length > 0) {
        const last = items[items.length - 1];
        return {
            text: source.slice(0, last.node.end) + '\n' + itemIndent
                + itemXml(itemIndent, text) + source.slice(last.node.end),
        };
    }
    const closeIdx = source.lastIndexOf('</widget>', widget.node.end);
    if (closeIdx < 0 || closeIdx < widget.node.start) {
        return { error: localize('Could not find the closing tag of the widget') };
    }
    // hand the indent in front of </widget> over to the new item
    const before = source.slice(0, closeIdx).replace(/[ \t]*$/, '');
    const closeIndent = indentOf(source, closeIdx);
    return {
        text: before + itemIndent + itemXml(itemIndent, text) + '\n'
            + closeIndent + source.slice(closeIdx),
    };
}

/** Remove the item at `index` (with its line indent and newline, no blank line) */
export function removeItem(source: string, widget: UiWidget, index: number): EditResult {
    const it = listItems(widget)[index];
    if (!it) { return { error: localize('There is no item #{0}', index + 1) }; }
    let start = it.node.start;
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    if (/^[ \t]*$/.test(source.slice(lineStart, start))) { start = lineStart; }
    let end = it.node.end;
    while (end < source.length && (source[end] === ' ' || source[end] === '\t')) { end++; }
    if (source[end] === '\r') { end++; }
    if (source[end] === '\n') { end++; }
    return { text: source.slice(0, start) + source.slice(end) };
}

/** Move the item at `from` to position `to` (reorders the blocks, contents untouched) */
export function moveItem(
    source: string, widget: UiWidget, from: number, to: number,
): EditResult {
    const items = listItems(widget);
    if (!items[from]) { return { error: localize('There is no item #{0}', from + 1) }; }
    if (to < 0 || to >= items.length || to === from) { return { text: source }; }

    const first = items[0];
    const last = items[items.length - 1];
    const regionStart = source.lastIndexOf('\n', first.node.start - 1) + 1;
    const region = source.slice(regionStart, last.node.end);
    const blocks = items.map((it) => source.slice(it.node.start, it.node.end));
    // only whitespace may sit between the items, otherwise reordering would drop something
    let rest = region;
    for (const b of blocks) { rest = rest.replace(b, ''); }
    if (!/^[ \t\r\n]*$/.test(rest)) {
        return { error: localize('There is other content between the items, cannot reorder') };
    }
    const indent = indentOf(source, first.node.start);
    const order = blocks.slice();
    const [moved] = order.splice(from, 1);
    order.splice(to, 0, moved);
    return {
        text: source.slice(0, regionStart) + indent + order.join('\n' + indent)
            + source.slice(last.node.end),
    };
}

/**
 * Compute the smallest replacement range that turns oldText into newText.
 * Only that range is replaced on write - replacing the whole document makes VS Code
 * re-diff and re-tokenize the entire XML, which is slow on big files.
 */
export function diffRange(oldText: string, newText: string): {
    start: number; end: number; insert: string;
} {
    const a = oldText;
    const b = newText;
    const max = Math.min(a.length, b.length);
    let start = 0;
    while (start < max && a.charCodeAt(start) === b.charCodeAt(start)) { start++; }
    // VS Code positions cannot address the middle of a CRLF or a Unicode surrogate pair.
    const splitsUnit = (text: string, i: number): boolean => {
        const left = text.charCodeAt(i - 1);
        const right = text.charCodeAt(i);
        return (left === 13 && right === 10)
            || (left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff);
    };
    if (splitsUnit(a, start) || splitsUnit(b, start)) { start--; }
    let tail = 0;
    while (tail < max - start
        && a.charCodeAt(a.length - 1 - tail) === b.charCodeAt(b.length - 1 - tail)) {
        tail++;
    }
    if (tail > 0 && (splitsUnit(a, a.length - tail) || splitsUnit(b, b.length - tail))) { tail--; }
    return { start, end: a.length - tail, insert: b.slice(start, b.length - tail) };
}

// ------------------------------------------------------- morph, promote, demote

/**
 * Qt Designer's "Morph into" model (morphmenu.cpp) and its "Promote to" / "Demote"
 * task menu (promotiontaskmenu.cpp).
 *
 * Morphing rewrites the `class` attribute of an existing `<widget>` and drops what the
 * target class clearly cannot carry: properties of another widget family, the item list
 * of a model view, page titles of a plain container. The object name, the geometry, the
 * layouts, the page subtrees, generic and dynamic (`stdset="0"`) properties and every
 * reference (connections, z-order, tab order, buddy) stay.
 *
 * Promoting registers a `<customwidget>` and only changes the class attribute - the
 * promoted class derives from the class the widget already has, so all properties stay
 * valid. Demoting restores the base class and keeps the registered definition so the
 * promotion stays reusable. Nothing here compiles or runs user C++.
 */

type XmlRange = { start: number; end: number; replacement?: string };

const CLASS_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*$/;

/** A C++ class name: an identifier, optionally namespace qualified, never markup. */
export function isWidgetClassName(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 128
        && CLASS_NAME_PATTERN.test(value);
}

/** A header path (`mywidget.h`, `acme/widget.h`); no markup, no control characters. */
function isHeaderName(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 512
        && !/[\u0000-\u001f\u007f<>"'&]/.test(value);
}

/** The groups of Qt Designer's morph menu: only members of a group morph into each other. */
const MORPH_GROUPS: readonly (readonly string[])[] = [
    ['QWidget', 'QFrame', 'QGroupBox'],
    ['QTabWidget', 'QStackedWidget', 'QToolBox'],
    ['QListView', 'QListWidget', 'QTreeView', 'QTreeWidget', 'QTableView', 'QTableWidget', 'QColumnView'],
    ['QCheckBox', 'QRadioButton', 'QPushButton', 'QToolButton', 'QCommandLinkButton'],
    ['QDateTimeEdit', 'QDateEdit', 'QTimeEdit', 'QSpinBox', 'QDoubleSpinBox'],
    ['QTextEdit', 'QPlainTextEdit', 'QTextBrowser'],
];

const SIMPLE_WIDGET_CLASSES: readonly string[] = ['QWidget', 'QFrame', 'QGroupBox'];
const PAGE_CONTAINER_CLASSES: readonly string[] = ['QTabWidget', 'QStackedWidget', 'QToolBox'];
/** `<attribute>` a page carries for its container (see UiWidget.attrs). */
const PAGE_ATTRIBUTES: Readonly<Record<string, 'title' | 'label'>> = {
    QTabWidget: 'title', QStackedWidget: 'title', QToolBox: 'label',
};

function pageAttribute(cls: string): 'title' | 'label' | undefined {
    return Object.prototype.hasOwnProperty.call(PAGE_ATTRIBUTES, cls) ? PAGE_ATTRIBUTES[cls] : undefined;
}

/**
 * The classes the "Morph into" menu offers for `cls`, never `cls` itself.
 *
 * `pageCount` is the number of pages of a page container and unlocks the cross-group
 * entries: a plain container can always be morphed into a page container (its content is
 * wrapped into one page), a page container only into a plain container while it has at
 * most one page - a second page would have to be dropped. Without a page count those
 * cross-group entries stay hidden.
 */
export function morphWidgetCandidates(cls: string, pageCount?: number): readonly string[] {
    const name = typeof cls === 'string' ? cls.trim() : '';
    const group = MORPH_GROUPS.find((entries) => entries.includes(name));
    if (!group) { return []; }
    const candidates = group.filter((entry) => entry !== name);
    if (SIMPLE_WIDGET_CLASSES.includes(name)) {
        candidates.push(...PAGE_CONTAINER_CLASSES);
    } else if (pageAttribute(name) && (pageCount === 0 || pageCount === 1)) {
        candidates.push(...SIMPLE_WIDGET_CLASSES);
    }
    return candidates;
}

interface WidgetProfile {
    /** Base class in Qt's hierarchy; its properties stay valid after a morph. */
    base?: string;
    /** Properties the class declares itself (writable ones only). */
    props?: readonly string[];
}

/**
 * The distinguishing properties of the morphable classes. A property no profile mentions
 * is generic and always kept, so a forgotten entry can never lose data.
 */
const WIDGET_PROFILES: ReadonlyMap<string, WidgetProfile> = new Map<string, WidgetProfile>([
    ['QWidget', {}],
    ['QFrame', { base: 'QWidget', props: ['frameShape', 'frameShadow', 'lineWidth', 'midLineWidth', 'frameWidth', 'frameRect'] }],
    ['QGroupBox', { base: 'QWidget', props: ['title', 'flat', 'checkable', 'checked'] }],
    ['QTabWidget', {
        base: 'QWidget', props: ['tabPosition', 'tabShape', 'currentIndex', 'iconSize', 'elideMode',
            'usesScrollButtons', 'documentMode', 'tabBarAutoHide', 'movable', 'tabsClosable'],
    }],
    ['QStackedWidget', { base: 'QFrame', props: ['currentIndex'] }],
    ['QToolBox', { base: 'QFrame', props: ['currentIndex'] }],
    ['QAbstractItemView', {
        base: 'QFrame', props: ['editTriggers', 'tabKeyNavigation', 'showDropIndicator', 'alternatingRowColors',
            'selectionMode', 'selectionBehavior', 'iconSize', 'textElideMode', 'verticalScrollMode',
            'horizontalScrollMode', 'autoScroll', 'autoScrollMargin', 'dragEnabled', 'dragDropMode',
            'dragDropOverwriteMode', 'defaultDropAction', 'dropIndicatorShown', 'autoExpandDelay'],
    }],
    ['QListView', {
        base: 'QAbstractItemView', props: ['viewMode', 'uniformItemSizes', 'batchSize', 'isWrapping', 'resizeMode',
            'layoutMode', 'spacing', 'gridSize', 'flow', 'wordWrap', 'selectionRectVisible', 'modelColumn', 'movement'],
    }],
    ['QListWidget', { base: 'QListView', props: ['currentRow', 'sortingEnabled'] }],
    ['QTreeView', {
        base: 'QAbstractItemView', props: ['animated', 'allColumnsShowFocus', 'wordWrap', 'headerHidden',
            'expandsOnDoubleClick', 'itemsExpandable', 'sortingEnabled', 'rootIsDecorated', 'uniformRowHeights', 'indentation'],
    }],
    ['QTreeWidget', { base: 'QTreeView', props: ['columnCount'] }],
    ['QTableView', { base: 'QAbstractItemView', props: ['sortingEnabled', 'showGrid', 'gridStyle', 'cornerButtonEnabled', 'wordWrap'] }],
    ['QTableWidget', { base: 'QTableView', props: ['rowCount', 'columnCount', 'currentRow', 'currentColumn'] }],
    ['QColumnView', { base: 'QAbstractItemView', props: ['resizeGripsVisible'] }],
    ['QAbstractButton', {
        base: 'QWidget', props: ['text', 'icon', 'iconSize', 'checkable', 'checked', 'autoExclusive',
            'autoRepeat', 'autoRepeatDelay', 'autoRepeatInterval', 'down'],
    }],
    ['QPushButton', { base: 'QAbstractButton', props: ['flat', 'default', 'autoDefault'] }],
    ['QCheckBox', { base: 'QAbstractButton', props: ['tristate'] }],
    ['QRadioButton', { base: 'QAbstractButton' }],
    ['QToolButton', { base: 'QAbstractButton', props: ['toolButtonStyle', 'autoRaise', 'arrowType', 'popupMode'] }],
    ['QCommandLinkButton', { base: 'QPushButton', props: ['description'] }],
    ['QAbstractSpinBox', {
        base: 'QWidget', props: ['alignment', 'buttonSymbols', 'specialValueText', 'accelerated', 'correctionMode',
            'keyboardTracking', 'readOnly', 'showGroupSeparator', 'wrapping'],
    }],
    ['QSpinBox', { base: 'QAbstractSpinBox', props: ['minimum', 'maximum', 'singleStep', 'displayIntegerBase', 'prefix', 'suffix', 'value'] }],
    ['QDoubleSpinBox', { base: 'QAbstractSpinBox', props: ['minimum', 'maximum', 'singleStep', 'decimals', 'prefix', 'suffix', 'value'] }],
    ['QDateTimeEdit', {
        base: 'QAbstractSpinBox', props: ['date', 'time', 'dateTime', 'minimumDate', 'maximumDate', 'minimumTime',
            'maximumTime', 'minimumDateTime', 'maximumDateTime', 'calendarPopup', 'currentSection',
            'currentSectionIndex', 'displayFormat', 'timeSpec'],
    }],
    ['QDateEdit', { base: 'QDateTimeEdit' }],
    ['QTimeEdit', { base: 'QDateTimeEdit' }],
    ['QTextEdit', {
        base: 'QWidget', props: ['html', 'plainText', 'acceptRichText', 'autoFormatting', 'cursorWidth',
            'lineWrapColumnOrWidth', 'lineWrapMode', 'overwriteMode', 'readOnly', 'tabChangesFocus',
            'tabStopDistance', 'textInteractionFlags', 'undoRedoEnabled', 'placeholderText', 'wordWrapMode'],
    }],
    ['QPlainTextEdit', {
        base: 'QWidget', props: ['plainText', 'placeholderText', 'readOnly', 'undoRedoEnabled', 'lineWrapMode',
            'wordWrapMode', 'tabChangesFocus', 'tabStopDistance', 'maximumBlockCount', 'backgroundVisible',
            'centerOnScroll', 'overwriteMode', 'textInteractionFlags', 'documentTitle'],
    }],
    ['QTextBrowser', { base: 'QTextEdit', props: ['openExternalLinks', 'openLinks', 'searchPaths', 'source'] }],
    ['QComboBox', {
        base: 'QWidget', props: ['currentIndex', 'currentText', 'editable', 'insertPolicy', 'duplicatesEnabled',
            'maxCount', 'minimumContentsLength', 'sizeAdjustPolicy', 'modelColumn'],
    }],
]);

const classPropertyCache = new Map<string, Set<string> | undefined>();

/** Every property a known class supports (its own plus the inherited ones). */
function classProperties(cls: string): Set<string> | undefined {
    if (classPropertyCache.has(cls)) { return classPropertyCache.get(cls); }
    const chain: string[] = [];
    let current: string | undefined = cls;
    while (current && !chain.includes(current)) {
        chain.push(current);
        current = WIDGET_PROFILES.get(current)?.base;
    }
    const known = chain.some((name) => WIDGET_PROFILES.has(name));
    let props: Set<string> | undefined;
    if (known) {
        props = new Set<string>();
        for (const name of chain) {
            for (const prop of WIDGET_PROFILES.get(name)?.props ?? []) { props.add(prop); }
        }
    }
    classPropertyCache.set(cls, props);
    return props;
}

/** property -> classes that support it; only these properties are ever dropped. */
const PROPERTY_OWNERS = new Map<string, Set<string>>();
for (const cls of WIDGET_PROFILES.keys()) {
    for (const prop of classProperties(cls) ?? []) {
        const owners = PROPERTY_OWNERS.get(prop) ?? new Set<string>();
        owners.add(cls);
        PROPERTY_OWNERS.set(prop, owners);
    }
}

function propertySupported(cls: string, prop: string): boolean {
    const owners = PROPERTY_OWNERS.get(prop);
    if (!owners) { return true; }                 // generic property: never dropped
    if (!classProperties(cls)) { return true; }   // unknown target: keep everything
    return owners.has(cls);
}

/** `<number>`/`<double>` are not interchangeable between the spin boxes. */
const NUMERIC_VALUE_KINDS: Readonly<Record<string, string>> = { QSpinBox: 'number', QDoubleSpinBox: 'double' };

// ------------------------------------------------------------------ item lists

type ItemShape = 'none' | 'flat' | 'tree' | 'table';

const ITEM_SHAPES: Readonly<Record<string, ItemShape>> = {
    QListWidget: 'flat', QComboBox: 'flat', QTreeWidget: 'tree', QTableWidget: 'table',
};

/** `undefined`: the class is unknown, its item list is left alone. */
function itemShape(cls: string): ItemShape | undefined {
    if (Object.prototype.hasOwnProperty.call(ITEM_SHAPES, cls)) { return ITEM_SHAPES[cls]; }
    return classProperties(cls) ? 'none' : undefined;
}

interface ItemRow {
    /** `<property name="text">` blocks, one per column */
    texts: string[];
    /** the other children of the item (icon, flags, ...) */
    other: string[];
    /** nesting level of a tree item */
    depth: number;
}

function shiftBlock(block: string, from: string, to: string): string {
    if (!from || from === to) { return block; }
    return block.split('\n').map((line) => line.startsWith(from) ? to + line.slice(from.length) : line).join('\n');
}

function lineStartOf(source: string, node: XmlNode): number {
    return source.lastIndexOf('\n', node.start - 1) + 1;
}

function readItemRows(source: string, widget: UiWidget, shape: ItemShape, indent: string): ItemRow[] {
    const rows: ItemRow[] = [];
    const read = (node: XmlNode, depth: number): ItemRow => {
        const texts: string[] = [];
        const other: string[] = [];
        for (const child of node.children) {
            if (child.tag === 'item') { continue; }
            const xml = shiftBlock(source.slice(child.start, child.end), indentOf(source, child.start), indent);
            if (child.tag === 'property' && child.attrs.name === 'text' && child.children[0]?.tag === 'string') {
                texts.push(xml);
            } else {
                other.push(xml);
            }
        }
        return { texts, other, depth };
    };
    if (shape === 'table') {
        const cells = widget.node.children.filter((child) => child.tag === 'item')
            .map((child) => ({ node: child, row: Number(child.attrs.row) || 0, column: Number(child.attrs.column) || 0 }))
            .sort((a, b) => a.row - b.row || a.column - b.column);
        for (const cell of cells) { rows.push(read(cell.node, 0)); }
        return rows;
    }
    const visit = (node: XmlNode, depth: number): void => {
        for (const child of node.children) {
            if (child.tag !== 'item') { continue; }
            rows.push(read(child, depth));
            visit(child, depth + 1);
        }
    };
    visit(widget.node, 0);
    return rows;
}

function renderItemRows(rows: ItemRow[], shape: ItemShape, indent: string): string[] {
    const inner = indent + ' ';
    if (shape === 'table') {
        return rows.flatMap((row, index) => {
            const texts = row.texts.length ? row.texts : [''];
            return texts.map((text, column) => {
                const children = [text, ...(column === 0 ? row.other : [])].filter((xml) => xml !== '');
                const open = indent + '<item row="' + index + '" column="' + column + '"';
                return children.length
                    ? open + '>\n' + children.map((xml) => inner + xml).join('\n') + '\n' + indent + '</item>'
                    : open + '/>';
            });
        });
    }
    if (shape === 'flat') {
        return rows.map((row) => {
            const children = [row.texts[0] ?? '', ...row.other].filter((xml) => xml !== '');
            return children.length
                ? indent + '<item>\n' + children.map((xml) => inner + xml).join('\n') + '\n' + indent + '</item>'
                : indent + '<item/>';
        });
    }
    let index = 0;
    const build = (depth: number): string[] => {
        const blocks: string[] = [];
        while (index < rows.length && rows[index].depth >= depth) {
            const row = rows[index++];
            const itemIndent = indent + ' '.repeat(row.depth);
            const itemInner = itemIndent + ' ';
            const nested = build(row.depth + 1);
            const lines = [itemIndent + '<item>'];
            for (const xml of [...row.texts, ...row.other]) { lines.push(itemInner + xml); }
            lines.push(...nested);
            lines.push(itemIndent + '</item>');
            blocks.push(lines.join('\n'));
        }
        return blocks;
    };
    return build(0);
}

/**
 * Replace the item list of a widget by the shape the target class expects. Items the
 * target cannot represent (a model view has none) are removed, everything else is
 * re-emitted so no text is lost.
 */
function morphItemRanges(
    source: string, widget: UiWidget, from: ItemShape, to: ItemShape, indent: string, ranges: XmlRange[],
): void {
    const items = widget.node.children.filter((child) => child.tag === 'item');
    const rows = widget.node.children.filter((child) => child.tag === 'row');
    const columns = widget.node.children.filter((child) => child.tag === 'column');
    if (to === 'none') {
        for (const node of [...items, ...rows, ...columns]) { ranges.push(lineRange(source, node)); }
        return;
    }
    if (from === to) { return; }
    const dropped = to === 'flat' ? [...rows, ...columns] : to === 'tree' ? [...rows] : [];
    const removed = [...dropped, ...items].sort((a, b) => a.start - b.start);
    if (!removed.length) { return; }
    const blocks: string[] = [];
    if (items.length) {
        const data = readItemRows(source, widget, from, indent);
        if (to === 'table' || to === 'tree') {
            const needed = Math.max(1, ...data.map((row) => row.texts.length));
            for (let i = columns.length; i < needed; i++) { blocks.push(indent + '<column/>'); }
            if (to === 'table') {
                for (let i = rows.length; i < data.length; i++) { blocks.push(indent + '<row/>'); }
            }
        }
        blocks.push(...renderItemRows(data, to, indent));
    }
    for (let i = 0; i < removed.length - 1; i++) { ranges.push(lineRange(source, removed[i])); }
    const last = removed[removed.length - 1];
    const range = lineRange(source, last);
    const inline = source.slice(range.start, last.start).trim() !== '';
    ranges.push({
        start: range.start, end: range.end,
        replacement: blocks.length ? blocks.join('\n') + (inline ? '' : '\n') : undefined,
    });
}

// --------------------------------------------------------------- page subtrees

function usedObjectNames(root: XmlNode): Set<string> {
    const names = new Set<string>();
    const visit = (node: XmlNode): void => {
        if (namedObjects.has(node.tag) && node.attrs.name) { names.add(node.attrs.name); }
        node.children.forEach(visit);
    };
    visit(root);
    return names;
}

function uniqueObjectName(root: XmlNode, base: string): string {
    const names = usedObjectNames(root);
    let name = base;
    for (let suffix = 2; names.has(name); suffix++) { name = base + '_' + suffix; }
    return name;
}

/** A page may only disappear when nothing but z-order/tab-order refers to it. */
function pageReferenceIsSafe(root: XmlNode, name: string): boolean {
    if (!name) { return true; }
    let safe = true;
    const visit = (node: XmlNode, parent?: XmlNode): void => {
        if (node.text.trim() === name && (node.tag === 'sender' || node.tag === 'receiver'
            || (node.tag === 'cstring' && parent?.tag === 'property' && parent.attrs.name === 'buddy'))) {
            safe = false;
        }
        node.children.forEach((child) => visit(child, node));
    };
    visit(root);
    return safe;
}

function insertBeforeClose(source: string, widget: UiWidget, blocks: string[], indent: string): XmlRange | undefined {
    const close = source.lastIndexOf('</' + widget.node.tag, widget.node.end - 1);
    if (close < widget.node.openEnd) { return undefined; }
    const lineStart = source.lastIndexOf('\n', close - 1) + 1;
    const prefix = source.slice(lineStart, close);
    const body = blocks.join('\n');
    return prefix.trim()
        ? { start: close, end: close, replacement: body + '\n' + indent }
        : { start: lineStart, end: close, replacement: body + '\n' + prefix };
}

function isRootWidget(root: XmlNode, widget: UiWidget): boolean {
    return root.children.some((child) => child.tag === 'widget'
        && (child === widget.node || child.start === widget.node.start));
}

function resolveWidget(index: UiIndex, widget: UiWidget): UiWidget | undefined {
    if (!widget || typeof widget !== 'object' || !widget.node) { return undefined; }
    const name = typeof widget.name === 'string' && widget.name ? widget.name : widget.node.attrs.name ?? '';
    if (!name) { return undefined; }
    const entries = (widget.node.tag === 'spacer' ? index.spacers : index.widgets).get(name) ?? [];
    return entries.find((entry) => entry.node.start === widget.node.start) ?? entries[0];
}

function resolveWidgets(source: string, root: XmlNode, targets: UiWidget[]): UiWidget[] {
    const index = indexUi(root, source);
    const out: UiWidget[] = [];
    const seen = new Set<number>();
    for (const target of Array.isArray(targets) ? targets : []) {
        const widget = resolveWidget(index, target);
        if (!widget || seen.has(widget.node.start)) { continue; }
        seen.add(widget.node.start);
        out.push(widget);
    }
    return out;
}

/**
 * Morph a widget into another class of its group (plus the safe cross-group page
 * conversions, see `morphWidgetCandidates`).
 */
export function morphWidget(source: string, widget: UiWidget, to: string): EditResult {
    const target = typeof to === 'string' ? to.trim() : '';
    if (!isWidgetClassName(target)) { return { error: localize('Enter a valid widget class name') }; }
    const root = parseXml(source);
    if (!root) { return { error: localize('The form could not be read') }; }
    const current = resolveWidget(indexUi(root, source), widget);
    if (!current) { return { error: localize('The widget is no longer part of the form') }; }
    if (isRootWidget(root, current)) { return { error: localize('The root widget of the form cannot be morphed') }; }
    if (current.cls === target) { return { text: source }; }

    const pages = current.node.children.filter((child) => child.tag === 'widget');
    if (!morphWidgetCandidates(current.cls, pages.length).includes(target)) {
        return { error: localize('{0} cannot be morphed into {1}', current.cls, target) };
    }

    const sourcePage = pageAttribute(current.cls);
    const targetPage = pageAttribute(target);
    const wrap = !sourcePage && !!targetPage;
    const unwrap = !!sourcePage && !targetPage;
    const childIndent = indentOf(source, current.node.start) + ' ';
    const opening = source.slice(current.node.start, current.node.openEnd);
    const selfClosing = opening.endsWith('/>');
    let openingReplacement = xmlOpeningWithAttribute(opening, 'class', target);
    const ranges: XmlRange[] = [];

    // 1. properties the target class does not have
    const supported = classProperties(target);
    for (const [name, prop] of current.props) {
        if (prop.node.attrs.stdset === '0') { continue; }   // dynamic property: keep
        if (supported && !propertySupported(target, name)) {
            ranges.push(lineRange(source, prop.node));
            continue;
        }
        const kind = NUMERIC_VALUE_KINDS[target];
        const value = prop.node.children[0];
        if (kind && name === 'value' && value && value.tag !== kind
            && (value.tag === 'number' || value.tag === 'double')) {
            const number = Number(prop.value);
            const text = kind === 'double'
                ? String(Number.isFinite(number) ? number : 0)
                : String(Math.round(Number.isFinite(number) ? number : 0));
            ranges.push({ start: value.start, end: value.end, replacement: '<' + kind + '>' + text + '</' + kind + '>' });
        }
    }

    // 2. item lists the target class does not support
    const targetShape = itemShape(target);
    if (targetShape !== undefined) {
        morphItemRanges(source, current, itemShape(current.cls) ?? 'none', targetShape, childIndent, ranges);
    }

    // 3. page titles / labels follow the target container
    if (!wrap && !unwrap) {
        for (const page of pages) {
            for (const attribute of page.children) {
                if (attribute.tag !== 'attribute') { continue; }
                const name = attribute.attrs.name;
                if (name !== 'title' && name !== 'label') { continue; }
                if (targetPage === name) { continue; }
                if (targetPage) {
                    ranges.push({
                        start: attribute.start, end: attribute.openEnd,
                        replacement: xmlOpeningWithAttribute(
                            source.slice(attribute.start, attribute.openEnd), 'name', targetPage),
                    });
                } else {
                    ranges.push(lineRange(source, attribute));
                }
            }
        }
    }

    // 4. wrap the content into one page / lift the single page back up
    if (wrap) {
        const pageName = uniqueObjectName(root, target === 'QTabWidget' ? 'tab' : 'page');
        const attribute = PAGE_ATTRIBUTES[target];
        const caption = target === 'QTabWidget' ? 'Tab 1' : 'Page 1';
        const page = (body: string): string => childIndent
            + '<widget class="QWidget" name="' + escapeXmlAttribute(pageName) + '">\n'
            + childIndent + ' <attribute name="' + attribute + '">\n'
            + childIndent + '  <string>' + escapeXml(caption) + '</string>\n'
            + childIndent + ' </attribute>'
            + (body ? '\n' + body : '')
            + '\n' + childIndent + '</widget>';
        const content = current.node.children.filter((child) => child.tag !== 'property' && child.tag !== 'attribute');
        if (!content.length) {
            if (selfClosing) {
                openingReplacement = openingReplacement.slice(0, -2) + '>\n' + page('')
                    + '\n' + childIndent + '</' + current.node.tag + '>';
            } else {
                const range = insertBeforeClose(source, current, [page('')], childIndent);
                if (range) { ranges.push(range); }
            }
        } else {
            const first = content[0];
            const last = content[content.length - 1];
            const lineStart = lineStartOf(source, first);
            const inline = source.slice(lineStart, first.start).trim() !== '';
            const start = inline ? first.start : lineStart;
            const body = shiftBlock(source.slice(start, last.end), inline ? '' : childIndent, childIndent + ' ');
            ranges.push({ start, end: last.end, replacement: (inline ? '\n' : '') + page(body) });
        }
    } else if (unwrap) {
        const page = pages[0];
        if (page) {
            const name = page.attrs.name ?? '';
            if (!pageReferenceIsSafe(root, name)) {
                return { error: localize('The page {0} is used by a connection and cannot be removed', name) };
            }
            const lifted = page.children.filter((child) => child.tag !== 'property' && child.tag !== 'attribute');
            const range = lineRange(source, page);
            if (!lifted.length) {
                ranges.push(range);
            } else {
                const start = lineStartOf(source, lifted[0]);
                const block = shiftBlock(source.slice(start, lifted[lifted.length - 1].end),
                    indentOf(source, lifted[0].start), childIndent);
                ranges.push({ start: range.start, end: range.end, replacement: block + '\n' });
            }
            for (const child of current.node.children) {
                if ((child.tag === 'zorder' || child.tag === 'tabstop') && child.text.trim() === name) {
                    ranges.push(lineRange(source, child));
                }
            }
            if (name) {
                for (const order of root.children.filter((child) => child.tag === 'tabstops')) {
                    for (const stop of order.children) {
                        if (stop.tag === 'tabstop' && stop.text.trim() === name) {
                            ranges.push(lineRange(source, stop));
                        }
                    }
                }
            }
        }
    }

    ranges.push({ start: current.node.start, end: current.node.openEnd, replacement: openingReplacement });
    const text = rewriteRanges(source, ranges);
    return parseXml(text) ? { text } : { error: localize('The form could not be updated') };
}

export interface WidgetPromotion {
    cls: string;
    base: string;
    header: string;
    global: boolean;
}

/** The `<customwidget>` declarations of a form, i.e. the promoted widget classes. */
export function widgetPromotions(root: XmlNode): WidgetPromotion[] {
    const list = root?.children.find((node) => node.tag === 'customwidgets');
    if (!list) { return []; }
    const out: WidgetPromotion[] = [];
    for (const node of list.children) {
        if (node.tag !== 'customwidget') { continue; }
        const cls = childText(node, 'class');
        const base = childText(node, 'extends');
        const headerNode = node.children.find((child) => child.tag === 'header');
        const header = headerNode?.text.trim() ?? '';
        if (!cls || !base || !header) { continue; }
        out.push({ cls, base, header, global: headerNode?.attrs.location === 'global' });
    }
    return out;
}

function normalizePromotion(definition: WidgetPromotion): { value?: WidgetPromotion; error?: string } {
    if (!definition || typeof definition !== 'object') {
        return { error: localize('Enter a valid custom widget') };
    }
    const cls = typeof definition.cls === 'string' ? definition.cls.trim() : '';
    const base = typeof definition.base === 'string' ? definition.base.trim() : '';
    const header = typeof definition.header === 'string' ? definition.header.trim() : '';
    if (!isWidgetClassName(cls) || !isWidgetClassName(base)) {
        return { error: localize('Enter a valid C++ class name') };
    }
    if (!isHeaderName(header)) { return { error: localize('Enter a valid header name') }; }
    if (cls === base) { return { error: localize('The promoted class must differ from its base class') }; }
    return { value: { cls, base, header, global: definition.global === true } };
}

function customWidgetXml(promotion: WidgetPromotion, indent: string): string {
    const inner = indent + ' ';
    const header = promotion.global
        ? '<header location="global">' + escapeXml(promotion.header) + '</header>'
        : '<header>' + escapeXml(promotion.header) + '</header>';
    return indent + '<customwidget>\n'
        + inner + '<class>' + escapeXml(promotion.cls) + '</class>\n'
        + inner + '<extends>' + escapeXml(promotion.base) + '</extends>\n'
        + inner + header + '\n'
        + indent + '</customwidget>';
}

function insertTopLevelBlock(source: string, root: XmlNode, block: string): EditResult {
    const before = root.children.find((node) => ['resources', 'connections', 'tabstops'].includes(node.tag));
    return insertChildXml(source, root, block, before?.start);
}

/**
 * Promote the selected widgets (all of the same class) to a custom class and register
 * its `<customwidget>` definition once. A matching definition is reused, a conflicting
 * one is rejected.
 */
export function promoteWidgets(source: string, targets: UiWidget[], definition: WidgetPromotion): EditResult {
    const normalized = normalizePromotion(definition);
    if (!normalized.value) { return { error: normalized.error }; }
    const promotion = normalized.value;
    const root = parseXml(source);
    if (!root) { return { error: localize('The form could not be read') }; }
    const resolved = resolveWidgets(source, root, targets);
    if (!resolved.length) { return {}; }
    if (resolved.some((widget) => isRootWidget(root, widget))) {
        return { error: localize('The root widget of the form cannot be promoted') };
    }
    const existing = widgetPromotions(root).find((entry) => entry.cls === promotion.cls);
    if (existing && (existing.base !== promotion.base || existing.header !== promotion.header
        || existing.global !== promotion.global)) {
        return { error: localize('A different custom widget definition for {0} already exists', promotion.cls) };
    }
    if (resolved.every((widget) => widget.cls === promotion.cls)) { return { text: source }; }
    if (resolved.some((widget) => widget.cls !== resolved[0].cls)) {
        return { error: localize('Select widgets of the same class to promote') };
    }
    if (resolved[0].cls !== promotion.base) {
        return { error: localize('{0} can only be promoted from {1} widgets', promotion.cls, promotion.base) };
    }

    let text = rewriteRanges(source, resolved.map((widget) => ({
        start: widget.node.start, end: widget.node.openEnd,
        replacement: xmlOpeningWithAttribute(source.slice(widget.node.start, widget.node.openEnd), 'class', promotion.cls),
    })));
    if (!existing) {
        const parsed = parseXml(text);
        if (!parsed) { return { error: localize('The form could not be read') }; }
        const rootIndent = indentOf(text, parsed.start);
        const block = customWidgetXml(promotion, rootIndent + '  ');
        const list = parsed.children.find((node) => node.tag === 'customwidgets');
        const inserted = list ? insertChildXml(text, list, block)
            : insertTopLevelBlock(text, parsed,
                rootIndent + ' <customwidgets>\n' + block + '\n' + rootIndent + ' </customwidgets>');
        if (inserted.text === undefined) { return inserted; }
        text = inserted.text;
    }
    return parseXml(text) ? { text } : { error: localize('The form could not be updated') };
}

/**
 * Demote the selected promoted widgets back to the base class of their registered
 * `<customwidget>`. The definition stays in the form so it can be reused.
 */
export function demoteWidgets(source: string, targets: UiWidget[]): EditResult {
    const root = parseXml(source);
    if (!root) { return { error: localize('The form could not be read') }; }
    const resolved = resolveWidgets(source, root, targets);
    if (!resolved.length) { return {}; }
    if (resolved.some((widget) => isRootWidget(root, widget))) {
        return { error: localize('The root widget of the form cannot be demoted') };
    }
    if (resolved.some((widget) => widget.cls !== resolved[0].cls)) {
        return { error: localize('Select widgets of the same class to demote') };
    }
    const cls = resolved[0].cls;
    const promotion = widgetPromotions(root).find((entry) => entry.cls === cls);
    if (!promotion) { return { error: localize('{0} is not a promoted widget', cls) }; }
    return {
        text: rewriteRanges(source, resolved.map((widget) => ({
            start: widget.node.start, end: widget.node.openEnd,
            replacement: xmlOpeningWithAttribute(
                source.slice(widget.node.start, widget.node.openEnd), 'class', promotion.base),
        }))),
    };
}
