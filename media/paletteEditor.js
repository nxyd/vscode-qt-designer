/**
 * QPalette editor of the widget property "palette".
 *
 * Modelled on Qt Designer 5.15 (qttools/src/designer/src/components/propertyeditor/paletteeditor.cpp):
 *  - PaletteModel: one row per QPalette::ColorRole and exactly three columns, Active, Inactive and
 *    Disabled, with the role name in the header (`headerData`) and one brush per cell
 *    (`setData(group, role, brush)`); the reset of a row clears the role in all three columns,
 *    because Qt 5's QPalette::setColor/setBrush only ever touches one group;
 *  - the dialog around it (OK / Cancel, no live write into the form);
 *  - designerpropertymanager.cpp (PaletteProperty): the palette row of the property sheet is
 *    edited by that dialog, and its reset arrow removes the whole <property name="palette"> so the
 *    widget inherits the parent / application palette again.
 *
 * The value is the <palette> element exactly as it sits in the .ui file (QFormBuilder's
 * DomPalette / DomColorrole / DomBrush / DomColor), so every edit is a splice into that text:
 * colorroles the user did not touch keep their bytes, which is what keeps gradient and texture
 * brushes, pattern brushstyles, comments and unknown elements/attributes alive. A role without a
 * <colorrole> is inherited, and its cell then shows the baseline the host reported instead of an
 * invented colour.
 *
 * Integration contract
 * --------------------
 * window.qtDesignerPalette.open(msg, {t, post}) -> boolean
 *   msg = {
 *     token: string,          // required; every message below is token guarded
 *     value: string,          // the <palette> element from the .ui source, '' when unset
 *                             // (alias: xml)
 *     name?: string,          // widget name, shown in the subtitle
 *     className?: string,     // widget class, shown in the subtitle
 *     defaults?: PaletteDefaults,   // effective palette of the widget (alias: meta)
 *     inherited?: PaletteDefaults,  // baseline palette without this widget's own overrides
 *     records?: unknown[],          // optional shared record pool for unhydrated defaults
 *   }
 *   PaletteDefaults = {active: {Role: brush}, inactive: {...}, disabled: {...}} with
 *   brush = {style, color?: {r,g,b,a}, gradient?: {type, spread, stops}, texture?: true}
 *   (src/paletteEditor.ts hydratePalette() builds it from helper/paletteeditor.h output).
 *   A cell whose role is set in the XML shows the XML brush; an unset cell shows `inherited`, and
 *   `defaults` only when the host sent no `inherited` table. After a reset the cell therefore
 *   shows the real inherited colour, never the override that was just dropped. Qt 6 roles that
 *   only exist in `defaults`/`inherited` (Accent) get a row of their own.
 * window.qtDesignerPalette.saved(msg) -> boolean
 *   msg = {token, ok}; answers savePalette.
 * Messages the dialog posts:
 *   {type: 'savePalette', token, value, close}   value = new <palette> XML, '' = remove property
 *   {type: 'closePalette', token}                the user cancelled (nothing to write)
 * Other API: dispose() (drop the dialog without closePalette), isOpen(), token(), value(),
 * util.* (pure helpers, used by test/paletteEditor.js).
 *
 * Deliberate differences from Qt:
 *  - one dialog instead of Designer's nested ColorEditor/ColorPicker: a cell opens an inline
 *    picker (native colour input + Qt alpha channel) that writes on input, so the cells are the
 *    preview;
 *  - besides the row reset there is a cell reset (picker) and a "Reset All" that removes the
 *    property, which Designer only offers through the reset arrow of the property sheet.
 *
 * Loaded as a plain script in the webview (window.qtDesignerPalette) and requireable in Node, so
 * test/paletteEditor.js can drive it on the DOM stub.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.qtDesignerPalette = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // ------------------------------------------------------------ Qt data tables

    /** The three columns of Designer's PaletteModel. */
    const GROUPS = [
        { key: 'active', label: 'Active' },
        { key: 'inactive', label: 'Inactive' },
        { key: 'disabled', label: 'Disabled' },
    ];

    /** QPalette::ColorRole in declaration order, without NoRole. Mirrors src/paletteEditor.ts. */
    const ROLES = [
        'WindowText', 'Button', 'Light', 'Midlight', 'Dark', 'Mid', 'Text', 'BrightText',
        'ButtonText', 'Base', 'Window', 'Shadow', 'Highlight', 'HighlightedText', 'Link',
        'LinkVisited', 'AlternateBase', 'ToolTipBase', 'ToolTipText', 'PlaceholderText',
    ];

    /** Qt 6 roles that only exist when the helper reports them. */
    const OPTIONAL_ROLES = ['Accent'];

    const SOLID = 'SolidPattern';
    const NO_BRUSH = 'NoBrush';

    // ------------------------------------------------------------ XML scanner

    /** Index of the '>' that closes the tag starting at `from`, ignoring quoted '>'. */
    function tagEnd(text, from) {
        let quote = '';
        for (let i = from + 1; i < text.length; i++) {
            const c = text[i];
            if (quote) { if (c === quote) { quote = ''; } continue; }
            if (c === '"' || c === "'") { quote = c; continue; }
            if (c === '>') { return i; }
        }
        return -1;
    }

    function parseOpening(raw) {
        const selfClosing = /\/>$/.test(raw);
        const body = raw.slice(1, selfClosing ? raw.length - 2 : raw.length - 1);
        const name = /^([A-Za-z_][\w.:-]*)/.exec(body);
        const attrs = {};
        const re = /([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        let m;
        while ((m = re.exec(body))) { attrs[m[1]] = m[2] !== undefined ? m[2] : m[3]; }
        return { tag: name ? name[1] : '', attrs, selfClosing };
    }

    /**
     * Element tree with byte offsets. Text, comments and PIs are skipped: the palette is edited by
     * splicing the original string, so only elements and their ranges matter and everything else
     * survives untouched.
     */
    function scan(text) {
        const root = { tag: '#root', attrs: {}, start: 0, openEnd: 0, end: text.length, children: [], selfClosing: false };
        const stack = [root];
        let error = '';
        let i = 0;
        while (i < text.length) {
            const lt = text.indexOf('<', i);
            if (lt < 0) { break; }
            if (text.startsWith('<!--', lt)) {
                const e = text.indexOf('-->', lt + 4);
                i = e < 0 ? text.length : e + 3;
                continue;
            }
            if (text.startsWith('<![CDATA[', lt)) {
                const e = text.indexOf(']]>', lt + 9);
                i = e < 0 ? text.length : e + 3;
                continue;
            }
            if (text.startsWith('<?', lt) || text.startsWith('<!', lt)) {
                const e = text.indexOf('>', lt);
                i = e < 0 ? text.length : e + 1;
                continue;
            }
            const gt = tagEnd(text, lt);
            if (gt < 0) { error = 'unterminated tag'; break; }
            const raw = text.slice(lt, gt + 1);
            if (raw[1] === '/') {
                const tag = raw.slice(2, -1).trim();
                let depth = stack.length - 1;
                while (depth > 0 && stack[depth].tag !== tag) { depth--; }
                if (depth === 0) { error = 'unexpected </' + tag + '>'; break; }
                stack[depth].end = gt + 1;
                stack.length = depth;
                i = gt + 1;
                continue;
            }
            const opening = parseOpening(raw);
            if (!opening.tag) { error = 'unreadable tag'; break; }
            const node = {
                tag: opening.tag, attrs: opening.attrs, start: lt, openEnd: gt + 1,
                end: gt + 1, children: [], selfClosing: opening.selfClosing,
            };
            stack[stack.length - 1].children.push(node);
            if (!opening.selfClosing) { stack.push(node); }
            i = gt + 1;
        }
        if (!error && stack.length > 1) { error = 'unclosed <' + stack[stack.length - 1].tag + '>'; }
        return { root, error };
    }

    function innerText(text, node) {
        if (!node || node.openEnd === node.end) { return ''; }
        const close = text.lastIndexOf('</', node.end - 1);
        return close < node.openEnd ? '' : text.slice(node.openEnd, close);
    }

    function childText(text, node, tag) {
        const child = node.children.find((n) => n.tag === tag);
        return child ? innerText(text, child).trim() : '';
    }

    function lineIndent(text, offset) {
        const start = text.lastIndexOf('\n', offset - 1) + 1;
        const m = /^[ \t]*/.exec(text.slice(start, offset));
        return m ? m[0] : '';
    }

    function indentUnit(text, parent) {
        const first = parent.children[0];
        if (!first) { return ''; }
        const gap = text.slice(parent.openEnd, first.start);
        const nl = gap.lastIndexOf('\n');
        return nl < 0 ? '' : gap.slice(nl + 1);
    }

    function splice(text, start, end, replacement) {
        return text.slice(0, start) + replacement + text.slice(end);
    }

    function clampInt(value, min, max, fallback) {
        const n = typeof value === 'number' ? value : parseInt(String(value), 10);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
    }

    // ------------------------------------------------------------ palette model

    function colorOf(text, node) {
        const channel = (tag, fallback) => {
            const raw = childText(text, node, tag);
            const value = raw === '' ? NaN : Number(raw);
            return Number.isFinite(value) ? clampInt(value, 0, 255, fallback) : fallback;
        };
        let alpha = 255;
        if (node.attrs.alpha !== undefined) {
            alpha = clampInt(node.attrs.alpha, 0, 255, 255);
        } else if (node.attrs.alphaF !== undefined) {
            const fraction = Number(node.attrs.alphaF);
            if (Number.isFinite(fraction)) { alpha = clampInt(fraction * 255, 0, 255, 255); }
        }
        return { r: channel('red', 0), g: channel('green', 0), b: channel('blue', 0), a: alpha };
    }

    function gradientOf(text, node) {
        const stops = [];
        for (const stop of node.children) {
            if (stop.tag !== 'gradientstop') { continue; }
            const color = stop.children.find((n) => n.tag === 'color');
            if (!color) { continue; }
            stops.push({ position: Number(stop.attrs.position) || 0, color: colorOf(text, color) });
        }
        return { type: node.attrs.type || 'LinearGradient', spread: node.attrs.spread || 'PadSpread', stops };
    }

    /** The brush of one <colorrole>: which element carries it and how it has to be displayed. */
    function brushOf(text, roleNode) {
        const brush = roleNode.children.find((n) => n.tag === 'brush');
        if (!brush) {
            // Tolerated, not written by Qt: <colorrole role="X"><color .../></colorrole>
            const color = roleNode.children.find((n) => n.tag === 'color');
            if (color) { return { style: SOLID, kind: 'color', color: colorOf(text, color), node: color }; }
            return { style: '', kind: 'none' };
        }
        const style = brush.attrs.brushstyle || '';
        const color = brush.children.find((n) => n.tag === 'color');
        const gradient = brush.children.find((n) => n.tag === 'gradient');
        const texture = brush.children.find((n) => n.tag === 'texture');
        if (color) {
            return { style: style || SOLID, kind: 'color', color: colorOf(text, color), node: color };
        }
        if (gradient) {
            return { style: style || 'LinearGradientPattern', kind: 'gradient', node: gradient, gradient: gradientOf(text, gradient) };
        }
        if (texture) { return { style: style || 'TexturePattern', kind: 'texture', node: texture, texture: true }; }
        return { style: style || NO_BRUSH, kind: style === NO_BRUSH || !style ? 'none' : 'other', node: brush };
    }

    /**
     * Parse the <palette> element: {text, root, groups, indent, error}. `groups` maps a group tag
     * to {node, roles}, `roles` maps a role key to {node, brush}. Unknown elements, comments and
     * attributes stay in `text`, which is what every edit splices into.
     */
    function parsePalette(xml) {
        const text = String(xml === undefined || xml === null ? '' : xml);
        const out = { text, root: null, groups: new Map(), indent: ' ', error: '' };
        if (!text.trim()) { return out; }
        const scanned = scan(text);
        if (scanned.error) { out.error = scanned.error; return out; }
        const palette = scanned.root.children.find((n) => n.tag === 'palette');
        if (!palette) { out.error = 'missing <palette>'; return out; }
        out.root = palette;
        out.indent = indentUnit(text, palette) || ' ';
        for (const groupNode of palette.children) {
            if (!GROUPS.some((g) => g.key === groupNode.tag)) { continue; }
            const entry = { node: groupNode, roles: new Map() };
            for (const roleNode of groupNode.children) {
                if (roleNode.tag !== 'colorrole' || !roleNode.attrs.role) { continue; }
                // A duplicate colorrole: Qt's reader keeps the last one, so does the editor.
                entry.roles.set(roleNode.attrs.role, { node: roleNode, brush: brushOf(text, roleNode) });
            }
            out.groups.set(groupNode.tag, entry);
        }
        return out;
    }

    // ------------------------------------------------------------ palette writing

    /*
     * Blocks below return their first line WITHOUT indentation: the caller splices at a position
     * that already sits behind the line's indent, or adds the indent itself. `indent` is the
     * indentation the block's own first line has in the file.
     */

    function colorXml(color, indent, unit) {
        const inner = indent + unit;
        return '<color alpha="' + color.a + '">\n'
            + inner + '<red>' + color.r + '</red>\n'
            + inner + '<green>' + color.g + '</green>\n'
            + inner + '<blue>' + color.b + '</blue>\n'
            + indent + '</color>';
    }

    function brushXml(color, indent, unit) {
        const inner = indent + unit;
        return '<brush brushstyle="' + SOLID + '">\n'
            + inner + colorXml(color, inner, unit) + '\n'
            + indent + '</brush>';
    }

    function roleXml(role, color, indent, unit) {
        const inner = indent + unit;
        return '<colorrole role="' + role + '">\n'
            + inner + brushXml(color, inner, unit) + '\n'
            + indent + '</colorrole>';
    }

    function groupXml(group, role, color, indent, unit) {
        const inner = indent + unit;
        return '<' + group + '>\n'
            + inner + roleXml(role, color, inner, unit) + '\n'
            + indent + '</' + group + '>';
    }

    /** Append `xml` as the last child of `parent`; `indent` is the indent its line needs. */
    function insertChild(text, parent, xml, indent) {
        if (parent.openEnd === parent.end) {
            const parentIndent = lineIndent(text, parent.start);
            const open = text.slice(parent.start, parent.openEnd - 2) + '>';
            return splice(text, parent.start, parent.end,
                open + '\n' + indent + xml + '\n' + parentIndent + '</' + parent.tag + '>');
        }
        const last = parent.children[parent.children.length - 1];
        return last ? splice(text, last.end, last.end, '\n' + indent + xml)
            : splice(text, parent.openEnd, parent.openEnd, '\n' + indent + xml);
    }

    /** Insert `xml` before the first child whose order is greater, so Qt's order is kept. */
    function insertOrdered(text, parent, xml, order, orderOf, indent) {
        if (parent.openEnd !== parent.end) {
            const later = parent.children.find((n) => orderOf(n) > order);
            if (later) {
                // The later line already carries its indent, so `xml` must not add one.
                return splice(text, later.start, later.start, xml + '\n' + lineIndent(text, later.start));
            }
        }
        return insertChild(text, parent, xml, indent);
    }

    /** Remove an element together with its own line, leaving the rest of the text untouched. */
    function removeElement(text, node) {
        let start = node.start;
        let end = node.end;
        const lineStart = text.lastIndexOf('\n', start - 1) + 1;
        if (!text.slice(lineStart, start).trim()) { start = lineStart; }
        const nl = text.indexOf('\n', end);
        if (nl >= 0 && !text.slice(end, nl).trim()) { end = nl + 1; }
        return text.slice(0, start) + text.slice(end);
    }

    function sanitize(value) {
        return String(value === undefined || value === null ? '' : value).trim();
    }

    /** No colorrole anywhere means "no palette": the property is removed on save. */
    function normalize(text) {
        const model = parsePalette(text);
        if (model.error) { return text; }
        for (const entry of model.groups.values()) {
            if (entry.roles.size) { return text; }
        }
        return '';
    }

    /**
     * Set one cell to a solid colour. Only that colorrole is rewritten:
     *  - a brush that already carries a <color> keeps its brushstyle and only the colour changes,
     *    so pattern brushes stay patterns;
     *  - a gradient, texture or empty brush is replaced by a solid brush, which is what Designer
     *    does when a colour is picked for such a cell (QPalette::setBrush(group, role, QBrush(color)));
     *  - a role that is not in the file yet is inserted in Qt's role order, a missing group in
     *    Qt's group order.
     * Returns undefined when the XML cannot be edited.
     */
    function setRoleColor(xml, group, role, color) {
        const model = parsePalette(xml);
        if (model.error || ROLES.indexOf(role) < 0 && OPTIONAL_ROLES.indexOf(role) < 0
            || !GROUPS.some((g) => g.key === group)) { return undefined; }
        const unit = model.indent || ' ';
        const text = model.text.trim() ? model.text : '<palette>\n</palette>';
        const parsed = model.text.trim() ? model : parsePalette(text);
        const entry = parsed.groups.get(group);
        const existing = entry && entry.roles.get(role);
        if (existing) {
            const node = existing.node;
            const indent = lineIndent(text, node.start);
            if (node.openEnd === node.end) {
                return normalize(splice(text, node.start, node.end, roleXml(role, color, indent, unit)));
            }
            const brush = existing.brush;
            if (brush.kind === 'color' && brush.node && brush.style !== NO_BRUSH) {
                return normalize(splice(text, brush.node.start, brush.node.end,
                    colorXml(color, lineIndent(text, brush.node.start), unit)));
            }
            const brushNode = node.children.find((n) => n.tag === 'brush');
            if (brushNode) {
                return normalize(splice(text, brushNode.start, brushNode.end,
                    brushXml(color, lineIndent(text, brushNode.start), unit)));
            }
            const close = text.lastIndexOf('</', node.end - 1);
            if (close < node.openEnd) { return undefined; }
            return normalize(splice(text, close, close, brushXml(color, indent + unit, unit) + '\n' + indent));
        }
        if (!entry) {
            const order = GROUPS.findIndex((g) => g.key === group);
            const indent = lineIndent(text, parsed.root.start) + unit;
            return normalize(insertOrdered(text, parsed.root, groupXml(group, role, color, indent, unit), order,
                (n) => GROUPS.findIndex((g) => g.key === n.tag), indent));
        }
        const indent = lineIndent(text, entry.node.start) + unit;
        const order = ROLES.indexOf(role) >= 0 ? ROLES.indexOf(role) : ROLES.length + OPTIONAL_ROLES.indexOf(role);
        return normalize(insertOrdered(text, entry.node, roleXml(role, color, indent, unit), order,
            (n) => (n.tag === 'colorrole'
                ? (ROLES.indexOf(n.attrs.role) >= 0 ? ROLES.indexOf(n.attrs.role)
                    : ROLES.length + OPTIONAL_ROLES.indexOf(n.attrs.role))
                : -1), indent));
    }

    /** Drop one colorrole (and a group that becomes empty): the cell is inherited again. */
    function resetRole(xml, group, role) {
        const model = parsePalette(xml);
        if (model.error) { return undefined; }
        const entry = model.groups.get(group);
        const existing = entry && entry.roles.get(role);
        if (!existing) { return model.text; }
        let text = removeElement(model.text, existing.node);
        const after = parsePalette(text);
        if (after.error) { return undefined; }
        const groupEntry = after.groups.get(group);
        if (groupEntry && !groupEntry.roles.size && !groupEntry.node.children.length) {
            text = removeElement(text, groupEntry.node);
        }
        return normalize(text);
    }

    /** Designer's row reset: the role is cleared in all three columns at once. */
    function resetRoleAll(xml, role) {
        let text = String(xml === undefined || xml === null ? '' : xml);
        for (const group of GROUPS) {
            const next = resetRole(text, group.key, role);
            if (next === undefined) { return undefined; }
            text = next;
        }
        return text;
    }

    // ------------------------------------------------------------ display

    function hex2(n) {
        return (n < 16 ? '0' : '') + n.toString(16);
    }

    function hexColor(color) {
        return '#' + hex2(color.r) + hex2(color.g) + hex2(color.b);
    }

    function cssColor(color) {
        const alpha = color.a === undefined ? 1 : Math.round(color.a / 255 * 1000) / 1000;
        return 'rgba(' + color.r + ', ' + color.g + ', ' + color.b + ', ' + alpha + ')';
    }

    /** CSS background of a cell; empty when nothing is known about the brush. */
    function cssOfBrush(brush) {
        if (!brush) { return ''; }
        if (brush.gradient && brush.gradient.stops && brush.gradient.stops.length) {
            const stops = brush.gradient.stops.map((s) => cssColor(s.color) + ' ' + Math.round(s.position * 100) + '%');
            if (brush.gradient.type === 'RadialGradient') { return 'radial-gradient(circle, ' + stops.join(', ') + ')'; }
            if (brush.gradient.type === 'ConicalGradient') { return 'conic-gradient(' + stops.join(', ') + ')'; }
            return 'linear-gradient(90deg, ' + stops.join(', ') + ')';
        }
        if (brush.texture) { return 'repeating-linear-gradient(45deg, #9a9a9a 0 3px, #5a5a5a 3px 6px)'; }
        return brush.color ? cssColor(brush.color) : '';
    }

    function parseHex(value) {
        const m = /^#([0-9a-fA-F]{6})$/.exec(String(value || '').trim());
        if (!m) { return undefined; }
        const n = parseInt(m[1], 16);
        return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
    }

    // --------------------------------------------------------------- DOM dialog

    /** The one open dialog; the host edits a single widget palette at a time. */
    let ui = null;

    /** Translated string of the current dialog (identity before open() or without hooks). */
    function T(key, ...args) {
        return ui && typeof ui.t === 'function' ? ui.t(key, ...args) : String(key);
    }

    function doc() {
        return typeof document === 'undefined' ? null : document;
    }

    function mk(tag, cls, text) {
        const d = doc();
        if (!d) { return null; }
        const node = d.createElement(tag);
        if (cls) { node.className = cls; }
        if (text !== undefined) { node.textContent = text; }
        return node;
    }

    function hook(node, name) {
        if (node) { node.dataset.pal = name; }
        return node;
    }

    function on(node, type, fn) {
        if (node && node.addEventListener) { node.addEventListener(type, fn); }
        return node;
    }

    function focus(node) {
        if (node && typeof node.focus === 'function') { node.focus(); }
    }

    function setDisabled(node, off) {
        if (node) { node.disabled = !!off; }
    }

    function setClass(node, name, on) {
        if (!node || !node.classList) { return; }
        if (on) { node.classList.add(name); } else { node.classList.remove(name); }
    }

    function setStatus(message, kind) {
        if (!ui || !ui.status) { return; }
        ui.status.textContent = message;
        ui.status.className = 'pal-status' + (kind ? ' pal-' + kind : '');
    }

    /** Buttons and fields in DOM order; what Tab has to cycle through. */
    function collectFocusables(node, out) {
        if (!node || node.hidden) { return out; }
        const tag = String(node.tagName || '').toUpperCase();
        if ((tag === 'BUTTON' || tag === 'INPUT') && !node.disabled) { out.push(node); }
        for (const child of node.children || []) { collectFocusables(child, out); }
        return out;
    }

    function normalizeTable(value, pool) {
        const out = { active: {}, inactive: {}, disabled: {} };
        if (!value || typeof value !== 'object') { return out; }
        for (const group of GROUPS) {
            const roles = value[group.key];
            if (!roles || typeof roles !== 'object') { continue; }
            for (const role of Object.keys(roles)) {
                const brush = typeof roles[role] === 'number' ? pool[roles[role]] : roles[role];
                if (brush && typeof brush === 'object') { out[group.key][role] = brush; }
            }
        }
        return out;
    }

    /** Qt 6 roles that the host reported: they get a row although Qt 5 has no such role. */
    function extraRoles(defaults, inherited) {
        return OPTIONAL_ROLES.filter((role) => GROUPS.some((g) =>
            (defaults[g.key] && defaults[g.key][role]) || (inherited[g.key] && inherited[g.key][role])));
    }

    function isDirty() {
        return !!ui && ui.value !== ui.savedValue;
    }

    function setValue(value) {
        if (!ui) { return; }
        ui.value = value;
        ui.model = parsePalette(value);
        setDisarmed();
        refresh();
    }

    function applyColor(group, role, color) {
        if (!ui) { return; }
        let next = setRoleColor(ui.value, group, role, color);
        // PaletteModel::setData: computed mode derives inactive and selected disabled roles from Active.
        if (ui.compute && group === 'active' && next !== undefined) {
            next = setRoleColor(next,'inactive',role,color);
            const disabled = role === 'Dark' ? ['WindowText','Dark','Text','ButtonText'] : role === 'Window' ? ['Base','Window']
                : ['WindowText','Text','ButtonText','Base','Highlight'].includes(role) ? [] : [role];
            for (const target of disabled) { if (next !== undefined) { next = setRoleColor(next,'disabled',target,color); } }
        }
        if (next === undefined) {
            setStatus(T('The palette XML could not be updated'), 'err');
            return;
        }
        setValue(next);
    }

    function resetCellUi(group, role) {
        if (!ui) { return; }
        const next = resetRole(ui.value, group, role);
        if (next === undefined) {
            setStatus(T('The palette XML could not be updated'), 'err');
            return;
        }
        setValue(next);
        closePicker();
    }

    function resetRowUi(role) {
        if (!ui) { return; }
        const next = resetRoleAll(ui.value, role);
        if (next === undefined) {
            setStatus(T('The palette XML could not be updated'), 'err');
            return;
        }
        setValue(next);
        if (ui.pickTarget && ui.pickTarget.role === role) { closePicker(); }
    }

    function resetAllUi() {
        if (!ui || ui.pendingSave) { return; }
        closePicker();
        setValue('');
    }

    // ------------------------------------------------------------------ picker

    /** The brush a cell shows: the XML override, else the baseline the host reported. */
    function brushOfCell(group, role) {
        const entry = ui.model.groups.get(group);
        const set = entry && entry.roles.get(role);
        if (set) { return set.brush; }
        return ui.inherited[group][role] || ui.defaults[group][role];
    }

    function openPicker(group, role) {
        if (!ui || ui.pendingSave) { return; }
        const brush = brushOfCell(group, role);
        const color = (brush && brush.color) || { r: 0, g: 0, b: 0, a: 255 };
        ui.pickTarget = { group, role };
        ui.pickerTitle.textContent = T(groupLabel(group)) + ' / ' + T(role);
        ui.pick.value = hexColor(color);
        ui.alpha.value = String(color.a === undefined ? 255 : color.a);
        ui.picker.hidden = false;
        focus(ui.pick);
    }

    function closePicker() {
        if (!ui) { return; }
        ui.pickTarget = null;
        ui.picker.hidden = true;
    }

    function applyPicker() {
        if (!ui || !ui.pickTarget) { return; }
        const rgb = parseHex(ui.pick.value) || { r: 0, g: 0, b: 0 };
        const alpha = clampInt(ui.alpha.value, 0, 255, 255);
        applyColor(ui.pickTarget.group, ui.pickTarget.role, { r: rgb.r, g: rgb.g, b: rgb.b, a: alpha });
    }

    // ------------------------------------------------------------------ refresh

    function groupLabel(key) {
        const group = GROUPS.find((g) => g.key === key);
        return group ? group.label : key;
    }

    function labelOf(brush) {
        if (!brush) { return T('Not set'); }
        if (brush.gradient) { return T('Gradient'); }
        if (brush.texture) { return T('Texture'); }
        if (!brush.color) { return T('Brush'); }
        const hex = hexColor(brush.color);
        if (brush.color.a !== undefined && brush.color.a < 255) {
            return hex + ' · ' + Math.round(brush.color.a / 255 * 100) + '%';
        }
        return hex;
    }

    function titleOf(group, role, brush, isSet) {
        const where = T(groupLabel(group)) + ' / ' + T(role);
        const what = isSet ? T('Set in this form') : T('Inherited from the parent or the application palette');
        return where + ' — ' + what;
    }

    function refresh() {
        if (!ui) { return; }
        for (const role of ui.roleList) {
            const row = ui.rows.get(role);
            if (!row) { continue; }
            for (const group of GROUPS) {
                const cell = row.cells.get(group.key);
                if (!cell) { continue; }
                const entry = ui.model.groups.get(group.key);
                const isSet = !!(entry && entry.roles.get(role));
                const brush = brushOfCell(group.key, role);
                cell.swatch.style.setProperty('--pal-color', cssOfBrush(brush) || 'transparent');
                setClass(cell.swatch, 'pal-inherited', !isSet && !!brush);
                setClass(cell.swatch, 'pal-unknown', !brush);
                setClass(cell.swatch, 'pal-gradient', !!(brush && brush.gradient));
                setClass(cell.swatch, 'pal-texture', !!(brush && brush.texture));
                setClass(cell.cell, 'pal-set', isSet);
                cell.text.textContent = labelOf(brush);
                cell.swatch.title = titleOf(group.key, role, brush, isSet);
            }
            setDisabled(row.reset, !GROUPS.some((g) => {
                const entry = ui.model.groups.get(g.key);
                return !!(entry && entry.roles.get(role));
            }));
        }
        const busy = !!ui.pendingSave;
        setDisabled(ui.apply, !isDirty() || busy);
        setDisabled(ui.ok, busy);
        setDisabled(ui.resetAll, busy || !ui.value);
        if (busy) { setStatus(T(ui.pendingSave.close ? 'Saving...' : 'Applying...'), 'wait'); }
        else { setStatus(isDirty() ? T('Modified') : T('Up to date'), isDirty() ? 'warn' : 'ok'); }
    }

    // ------------------------------------------------------------- save / close

    function postMessage(msg) {
        if (ui && typeof ui.post === 'function') { ui.post(msg); }
    }

    function doSave(close) {
        if (!ui || ui.pendingSave) { return; }
        const value = ui.value;
        ui.pendingSave = { close: !!close, value };
        setDisarmed();
        refresh();
        postMessage({ type: 'savePalette', token: ui.token, value, close: !!close });
    }

    /**
     * Cancel / Esc. Designer discards the palette without asking; a webview has no system prompt,
     * so the first press arms the button and says why, the second one closes.
     */
    function doCancel() {
        if (!ui) { return; }
        if (isDirty() && !ui.armedDiscard) { setArmed(); return; }
        destroy();
    }

    function setArmed() {
        if (!ui) { return; }
        ui.armedDiscard = true;
        ui.cancel.textContent = T('Discard changes?');
        setClass(ui.cancel, 'pal-danger', true);
        setStatus(T('There are unsaved changes; press Cancel again to discard them'), 'warn');
    }

    function setDisarmed() {
        if (!ui) { return; }
        ui.armedDiscard = false;
        ui.cancel.textContent = T('Cancel');
        setClass(ui.cancel, 'pal-danger', false);
    }

    /** Close and tell the host, unless the save that asked for the close was the reason. */
    function destroy(notify) {
        if (!ui) { return; }
        const mine = ui;
        ui = null;
        if (mine.root && mine.root.parentNode && mine.root.parentNode.removeChild) {
            mine.root.parentNode.removeChild(mine.root);
        }
        if (notify !== false) { postMessageTo(mine, { type: 'closePalette', token: mine.token }); }
        focus(mine.prevFocus);
    }

    function postMessageTo(state, msg) {
        if (state && typeof state.post === 'function') { state.post(msg); }
    }

    // ------------------------------------------------------------------ keyboard

    function onKeyDown(e) {
        if (!ui) { return; }
        const key = String(e.key || '');
        // The canvas owns its own shortcuts (Delete, arrows, Ctrl+Z): a key typed in this dialog
        // must never reach the window handlers of client.js.
        if (typeof e.stopPropagation === 'function') { e.stopPropagation(); }
        const mod = e.ctrlKey || e.metaKey;
        const stop = () => { if (typeof e.preventDefault === 'function') { e.preventDefault(); } };

        if (key === 'Escape') {
            stop();
            if (!ui.picker.hidden) { closePicker(); focus(ui.root); return; }
            doCancel();
            return;
        }
        if (mod && key === 'Enter') {
            stop();
            if (isDirty()) { doSave(false); }
            return;
        }
        if (mod && (key === 's' || key === 'S')) {
            stop();
            doSave(true);
            return;
        }
        if (key === 'Tab') {
            const list = collectFocusables(ui.root, []);
            if (!list.length) { return; }
            const d = doc();
            const active = d ? d.activeElement : null;
            let i = list.indexOf(active);
            if (i < 0) { i = e.shiftKey ? list.length - 1 : 0; }
            else { i = (i + (e.shiftKey ? -1 : 1) + list.length) % list.length; }
            stop();
            focus(list[i]);
        }
    }

    // --------------------------------------------------------------- building

    /** One table row: the role in the header cell, one swatch per state, one row reset. */
    function roleRow(role) {
        const row = mk('tr', 'pal-row');
        row.setAttribute('data-pal-row', role);
        const head = mk('th', 'pal-role', T(role));
        head.title = role;
        head.setAttribute('scope', 'row');
        row.appendChild(head);
        const cells = new Map();
        for (const group of GROUPS) {
            const cell = mk('td', 'pal-cell');
            cell.setAttribute('data-pal-cell', group.key + ':' + role);
            const swatch = mk('button', 'pal-swatch');
            swatch.type = 'button';
            hook(swatch, group.key + ':' + role);
            const text = mk('span', 'pal-value', '');
            swatch.appendChild(text);
            on(swatch, 'click', () => openPicker(group.key, role));
            cell.appendChild(swatch);
            row.appendChild(cell);
            cells.set(group.key, { cell, swatch, text });
        }
        const resetCell = mk('td', 'pal-reset-cell');
        const reset = mk('button', 'pal-reset', '↺');
        reset.type = 'button';
        reset.setAttribute('data-pal-reset', role);
        reset.title = T('Reset this role in all states');
        reset.setAttribute('aria-label', T('Reset {0} in all states', role));
        on(reset, 'click', () => resetRowUi(role));
        resetCell.appendChild(reset);
        row.appendChild(resetCell);
        ui.rows.set(role, { row, cells, reset });
        return row;
    }

    function buildPicker() {
        const picker = mk('div', 'pal-picker');
        hook(picker, 'picker');
        picker.hidden = true;
        ui.picker = picker;
        ui.pickerTitle = hook(mk('span', 'pal-picker-title', ''), 'pickerTitle');
        ui.pick = mk('input', 'pal-pick');
        hook(ui.pick, 'pick');
        ui.pick.type = 'color';
        ui.pick.setAttribute('aria-label', T('Color'));
        on(ui.pick, 'input', applyPicker);
        on(ui.pick, 'change', applyPicker);
        ui.alpha = mk('input', 'pal-alpha');
        hook(ui.alpha, 'alpha');
        ui.alpha.type = 'number';
        ui.alpha.min = '0';
        ui.alpha.max = '255';
        ui.alpha.step = '1';
        ui.alpha.setAttribute('aria-label', T('Alpha'));
        on(ui.alpha, 'input', applyPicker);
        on(ui.alpha, 'change', applyPicker);
        const reset = mk('button', 'pal-btn', T('Reset'));
        hook(reset, 'resetCell');
        reset.type = 'button';
        reset.title = T('Reset this color only');
        on(reset, 'click', () => {
            if (ui.pickTarget) { resetCellUi(ui.pickTarget.group, ui.pickTarget.role); }
        });
        const done = mk('button', 'pal-btn', T('Done'));
        hook(done, 'pickerDone');
        done.type = 'button';
        on(done, 'click', closePicker);
        picker.appendChild(ui.pickerTitle);
        picker.appendChild(ui.pick);
        picker.appendChild(mk('span', 'pal-label', T('Alpha')));
        picker.appendChild(ui.alpha);
        picker.appendChild(reset);
        picker.appendChild(done);
        return picker;
    }

    function buildTable() {
        const table = mk('table', 'pal-table');
        hook(table, 'table');
        const head = mk('thead', 'pal-head-row');
        const titles = mk('tr');
        const roleHead = mk('th', 'pal-role-head', T('Role'));
        roleHead.setAttribute('scope', 'col');
        titles.appendChild(roleHead);
        for (const group of GROUPS) {
            const th = mk('th', 'pal-state-head', T(group.label));
            th.setAttribute('scope', 'col');
            titles.appendChild(th);
        }
        const resetHead = mk('th', 'pal-reset-head', T('Reset'));
        resetHead.setAttribute('scope', 'col');
        titles.appendChild(resetHead);
        head.appendChild(titles);
        table.appendChild(head);
        const body = mk('tbody');
        for (const role of ui.roleList) { body.appendChild(roleRow(role)); }
        table.appendChild(body);
        return table;
    }

    /**
     * Show the dialog. req = {token, value, name?, className?, defaults?, inherited?, records?},
     * hooks = {t, post}. `value` is the <palette> element ('' when the widget has none),
     * `defaults` / `inherited` are the hydrated tables from src/paletteEditor.ts hydratePalette().
     * Returns false when the request cannot be used (no DOM, no token, broken palette XML).
     */
    function open(req, hooks) {
        const d = doc();
        if (!d || !d.body || !req || typeof req.token !== 'string' || !req.token) { return false; }
        const token = req.token;
        const value = sanitize(req.value === undefined || req.value === null ? req.xml : req.value);
        const model = parsePalette(value);
        if (model.error) { return false; }
        const pool = Array.isArray(req.records) ? req.records : [];
        const defaults = normalizeTable(req.defaults === undefined ? req.meta : req.defaults, pool);
        const inherited = normalizeTable(req.inherited, pool);
        const roleList = ROLES.concat(extraRoles(defaults, inherited));

        // The host refreshed the same editor: an edited palette is never overwritten.
        if (ui && ui.token === token) {
            if (!isDirty()) {
                ui.defaults = defaults;
                ui.inherited = inherited;
                ui.savedValue = value;
                setValue(value);
            }
            focus(ui.root);
            return true;
        }
        if (ui) { disposeSilently(); }

        const t = hooks && typeof hooks.t === 'function' ? hooks.t : (k) => String(k);
        const post = hooks && typeof hooks.post === 'function' ? hooks.post : null;
        const name = typeof req.name === 'string' ? req.name : '';
        const className = typeof req.className === 'string' ? req.className : '';

        ui = {
            token, t, post, value, model, savedValue: value, defaults, inherited, roleList,
            name, className, rows: new Map(), pendingSave: null, armedDiscard: false, pickTarget: null,
            root: mk('div', 'pal-backdrop'),
            card: mk('div', 'pal-card'),
            prevFocus: d.activeElement || null,
        };
        const rootEl = ui.root;
        const card = ui.card;
        rootEl.setAttribute('role', 'presentation');
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');
        card.setAttribute('aria-label', t('Edit Palette'));
        hook(card, 'card');

        const head = mk('div', 'pal-head');
        const titles = mk('div', 'pal-head-titles');
        titles.appendChild(hook(mk('span', 'pal-title', t('Edit Palette')), 'title'));
        titles.appendChild(hook(mk('span', 'pal-sub', name
            ? (className ? t('Palette of {0} ({1})', name, className) : t('Palette of {0}', name))
            : t('Palette')), 'sub'));
        head.appendChild(titles);
        const x = mk('button', 'pal-x', '×');
        x.type = 'button';
        x.title = t('Close (Esc)');
        x.setAttribute('aria-label', t('Close (Esc)'));
        on(x, 'click', () => doCancel());
        head.appendChild(x);
        card.appendChild(head);
        const tools = mk('div','pal-tools');
        const mode = hook(mk('select','pal-btn'),'mode');
        mode.setAttribute('aria-label',t('Palette editing mode'));
        for (const [v,label] of [['compute','Compute colors'],['details','Edit details']]) {
            const item = mk('option','',t(label)); item.value=v; mode.appendChild(item);
        }
        mode.value = 'compute'; ui.compute = true; card.classList.add('pal-compute');
        on(mode,'change',() => { closePicker(); ui.compute = mode.value === 'compute'; setClass(card,'pal-compute',ui.compute); });
        tools.appendChild(mode);
        for (const [action,label] of [['load','Load palette…'],['export','Save palette…']]) {
            const button = hook(mk('button','pal-btn',t(label)),action); button.type='button';
            on(button,'click',() => postMessage({type:'paletteFile',mode:action,token:ui.token,value:ui.value}));
            tools.appendChild(button);
        }
        card.appendChild(tools);

        const body = mk('div', 'pal-body');
        body.appendChild(buildPicker());
        body.appendChild(buildTable());
        card.appendChild(body);

        const foot = mk('div', 'pal-foot');
        ui.resetAll = mk('button', 'pal-btn', t('Reset All'));
        ui.resetAll.type = 'button';
        hook(ui.resetAll, 'resetAll');
        ui.resetAll.title = t('Reset every color to the inherited palette');
        on(ui.resetAll, 'click', () => resetAllUi());
        ui.status = hook(mk('span', 'pal-status', ''), 'status');
        ui.status.setAttribute('role', 'status');
        const actions = mk('div', 'pal-actions');
        ui.apply = mk('button', 'pal-btn', t('Apply'));
        ui.apply.type = 'button';
        hook(ui.apply, 'apply');
        ui.apply.title = t('Apply the palette to the widget (Ctrl+Enter)');
        on(ui.apply, 'click', () => doSave(false));
        ui.ok = mk('button', 'pal-btn pal-btn-primary', t('OK'));
        ui.ok.type = 'button';
        hook(ui.ok, 'ok');
        ui.ok.title = t('Apply the palette and close (Ctrl+S)');
        on(ui.ok, 'click', () => doSave(true));
        ui.cancel = mk('button', 'pal-btn pal-btn-ghost', t('Cancel'));
        ui.cancel.type = 'button';
        hook(ui.cancel, 'cancel');
        ui.cancel.title = t('Discard the changes and close (Esc)');
        on(ui.cancel, 'click', () => doCancel());
        actions.appendChild(ui.apply);
        actions.appendChild(ui.ok);
        actions.appendChild(ui.cancel);
        foot.appendChild(ui.resetAll);
        foot.appendChild(ui.status);
        foot.appendChild(actions);
        card.appendChild(foot);

        rootEl.appendChild(card);
        on(rootEl, 'keydown', onKeyDown);
        // Clicking next to a modal Qt dialog does nothing either: the palette must survive.
        on(rootEl, 'mousedown', (e) => {
            if (e.target === rootEl && typeof e.preventDefault === 'function') { e.preventDefault(); }
        });
        d.body.appendChild(rootEl);
        rootEl.tabIndex = -1;

        refresh();
        focus(rootEl);
        return true;
    }

    /** Remove the dialog without telling the host (the host replaced it or went away). */
    function disposeSilently() {
        if (!ui) { return; }
        const mine = ui;
        ui = null;
        if (mine.root && mine.root.parentNode && mine.root.parentNode.removeChild) {
            mine.root.parentNode.removeChild(mine.root);
        }
    }

    // -------------------------------------------------------------- host API

    /**
     * {token, ok}: the extension wrote (or refused) the palette we sent. A save that asked to
     * close only closes now, so a failed write never loses what was edited.
     */
    function saved(msg) {
        if (!ui || !msg || msg.token !== ui.token) { return false; }
        const pending = ui.pendingSave;
        ui.pendingSave = null;
        if (!pending) { return false; }
        if (!msg.ok) {
            refresh();
            setStatus(T('The palette could not be written'), 'err');
            return true;
        }
        ui.savedValue = pending.value;
        if (pending.close) {
            destroy(false);
            return true;
        }
        refresh();
        setStatus(T('Applied'), 'ok');
        return true;
    }

    return {
        open,
        saved,
        load(msg) {
            if (!ui || ui.token !== msg.token || ui.pendingSave || typeof msg.value !== 'string' || parsePalette(msg.value).error) { return false; }
            closePicker(); setValue(normalize(msg.value)); return true;
        },
        /** Take the dialog away without posting closePalette (host cancelled the editor). */
        dispose: disposeSilently,
        isOpen: () => !!ui,
        token: () => (ui ? ui.token : null),
        value: () => (ui ? ui.value : ''),
        util: {
            GROUPS, ROLES, OPTIONAL_ROLES,
            parsePalette, brushOf, colorOf, gradientOf,
            setRoleColor, resetRole, resetRoleAll, normalize, sanitize,
            roleXml, brushXml, colorXml, groupXml,
            cssOfBrush, cssColor, hexColor, parseHex,
        },
    };
}));
