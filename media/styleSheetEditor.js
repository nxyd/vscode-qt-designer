/**
 * Style sheet dialog of the widget property "styleSheet".
 *
 * Modelled on Qt Designer's StyleSheetEditor (qttools/src/designer/src/lib/shared/
 * stylesheeteditor.cpp, Qt 5.15): a multi-line text buffer plus the four insert buttons of the
 * official dialog (Add Resource..., Color, Gradient, Font) and the Ok / Apply / Cancel button
 * button box. Qt inserts a clause at the text cursor ("color: #ff0000;",
 * "font: bold 9pt \"Segoe UI\";", "background: qlineargradient(...)"); Designer gets the image
 * path out of its resource browser, here the extension picks it because a webview has no file
 * dialog.
 *
 * Deliberate differences from Qt:
 *  - split buttons offer the official QSS property names. Color uses a native color input
 *    plus a Qt alpha channel; Gradient/Font use small edit popovers instead of fixed
 *    templates so the stops, the family and the size stay editable;
 *    the property list behind the ▾ is a menu drawn in the dialog's own colours, not the white
 *    platform popup of a native &lt;select&gt;, which ignored every theme variable;
 *  - the syntax check is a local one (brace balance, "prop: value", known property names).
 *    Designer hands the text to Qt and Qt silently ignores what it cannot parse, so nothing
 *    here claims to be Qt's parser: issues never block Apply.
 *
 * Loaded as a plain script in the webview (window.qtDesignerStyleSheetEditor) and requireable
 * in Node, so test/styleSheetEditor.js can drive it on the DOM stub.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.qtDesignerStyleSheetEditor = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const INDENT = '    ';

    // ------------------------------------------------------- Qt data tables

    // Qt Designer 5.15: StyleSheetEditorDialog's colorProperties and resourceProperties.
    const BRUSH_PROPERTIES = ['color', 'background-color', 'alternate-background-color', 'border-color',
        'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
        'gridline-color', 'selection-color', 'selection-background-color'];
    const IMAGE_PROPERTIES = ['background-image', 'border-image', 'image'];

    /** The three gradients QStyleSheetStyle understands. */
    const GRADIENTS = [
        { qss: 'qlineargradient', label: 'Linear Gradient' },
        { qss: 'qradialgradient', label: 'Radial Gradient' },
        { qss: 'qconicalgradient', label: 'Conical Gradient' },
    ];

    /**
     * Style properties of the Qt 5.15 style sheet reference. Used only to flag typos: an
     * unknown name is a warning, never a blocker, and the list is not a parser.
     */
    const KNOWN_PROPERTIES = new Set([
        'accessibility-background', 'accessibility-foreground', 'alt-foreground',
        'background', 'background-clip', 'background-color', 'background-image', 'background-origin',
        'border', 'border-bottom', 'border-bottom-color', 'border-bottom-left-radius',
        'border-bottom-right-radius', 'border-bottom-style', 'border-bottom-width',
        'border-color', 'border-image', 'border-image-source', 'border-left',
        'border-left-color', 'border-left-style', 'border-left-width', 'border-radius',
        'border-right', 'border-right-color', 'border-right-style', 'border-right-width',
        'border-style', 'border-top', 'border-top-color', 'border-top-left-radius',
        'border-top-right-radius', 'border-top-style', 'border-top-width', 'border-width',
        'bottom', 'button-layout', 'color', 'dialogbuttonbox-buttons', 'float', 'font',
        'font-family', 'font-size', 'font-style', 'font-weight', 'gridline-color', 'height',
        'icon-size', 'image', 'item-decoration-position', 'left', 'margin', 'margin-bottom',
        'margin-left', 'margin-right', 'margin-top', 'max-height', 'max-width', 'min-height',
        'min-width', 'outline', 'outline-color', 'outline-offset', 'outline-radius',
        'outline-style', 'outline-width', 'padding', 'padding-bottom', 'padding-left',
        'padding-right', 'padding-top', 'position', 'right', 'selection-background-color',
        'selection-color', 'spacing', 'subcontrol-alignment', 'subcontrol-origin',
        'subcontrol-position', 'text-align', 'text-decoration', 'titlebar-close-icon',
        'titlebar-normal-icon', 'top', 'width',
    ]);

    /** Properties whose value can be an image url; decides value vs clause insertion. */
    const URL_PROPERTIES = new Set([
        'background', 'background-image', 'border', 'border-image', 'border-image-source',
        'image', 'outline',
    ]);

    const COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
    const RGB_RE = /^rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(?:,\s*[\d.]+\s*)?\)$/;

    // ------------------------------------------------------------ pure helpers

    function numOr(value, dflt) {
        const n = typeof value === 'number' ? value : parseFloat(String(value));
        return Number.isFinite(n) ? n : dflt;
    }

    /** Shortest readable form of a gradient coordinate (Qt writes "0.5", "1", "-0.2"). */
    function fmtNum(n) {
        return String(Math.round(numOr(n, 0) * 1000) / 1000);
    }

    /**
     * Where the caret starts. A sheet of complete rules gets the caret just inside its last
     * "}" so a tool insert lands in that block instead of after it (which produced "}background:"
     * in the browser check); plain text keeps the caret at the end.
     */
    function initialCaret(text) {
        const src = String(text === undefined ? '' : text);
        const close = src.lastIndexOf('}');
        if (close < 0) { return src.length; }
        let pos = close;
        while (pos > 0 && /\s/.test(src[pos - 1])) { pos--; }
        return pos > 0 ? pos : close;
    }

    function safeColor(value, dflt) {
        const s = String(value === undefined || value === null ? '' : value).trim();
        if (COLOR_RE.test(s) || RGB_RE.test(s)) { return s; }
        return dflt === undefined ? '' : dflt;
    }

    function anyColor(value) {
        return safeColor(value, '#ffffff');
    }
    /**
     * A property name the checker accepts: the documented style properties plus the
     * "qproperty-&lt;name&gt;" form that writes a dynamic Qt property. An unknown name only ever
     * becomes a warning, the checker is not Qt's parser.
     */
    function isKnownProperty(prop) {
        return KNOWN_PROPERTIES.has(prop) || /^qproperty-[-\w]+$/.test(prop);
    }

    /** Every url( in a value has to close again, Qt drops the declaration when it does not. */
    function isUrlClosed(value) {
        let at = value.indexOf('url(');
        while (at >= 0) {
            const close = value.indexOf(')', at + 4);
            if (close < 0) { return false; }
            at = value.indexOf('url(', close);
        }
        return true;
    }

    /** Newline style of a text buffer: CR and CRLF arrive as LF, so comparisons use this form. */
    function eolLF(text) {
        return String(text === undefined ? '' : text).replace(/\r\n?/g, '\n');
    }

    /** 1 based line the offset sits on. */
    function lineOf(text, offset) {
        let line = 1;
        for (let i = 0; i < offset && i < text.length; i++) {
            if (text.charCodeAt(i) === 10) { line++; }
        }
        return line;
    }

    /** First offset of a 1 based line. */
    function offsetOfLine(text, line) {
        if (line <= 1) { return 0; }
        let off = 0;
        for (let seen = 1; seen < line; seen++) {
            const nl = text.indexOf('\n', off);
            if (nl < 0) { return text.length; }
            off = nl + 1;
        }
        return off;
    }

    function lineBounds(text, offset) {
        const start = text.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
        const next = text.indexOf('\n', start);
        return { start, end: next < 0 ? text.length : next };
    }

    /**
     * Indentation a new clause gets: the indent of the cursor line when that line already has
     * text, otherwise the indent of the block the cursor sits in (a line ending with "{" indents
     * its body by one level).
     */
    function indentAt(text, offset) {
        const { start, end } = lineBounds(text, offset);
        const line = text.slice(start, end);
        const own = /^[ \t]*/.exec(line)[0];
        if (line.trim() !== '') { return own; }
        const lines = text.slice(0, start).split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
            const l = lines[i];
            if (l.trim() === '') { continue; }
            const ind = /^[ \t]*/.exec(l)[0];
            return /\{\s*$/.test(l) ? ind + INDENT : ind;
        }
        return '';
    }

    /**
     * Insert a clause at the cursor the way Designer's insertAtCursor() does, but keeping the
     * block readable: when there is already text in front of the cursor the clause goes onto a
     * new line with the indent of its block. Returns {value, caret}.
     */
    function insertClause(text, start, end, clause) {
        const s = Math.max(0, Math.min(start, text.length));
        const e = Math.max(s, Math.min(end, text.length));
        let body = String(clause);
        if (body && !/;\s*$/.test(body)) { body += ';'; }
        const before = text.slice(lineBounds(text, s).start, s);
        const line = text.slice(lineBounds(text, s).start, lineBounds(text, s).end);
        const ownIndent = /^[ \t]*/.exec(line)[0];
        const restOfLine = text.slice(s, lineBounds(text, s).end);
        let insert = body;
        if (/[-A-Za-z{]\s*$/.test(before)) {
            const indent = /{\s*$/.test(before) ? ownIndent + INDENT : indentAt(text, s);
            insert = '\n' + indent + body;
        } else if (/;\s*$/.test(before)) {
            // right behind another declaration: on the line of the closing } the clause stays
            // there, otherwise it gets a line of its own with the indent of the block
            insert = restOfLine.trim() === '' ? '\n' + indentAt(text, s) + body : ' ' + body;
        } else if (before.trim() === '' && /^\}/.test(line)) {
            // caret at the start of the line that closes the block: the clause goes in front of
            // that brace, one level deeper than it, and the brace keeps its own line
            insert = ownIndent + INDENT + body + '\n' + ownIndent;
        }
        const value = text.slice(0, s) + insert + text.slice(e);
        return { value, caret: s + insert.length };
    }

    /**
     * Property and value at the cursor. When the cursor sits right behind "prop:" of the very
     * property this clause writes, only the value is inserted; a plain Designer insert would
     * leave "background: background: qlineargradient(...)".
     */
    function insertDeclaration(text, start, end, property, value, valueProps) {
        const s = Math.max(0, Math.min(start, text.length));
        const before = text.slice(lineBounds(text, s).start, s);
        const m = /([-A-Za-z][-\w]*)\s*:\s*$/.exec(before);
        const accepts = new Set(valueProps || [property]);
        accepts.add(property);
        if (m && accepts.has(m[1].toLowerCase())) {
            const out = text.slice(0, s) + value + text.slice(Math.max(s, end));
            return { value: out, caret: s + value.length, mode: 'value' };
        }
        const at = insertClause(text, start, end, property + ': ' + value);
        return { value: at.value, caret: at.caret, mode: 'clause' };
    }

    // ------------------------------------------------------- clause builders

    // The main action inserts just a value. A named action inserts a separate declaration.
    function insertToolValue(property, value) {
        const { start, end } = cursorOf();
        const text = sourceOf();
        if (!property) {
            applyEdit({ value: text.slice(0, start) + value + text.slice(end), caret: start + value.length });
            return;
        }
        const bare = text.slice(0, start) + text.slice(end);
        const rest = bare.slice(start).match(/^[^\n}]*/)[0];
        const at = start + rest.length;
        const before = bare.slice(0, at);
        const insideRule = before.lastIndexOf('{') > before.lastIndexOf('}');
        const line = before.slice(before.lastIndexOf('\n') + 1);
        const prefix = line.trim() ? '\n' + (insideRule ? '\t' : '') : insideRule && !line ? '\t' : '';
        const clause = prefix + property + ': ' + value + ';';
        const tail = bare.slice(at);
        applyEdit({ value: before + clause + (tail.startsWith('}') ? '\n' : '') + tail, caret: at + clause.length });
    }

    /**
     * "background: qlineargradient(x1:0, y1:0, x2:0, y2:1, stop:0 #ffffff, stop:1 #000000)".
     * Stops are sorted by position, which is the order Qt reads them in.
     */
    function gradientClause(spec) {
        const kind = GRADIENTS.some((g) => g.qss === spec.kind) ? spec.kind : 'qlineargradient';
        const parts = [];
        if (kind === 'qlineargradient') {
            parts.push('x1:' + fmtNum(numOr(spec.x1, 0)), 'y1:' + fmtNum(numOr(spec.y1, 0)));
            parts.push('x2:' + fmtNum(numOr(spec.x2, 0)), 'y2:' + fmtNum(numOr(spec.y2, 1)));
        } else if (kind === 'qradialgradient') {
            const cx = numOr(spec.cx, 0.5);
            const cy = numOr(spec.cy, 0.5);
            parts.push('cx:' + fmtNum(cx), 'cy:' + fmtNum(cy));
            parts.push('radius:' + fmtNum(numOr(spec.radius, 0.5)));
            parts.push('fx:' + fmtNum(numOr(spec.fx, cx)), 'fy:' + fmtNum(numOr(spec.fy, cy)));
        } else {
            parts.push('cx:' + fmtNum(numOr(spec.cx, 0.5)), 'cy:' + fmtNum(numOr(spec.cy, 0.5)));
            parts.push('angle:' + fmtNum(numOr(spec.angle, 0)));
        }
        const stops = (Array.isArray(spec.stops) ? spec.stops : [])
            .map((s) => ({ pos: numOr(s && s.pos, 0), color: anyColor(s && s.color) }))
            .sort((a, b) => a.pos - b.pos);
        if (!stops.length) {
            stops.push({ pos: 0, color: '#ffffff' }, { pos: 1, color: '#000000' });
        }
        for (const s of stops) { parts.push('stop:' + fmtNum(s.pos) + ' ' + s.color); }
        return { property: 'background', value: kind + '(' + parts.join(', ') + ')' };
    }

    /**
     * "font: bold italic 9pt \"Segoe UI\"" - the order QStyleSheetStyle::styleFromFont() writes
     * in Qt 5.15, which is what Designer's Font button inserts. Underlining is not part of the
     * font shorthand in QSS, so it comes out as its own "text-decoration: underline" clause.
     */
    function fontClauses(spec) {
        const family = String(spec.family === undefined ? '' : spec.family).trim();
        const size = numOr(spec.size, 9);
        const unit = spec.unit === 'px' ? 'px' : 'pt';
        const flags = [];
        if (spec.bold) { flags.push('bold'); }
        if (spec.italic) { flags.push('italic'); }
        const name = (family || 'sans-serif').replace(/["\\\r\n]/g, '');
        const out = [{
            property: 'font',
            value: flags.concat(size + unit + ' "' + name + '"').join(' '),
            valueProps: ['font', 'font-family', 'font-size', 'font-style', 'font-weight'],
        }];
        if (spec.underline) { out.push({ property: 'text-decoration', value: 'underline' }); }
        return out;
    }

    /**
     * Qt reads url() either unquoted (terminated by ")") or as a quoted string, and QSS has no
     * escape syntax, so a stray quote is dropped and anything that would end the token early
     * (space, parenthesis, comma) goes into the quoted form.
     */
    function urlValue(path) {
        const p = String(path === undefined ? '' : path).trim().replace(/["\r\n]/g, '');
        return /[\s(),]/.test(p) ? 'url("' + p + '")' : 'url(' + p + ')';
    }

    /** "background-image: url(:/images/ok.png)" - Designer's Add Resource... entry. */
    function resourceClause(path) {
        return {
            property: 'background-image', value: urlValue(path),
            valueProps: Array.from(URL_PROPERTIES),
        };
    }

    // ------------------------------------------------------- local syntax check

    /**
     * Honest local check of a QSS text: brace balance, "prop: value" declarations, empty values,
     * unclosed url() and unknown property names. Returns [{line, severity, key, args}];
     * severity 'error' marks what Qt would skip, 'warn' what looks wrong.
     */
    function checkStyleSheet(text) {
        const issues = [];
        const raw = String(text === undefined ? '' : text);
        // Comments are hidden the same way but keep their offsets, so the line numbers and the
        // declaration scan below never see "/* color: red; */" as a declaration.
        const src = raw.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
        let depth = 0;
        let bodyStart = -1;

        const checkBody = (from, to) => {
            let at = from;
            while (at < to) {
                const semi = src.indexOf(';', at);
                const stop = semi < 0 || semi > to ? to : semi;
                const chunk = src.slice(at, stop);
                if (chunk.trim() !== '') {
                    const where = lineOf(src, at + (chunk.length - chunk.replace(/^\s+/, '').length));
                    const colon = chunk.indexOf(':');
                    if (colon < 0) {
                        issues.push({ line: where, severity: 'error', key: 'Declaration without a colon', args: [] });
                    } else {
                        const prop = chunk.slice(0, colon).trim().toLowerCase();
                        const val = chunk.slice(colon + 1).trim();
                        if (!prop) {
                            issues.push({ line: where, severity: 'error', key: 'Missing property name', args: [] });
                        } else if (!isKnownProperty(prop)) {
                            issues.push({ line: where, severity: 'warn', key: 'Unknown property {0}', args: [prop] });
                        }
                        if (!val) {
                            issues.push({ line: where, severity: 'error', key: 'Missing value for {0}', args: [prop] });
                        } else if (!isUrlClosed(val)) {
                            issues.push({ line: where, severity: 'error', key: 'Unclosed url(', args: [] });
                        }
                    }
                }
                if (semi < 0 || semi > to) { break; }
                at = semi + 1;
            }
        };

        for (let i = 0; i < src.length; i++) {
            const c = src[i];
            if (c === '/' && src[i + 1] === '*') {
                const close = src.indexOf('*/', i + 2);
                i = close < 0 ? src.length : close + 1;
                continue;
            }
            if (c === '{') {
                depth++;
                if (depth === 1) { bodyStart = i + 1; }
            } else if (c === '}') {
                if (depth === 0) {
                    issues.push({ line: lineOf(src, i), severity: 'error', key: 'Unexpected }', args: [] });
                    continue;
                }
                if (depth === 1) { checkBody(bodyStart, i); }
                depth--;
                if (depth === 0) { bodyStart = -1; }
            }
        }
        if (depth > 0) {
            issues.push({ line: lineOf(src, src.length), severity: 'error', key: 'Unclosed {', args: [] });
        }
        issues.sort((a, b) => a.line - b.line);
        return issues;
    }

    // --------------------------------------------------------------- DOM dialog

    /** The one open dialog; the host can only have a single style sheet editor at a time. */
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
        const n = d.createElement(tag);
        if (cls) { n.className = cls; }
        if (text !== undefined) { n.textContent = text; }
        return n;
    }

    function hook(node, name) {
        if (node) { node.dataset.qss = name; }
        return node;
    }

    function on(node, type, fn) {
        if (node && node.addEventListener) { node.addEventListener(type, fn); }
        return node;
    }

    function find(node, name) {
        if (!node || !node.querySelector) { return null; }
        return node.querySelector('[data-qss="' + name + '"]');
    }

    function focus(node, preventScroll) {
        if (!node || typeof node.focus !== 'function') { return; }
        // preventScroll keeps a tall popover at its top instead of scrolling to the field
        if (preventScroll) {
            try { node.focus({ preventScroll: true }); return; } catch (e) { /* no options */ }
        }
        node.focus();
    }

    /** Whether target sits in node. Element.contains is not in the Node DOM stub, the parent chain is. */
    function containsNode(node, target) {
        for (let n = target; n; n = n.parentNode) { if (n === node) { return true; } }
        return false;
    }

    function setDisabled(node, off) {
        if (node) { node.disabled = !!off; }
    }

    /** Buttons, fields and the text buffer in DOM order; what Tab has to cycle through. */
    function collectFocusables(node, out) {
        if (!node || node.hidden) { return out; }
        const tag = String(node.tagName || '').toUpperCase();
        const isField = tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA'
            || (tag === 'INPUT' && node.dataset && node.dataset.qss !== 'color')
            // the two sliders of the color dialog are divs: Tab has to reach them as well
            || (!!node.dataset && (node.dataset.qss === 'color-plane'
                || node.dataset.qss === 'color-brightness'));
        if (isField && !node.disabled) { out.push(node); }
        for (const c of node.children || []) { collectFocusables(c, out); }
        return out;
    }

    // -------------------------------------------------------------- text buffer

    function sourceOf() {
        return ui && ui.area ? String(ui.area.value === undefined ? '' : ui.area.value) : '';
    }

    function cursorOf() {
        if (!ui || !ui.area) { return { start: 0, end: 0 }; }
        const raw = ui.area;
        const value = String(raw.value === undefined ? '' : raw.value);
        const s = typeof raw.selectionStart === 'number' ? raw.selectionStart : value.length;
        const e = typeof raw.selectionEnd === 'number' ? raw.selectionEnd : s;
        return { start: Math.max(0, Math.min(s, value.length)), end: Math.max(0, Math.min(e, value.length)) };
    }

    function setCaret(pos) {
        const area = ui && ui.area;
        if (!area) { return; }
        area.selectionStart = pos;
        area.selectionEnd = pos;
        if (typeof area.setSelectionRange === 'function') {
            try { area.setSelectionRange(pos, pos); } catch (e) { /* stub or not focusable */ }
        }
    }

    /** Write a new buffer back, keep the caret behind the insert and re-check it. */
    function applyEdit(edit) {
        if (!ui || !ui.area) { return; }
        ui.area.value = edit.value;
        setCaret(typeof edit.caret === 'number' ? edit.caret : edit.value.length);
        focus(ui.area);
        refresh();
    }

    /** Insert one clause, or the several clauses a chooser can produce, at the cursor. */
    function insertProperty(clause) {
        const list = Array.isArray(clause) ? clause : [clause];
        for (const one of list) {
            if (!one) { continue; }
            const cur = cursorOf();
            applyEdit(insertDeclaration(sourceOf(), cur.start, cur.end,
                one.property, one.value, one.valueProps));
        }
        setStatus(T('Unsaved changes'), 'edit');
    }

    // ------------------------------------------------------------- status line

    function setStatus(message, kind) {
        if (!ui || !ui.status) { return; }
        ui.status.textContent = message;
        ui.status.className = 'qss-status' + (kind ? ' qss-' + kind : '');
    }

    function renderIssues() {
        if (!ui || !ui.issues) { return; }
        const box = ui.issues;
        box.textContent = '';
        const list = checkStyleSheet(sourceOf());
        const errors = list.filter((i) => i.severity === 'error').length;
        box.hidden = list.length === 0;
        if (ui.summary) {
            ui.summary.textContent = list.length
                ? T('{0} problems found locally', list.length)
                : T('No problems found locally');
            ui.summary.className = 'qss-summary'
                + (errors ? ' qss-err' : list.length ? ' qss-warn' : '');
        }
        let hidden = 0;
        list.forEach((issue, i) => {
            if (i >= 8) { hidden++; return; }
            const row = mk('button', 'qss-issue ' + (issue.severity === 'error' ? 'qss-err' : 'qss-warn'));
            row.type = 'button';
            row.appendChild(mk('span', 'qss-issue-line', String(issue.line)));
            row.appendChild(mk('span', 'qss-issue-text', T(issue.key, ...(issue.args || []))));
            row.title = T('Go to line {0}', issue.line);
            on(row, 'click', () => gotoLine(issue.line));
            box.appendChild(row);
        });
        if (hidden) {
            box.appendChild(mk('div', 'qss-issue-more', T('+ {0} more', hidden)));
        }
    }

    function gotoLine(line) {
        if (!ui || !ui.area) { return; }
        const text = sourceOf();
        const start = offsetOfLine(text, line);
        const nl = text.indexOf('\n', start);
        const end = nl < 0 ? text.length : nl;
        ui.area.selectionStart = start;
        ui.area.selectionEnd = end;
        if (typeof ui.area.setSelectionRange === 'function') {
            try { ui.area.setSelectionRange(start, end); } catch (e) { /* ignore */ }
        }
        focus(ui.area);
    }

    function sentValue() {
        return eolLF(sourceOf());
    }

    function isDirty() {
        return !!ui && sentValue() !== ui.savedValue;
    }

    function refresh() {
        if (!ui) { return; }
        renderIssues();
        const dirty = isDirty();
        setDisabled(ui.apply, !dirty || !!ui.pendingSave);
        setDisabled(ui.ok, !!ui.pendingSave);
        if (!ui.pendingSave && !ui.pendingResource) {
            setStatus(dirty ? T('Unsaved changes') : T('Up to date'), dirty ? 'edit' : 'ok');
        }
    }

    // ----------------------------------------------------------------- popovers

    function closePopover() {
        if (!ui) { return; }
        const overlay = ui.pop?.parentNode;
        if (overlay?.parentNode) { overlay.parentNode.removeChild(overlay); }
        ui.card.inert = false;
        ui.pop = null;
        ui.popKind = null;
        for (const b of ui.toolButtons) { b.setAttribute('aria-expanded', 'false'); }
    }

    function openPopover(kind, property = '') {
        if (!ui) { return; }
        if (ui.popKind === kind && ui.popProperty === property) { closePopover(); return; }
        closePopover();
        const overlay = mk('div', 'qss-chooser-backdrop');
        const pop = hook(mk('form', 'qss-pop'), 'chooser');
        pop.setAttribute('role', 'dialog');
        pop.setAttribute('aria-modal', 'true');
        const title = kind === 'color' ? T('Add Color') : kind === 'gradient' ? T('Add Gradient') : T('Add Font');
        pop.setAttribute('aria-label', title);
        ui.popProperty = property;
        const head = mk('div', 'qss-pop-head');
        head.appendChild(mk('span', 'qss-pop-title', title));
        if (property) { head.appendChild(mk('span', 'qss-pop-property', property)); }
        pop.appendChild(head);
        const fields = mk('div', 'qss-pop-fields');
        pop.appendChild(fields);
        const accept = kind === 'color' ? renderColorPopover(fields, property)
            : kind === 'gradient' ? renderGradientPopover(fields, property)
            : renderFontPopover(fields);

        const foot = mk('div', 'qss-pop-foot');
        const ok = hook(mk('button', 'qss-btn qss-btn-primary', T('OK')), 'chooser-ok');
        ok.type = 'submit';
        const close = hook(mk('button', 'qss-btn qss-btn-ghost', T('Cancel')), 'chooser-cancel');
        close.type = 'button';
        on(close, 'click', () => { closePopover(); focus(ui.area); });
        foot.appendChild(ok);
        foot.appendChild(close);
        pop.appendChild(foot);
        on(pop, 'submit', (e) => {
            e.preventDefault();
            if (ui?.pop !== pop || accept() === false) { return; }
            closePopover();
            focus(ui.area);
        });
        on(overlay, 'mousedown', (e) => { if (e.target === overlay) { e.preventDefault(); } });

        overlay.appendChild(pop);
        ui.root.appendChild(overlay);
        ui.card.inert = true;
        ui.pop = pop;
        ui.popKind = kind;
        for (const b of ui.toolButtons) {
            b.setAttribute('aria-expanded', b.dataset.qss === kind ? 'true' : 'false');
        }
        // The color dialog focuses its hex field without scrolling: its palette has to stay
        // in view. The other choosers keep the plain focus they always had.
        const pickField = find(pop, 'pick');
        if (pickField) { focus(pickField, true); }
        else { focus(find(pop, 'kind') || find(pop, 'family') || ok); }
    }

    function popoverButton(label, title, fn) {
        const b = mk('button', 'qss-btn qss-btn-ghost qss-role', label);
        b.type = 'button';
        if (title) { b.title = title; }
        on(b, 'click', fn);
        return b;
    }

    function field(label, node) {
        const wrap = mk('label', 'qss-field');
        wrap.appendChild(mk('span', 'qss-field-label', label));
        wrap.appendChild(node);
        return wrap;
    }

    // ------------------------------------------------------ color dialog data

    /** The standard colors of QColorDialog: 8 columns, 6 rows. */
    const BASIC_COLORS = [
        '#000000', '#404040', '#808080', '#bfbfbf', '#ffffff', '#ff0000', '#00ff00', '#0000ff',
        '#ffff00', '#00ffff', '#ff00ff', '#800000', '#008000', '#000080', '#808000', '#008080',
        '#800080', '#ff8080', '#80ff80', '#8080ff', '#ffff80', '#80ffff', '#ff80ff', '#ff8000',
        '#ffbf00', '#bfff00', '#00ff40', '#00ffbf', '#00bfff', '#0080ff', '#8000ff', '#ff00bf',
        '#ff0040', '#c00000', '#00c000', '#0000c0', '#c0c000', '#00c0c0', '#c000c0', '#804000',
        '#008040', '#004080', '#400080', '#800040', '#ffc0c0', '#c0ffc0', '#c0c0ff', '#fff0c0',
    ];

    /** Qt keeps the custom colors for the session of the dialog; this webview does the same. */
    const customColors = new Array(16).fill(null);

    function clampByte(value) {
        const n = Math.round(numOr(value, 0));
        return n < 0 ? 0 : n > 255 ? 255 : n;
    }

    /** HSV (h 0-359, s/v 0-255) to an RGB triple: the space the color dialog works in. */
    function hsvToRgb(h, s, v) {
        const hue = ((numOr(h, 0) % 360) + 360) % 360;
        const sat = clampByte(s) / 255;
        const val = clampByte(v) / 255;
        const chroma = val * sat;
        const second = chroma * (1 - Math.abs((hue / 60) % 2 - 1));
        const base = val - chroma;
        const segments = [[chroma, second, 0], [second, chroma, 0], [0, chroma, second],
            [0, second, chroma], [second, 0, chroma], [chroma, 0, second]];
        return segments[Math.floor(hue / 60) % 6].map((n) => Math.round((n + base) * 255));
    }

    /** Hue is -1 for a grey: the caller keeps the hue the dialog already showed. */
    function rgbToHsv(rgb) {
        const [r, g, b] = [0, 1, 2].map((i) => clampByte(rgb[i]) / 255);
        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        const d = max - min;
        let h = -1;
        if (d > 0) {
            const raw = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
            h = Math.round(raw * 60) % 360;
            if (h < 0) { h += 360; }
        }
        return { h, s: max === 0 ? 0 : Math.round((d / max) * 255), v: Math.round(max * 255) };
    }

    function hexOf(rgb) {
        return '#' + [0, 1, 2].map((i) => clampByte(rgb[i]).toString(16).padStart(2, '0')).join('');
    }

    /**
     * "#rrggbb" or the same without "#"; null for anything else. Six digits only, like the
     * pattern of the field: a three digit form would rewrite the field while it is typed.
     */
    function parseHexColor(text) {
        const m = /^#?([0-9a-f]{6})$/i.exec(String(text === undefined ? '' : text).trim());
        if (!m) { return null; }
        return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
    }

    /** One whole number up to max, or null: a half-typed field never reaches the other fields. */
    function readByte(input, max) {
        const raw = String(input && input.value !== undefined ? input.value : '').trim();
        if (!/^\d{1,3}$/.test(raw)) { return null; }
        const n = Number(raw);
        return n <= max ? n : null;
    }

    /** EyeDropper is a Chromium API of the webview: no dependency, and it may be missing. */
    function eyeDropperCtor() {
        const scope = typeof window !== 'undefined' ? window
            : typeof globalThis !== 'undefined' ? globalThis : null;
        return scope && typeof scope.EyeDropper === 'function' ? scope.EyeDropper : null;
    }

    /**
     * Qt's color dialog: the standard colors, the screen picker and the custom colors on the
     * left, the hue / saturation spectrum with the brightness bar on the right, below it the
     * checkerboard preview and the HSV / RGB / alpha / hex fields.
     *
     * The exact RGB triple is the color of the dialog; hue, saturation and brightness describe
     * it and keep the hue across a grey or a black pick, so the spectrum never jumps. A change
     * of hue, saturation or brightness recomputes the triple, an alpha change does not. An
     * invalid field is never committed and never overwrites the others; OK inserts the QSS form
     * the rest of the dialog uses (rgb(...) or rgba(...) with an alpha of 0-255).
     */
    function renderColorPopover(fields, property) {
        const form = fields.parentNode;
        if (form && form.classList) { form.classList.add('qss-pop-color'); }

        /** The color of the dialog: rgb is exact, h/s/v only describe it. */
        const state = { rgb: [255, 255, 255], h: 0, s: 0, v: 255, a: 255 };

        const body = mk('div', 'qss-color-body');
        fields.appendChild(body);
        const left = mk('div', 'qss-color-palette');
        body.appendChild(left);
        const main = mk('div', 'qss-color-main');
        body.appendChild(main);

        // -------------------------------------------------- left: the color sets
        const basic = mk('div', 'qss-color-grid');
        basic.setAttribute('role', 'group');
        basic.setAttribute('aria-label', T('Basic colors'));
        left.appendChild(basic);
        BASIC_COLORS.forEach((color, i) => {
            const swatch = mk('button', 'qss-color-swatch');
            swatch.type = 'button';
            swatch.title = color;
            swatch.setAttribute('aria-label', color);
            swatch.style.backgroundColor = color;
            hook(swatch, 'basic-color-' + i);
            // a standard color replaces the RGB part only: the alpha of the dialog stays
            on(swatch, 'click', () => applyRgb(parseHexColor(color), currentAlpha()));
            basic.appendChild(swatch);
        });

        const eyedropper = hook(mk('button', 'qss-btn qss-btn-ghost qss-color-eyedrop',
            T('Pick Screen Color')), 'eyedropper');
        eyedropper.type = 'button';
        const EyeDropper = eyeDropperCtor();
        if (EyeDropper) {
            eyedropper.title = T('Pick a color from the screen');
            on(eyedropper, 'click', () => pickScreenColor(eyedropper));
        } else {
            // no EyeDropper in this webview: say why instead of a button that does nothing
            eyedropper.disabled = true;
            eyedropper.title = T('Screen color picking is not available in this webview');
        }
        eyedropper.setAttribute('aria-label', eyedropper.title);
        left.appendChild(eyedropper);

        const custom = mk('div', 'qss-color-grid qss-color-custom');
        custom.setAttribute('role', 'group');
        custom.setAttribute('aria-label', T('Custom colors'));
        left.appendChild(custom);
        const customSwatches = [];
        for (let i = 0; i < 16; i += 1) {
            const swatch = mk('button', 'qss-color-swatch');
            swatch.type = 'button';
            hook(swatch, 'custom-color-' + i);
            on(swatch, 'click', () => {
                const entry = customColors[i];
                if (entry) { applyRgb(entry.rgb, entry.a); }
            });
            custom.appendChild(swatch);
            customSwatches.push(swatch);
        }

        const addCustom = hook(mk('button', 'qss-btn qss-btn-ghost qss-color-add',
            T('Add to Custom Colors')), 'add-custom-color');
        addCustom.type = 'button';
        addCustom.title = T('Add the current color to the custom colors');
        addCustom.setAttribute('aria-label', addCustom.title);
        on(addCustom, 'click', () => {
            // Qt fills the first free slot, so the first color lands in slot 0
            let slot = customColors.indexOf(null);
            if (slot < 0) { slot = 0; }
            customColors[slot] = { rgb: rgbNow(), a: currentAlpha() };
            renderCustom();
            focus(customSwatches[slot]);
        });
        left.appendChild(addCustom);

        function renderCustom() {
            customSwatches.forEach((swatch, i) => {
                const entry = customColors[i];
                if (entry) {
                    const label = hexOf(entry.rgb) + (entry.a === 255 ? '' : ' / ' + entry.a);
                    swatch.disabled = false;
                    swatch.classList.remove('qss-color-empty');
                    swatch.style.backgroundColor = 'rgba(' + entry.rgb.join(', ')
                        + ', ' + (entry.a / 255) + ')';
                    swatch.title = label;
                    swatch.setAttribute('aria-label', label);
                } else {
                    swatch.disabled = true;
                    swatch.classList.add('qss-color-empty');
                    swatch.style.backgroundColor = '';
                    swatch.title = T('Empty custom color');
                    swatch.setAttribute('aria-label', swatch.title);
                }
            });
        }

        // ------------------------------------------- right: spectrum and the fields
        const spectrum = mk('div', 'qss-color-spectrum');
        main.appendChild(spectrum);
        const plane = hook(mk('div', 'qss-color-plane'), 'color-plane');
        plane.tabIndex = 0;
        plane.setAttribute('role', 'slider');
        plane.setAttribute('aria-label', T('Hue and saturation'));
        plane.setAttribute('aria-valuemin', '0');
        plane.setAttribute('aria-valuemax', '359');
        plane.title = T('Hue on the horizontal axis, saturation on the vertical axis');
        const dot = mk('span', 'qss-color-dot');
        dot.setAttribute('aria-hidden', 'true');
        plane.appendChild(dot);
        spectrum.appendChild(plane);

        const brightness = hook(mk('div', 'qss-color-brightness'), 'color-brightness');
        brightness.tabIndex = 0;
        brightness.setAttribute('role', 'slider');
        brightness.setAttribute('aria-label', T('Brightness'));
        brightness.setAttribute('aria-valuemin', '0');
        brightness.setAttribute('aria-valuemax', '255');
        brightness.title = T('Drag for brightness');
        const thumb = mk('span', 'qss-color-thumb');
        thumb.setAttribute('aria-hidden', 'true');
        brightness.appendChild(thumb);
        spectrum.appendChild(brightness);

        // x of the plane is the hue (red at both edges, 0 and 360 are the same color), y the
        // saturation: full saturation on top, white at the bottom
        track(plane, (x, y) => setHsv({ h: Math.round(x * 360) % 360, s: Math.round((1 - y) * 255) }));
        track(brightness, (x, y) => setHsv({ v: Math.round((1 - y) * 255) }));

        nudge(plane, (key, step) => {
            if (key === 'ArrowLeft') { setHsv({ h: state.h - step }); }
            else if (key === 'ArrowRight') { setHsv({ h: state.h + step }); }
            else if (key === 'ArrowUp') { setHsv({ s: state.s + step }); }
            else if (key === 'ArrowDown') { setHsv({ s: state.s - step }); }
            else if (key === 'Home') { setHsv({ h: 0 }); }
            else if (key === 'End') { setHsv({ h: 359 }); }
            else if (key === 'PageUp') { setHsv({ s: state.s + 10 }); }
            else if (key === 'PageDown') { setHsv({ s: state.s - 10 }); }
            else { return false; }
            return true;
        });
        nudge(brightness, (key, step) => {
            if (key === 'ArrowUp' || key === 'ArrowRight') { setHsv({ v: state.v + step }); }
            else if (key === 'ArrowDown' || key === 'ArrowLeft') { setHsv({ v: state.v - step }); }
            else if (key === 'Home') { setHsv({ v: 255 }); }
            else if (key === 'End') { setHsv({ v: 0 }); }
            else if (key === 'PageUp') { setHsv({ v: state.v + 10 }); }
            else if (key === 'PageDown') { setHsv({ v: state.v - 10 }); }
            else { return false; }
            return true;
        });

        const preview = hook(mk('div', 'qss-color-preview'), 'color-preview');
        preview.setAttribute('aria-hidden', 'true');
        main.appendChild(preview);

        const numbers = mk('div', 'qss-color-numbers');
        main.appendChild(numbers);
        const numRow = (cls) => {
            const row = mk('div', 'qss-color-row' + (cls ? ' ' + cls : ''));
            numbers.appendChild(row);
            return row;
        };
        const numField = (parent, label, full, name, value) => {
            const input = hook(mk('input', 'qss-input qss-color-num'), name);
            input.type = 'text';
            input.inputMode = 'numeric';
            input.spellcheck = false;
            input.value = String(value);
            input.setAttribute('aria-label', full);
            input.title = full;
            parent.appendChild(field(label, input));
            return input;
        };
        const hsvRow = numRow();
        const hue = numField(hsvRow, T('Hue'), T('Hue (0–359)'), 'hue', 0);
        const sat = numField(hsvRow, T('Saturation'), T('Saturation (0–255)'), 'saturation', 0);
        const val = numField(hsvRow, T('Brightness'), T('Brightness (0–255)'), 'value', 255);
        const rgbRow = numRow();
        const red = numField(rgbRow, T('Red'), T('Red (0–255)'), 'red', 255);
        const green = numField(rgbRow, T('Green'), T('Green (0–255)'), 'green', 255);
        const blue = numField(rgbRow, T('Blue'), T('Blue (0–255)'), 'blue', 255);
        const tail = numRow('qss-color-row-tail');
        const alpha = numField(tail, T('Alpha'), T('Alpha (0–255)'), 'alpha', 255);
        const pick = hook(mk('input', 'qss-input qss-hex'), 'pick');
        pick.type = 'text';
        pick.spellcheck = false;
        pick.value = '#ffffff';
        pick.setAttribute('aria-label', T('Hex color'));
        pick.title = T('Hex color');
        tail.appendChild(field(T('Hex'), pick));

        const bind = (input, max, apply) => {
            const handler = () => {
                const n = readByte(input, max);
                // a half-typed or out of range field changes nothing until it is valid
                if (n === null) { return; }
                apply(n);
            };
            on(input, 'input', handler);
            on(input, 'change', handler);
        };
        bind(hue, 359, (n) => setHsv({ h: n }));
        bind(sat, 255, (n) => setHsv({ s: n }));
        bind(val, 255, (n) => setHsv({ v: n }));
        // alpha is not part of the triple: changing it never recomputes the color
        bind(alpha, 255, (n) => { state.a = clampByte(n); syncAll(); });
        [red, green, blue].forEach((input) => bind(input, 255, () => {
            applyRgb(channelsNow(), currentAlpha());
        }));
        on(pick, 'input', () => {
            const rgb = parseHexColor(pick.value);
            if (rgb) { applyRgb(rgb, currentAlpha()); }
        });

        /** The exact color of the dialog. */
        function rgbNow() {
            return state.rgb;
        }

        /** The alpha the dialog shows, even when the field was set without an input event. */
        function currentAlpha() {
            const n = readByte(alpha, 255);
            return n === null ? state.a : n;
        }

        /** The RGB fields, with the channels that are not (yet) valid taken from the state. */
        function channelsNow() {
            return [red, green, blue].map((input, i) => {
                const n = readByte(input, 255);
                return n === null ? state.rgb[i] : n;
            });
        }

        function setValue(input, value) {
            const text = String(value);
            if (input.value !== text) { input.value = text; }
        }

        /** Hue, saturation or brightness: the exact RGB triple is derived from them. */
        function setHsv(patch) {
            if (patch && typeof patch.h === 'number') { state.h = ((Math.round(patch.h) % 360) + 360) % 360; }
            if (patch && typeof patch.s === 'number') { state.s = clampByte(patch.s); }
            if (patch && typeof patch.v === 'number') { state.v = clampByte(patch.v); }
            state.rgb = hsvToRgb(state.h, state.s, state.v);
            syncAll();
        }

        /** Take an exact RGB color, keeping the hue of the dialog when the color has none. */
        function applyRgb(rgb, alphaValue) {
            if (!rgb) { return; }
            state.rgb = [0, 1, 2].map((i) => clampByte(rgb[i]));
            const hsv = rgbToHsv(state.rgb);
            // a grey or a black has no hue of its own: keep the one the dialog shows
            if (hsv.h >= 0) { state.h = hsv.h; }
            state.s = hsv.s;
            state.v = hsv.v;
            if (typeof alphaValue === 'number') { state.a = clampByte(alphaValue); }
            syncAll();
        }

        function syncAll() {
            const rgb = state.rgb;
            setValue(pick, hexOf(rgb));
            setValue(alpha, state.a);
            setValue(hue, state.h);
            setValue(sat, state.s);
            setValue(val, state.v);
            setValue(red, rgb[0]);
            setValue(green, rgb[1]);
            setValue(blue, rgb[2]);
            // the plane is the hue on x (0 and 360 are red) and the saturation on y (255 on top)
            plane.style.setProperty('--qss-x', (state.h / 360 * 100).toFixed(2) + '%');
            plane.style.setProperty('--qss-y', ((1 - state.s / 255) * 100).toFixed(2) + '%');
            plane.setAttribute('aria-valuenow', String(state.h));
            plane.setAttribute('aria-valuetext', T('Hue {0}, saturation {1}', state.h, state.s));
            // the bar runs from the current hue and saturation at full brightness to black
            brightness.style.setProperty('--qss-top',
                'rgb(' + hsvToRgb(state.h, state.s, 255).join(', ') + ')');
            brightness.style.setProperty('--qss-y', ((1 - state.v / 255) * 100).toFixed(2) + '%');
            brightness.setAttribute('aria-valuenow', String(state.v));
            brightness.setAttribute('aria-valuetext', T('Brightness {0}', state.v));
            preview.style.setProperty('--qss-color',
                'rgba(' + rgb.join(', ') + ', ' + (state.a / 255) + ')');
        }

        /** Drag support of the spectrum and the brightness bar (pointer, with a mouse fallback). */
        function track(node, apply) {
            const at = (event) => {
                const rect = typeof node.getBoundingClientRect === 'function'
                    ? node.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
                const w = numOr(rect.width, 0) || 1;
                const h = numOr(rect.height, 0) || 1;
                const x = (numOr(event && event.clientX, 0) - numOr(rect.left, 0)) / w;
                const y = (numOr(event && event.clientY, 0) - numOr(rect.top, 0)) / h;
                return [Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y))];
            };
            let dragging = false;
            const start = (event) => {
                if (event && event.button !== undefined && event.button > 0) { return; }
                dragging = true;
                if (event && typeof event.preventDefault === 'function') { event.preventDefault(); }
                if (event && typeof node.setPointerCapture === 'function' && event.pointerId !== undefined) {
                    try { node.setPointerCapture(event.pointerId); } catch (e) { /* no capture */ }
                }
                focus(node);
                apply(...at(event));
            };
            const move = (event) => { if (dragging) { apply(...at(event)); } };
            const end = () => { dragging = false; };
            for (const type of ['pointerdown', 'mousedown']) { on(node, type, start); }
            for (const type of ['pointermove', 'mousemove']) { on(node, type, move); }
            for (const type of ['pointerup', 'pointercancel', 'mouseup']) { on(node, type, end); }
            on(node, 'lostpointercapture', end);
        }

        /** Arrow keys of the two sliders; anything else is left to the dialog (Escape, Tab). */
        function nudge(node, apply) {
            on(node, 'keydown', (event) => {
                const key = String((event && event.key) || '');
                const step = event && event.shiftKey ? 10 : 1;
                if (!apply(key, step)) { return; }
                if (typeof event.preventDefault === 'function') { event.preventDefault(); }
                if (typeof event.stopPropagation === 'function') { event.stopPropagation(); }
            });
        }

        /** EyeDropper: the answer is asynchronous, so it is dropped once this popover is gone. */
        function pickScreenColor(button) {
            const owner = form;
            const live = () => !!ui && ui.pop === owner;
            const restore = () => { if (live()) { setDisabled(button, false); } };
            setDisabled(button, true);
            let pending;
            try {
                pending = new EyeDropper().open();
            } catch (e) {
                restore();
                return;
            }
            if (!pending || typeof pending.then !== 'function') { restore(); return; }
            pending.then((result) => {
                restore();
                // Escape, a failure or a closed dialog leaves the color of the dialog alone
                if (!live()) { return; }
                const rgb = result ? parseHexColor(result.sRGBHex) : null;
                if (rgb) { applyRgb(rgb, currentAlpha()); }
            }, restore);
        }

        renderCustom();
        syncAll();

        return () => {
            // Every field is validated, so an invalid one keeps the dialog open. The color is
            // the exact value of the hex field, which the other fields mirror.
            const alphaValue = readByte(alpha, 255);
            if (alphaValue === null) { focus(alpha); return false; }
            const rgb = parseHexColor(pick.value);
            if (!rgb) { focus(pick); return false; }
            const channels = [readByte(red, 255), readByte(green, 255), readByte(blue, 255)];
            if (channels.some((n) => n === null)) {
                focus(channels[0] === null ? red : channels[1] === null ? green : blue);
                return false;
            }
            if (readByte(hue, 359) === null) { focus(hue); return false; }
            if (readByte(sat, 255) === null) { focus(sat); return false; }
            if (readByte(val, 255) === null) { focus(val); return false; }
            insertToolValue(property, alphaValue === 255
                ? 'rgb(' + rgb.join(', ') + ')'
                : 'rgba(' + rgb.join(', ') + ', ' + alphaValue + ')');
        };
    }

    /** Editable gradient: type, coordinates and stops. */
    function renderGradientPopover(pop, property) {

        const kindSel = mk('select', 'qss-input');
        kindSel.setAttribute('aria-label', T('Type'));
        for (const g of GRADIENTS) {
            const opt = mk('option', '', T(g.label));
            opt.value = g.qss;
            kindSel.appendChild(opt);
        }
        kindSel.value = 'qlineargradient';
        hook(kindSel, 'kind');
        pop.appendChild(field(T('Type'), kindSel));

        const geo = mk('div', 'qss-field-grid');
        const num = (label, value, name) => {
            const inp = mk('input', 'qss-input qss-num');
            inp.type = 'text';
            inp.inputMode = 'decimal';
            inp.value = String(value);
            inp.setAttribute('aria-label', label);
            hook(inp, name);
            geo.appendChild(field(label, inp));
            return inp;
        };
        const f = {
            x1: num(T('Start x'), 0, 'x1'), y1: num(T('Start y'), 0, 'y1'),
            x2: num(T('End x'), 0, 'x2'), y2: num(T('End y'), 1, 'y2'),
            cx: num(T('Center x'), 0.5, 'cx'), cy: num(T('Center y'), 0.5, 'cy'),
            radius: num(T('Radius'), 0.5, 'radius'), angle: num(T('Angle'), 0, 'angle'),
        };
        const updateCoordinates = () => {
            const fields = kindSel.value === 'qlineargradient' ? ['x1', 'y1', 'x2', 'y2']
                : kindSel.value === 'qradialgradient' ? ['cx', 'cy', 'radius'] : ['cx', 'cy', 'angle'];
            for (const [name, input] of Object.entries(f)) { input.parentNode.hidden = !fields.includes(name); }
        };
        on(kindSel, 'change', updateCoordinates);
        updateCoordinates();
        pop.appendChild(geo);
        pop.appendChild(mk('div', 'qss-hint', T(
            'Coordinates are relative to the widget: 0 is the left or top edge, 1 the right or bottom edge.')));

        const stops = mk('div', 'qss-stops');
        hook(stops, 'stops');
        pop.appendChild(stops);
        const addStop = (pos, color) => {
            const row = mk('div', 'qss-stop');
            const p = mk('input', 'qss-input qss-stop-pos');
            p.type = 'text';
            p.inputMode = 'decimal';
            p.value = String(pos);
            p.setAttribute('aria-label', T('Stop position'));
            const c = mk('input', 'qss-input qss-stop-color');
            c.type = 'color';
            c.value = color;
            c.setAttribute('aria-label', T('Color'));
            const del = mk('button', 'qss-btn qss-btn-ghost qss-stop-del', '×');
            del.type = 'button';
            del.title = T('Remove this stop');
            del.setAttribute('aria-label', T('Remove this stop'));
            on(del, 'click', () => {
                if (stops.children.length > 2 && row.parentNode) { row.parentNode.removeChild(row); }
            });
            row.appendChild(p);
            row.appendChild(c);
            row.appendChild(del);
            stops.appendChild(row);
        };
        addStop(0, '#ffffff');
        addStop(1, '#000000');
        pop.appendChild(popoverButton(T('Add Stop'), T('Add a color stop'), () => addStop(0.5, '#808080')));

        return () => {
            insertToolValue(property, gradientClause({
                kind: kindSel.value,
                x1: f.x1.value, y1: f.y1.value, x2: f.x2.value, y2: f.y2.value,
                cx: f.cx.value, cy: f.cy.value, radius: f.radius.value, angle: f.angle.value,
                stops: Array.prototype.map.call(stops.children, (r) => ({
                    pos: r.children[0] ? r.children[0].value : 0,
                    color: r.children[1] ? r.children[1].value : '#ffffff',
                })),
            }).value);
        };
    }

    /** Editable font: family, size, unit and the three flags Qt writes into the font clause. */
    function renderFontPopover(pop) {
        const family = mk('input', 'qss-input');
        family.type = 'text';
        family.value = 'Segoe UI';
        family.setAttribute('aria-label', T('Family'));
        hook(family, 'family');
        pop.appendChild(field(T('Family'), family));
        if (ui.fonts.length) {
            const fonts = mk('datalist', '');
            fonts.id = 'qss-font-families';
            family.setAttribute('list', fonts.id);
            for (const name of ui.fonts) {
                const option = mk('option', '');
                option.value = name;
                fonts.appendChild(option);
            }
            pop.appendChild(fonts);
        }

        const row = mk('div', 'qss-field-row');
        const size = mk('input', 'qss-input qss-num');
        size.type = 'text';
        size.inputMode = 'decimal';
        size.value = '9';
        size.setAttribute('aria-label', T('Size'));
        hook(size, 'size');
        const unit = mk('select', 'qss-input');
        unit.setAttribute('aria-label', T('Unit'));
        for (const u of ['pt', 'px']) {
            const opt = mk('option', '', u);
            opt.value = u;
            unit.appendChild(opt);
        }
        hook(unit, 'unit');
        row.appendChild(size);
        row.appendChild(unit);
        pop.appendChild(field(T('Size'), row));

        const flags = mk('div', 'qss-flag-row');
        const flag = (label, name) => {
            const wrap = mk('label', 'qss-flag');
            const cb = mk('input', '');
            cb.type = 'checkbox';
            cb.checked = name === 'bold';
            hook(cb, name);
            wrap.appendChild(cb);
            wrap.appendChild(mk('span', '', T(label)));
            flags.appendChild(wrap);
            return cb;
        };
        const bold = flag('Bold', 'bold');
        const italic = flag('Italic', 'italic');
        const underline = flag('Underline', 'underline');
        pop.appendChild(flags);

        return () => {
            insertProperty(fontClauses({
                family: family.value, size: size.value, unit: unit.value,
                bold: !!bold.checked, italic: !!italic.checked, underline: !!underline.checked,
            }));
        };
    }

    // ------------------------------------------------------------- save / close

    function postMessage(msg) {
        if (ui && typeof ui.post === 'function') { ui.post(msg); }
    }

    function doSave(close) {
        if (!ui || ui.pendingSave) { return; }
        const value = sentValue();
        ui.pendingSave = { close: !!close, value };
        setDisabled(ui.apply, true);
        setDisabled(ui.ok, true);
        setDisarmed();
        setStatus(close ? T('Saving...') : T('Applying...'), 'wait');
        postMessage({ type: 'saveStyleSheet', token: ui.token, value, close: !!close });
    }

    /**
     * Cancel / Esc. Designer discards the buffer without asking; a webview has no system
     * prompt, so the first press arms the button and says why, the second one closes.
     */
    function doCancel() {
        if (!ui) { return; }
        if (isDirty() && !ui.armedDiscard) {
            setArmed();
            return;
        }
        destroy();
    }

    function setArmed() {
        ui.armedDiscard = true;
        ui.cancel.textContent = T('Discard changes?');
        ui.cancel.classList.add('qss-danger');
        setStatus(T('There are unsaved changes; press Cancel again to discard them'), 'warn');
    }

    function setDisarmed() {
        if (!ui) { return; }
        ui.armedDiscard = false;
        ui.cancel.textContent = T('Cancel');
        if (ui.cancel.classList) { ui.cancel.classList.remove('qss-danger'); }
    }

    /** Close and tell the host, unless the save that asked for the close was the reason. */
    function destroy(notify) {
        if (!ui) { return; }
        const mine = ui;
        ui = null;
        if (mine.root && mine.root.parentNode && mine.root.parentNode.removeChild) {
            mine.root.parentNode.removeChild(mine.root);
        }
        if (notify !== false) { postMessageTo(mine, { type: 'closeStyleSheet', token: mine.token }); }
        focus(mine.prevFocus);
    }

    function postMessageTo(state, msg) {
        if (state && typeof state.post === 'function') { state.post(msg); }
    }

    // ------------------------------------------------------------------ keyboard

    function onKeyDown(e) {
        if (!ui) { return; }
        const key = String(e.key || '');
        // The canvas owns its own shortcuts (Delete, arrows, Ctrl+Z): a key typed in this
        // dialog must never reach the window handlers of client.js.
        if (typeof e.stopPropagation === 'function') { e.stopPropagation(); }
        const mod = e.ctrlKey || e.metaKey;
        const stop = () => { if (typeof e.preventDefault === 'function') { e.preventDefault(); } };

        if (key === 'Escape') {
            stop();
            // an open property menu swallows Escape for itself; this is the fallback for a
            // focused arrow or a menu the dialog lost track of
            if (ui.menu) { const back = ui.menuToggle; closePropertyMenu(); focus(back); return; }
            if (ui.popKind) { closePopover(); focus(ui.area); return; }
            doCancel();
            return;
        }
        if (ui.pop && key !== 'Tab') { return; }
        if (mod && key === 'Enter') {
            stop();
            if (!ui.pendingSave && isDirty()) { doSave(false); }
            return;
        }
        if (mod && (key === 's' || key === 'S')) {
            stop();
            if (!ui.pendingSave) { doSave(true); }
            return;
        }
        if (e.altKey && !mod) {
            const map = { r: 'resource', c: 'color', g: 'gradient', f: 'font', a: 'apply' };
            const what = map[key.toLowerCase()];
            if (what) {
                stop();
                runTool(what);
            }
            return;
        }
        if (key === 'Tab') {
            const list = collectFocusables(ui.pop ?? ui.root, []);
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

    function runTool(what, property = '') {
        if (!ui || ui.pendingSave) { return; }
        closePropertyMenu();
        if (what === 'resource') { closePopover(); requestResource(property); return; }
        if (what === 'apply') {
            if (isDirty()) { doSave(false); }
            return;
        }
        openPopover(what, property);
    }

    // ------------------------------------------------------------- resources

    /** Designer's Add Resource...: the extension picks the image, a webview cannot. */
    function requestResource(property) {
        if (!ui || ui.pendingResource) { return; }
        ui.pendingResource = true;
        ui.resourceProperty = property;
        setDisabled(ui.resource, true);
        setStatus(T('Waiting for the resource picker...'), 'wait');
        postMessage({ type: 'styleSheetResource', token: ui.token });
    }

    // ---------------------------------------------------------- property menus

    /**
     * The ▾ of a split button. It used to be a transparent <select> over the arrow, and that
     * handed the list to the platform: the popup arrives in the system colours (white in a dark
     * theme, or the reverse) and no --vscode-* variable reaches it. The property list is a small
     * menu of the dialog instead, so it is drawn with the same menu colours as the rest of the
     * card and behaves like a menu: arrows, Home/End, Enter, Escape and a press beside it.
     */
    function splitTool(tools, name, label, props) {
        const wrap = mk('span', 'qss-split');
        const main = toolbarButton(label, name, label, () => runTool(name));
        wrap.appendChild(main);

        const arrow = mk('button', 'qss-split-arrow', '▾');
        arrow.type = 'button';
        hook(arrow, name + '-properties');
        arrow.setAttribute('aria-haspopup', 'menu');
        arrow.setAttribute('aria-expanded', 'false');
        const hint = T('Choose a property: {0}', label);
        arrow.setAttribute('aria-label', hint);
        arrow.title = hint;
        const show = () => openPropertyMenu(wrap, arrow, name, label, props);
        on(arrow, 'click', () => {
            if (ui && ui.menuToggle === arrow) { closePropertyMenu(); focus(arrow); return; }
            show();
        });
        on(arrow, 'keydown', (e) => {
            const key = String((e && e.key) || '');
            if (key !== 'ArrowDown' && key !== 'ArrowUp') { return; }
            if (typeof e.preventDefault === 'function') { e.preventDefault(); }
            if (typeof e.stopPropagation === 'function') { e.stopPropagation(); }
            show();
        });
        wrap.appendChild(arrow);
        tools.appendChild(wrap);
        return main;
    }

    /** Show the property list of one split button below its arrow. */
    function openPropertyMenu(wrap, arrow, tool, label, props) {
        if (!ui) { return; }
        closePopover();
        closePropertyMenu();
        const menu = mk('div', 'qss-property-menu');
        menu.setAttribute('role', 'menu');
        menu.setAttribute('aria-label', T('Choose a property: {0}', label));
        hook(menu, 'property-menu');
        for (const prop of props) {
            const item = mk('button', 'qss-property-item', prop);
            item.type = 'button';
            item.setAttribute('role', 'menuitem');
            item.dataset.prop = prop;
            on(item, 'click', () => chooseProperty(item));
            menu.appendChild(item);
        }
        on(menu, 'keydown', onMenuKey);
        wrap.appendChild(menu);
        ui.menu = menu;
        ui.menuWrap = wrap;
        ui.menuToggle = arrow;
        ui.menuTool = tool;
        arrow.setAttribute('aria-expanded', 'true');
        boundMenu(menu, ui.card);
        if (menu.children.length) { focus(menu.children[0]); }
    }

    /**
     * Keep the menu inside the card: the webview can be 330px wide while the split buttons sit
     * near its right edge, and a list hanging out of the dialog cannot be read or clicked.
     */
    function boundMenu(menu, card) {
        if (!menu || !menu.getBoundingClientRect || !card || !card.getBoundingClientRect) { return; }
        const m = menu.getBoundingClientRect();
        const c = card.getBoundingClientRect();
        if (!m.width || !c.width) { return; }        // nothing laid out (Node stub)
        const over = numOr(m.right, 0) - numOr(c.right, 0);
        if (over > 0) { menu.style.left = Math.max(8 - m.width, -over - 2) + 'px'; }
    }

    function menuItems() {
        return ui && ui.menu ? Array.prototype.slice.call(ui.menu.children) : [];
    }

    function moveMenuFocus(step) {
        const items = menuItems();
        if (!items.length) { return; }
        const d = doc();
        const at = items.indexOf(d ? d.activeElement : null);
        focus(items[at < 0 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length]);
    }

    function closePropertyMenu() {
        if (!ui) { return; }
        const menu = ui.menu;
        const arrow = ui.menuToggle;
        ui.menu = null;
        ui.menuWrap = null;
        ui.menuToggle = null;
        ui.menuTool = null;
        if (menu && menu.parentNode && menu.parentNode.removeChild) { menu.parentNode.removeChild(menu); }
        if (arrow) { arrow.setAttribute('aria-expanded', 'false'); }
    }

    /** Arrow keys, Home/End, Enter, Space and Escape while the property menu is open. */
    function onMenuKey(e) {
        if (!ui || !ui.menu) { return; }
        const key = String((e && e.key) || '');
        if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End'
            && key !== 'Enter' && key !== ' ' && key !== 'Escape' && key !== 'Tab') { return; }
        if (typeof e.preventDefault === 'function') { e.preventDefault(); }
        if (typeof e.stopPropagation === 'function') { e.stopPropagation(); }
        if (key === 'ArrowDown' || key === 'ArrowUp') { moveMenuFocus(key === 'ArrowDown' ? 1 : -1); return; }
        if (key === 'Home' || key === 'End') {
            const items = menuItems();
            if (items.length) { focus(items[key === 'Home' ? 0 : items.length - 1]); }
            return;
        }
        if (key === 'Enter' || key === ' ') {
            // the dialog owns the key: preventDefault above keeps the browser from also
            // clicking the focused button, which would run the tool twice
            const d = doc();
            const active = d ? d.activeElement : null;
            if (menuItems().indexOf(active) >= 0) { chooseProperty(active); }
            return;
        }
        const back = ui.menuToggle;
        closePropertyMenu();
        focus(back);
    }

    /** Pick one property: the menu is gone before the tool runs, so a chooser never sits behind it. */
    function chooseProperty(item) {
        if (!ui || !item) { return; }
        const tool = ui.menuTool;
        const prop = String((item.dataset && item.dataset.prop) || '');
        closePropertyMenu();
        if (tool && prop) { runTool(tool, prop); }
        if (ui && !ui.pop) { focus(ui.area); }
    }
    // ------------------------------------------------------------------ open()

    function toolbarButton(label, name, title, fn) {
        const b = mk('button', 'qss-btn', label);
        b.type = 'button';
        hook(b, name);
        // the property menu lives on the split arrow now, so a tool button only ever opens a popover
        b.setAttribute('aria-haspopup', name === 'resource' ? 'false' : 'dialog');
        b.setAttribute('aria-expanded', 'false');
        if (title) { b.title = title; }
        on(b, 'click', fn);
        ui.toolButtons.push(b);
        return b;
    }

    /**
     * Show the dialog. req = {token, value, name}, hooks = {t, post}.
     * Returns false when the request cannot be used (no DOM, no token).
     */
    function open(req, hooks) {
        const d = doc();
        if (!d || !d.body || !req || typeof req.token !== 'string' || !req.token) { return false; }
        const token = req.token;

        // The host refreshed the same editor: an edited buffer is never overwritten.
        if (ui && ui.token === token) {
            if (!isDirty()) {
                ui.area.value = String(req.value === undefined ? '' : req.value);
                ui.savedValue = eolLF(ui.area.value);
                refresh();
            }
            focus(ui.area);
            return true;
        }
        if (ui) { disposeSilently(); }

        const t = hooks && typeof hooks.t === 'function' ? hooks.t : (k) => String(k);
        const post = hooks && typeof hooks.post === 'function' ? hooks.post : null;
        const name = typeof req.name === 'string' ? req.name : '';
        const value = String(req.value === undefined ? '' : req.value);

        ui = {
            token, t, post, toolButtons: [], fonts: Array.isArray(req.fonts) ? req.fonts : [],
            root: mk('div', 'qss-backdrop'),
            card: mk('div', 'qss-card'),
            body: mk('div', 'qss-body'),
            prevFocus: d.activeElement || null,
            savedValue: eolLF(value), pendingSave: null, pendingResource: false,
            armedDiscard: false, pop: null, popKind: null,
            menu: null, menuWrap: null, menuToggle: null, menuTool: null, popProperty: null,
        };
        const rootEl = ui.root;
        const card = ui.card;
        const body = ui.body;
        rootEl.setAttribute('role', 'presentation');
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');
        card.setAttribute('aria-label', t('Edit Style Sheet'));
        hook(card, 'card');

        const head = mk('div', 'qss-head');
        head.appendChild(hook(mk('span', 'qss-title', t('Edit Style Sheet')), 'title'));
        head.appendChild(hook(mk('span', 'qss-sub',
            name ? t('Style sheet for {0}', name) : t('Style sheet')), 'sub'));
        card.appendChild(head);

        const tools = mk('div', 'qss-tools');
        tools.setAttribute('role', 'toolbar');
        tools.setAttribute('aria-label', t('Insert'));
        ui.resource = splitTool(tools, 'resource', t('Add Resource'), IMAGE_PROPERTIES);
        splitTool(tools, 'gradient', t('Add Gradient'), BRUSH_PROPERTIES);
        splitTool(tools, 'color', t('Add Color'), BRUSH_PROPERTIES);
        tools.appendChild(toolbarButton(t('Add Font'), 'font', t('Insert a font clause (Alt+F)'), () => runTool('font')));
        body.appendChild(tools);

        const area = mk('textarea', 'qss-src');
        hook(area, 'source');
        area.spellcheck = false;
        area.wrap = 'off';
        area.value = value;
        area.setAttribute('aria-label', t('Style sheet'));
        on(area, 'input', () => { setDisarmed(); refresh(); });
        body.appendChild(area);
        ui.area = area;

        const problems = mk('div', 'qss-problems');
        ui.summary = hook(mk('div', 'qss-summary', ''), 'summary');
        ui.issues = hook(mk('div', 'qss-issues'), 'issues');
        ui.issues.setAttribute('role', 'list');
        problems.appendChild(ui.summary);
        problems.appendChild(ui.issues);
        problems.appendChild(mk('div', 'qss-hint', t(
            'These checks are local; Qt ignores the parts of a style sheet it cannot parse.')));
        body.appendChild(problems);
        card.appendChild(body);

        const foot = mk('div', 'qss-foot');
        ui.status = hook(mk('span', 'qss-status', ''), 'status');
        ui.status.setAttribute('role', 'status');
        foot.appendChild(ui.status);

        const actions = mk('div', 'qss-actions');
        ui.apply = mk('button', 'qss-btn', t('Apply'));
        ui.apply.type = 'button';
        hook(ui.apply, 'apply');
        ui.apply.title = t('Apply the style sheet to the widget (Ctrl+Enter)');
        on(ui.apply, 'click', () => doSave(false));
        ui.ok = mk('button', 'qss-btn qss-btn-primary', t('OK'));
        ui.ok.type = 'button';
        hook(ui.ok, 'ok');
        ui.ok.title = t('Apply the style sheet and close (Ctrl+S)');
        on(ui.ok, 'click', () => doSave(true));
        ui.cancel = mk('button', 'qss-btn qss-btn-ghost', t('Cancel'));
        ui.cancel.type = 'button';
        hook(ui.cancel, 'cancel');
        ui.cancel.title = t('Discard the changes and close (Esc)');
        on(ui.cancel, 'click', () => doCancel());
        actions.appendChild(ui.apply);
        actions.appendChild(ui.ok);
        actions.appendChild(ui.cancel);
        foot.appendChild(actions);
        card.appendChild(foot);

        rootEl.appendChild(card);
        on(rootEl, 'keydown', onKeyDown);
        // Clicking next to a modal Qt dialog does nothing either: the buffer must survive.
        on(rootEl, 'mousedown', (e) => {
            // a press anywhere else dismisses an open property menu, like any other menu
            if (ui && ui.menu && !containsNode(ui.menuWrap, e && e.target)) { closePropertyMenu(); }
            if (e.target === rootEl && typeof e.preventDefault === 'function') { e.preventDefault(); }
        });
        d.body.appendChild(rootEl);

        refresh();
        setStatus(t('Up to date'), 'ok');
        // A fresh dialog has no user selection yet, so the caret simply goes where a tool insert
        // belongs: just inside the last rule of a complete sheet, the end of plain text.
        setCaret(initialCaret(value));
        focus(ui.area);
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

    /** {token, path}: the image the extension picked for the pending request. */
    function resource(msg) {
        if (!ui || !msg || msg.token !== ui.token || !ui.pendingResource) { return false; }
        ui.pendingResource = false;
        setDisabled(ui.resource, false);
        const path = typeof msg.path === 'string' ? msg.path.trim() : '';
        if (!path) {
            refresh();
            return true;
        }
        insertToolValue(ui.resourceProperty, urlValue(path));
        return true;
    }

    /**
     * {token, ok}: the extension wrote (or refused) the value we sent. A save that asked to
     * close only closes the dialog now, so a failed write never loses what was typed.
     */
    function saved(msg) {
        if (!ui || !msg || msg.token !== ui.token) { return false; }
        const pending = ui.pendingSave;
        ui.pendingSave = null;
        if (!pending) { return false; }
        if (!msg.ok) {
            refresh();
            setStatus(T('The style sheet could not be written'), 'err');
            return true;
        }
        ui.savedValue = pending.value;
        if (pending.close) {
            destroy(false);
            return true;
        }
        setDisabled(ui.apply, true);
        setDisabled(ui.ok, false);
        setStatus(T('Applied'), 'ok');
        return true;
    }

    return {
        open,
        resource,
        saved,
        /** Take the dialog away without posting closeStyleSheet (host cancelled the editor). */
        dispose: disposeSilently,
        isOpen: () => !!ui,
        token: () => (ui ? ui.token : null),
        source: sourceOf,
        util: {
            insertClause, insertDeclaration, checkStyleSheet,
            gradientClause, fontClauses, resourceClause, urlValue, isKnownProperty,
            isUrlClosed, eolLF, initialCaret, indentAt, lineOf, offsetOfLine,
            GRADIENTS, KNOWN_PROPERTIES,
        },
    };
}));
