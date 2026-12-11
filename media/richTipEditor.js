/**
 * Rich text tip dialog of the string properties Qt Designer edits with its rich text
 * editor (toolTip, statusTip, whatsThis, and the rich QTextBrowser/QLabel text).
 *
 * Modelled on Designer's RichTextEditor (qttools/src/designer/src/lib/shared/
 * richtexteditor.cpp, Qt 5.15): a stacked dialog with a plain "Source" page next to a
 * formatted page, the bold / italic / underline / strike / superscript / subscript /
 * list / alignment toolbar of the real dialog, a link row, and the Ok / Cancel button
 * box. Designer edits its QTextEdit in RichText mode and writes the value out as
 * QTextDocument::toHtml(), which is why a rich Designer property reads
 * "<html><head/><body><p>text</p></body></html>".
 *
 * Deliberate differences from Qt:
 *  - the Source page is authoritative: it holds the authored text verbatim, so an
 *    unmodified dialog writes the original string back byte for byte. The formatted page
 *    is a normalised, sanitised view of it, never a second buffer that competes with it;
 *  - the formatted page is never filled with innerHTML of the authored text. The text is
 *    parsed with DOMParser (an inert document: no scripting, no resource loading) and the
 *    node tree that reaches the live document is rebuilt element by element from an
 *    allowlist. Anything outside the allowlist is dropped or unwrapped; every attribute is
 *    copied through a value check, style declarations through a property allowlist;
 *  - a link never carries a live href in the webview. The address is kept in data-href and
 *    only written back as href into the text buffer, so neither a click nor a stray
 *    javascript:, data: or file: address can load anything here;
 *  - pasted content enters as plain text, never as markup.
 *
 * The byte level conventions of the formatted page (one line, "<head/>" for an empty head,
 * "<p/>" for an empty block) are a local convention chosen to read like the strings in
 * Designer-written .ui files; they were not verified against Qt in this environment.
 *
 * Loaded as a plain script in the webview (window.qtDesignerRichTip) and requireable in
 * Node, so test/richTipEditor.js can drive it on the DOM stub.
 *
 * Host contract (media/client.js wires it):
 *   open({token, value, name}, {t, post}); saved({token, ok});
 *   posts {type:'saveRichTip', token, value} on OK and {type:'closeRichTip', token} when
 *   the dialog goes away (also after an acknowledged save).
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.qtDesignerRichTip = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // ---------------------------------------------------------- allowlists

    function set(list) { return new Set(list); }

    /** Block level tags Qt's rich text engine understands. */
    const BLOCK_TAGS = set(['html', 'head', 'body', 'div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
        'ul', 'ol', 'li', 'pre', 'blockquote', 'center', 'dl', 'dt', 'dd',
        'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup']);

    /** Inline tags plus the two void tags Qt writes. */
    const INLINE_TAGS = set(['span', 'b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del',
        'sup', 'sub', 'big', 'small', 'code', 'kbd', 'samp', 'tt', 'cite', 'q', 'abbr', 'acronym',
        'font', 'a', 'nobr', 'wbr', 'col', 'br', 'hr']);

    const ALLOWED_TAGS = new Set([...BLOCK_TAGS, ...INLINE_TAGS]);

    /**
     * Whole subtree gone, text included: these either execute, load or hide text that is
     * markup rather than content (the text of a <script> would otherwise show up as a
     * paragraph of code).
     */
    const DROP_TAGS = set(['script', 'style', 'link', 'meta', 'base', 'title', 'noscript',
        'noembed', 'noframes', 'template', 'slot', 'portal', 'xmp', 'plaintext', 'listing',
        'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'marquee', 'dialog',
        'form', 'input', 'button', 'select', 'option', 'optgroup', 'textarea', 'label', 'output',
        'progress', 'meter', 'fieldset', 'legend', 'details', 'summary',
        'svg', 'math', 'canvas', 'audio', 'video', 'source', 'track', 'picture', 'map', 'area']);

    /** Element attributes that survive sanitising; href is handled apart (data-href). */
    const ALLOWED_ATTRS = set(['align', 'valign', 'color', 'bgcolor', 'face', 'size',
        'width', 'height', 'colspan', 'rowspan', 'span', 'start', 'border', 'cellpadding',
        'cellspacing', 'dir', 'style']);

    /** Stable order of the attributes in the written text. */
    const ATTR_ORDER = ['align', 'valign', 'dir', 'color', 'bgcolor', 'face', 'size', 'width',
        'height', 'colspan', 'rowspan', 'span', 'start', 'border', 'cellpadding', 'cellspacing',
        'style'];

    /** CSS declarations Designer's own editor produces; everything else is dropped. */
    const STYLE_PROPS = set(['color', 'background-color', 'background', 'font-family', 'font-size',
        'font-weight', 'font-style', 'font-variant', 'text-decoration', 'text-decoration-line',
        '-webkit-text-decoration-line', 'text-align', 'vertical-align', 'white-space',
        'letter-spacing', 'word-spacing', 'margin', 'margin-top', 'margin-right', 'margin-bottom',
        'margin-left']);

    /** Schemes an address in a tooltip may name. file:, data: and javascript: are not among them. */
    const HREF_SCHEMES = set(['http', 'https', 'ftp', 'ftps', 'mailto', 'tel', 'qrc', 'help']);

    /** Tags that can never have children in the written text. */
    const VOID_TAGS = set(['br', 'hr', 'col', 'wbr']);

    /** cmd -> inline tag used when the webview has no execCommand. */
    const INLINE_OF = {
        bold: 'b', italic: 'i', underline: 'u', strikeThrough: 's',
        superscript: 'sup', subscript: 'sub',
    };

    const BLOCK_OF = { paragraph: 'p', heading1: 'h1', heading2: 'h2' };

    // ------------------------------------------------------------- pure helpers

    /** Newline style of a text buffer: CR and CRLF arrive as LF, comparisons use this form. */
    function eolLF(text) {
        return String(text === undefined ? '' : text).replace(/\r\n?/g, '\n');
    }

    function escapeText(s) {
        return String(s === undefined ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/\u00a0/g, '&nbsp;');
    }

    function escapeAttr(s) {
        return String(s === undefined ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    }

    function hasControl(s) {
        return /[\u0000-\u001f\u007f]/.test(s);
    }

    /** One attribute value: no markup, no control characters, never long enough to matter. */
    function attrValue(raw) {
        const s = String(raw === undefined || raw === null ? '' : raw).trim();
        if (!s || hasControl(s) || /[<>]/.test(s) || s.length > 512) { return ''; }
        return s;
    }

    /**
     * Sanitise a style attribute: only listed properties, only plain literal values. url(),
     * expression(), @import and anything with a quote or a backslash is gone, so no external
     * resource and no script can ride along.
     */
    function sanitizeStyle(raw) {
        const src = String(raw === undefined ? '' : raw);
        const out = [];
        for (const part of src.split(';')) {
            const at = part.indexOf(':');
            if (at < 0) { continue; }
            const prop = part.slice(0, at).trim().toLowerCase();
            const value = part.slice(at + 1).trim();
            if (!STYLE_PROPS.has(prop) || !value) { continue; }
            if (!/^[-#"'%(),.+0-9A-Za-z _]+$/.test(value)) { continue; }
            if (/(?:url|expression|javascript|import|\\)/i.test(value)) { continue; }
            out.push(prop + ':' + value);
        }
        return out.join('; ');
    }

    /**
     * An address the tip may name: a relative path or a Qt resource path, or one of the
     * listed schemes. Anything else (javascript:, data:, file:, vbscript:, ...) comes out empty.
     */
    function safeHref(raw) {
        const s = String(raw === undefined ? '' : raw).trim();
        if (!s || hasControl(s) || /[\s<>"']/.test(s)) { return ''; }
        const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(s);
        if (!m) { return s; }
        return HREF_SCHEMES.has(m[1].toLowerCase()) ? s : '';
    }

    // ------------------------------------------------------- parse and sanitise

    function childList(node) {
        if (!node) { return []; }
        const kids = node.childNodes || node.children || [];
        return Array.prototype.slice.call(kids);
    }

    /** 3 text, 1 element, 0 unusable; the DOM stub has nodeType, a browser always has it. */
    function nodeKind(node) {
        const t = node ? node.nodeType : undefined;
        if (t === 3 || t === 4) { return 'text'; }
        if (t === 1) { return 'element'; }
        if (t === undefined && node && typeof node.data === 'string') { return 'text'; }
        return 'other';
    }

    function nodeText(node) {
        if (!node) { return ''; }
        if (typeof node.data === 'string') { return node.data; }
        if (typeof node.nodeValue === 'string') { return node.nodeValue; }
        return String(node.textContent === undefined ? '' : node.textContent);
    }

    function tagOf(node) {
        return String((node && node.tagName) || '').toLowerCase();
    }

    /** Parse without touching the live document: DOMParser never runs or loads anything. */
    function parseHtml(text) {
        if (!/<\/?[a-z][^>]*>/i.test(text)) { return null; }
        const template = doc()?.createElement('template');
        if (!template?.content) { return null; }
        try {
            // Template contents are inert and never inserted. Only sanitized specs reach the editor.
            template.innerHTML = String(text);
            return { body: template.content };
        } catch (e) {
            return null;
        }
    }

    /** Plain text of a value becomes one paragraph per line (also the no-DOMParser path). */
    function textParagraphs(text, make) {
        const lines = eolLF(text).split('\n');
        const out = [];
        for (const line of lines) {
            const p = make('p');
            if (line !== '') { p.__text = line; }
            out.push(p);
        }
        return out.length ? out : [make('p')];
    }

    /**
     * Copy one parsed node into a freshly created node of the live document. Returns null for
     * "drop this subtree", an array for "unwrap, keep the children" is avoided on purpose:
     * unwrapping happens in the caller, so every node reaches the tree through make().
     */
    function safeNode(node, ctx) {
        const kind = nodeKind(node);
        if (kind === 'text') {
            const text = nodeText(node);
            if (!text) { return null; }
            const el = ctx.make('#text');
            el.text = text;
            return el;
        }
        if (kind !== 'element') { return null; }
        const tag = tagOf(node);
        if (!tag) { return null; }
        if (DROP_TAGS.has(tag)) { ctx.dropped++; return null; }
        if (!ALLOWED_TAGS.has(tag)) {
            // unknown wrapper: keep what is inside it, lose the tag
            ctx.dropped++;
            const box = ctx.make('span');
            box.__unwrap = true;
            for (const c of childList(node)) { attach(box, c, ctx); }
            return box;
        }
        const el = ctx.make(tag);
        for (const name of ALLOWED_ATTRS) {
            const raw = readAttr(node, name);
            if (raw === null) { continue; }
            if (name === 'style') {
                const clean = sanitizeStyle(raw);
                if (clean) { el.__attrs.style = clean; }
                continue;
            }
            const value = attrValue(raw);
            if (value) { el.__attrs[name] = value; }
        }
        if (tag === 'a') {
            const href = safeHref(readAttr(node, 'href') || '');
            if (href) { el.__attrs.href = href; }
            else { ctx.dropped++; }
        }
        // a link inside a link cannot exist; the inner one is unwrapped
        for (const c of childList(node)) { attach(el, c, ctx, tag === 'a' || ctx.inLink); }
        return el;
    }

    function attach(parent, child, ctx, inLink) {
        const wasInLink = ctx.inLink;
        if (inLink !== undefined) { ctx.inLink = inLink; }
        if (tagOf(child) === 'a' && ctx.inLink) {
            ctx.dropped++;
            for (const c of childList(child)) { attach(parent, c, ctx, true); }
            ctx.inLink = wasInLink;
            return;
        }
        const made = safeNode(child, ctx);
        ctx.inLink = wasInLink;
        if (!made) { return; }
        if (made.__unwrap) {
            for (const c of made.kids || []) { parent.appendChild(c); }
            return;
        }
        parent.appendChild(made);
    }

    function readAttr(node, name) {
        if (!node || typeof node.getAttribute !== 'function') { return null; }
        let value = null;
        try { value = node.getAttribute(name); } catch (e) { return null; }
        return value === undefined || value === null ? null : String(value);
    }

    /**
     * Authored text to a plain node spec tree: {tag, attrs, text?, kids[]}. No live DOM and no
     * HTML string is involved, so the caller decides how it becomes DOM (renderRich) or text
     * (serializeTree). `spec.dropped` counts what the allowlist removed.
     */
    function sanitizeTree(text) {
        const spec = { kids: [], dropped: 0, parsed: false };
        const parsed = parseHtml(text);
        const body = parsed ? (parsed.body || parsed.documentElement) : null;
        const nodes = body ? null : textParagraphs(text, makeSpec);
        const ctx = { make: makeSpec, dropped: 0, inLink: false };
        if (body) {
            spec.parsed = true;
            for (const c of childList(body)) {
                const made = safeNode(c, ctx);
                if (!made) { continue; }
                if (made.__unwrap) {
                    for (const k of made.kids || []) { spec.kids.push(k); }
                    continue;
                }
                spec.kids.push(made);
            }
        } else {
            for (const p of nodes) {
                if (p.__text) {
                    p.kids.push({ tag: '#text', text: p.__text, attrs: {}, kids: [] });
                    delete p.__text;
                }
                spec.kids.push(p);
            }
        }
        spec.dropped = ctx.dropped;
        if (!spec.kids.length) { spec.kids.push({ tag: 'p', attrs: {}, kids: [] }); }
        return spec;
    }

    /** The node spec make() builds; appendChild keeps attach() written like DOM code. */
    function makeSpec(tag) {
        const attrs = {};
        return { tag, attrs, __attrs: attrs, kids: [], appendChild(c) { this.kids.push(c); } };
    }

    const PROP_LABEL = { toolTip: 'Tooltip', whatsThis: 'What is this', statusTip: 'Status tip' };

    // ------------------------------------------------------------ write the text

    function specKids(node) {
        const kids = node.kids ? node.kids.slice() : childList(node);
        if (node.__text) { kids.unshift({ tag: '#text', text: node.__text, attrs: {}, kids: [] }); }
        return kids;
    }

    function attrText(node) {
        let out = '';
        const href = readAttr(node, 'data-href') || (node.attrs ? node.attrs.href : '')
            || (node.dataset && node.dataset.href) || '';
        if (tagOfNode(node) === 'a' && href) { out += ' href="' + escapeAttr(String(href)) + '"'; }
        for (const name of ATTR_ORDER) {
            let value = node.attrs ? node.attrs[name] : null;
            if (value === undefined || value === null) { value = readAttr(node, name); }
            if (value === null || value === undefined) { continue; }
            if (name === 'style') {
                value = sanitizeStyle(value);
                if (!value) { continue; }
            } else {
                value = attrValue(value);
                if (!value) { continue; }
            }
            out += ' ' + name + '="' + escapeAttr(value) + '"';
        }
        return out;
    }

    function tagOfNode(node) {
        return node && node.tag ? String(node.tag).toLowerCase() : tagOf(node);
    }

    /**
     * Node tree (spec or live DOM) to the text of the property. One line, the Qt envelope
     * added by serializeDoc; an empty block becomes "<p/>" the way Qt writes an empty block.
     */
    function serializeNode(node, out) {
        const kind = nodeKind(node);
        if (kind === 'text') {
            const text = nodeText(node);
            if (text) { out.push(escapeText(text)); }
            return;
        }
        if (node && node.tag === '#text') {
            if (node.text) { out.push(escapeText(node.text)); }
            return;
        }
        if (kind !== 'element' && !(node && node.tag)) { return; }
        const tag = tagOfNode(node);
        if (!tag) { return; }
        if (VOID_TAGS.has(tag)) { out.push('<' + tag + '/>'); return; }
        if (DROP_TAGS.has(tag) || !ALLOWED_TAGS.has(tag)) {
            for (const c of specKids(node)) { serializeNode(c, out); }
            return;
        }
        const inner = [];
        for (const c of specKids(node)) { serializeNode(c, inner); }
        let body = inner.join('');
        // the editor keeps a caret in an empty block with a filler <br/>, which is not content
        if (body.replace(/<br\s*\/?>/g, '') === '') { body = ''; }
        out.push('<' + tag + attrText(node) + (body === '' ? '/>' : '>' + body + '</' + tag + '>'));
    }

    /** Designer's envelope: "<html><head/><body>...</body></html>", one line. */
    function serializeDoc(nodes) {
        const inner = [];
        for (const n of nodes || []) { serializeNode(n, inner); }
        return '<html><head/><body>' + inner.join('') + '</body></html>';
    }

    /** Spec tree to live DOM: every element is created here, nothing is parsed into the page. */
    function buildDom(spec, d) {
        if (spec.tag === '#text') {
            return d.createTextNode ? d.createTextNode(spec.text || '')
                : { nodeType: 3, data: spec.text || '', nodeValue: spec.text || '' };
        }
        const el = d.createElement(spec.tag);
        for (const name of Object.keys(spec.attrs || {})) {
            const value = spec.attrs[name];
            if (name === 'href') {
                // never a live address in this webview; see the header comment
                if (el.dataset) { el.dataset.href = value; } else { el.setAttribute('data-href', value); }
                continue;
            }
            el.setAttribute(name, value);
        }
        for (const k of spec.kids || []) { el.appendChild(buildDom(k, d)); }
        return el;
    }

    // --------------------------------------------------------------- DOM dialog

    /** The one open dialog; the host can only have a single tip editor at a time. */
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
        if (node) { node.dataset.rt = name; }
        return node;
    }

    function on(node, type, fn) {
        if (node && node.addEventListener) { node.addEventListener(type, fn); }
        return node;
    }

    function find(node, name) {
        if (!node || !node.querySelector) { return null; }
        return node.querySelector('[data-rt="' + name + '"]');
    }

    function focus(node) {
        if (node && typeof node.focus === 'function') { node.focus(); }
    }

    /** Whether target sits in node; Element.contains is not in the DOM stub, the parent chain is. */
    function containsNode(node, target) {
        for (let n = target; n; n = n.parentNode) { if (n === node) { return true; } }
        return false;
    }

    function setDisabled(node, off) {
        if (node) { node.disabled = !!off; }
    }

    function clearNode(node) {
        if (!node) { return; }
        while (node.firstChild && node.removeChild) { node.removeChild(node.firstChild); }
        if (!node.children || !node.children.length) { node.textContent = ''; }
    }

    /** Buttons, fields, tabs and the editable surface in DOM order; what Tab cycles through. */
    function collectFocusables(node, out) {
        if (!node || node.hidden) { return out; }
        const tag = String(node.tagName || '').toUpperCase();
        const editable = node.getAttribute && node.getAttribute('contenteditable') === 'true';
        const isField = tag === 'BUTTON' || tag === 'TEXTAREA' || tag === 'INPUT'
            || (tag === 'DIV' && editable);
        if (isField && !node.disabled) { out.push(node); }
        for (const c of node.children || []) { collectFocusables(c, out); }
        return out;
    }

    // ----------------------------------------------------------- tab and buffer

    /**
     * The text the dialog currently stands for. The Source buffer is authoritative until the
     * formatted page was actually edited; an untouched formatted page never rewrites it.
     */
    function currentText() {
        if (!ui) { return ''; }
        if (ui.richEdited && ui.editor) { return serializeDoc(childList(ui.editor)); }
        return String(ui.area ? ui.area.value : (ui.text || ''));
    }

    /** Unchanged means unchanged: the original string goes back exactly as it arrived. */
    function sentValue() {
        if (!ui) { return ''; }
        return isDirty() ? eolLF(currentText()) : ui.original;
    }

    function isDirty() {
        return !!ui && eolLF(currentText()) !== eolLF(ui.original);
    }

    function setStatus(message, kind) {
        if (!ui || !ui.status) { return; }
        ui.status.textContent = message;
        ui.status.className = 'rte-status' + (kind ? ' rte-' + kind : '');
    }

    function refresh() {
        if (!ui) { return; }
        const dirty = isDirty();
        setDisabled(ui.ok, !!ui.pendingSave);
        if (!ui.pendingSave) {
            setStatus(dirty ? T('Unsaved changes') : T('Up to date'), dirty ? 'dirty' : 'ok');
        }
    }

    // --------------------------------------------------------------- safe view

    /** Fill the formatted page from the buffer: parse inert, rebuild by allowlist, then edit. */
    function renderRich() {
        if (!ui || !ui.editor) { return; }
        const d = doc();
        if (!d) { return; }
        const text = String(ui.area ? ui.area.value : ui.text);
        const spec = sanitizeTree(text);
        clearNode(ui.editor);
        for (const k of spec.kids) { ui.editor.appendChild(buildDom(k, d)); }
        ui.richEdited = false;
        if (spec.dropped) {
            setStatus(T('Unsupported markup was removed on the formatted page ({0})', spec.dropped), 'warn');
        }
    }

    /** Formatted page back into the buffer, but only when it really was edited. */
    function syncRichToText() {
        if (!ui || !ui.richEdited) { return; }
        ui.text = serializeDoc(childList(ui.editor));
        if (ui.area) { ui.area.value = ui.text; }
        ui.richEdited = false;
    }

    function showTab(name, opts) {
        if (!ui) { return; }
        if (name !== 'source' && name !== 'rich') { name = ui.tab; }
        if (name !== ui.tab) {
            if (name === 'rich') { renderRich(); } else { syncRichToText(); }
        }
        ui.tab = name;
        for (const tab of ui.tabs) {
            const onTab = tab.dataset.rtName === name;
            tab.setAttribute('aria-selected', onTab ? 'true' : 'false');
            tab.classList[onTab ? 'add' : 'remove']('rte-on');
        }
        ui.sourcePanel.hidden = name !== 'source';
        ui.richPanel.hidden = name !== 'rich';
        if (opts && opts.focus === false) { return; }
        focus(name === 'source' ? ui.area : ui.editor);
        if (name === 'rich') { syncToolbar(); }
    }

    // ------------------------------------------------------------- formatting

    function selectedRange() {
        const d = doc();
        if (!ui || !ui.editor || !d || typeof d.getSelection !== 'function') { return null; }
        let sel = null;
        try { sel = d.getSelection(); } catch (e) { return null; }
        if (!sel || !sel.rangeCount || typeof sel.getRangeAt !== 'function') { return null; }
        let range = null;
        try { range = sel.getRangeAt(0); } catch (e) { return null; }
        if (!range) { return null; }
        const owner = range.commonAncestorContainer || range.startContainer;
        return containsNode(ui.editor, owner) ? range : null;
    }

    /** Wrap the selection (or put it into a fresh element) when there is no execCommand. */
    function wrapSelection(tag) {
        const d = doc();
        const range = selectedRange();
        const el = mk(tag);
        if (!range || !el) { return null; }
        if (typeof range.surroundContents === 'function') {
            try {
                range.surroundContents(el);
                return el;
            } catch (e) { /* selection crosses element borders, try the portable path */ }
        }
        if (typeof range.extractContents === 'function' && typeof range.insertNode === 'function') {
            try {
                el.appendChild(range.extractContents());
                range.insertNode(el);
                return el;
            } catch (e) { return null; }
        }
        return null;
    }

    function exec(cmd, arg) {
        if (!ui || !ui.editor || ui.pendingSave) { return false; }
        focus(ui.editor);
        const d = doc();
        if (d && typeof d.execCommand === 'function') {
            try {
                if (d.execCommand(cmd, false, arg) !== false) {
                    normalizeLinks();
                    afterRichEdit();
                    return true;
                }
            } catch (e) { /* fall back to the manual path below */ }
        }
        const tag = INLINE_OF[cmd] || BLOCK_OF[cmd];
        if (tag && wrapSelection(tag)) { afterRichEdit(); return true; }
        setStatus(T('This webview cannot apply that formatting'), 'warn');
        return false;
    }

    function afterRichEdit() {
        if (!ui) { return; }
        ui.richEdited = true;
        setDisarmed();
        refresh();
        syncToolbar();
    }

    /**
     * A live href would be a clickable, loadable address in the webview. The address lives in
     * data-href only, and an address the allowlist refuses takes the anchor apart.
     */
    function normalizeLinks() {
        if (!ui || !ui.editor) { return; }
        for (const el of walkAnchors(ui.editor)) {
            const raw = readAttr(el, 'href');
            if (raw === null) { continue; }
            const clean = safeHref(raw);
            if (el.removeAttribute) { el.removeAttribute('href'); }
            if (el.dataset) { el.dataset.href = clean; }
            if (!clean) { ui.droppedLinks = (ui.droppedLinks || 0) + 1; }
        }
    }

    function walkAnchors(root) {
        const out = [];
        const walk = (n) => {
            for (const c of n.children || []) {
                if (tagOf(c) === 'a') { out.push(c); }
                walk(c);
            }
        };
        walk(root);
        return out;
    }

    /** Pressed state of the toolbar buttons the webview can report. */
    function syncToolbar() {
        const d = doc();
        if (!ui || !d || typeof d.queryCommandState !== 'function') { return; }
        for (const b of ui.toolButtons) {
            const cmd = b.dataset.rtCmd;
            if (!cmd) { continue; }
            let state = false;
            try { state = !!d.queryCommandState(cmd); } catch (e) { state = false; }
            b.setAttribute('aria-pressed', state ? 'true' : 'false');
        }
    }

    // ------------------------------------------------------------------ links

    function anchorOfSelection() {
        const range = selectedRange();
        let n = range ? (range.startContainer || range.commonAncestorContainer) : null;
        if (n && n.nodeType !== undefined && n.nodeType === 3) { n = n.parentNode; }
        for (; n && ui && ui.editor; n = n.parentNode) { if (tagOf(n) === 'a') { return n; } }
        return null;
    }

    function showLinkRow(show) {
        if (!ui || !ui.linkRow) { return; }
        ui.linkRow.hidden = !show;
        if (!show) { return; }
        const at = anchorOfSelection();
        if (ui.linkInput) {
            ui.linkInput.value = (at && at.dataset && at.dataset.href) || readAttr(at || {}, 'data-href') || '';
        }
        focus(ui.linkInput);
    }

    function applyLink() {
        if (!ui) { return; }
        const clean = safeHref(ui.linkInput ? ui.linkInput.value : '');
        if (!clean) {
            setStatus(T('The link address was not accepted'), 'err');
            focus(ui.linkInput);
            return;
        }
        let at = anchorOfSelection();
        if (!at) { at = wrapSelection('a'); }
        if (!at) {
            setStatus(T('Select the text the link should cover'), 'warn');
            focus(ui.editor);
            return;
        }
        if (at.dataset) { at.dataset.href = clean; } else { at.setAttribute('data-href', clean); }
        if (at.removeAttribute) { at.removeAttribute('href'); }
        afterRichEdit();
        showLinkRow(false);
        focus(ui.editor);
    }

    function removeLink() {
        if (!ui) { return; }
        const at = anchorOfSelection();
        if (!at) {
            setStatus(T('The selection is not a link'), 'warn');
            return;
        }
        const parent = at.parentNode;
        if (parent) {
            for (const c of (at.children || []).slice()) { parent.insertBefore(c, at); }
            if (at.textContent && parent.appendChild) { parent.appendChild(mk('span', '', at.textContent)); }
            parent.removeChild(at);
        }
        afterRichEdit();
        showLinkRow(false);
        focus(ui.editor);
    }

    // --------------------------------------------------------------- paste guard

    /** Pasted content enters as text: markup from the clipboard is never parsed here. */
    function onPaste(e) {
        if (!ui) { return; }
        if (typeof e.preventDefault === 'function') { e.preventDefault(); }
        const data = e.clipboardData || (e.originalEvent && e.clipboardData);
        const text = data && typeof data.getData === 'function' ? String(data.getData('text/plain') || '') : '';
        if (!text) { return; }
        const d = doc();
        if (d && typeof d.execCommand === 'function') {
            try { d.execCommand('insertText', false, text); afterRichEdit(); return; } catch (err) { /* below */ }
        }
        const range = selectedRange();
        if (range && ui.editor.appendChild) {
            const node = d.createTextNode ? d.createTextNode(text) : { nodeType: 3, data: text };
            if (typeof range.insertNode === 'function') {
                try { range.insertNode(node); afterRichEdit(); return; } catch (err) { /* status below */ }
            }
        }
        setStatus(T('Paste the text on the Source page instead'), 'warn');
    }

    // ------------------------------------------------------------- save / close

    function postMessage(msg) {
        if (ui && typeof ui.post === 'function') { ui.post(msg); }
    }

    function postMessageTo(state, msg) {
        if (state && typeof state.post === 'function') { state.post(msg); }
    }

    /** OK: write the value, close once the host confirmed the write. */
    function doSave() {
        if (!ui || ui.pendingSave) { return; }
        if (ui.tab === 'rich' && ui.richEdited) { /* currentText() serialises the page */ }
        const value = sentValue();
        ui.pendingSave = { value };
        setDisabled(ui.ok, true);
        setDisarmed();
        setStatus(T('Saving...'), 'wait');
        postMessage({ type: 'saveRichTip', token: ui.token, value });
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
        ui.cancel.classList.add('rte-danger');
        setStatus(T('There are unsaved changes; press Cancel again to discard them'), 'warn');
    }

    function setDisarmed() {
        if (!ui) { return; }
        ui.armedDiscard = false;
        ui.cancel.textContent = T('Cancel');
        if (ui.cancel.classList) { ui.cancel.classList.remove('rte-danger'); }
    }

    /** Close and tell the host; an acknowledged save closes silently (see saved()). */
    function destroy(notify) {
        if (!ui) { return; }
        const mine = ui;
        ui = null;
        if (mine.root && mine.root.parentNode && mine.root.parentNode.removeChild) {
            mine.root.parentNode.removeChild(mine.root);
        }
        if (notify !== false) { postMessageTo(mine, { type: 'closeRichTip', token: mine.token }); }
        focus(mine.prevFocus);
    }

    /** Take the dialog away without telling the host (the host replaced it or went away). */
    function disposeSilently() {
        if (!ui) { return; }
        const mine = ui;
        ui = null;
        if (mine.root && mine.root.parentNode && mine.root.parentNode.removeChild) {
            mine.root.parentNode.removeChild(mine.root);
        }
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
            if (!ui.linkRow.hidden) { showLinkRow(false); focus(ui.editor); return; }
            doCancel();
            return;
        }
        if (mod && key === 'Enter') { stop(); doSave(); return; }
        if (mod && (key === 's' || key === 'S')) { stop(); doSave(); return; }
        if (ui.tab === 'rich' && mod && !e.altKey) {
            const map = { b: 'bold', i: 'italic', u: 'underline' };
            const cmd = map[key.toLowerCase()];
            if (cmd) { stop(); exec(cmd); return; }
        }
        if (ui.tablist && containsNode(ui.tablist, e.target) && (key === 'ArrowLeft' || key === 'ArrowRight')) {
            stop();
            showTab(ui.tab === 'source' ? 'rich' : 'source');
            focus(find(ui.tablist, ui.tab === 'source' ? 'tab-source' : 'tab-rich'));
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

    // ------------------------------------------------------------------ open()

    function toolButton(label, cmd, title, fn) {
        const b = mk('button', 'rte-tool', label);
        b.type = 'button';
        b.dataset.rtCmd = cmd;
        b.setAttribute('aria-pressed', 'false');
        b.title = title;
        b.setAttribute('aria-label', title);
        on(b, 'click', fn || (() => exec(cmd)));
        ui.toolButtons.push(b);
        return b;
    }

    function tabButton(name, label) {
        const b = mk('button', 'rte-tab', T(label));
        b.type = 'button';
        b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', 'false');
        b.dataset.rtName = name;
        hook(b, 'tab-' + name);
        b.title = T(label);
        on(b, 'click', () => showTab(name));
        ui.tabs.push(b);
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
        const value = String(req.value === undefined ? '' : req.value);

        // The host refreshed the same editor: an edited buffer is never overwritten.
        if (ui && ui.token === token) {
            if (!isDirty()) {
                ui.original = value;
                ui.text = value;
                if (ui.area) { ui.area.value = value; }
                ui.richEdited = false;
                if (ui.tab === 'rich') { renderRich(); }
            }
            focus(ui.tab === 'source' ? ui.area : ui.editor);
            return true;
        }
        if (ui) { disposeSilently(); }

        const t = hooks && typeof hooks.t === 'function' ? hooks.t : (k) => String(k);
        const post = hooks && typeof hooks.post === 'function' ? hooks.post : null;
        const requested = typeof req.name === 'string' ? req.name : '';
        const name = PROP_LABEL[requested] ? t(PROP_LABEL[requested]) : requested;

        ui = {
            token, t, post, original: value, text: value, tab: 'source',
            tabs: [], toolButtons: [], richEdited: false, pendingSave: null, armedDiscard: false,
            root: mk('div', 'rte-backdrop'),
            card: mk('div', 'rte-card'),
            prevFocus: d.activeElement || null,
        };
        const rootEl = ui.root;
        const card = ui.card;
        rootEl.setAttribute('role', 'presentation');
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');
        card.setAttribute('aria-label', t('Edit Rich Text Tip'));
        hook(card, 'card');

        const head = mk('div', 'rte-head');
        head.appendChild(hook(mk('span', 'rte-title', t('Edit Rich Text Tip')), 'title'));
        head.appendChild(hook(mk('span', 'rte-sub', name ? t('Rich text for {0}', name) : t('Rich text')), 'sub'));
        card.appendChild(head);

        const tablist = hook(mk('div', 'rte-tabs'), 'tabs');
        tablist.setAttribute('role', 'tablist');
        tablist.setAttribute('aria-label', t('Editor page'));
        tablist.appendChild(tabButton('source', 'Source'));
        tablist.appendChild(tabButton('rich', 'Formatting'));
        card.appendChild(tablist);
        ui.tablist = tablist;

        const body = mk('div', 'rte-body');
        ui.sourcePanel = hook(mk('div', 'rte-panel'), 'panel-source');
        const area = mk('textarea', 'rte-src');
        hook(area, 'source');
        area.spellcheck = false;
        area.wrap = 'off';
        area.value = value;
        area.setAttribute('aria-label', t('HTML source'));
        on(area, 'input', () => {
            ui.text = String(area.value);
            ui.richEdited = false;
            setDisarmed();
            refresh();
        });
        ui.sourcePanel.appendChild(area);
        ui.sourcePanel.appendChild(mk('div', 'rte-hint', t(
            'The source page keeps the text exactly as Qt wrote it; the formatted page shows it as Qt would render it.')));
        ui.area = area;

        ui.richPanel = hook(mk('div', 'rte-panel rte-rich'), 'panel-rich');
        ui.richPanel.hidden = true;
        const tools = mk('div', 'rte-tools');
        tools.setAttribute('role', 'toolbar');
        tools.setAttribute('aria-label', t('Formatting'));
        tools.appendChild(toolButton('B', 'bold', t('Bold (Ctrl+B)')));
        tools.appendChild(toolButton('I', 'italic', t('Italic (Ctrl+I)')));
        tools.appendChild(toolButton('U', 'underline', t('Underline (Ctrl+U)')));
        tools.appendChild(toolButton('S', 'strikeThrough', t('Strikethrough')));
        tools.appendChild(toolButton('x\u00b2', 'superscript', t('Superscript')));
        tools.appendChild(toolButton('x\u2082', 'subscript', t('Subscript')));
        tools.appendChild(mk('span', 'rte-sep'));
        tools.appendChild(toolButton('\u2022', 'insertUnorderedList', t('Bulleted List')));
        tools.appendChild(toolButton('1.', 'insertOrderedList', t('Numbered List')));
        tools.appendChild(mk('span', 'rte-sep'));
        tools.appendChild(toolButton('\u21e4', 'justifyLeft', t('Align Left')));
        tools.appendChild(toolButton('\u2194', 'justifyCenter', t('Center')));
        tools.appendChild(toolButton('\u21e5', 'justifyRight', t('Align Right')));
        tools.appendChild(mk('span', 'rte-sep'));
        tools.appendChild(toolButton('P', 'paragraph', t('Paragraph')));
        tools.appendChild(toolButton('H1', 'heading1', t('Heading 1')));
        tools.appendChild(toolButton('H2', 'heading2', t('Heading 2')));
        tools.appendChild(mk('span', 'rte-sep'));
        const linkBtn = mk('button', 'rte-tool', t('Link'));
        linkBtn.type = 'button';
        linkBtn.dataset.rtCmd = 'link';
        linkBtn.title = t('Add or change a link');
        linkBtn.setAttribute('aria-label', t('Add or change a link'));
        on(linkBtn, 'click', () => showLinkRow(ui.linkRow.hidden));
        ui.toolButtons.push(linkBtn);
        tools.appendChild(linkBtn);
        const unlink = mk('button', 'rte-tool rte-tool-text', t('Unlink'));
        unlink.type = 'button';
        unlink.title = t('Remove the link');
        unlink.setAttribute('aria-label', t('Remove the link'));
        on(unlink, 'click', () => removeLink());
        tools.appendChild(unlink);
        tools.appendChild(toolButton('\u232b', 'removeFormat', t('Clear Formatting')));
        ui.richPanel.appendChild(tools);

        ui.linkRow = mk('div', 'rte-link');
        ui.linkRow.hidden = true;
        const linkInput = mk('input', 'rte-input');
        hook(linkInput, 'link-input');
        linkInput.type = 'text';
        linkInput.spellcheck = false;
        linkInput.setAttribute('aria-label', t('Link address'));
        linkInput.placeholder = t('https://… or :/images/name.png');
        on(linkInput, 'keydown', (e) => {
            const key = String((e && e.key) || '');
            if (key === 'Enter') {
                if (typeof e.preventDefault === 'function') { e.preventDefault(); }
                if (typeof e.stopPropagation === 'function') { e.stopPropagation(); }
                applyLink();
            }
        });
        ui.linkInput = linkInput;
        const okLink = mk('button', 'rte-btn rte-btn-primary', t('Apply'));
        okLink.type = 'button';
        hook(okLink, 'link-apply');
        on(okLink, 'click', () => applyLink());
        ui.linkRow.appendChild(linkInput);
        ui.linkRow.appendChild(okLink);
        ui.linkRow.appendChild(mk('div', 'rte-hint', t(
            'Only http, https, ftp, mailto, tel and Qt resource addresses are kept; the link is not opened in the editor.')));
        ui.richPanel.appendChild(ui.linkRow);

        const edit = mk('div', 'rte-edit');
        hook(edit, 'edit');
        edit.setAttribute('contenteditable', 'true');
        edit.setAttribute('role', 'textbox');
        edit.setAttribute('aria-multiline', 'true');
        edit.setAttribute('aria-label', t('Formatted text'));
        on(edit, 'input', () => afterRichEdit());
        on(edit, 'paste', (e) => onPaste(e));
        on(edit, 'drop', (e) => { if (typeof e.preventDefault === 'function') { e.preventDefault(); } });
        on(edit, 'keyup', () => syncToolbar());
        on(edit, 'mouseup', () => syncToolbar());
        on(edit, 'click', (e) => {
            // the webview must never follow an address out of a tooltip
            for (let n = e && e.target; n; n = n.parentNode) {
                if (tagOf(n) === 'a') {
                    if (typeof e.preventDefault === 'function') { e.preventDefault(); }
                    break;
                }
            }
        });
        ui.editor = edit;
        ui.richPanel.appendChild(edit);
        ui.richPanel.appendChild(mk('div', 'rte-hint', t(
            'The formatted page is rebuilt from an allowlist of the tags and attributes Qt understands, so unsupported markup does not appear here.')));

        body.appendChild(ui.sourcePanel);
        body.appendChild(ui.richPanel);
        card.appendChild(body);

        const foot = mk('div', 'rte-foot');
        ui.status = hook(mk('span', 'rte-status', ''), 'status');
        ui.status.setAttribute('role', 'status');
        foot.appendChild(ui.status);
        const actions = mk('div', 'rte-actions');
        ui.ok = mk('button', 'rte-btn rte-btn-primary', t('OK'));
        ui.ok.type = 'button';
        hook(ui.ok, 'ok');
        ui.ok.title = t('Apply the rich text and close (Ctrl+Enter)');
        on(ui.ok, 'click', () => doSave());
        ui.cancel = mk('button', 'rte-btn rte-btn-ghost', t('Cancel'));
        ui.cancel.type = 'button';
        hook(ui.cancel, 'cancel');
        ui.cancel.title = t('Discard the changes and close (Esc)');
        on(ui.cancel, 'click', () => doCancel());
        actions.appendChild(ui.ok);
        actions.appendChild(ui.cancel);
        foot.appendChild(actions);
        card.appendChild(foot);

        rootEl.appendChild(card);
        on(rootEl, 'keydown', onKeyDown);
        // Clicking next to a modal Qt dialog does nothing either: the buffer must survive.
        on(rootEl, 'mousedown', (e) => {
            if (e.target === rootEl && typeof e.preventDefault === 'function') { e.preventDefault(); }
        });
        d.body.appendChild(rootEl);

        refresh();
        showTab('rich');
        return true;
    }

    // -------------------------------------------------------------- host API

    /**
     * {token, ok}: the extension wrote (or refused) the value we sent. The dialog only goes
     * away now, so a failed write never loses what was typed.
     */
    function saved(msg) {
        if (!ui || !msg || msg.token !== ui.token) { return false; }
        const pending = ui.pendingSave;
        ui.pendingSave = null;
        if (!pending) { return false; }
        if (!msg.ok) {
            setDisabled(ui.ok, false);
            setStatus(T('The rich text could not be written'), 'err');
            return true;
        }
        ui.original = pending.value;
        ui.text = pending.value;
        if (ui.area) { ui.area.value = pending.value; }
        ui.richEdited = false;
        destroy(false);
        return true;
    }

    return {
        open,
        saved,
        /** Take the dialog away without posting closeRichTip (host cancelled the editor). */
        dispose: disposeSilently,
        isOpen: () => !!ui,
        token: () => (ui ? ui.token : null),
        tab: () => (ui ? ui.tab : null),
        value: currentText,
        showTab,
        util: {
            eolLF, escapeText, escapeAttr, sanitizeStyle, safeHref, sanitizeTree,
            serializeDoc, serializeNode, buildDom, parseHtml, textParagraphs,
            ALLOWED_TAGS, DROP_TAGS, ALLOWED_ATTRS, STYLE_PROPS, HREF_SCHEMES,
        },
    };
}));
