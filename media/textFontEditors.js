/**
 * Designer-aligned text editors for the QString / QKeySequence / QFont gap rows.
 *
 * Modelled on Qt Designer 5.15: the shortcut editor mirrors QKeySequenceEdit
 * (Qt widget source src/widgets/widgets/qkeysequenceedit.cpp,
 * which keeps at most 4 chords — `enum { MaxKeyCount = 4 }` in qkeysequence_p.h — and
 * shows the QKeySequence::PortableText of the sequence), the font family picker mirrors
 * Designer's QFontDatabase family combo, and the translation flags mirror what
 * Designer writes next to <string> (notr / comment / id).
 *
 * All key tables and the canonical modifier order were verified by running Qt 5.15.14
 * itself (QKeySequence::fromString / toString(PortableText)):
 *  - modifier order: "Meta+Ctrl+Alt+Shift+A"; KeypadModifier prints as "Num+" ("Keypad+5"
 *    does not parse at all);
 *  - chord separator: ", " — "Ctrl+X;Ctrl+Y" parses to an EMPTY sequence, "Ctrl+X, Ctrl+Y"
 *    parses to 2 chords, and toString joins with ", ";
 *  - letters fold case: "a" -> "A"; a lone " " -> "Space";
 *  - working names: Esc (Escape), Ins (Insert), Del (Delete), Backspace (BackSpace),
 *    Return, Enter, Cancel, Clear, Home, End, Left, Right, Up, Down, PgUp, Pause, Print,
 *    Menu, Select, Yes, No, ScrollLock, NumLock, CapsLock, Sleep, Space, F1–F35, every
 *    printable ASCII character and Num+<key>;
 *  - Qt 5.15 text parsing is broken for: PageUp/PageDown/Prior/Next/PgDn (only "PgUp"
 *    parses), Break, PrintScreen, Apps, Super and all Media / Volume / Zoom names. The
 *    editor still accepts "PgDn" (it is in many .ui files) but flags it as not
 *    round-trippable by uic-generated code on Qt 5.15.
 *
 * Integration contract (the coordinator wires this into media/client.js; this file is
 * self-contained and loaded as a plain script, like styleSheetEditor.js):
 *  - webview: window.qtDesignerTextFontEditors, Node: require('media/textFontEditors');
 *    all labels go through the caller's dictionary: pass { t: L10N } (the same
 *    window.__qtuiL10n object client.js already has).
 *  - panel row with `row.editor === 'keySequence'`:
 *      const ed = window.qtDesignerTextFontEditors.createKeySequenceEditor(
 *          { doc: document, row, t: L10N, post: (m) => vscode.postMessage(m) });
 *      rowValueCell.appendChild(ed.el);           // re-render: ed.setValue(row.value)
 *    The focused field captures up to four sequential chords. It writes the
 *    PortableText after a pause, Enter, or focus loss. Backspace/Delete clears
 *    the shortcut, and Escape discards the current capture.
 *  - panel row with `row.editor === 'fontFamily'` and `row.fonts: string[]`
 *    (catalog.fonts from the render host, see src/textFontEditors.ts):
 *      const ed = window.qtDesignerTextFontEditors.createFontFamilyEditor(
 *          { doc: document, row, t: L10N, post, fonts: row.fonts });
 *    Same setProp postMessage; free typing stays possible, an unknown family only
 *    shows a hint next to the input.
 *  - normalizeKeySequence(text) is also require()'d by src/textFontEditors.ts so the
 *    extension host and the webview share one key table.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.qtDesignerTextFontEditors = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    /** qkeysequence_p.h: `enum { MaxKeyCount = 4 }; // also used in QKeySequenceEdit */
    const MAX_CHORDS = 4;
    /** Verified order of QKeySequence::toString(PortableText) on Qt 5.15.14. */
    const MOD_ORDER = ['Meta', 'Ctrl', 'Alt', 'Shift', 'Num'];
    const MOD_INPUT = {
        ctrl: 'Ctrl', control: 'Ctrl', alt: 'Alt', option: 'Alt', shift: 'Shift',
        meta: 'Meta', cmd: 'Meta', command: 'Meta', super: 'Meta', win: 'Meta',
        windows: 'Meta', logo: 'Meta', keypad: 'Num', num: 'Num',
    };
    /** Names that QKeySequence::fromString accepted in the Qt 5.15.14 probe. */
    const KEY_CANON = new Set(['Esc', 'Tab', 'Backtab', 'Backspace', 'Return', 'Enter',
        'Cancel', 'Clear', 'Ins', 'Del', 'Home', 'End', 'Left', 'Right', 'Up', 'Down',
        'PgUp', 'Pause', 'Print', 'Menu', 'Select', 'Yes', 'No', 'ScrollLock', 'NumLock',
        'CapsLock', 'Sleep', 'Space'].concat(
        Array.from({ length: 35 }, (_, i) => 'F' + (i + 1))));
    /** Accepted spellings that normalize to a canonical name. */
    const KEY_INPUT = {
        escape: 'Esc', insert: 'Ins', delete: 'Del', backspace: 'Backspace',
        space: 'Space', ' ': 'Space', pageup: 'PgUp', pgup: 'PgUp',
        pagedown: 'PgDn', pgdn: 'PgDn',
    };
    /** Canonical names Qt 5.15 itself cannot re-parse from text (verified probe). */
    const QT515_UNPARSEABLE = new Set(['PgDn']);

    // ------------------------------------------------------------- parse / format

    function canonicalKey(token) {
        if (!token) { return null; }
        const alias = KEY_INPUT[token.toLowerCase()];
        if (alias) { return alias; }
        if (/^f\d+$/i.test(token)) {
            const n = Number(token.slice(1));
            return n >= 1 && n <= 35 ? 'F' + n : null;
        }
        if (/^[a-z]$/i.test(token)) { return token.toUpperCase(); } // Qt folds case
        if (token.length === 1 && token > ' ' && token < '\u007f') { return token; }
        const named = token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
        for (const candidate of [token, named]) {
            if (KEY_CANON.has(candidate)) { return candidate; }
        }
        return null;
    }

    /** "Ctrl+Shift+A" -> { mods: ['Ctrl','Shift'], key: 'A' }, null when invalid. */
    function parseChord(raw) {
        const parts = String(raw).trim().split('+');
        const keyPart = parts.pop();
        let key;
        let mods;
        if (keyPart) {
            mods = parts;
            key = canonicalKey(keyPart.trim());
        } else if (parts.length && parts[parts.length - 1] === '') {
            // A trailing '+' is the key "+": "+" and "Ctrl++" (verified on Qt 5.15.14).
            mods = parts.slice(0, -1);
            key = '+';
        } else {
            return null; // '' or "Ctrl+": modifier-only tails, Qt rejects them
        }
        if (!key) { return null; }
        const list = [];
        for (const part of mods) {
            const mod = MOD_INPUT[part.trim().toLowerCase()];
            if (!mod || list.includes(mod)) { return null; }
            list.push(mod);
        }
        list.sort((a, b) => MOD_ORDER.indexOf(a) - MOD_ORDER.indexOf(b));
        return { mods: list, key };
    }

    /** "Ctrl+C, Alt+Del" -> { ok, chords } or { ok: false, error } (English key). */
    function parseSequence(text) {
        const given = String(text ?? '');
        const raw = given.trim();
        if (!raw) {
            // '' clears; a typed space is the Space key (verified: QKeySequence(" ") -> "Space").
            return { ok: true, chords: given.length ? [{ mods: [], key: 'Space' }] : [] };
        }
        // Qt 5.15 only splits chords on ", " — "Ctrl+X;Ctrl+Y" parses to an EMPTY sequence
        // and "Ctrl+," keeps its comma key. Fall back to bare ',' only if that parses.
        let pieces = raw.split(', ');
        if (!pieces.every((piece) => piece.trim() && parseChord(piece))) {
            const loose = raw.split(',');
            if (loose.every((piece) => piece.trim() && parseChord(piece))) { pieces = loose; }
        }
        const chords = [];
        for (const piece of pieces) {
            const chord = parseChord(piece);
            if (!chord) {
                return { ok: false, error: 'Not a Qt shortcut: {0}' };
            }
            chords.push(chord);
        }
        if (chords.length > MAX_CHORDS) {
            return { ok: false, error: 'A shortcut has at most 4 key combinations' };
        }
        if (!chords.length) { return { ok: false, error: 'Not a Qt shortcut: {0}' }; }
        return { ok: true, chords };
    }

    function formatChord(chord) {
        return chord.mods.length ? chord.mods.join('+') + '+' + chord.key : chord.key;
    }

    function formatSequence(chords) {
        return chords.map(formatChord).join(', ');
    }

    /**
     * Normalize user text to Qt PortableText, like QKeySequenceEdit displays it.
     * Returns { text, error?, warning? }; error is an English L10N key, warning too.
     */
    function normalizeKeySequence(text) {
        const parsed = parseSequence(text);
        if (!parsed.ok) { return { text: String(text ?? ''), error: parsed.error }; }
        const out = formatSequence(parsed.chords);
        const warning = parsed.chords.some((c) => QT515_UNPARSEABLE.has(c.key))
            ? 'Qt 5.15 cannot parse this key back from text' : undefined;
        return { text: out, warning };
    }

    // ------------------------------------------------------- keyboard event -> chord

    const CODE_KEYS = {
        Escape: 'Esc', Tab: 'Tab', Backspace: 'Backspace', Enter: 'Return',
        NumpadEnter: 'Enter', Delete: 'Del', Insert: 'Ins', Home: 'Home', End: 'End',
        PageUp: 'PgUp', PageDown: 'PgDn', ArrowLeft: 'Left', ArrowUp: 'Up',
        ArrowRight: 'Right', ArrowDown: 'Down', ContextMenu: 'Menu', CapsLock: 'CapsLock',
        NumLock: 'NumLock', ScrollLock: 'ScrollLock', Pause: 'Pause', PrintScreen: 'Print',
    };

    /**
     * KeyboardEvent (or a plain { key, code, ctrlKey, altKey, shiftKey, metaKey } stub)
     * -> { mods, key } in Qt spelling, null for modifier presses and unmapped keys.
     * A shifted letter keeps its Shift ("Shift+A", the way QKeySequenceEdit shows it),
     * while a shifted symbol already absorbed it ("!" is "!", not "Shift+1").
     */
    function keyEventToChord(ev) {
        const code = ev.code || '';
        const keyText = ev.key || '';
        // Modifier presses alone: QKeySequenceEdit keeps waiting for a real key.
        if (/^(Control|Alt|Shift|Meta)/.test(keyText) || /^(Control|Alt|Shift|Meta)$/.test(code)) {
            return null;
        }
        const mods = [];
        if (ev.metaKey) { mods.push('Meta'); }
        if (ev.ctrlKey) { mods.push('Ctrl'); }
        if (ev.altKey) { mods.push('Alt'); }
        let key = null;
        const padDigit = /^Numpad(\d)$/.exec(code);
        if (CODE_KEYS[code]) {
            key = CODE_KEYS[code];
        } else if (/^F\d{1,2}$/.test(code) && Number(code.slice(1)) <= 35) {
            key = code;
        } else if (padDigit) {
            mods.push('Num'); // KeypadModifier prints "Num+" (verified Qt 5.15.14)
            key = padDigit[1];
        } else if (keyText.length === 1) {
            key = keyText === ' ' ? 'Space' : canonicalKey(keyText);
            // Letters and digits keep an explicit Shift ("Shift+A"), while a shifted
            // symbol ("!", "@") already absorbed the Shift into the character itself.
            if (ev.shiftKey && (key === 'Space' || key === null || /^[A-Z0-9]$/.test(key))) {
                mods.push('Shift');
            }
        }
        if (!key) { return null; }
        if (ev.shiftKey && key.length > 1 && key !== 'Space') { mods.push('Shift'); } // F5, Ins, ...
        mods.sort((a, b) => MOD_ORDER.indexOf(a) - MOD_ORDER.indexOf(b));
        return { mods, key };
    }

    // ------------------------------------------------------------- webview widgets

    const t = (opts, key, ...args) => {
        const dict = (opts && opts.t) || {};
        let out = dict[key] || key;
        args.forEach((a, i) => { out = out.split('{' + i + '}').join(String(a)); });
        return out;
    };

    /** Capture sequential chords from the focused field and replace the previous shortcut. */
    function createKeySequenceEditor(opts) {
        const doc = opts.doc;
        const post = opts.post;
        const row = opts.row;
        const tr = (key, ...args) => t(opts, key, ...args);
        const timeoutMs = opts.timeoutMs === undefined ? 1000 : opts.timeoutMs;
        let committed = '';
        let mixed = !!row.mixed;
        let draft = [];
        let lastKey = '';
        let timer = 0;

        const input = doc.createElement('input');
        input.type = 'text';
        input.readOnly = true;
        input.disabled = !!row.disabled;
        input.classList.add('qtui-keys');
        input.dataset.keys = 'text';
        input.setAttribute('aria-label', tr('Shortcut'));
        input.placeholder = tr(mixed ? '(multiple values)' : 'Press keys…');
        input.title = tr('Press a shortcut to record it. Backspace or Delete clears it.');
        input.setAttribute('aria-description', input.title);

        function resetCapture() {
            clearTimeout(timer);
            draft = [];
            lastKey = '';
            input.value = committed;
        }
        function setValue(text) {
            const value = String(text ?? '');
            const normalized = normalizeKeySequence(value);
            committed = mixed ? '' : (normalized.error ? value : normalized.text);
            resetCapture();
        }
        function apply(text) {
            const changed = mixed || text !== committed;
            committed = text;
            mixed = false;
            input.placeholder = tr('Press keys…');
            resetCapture();
            if (!changed) { return; }
            post(Object.assign({ type: 'setProp', path: row.path, prop: row.prop,
                kind: row.kind, value: text }, row.field ? { field: row.field } : {}));
        }
        function finish() {
            if (draft.length) { apply(formatSequence(draft)); }
        }
        input.addEventListener('keydown', (ev) => {
            ev.stopPropagation();
            const noCommandModifier = !ev.ctrlKey && !ev.altKey && !ev.metaKey;
            if (noCommandModifier && ev.key === 'Tab') { return; }
            ev.preventDefault();
            if (ev.repeat || ev.isComposing) { return; }
            if (noCommandModifier && !ev.shiftKey) {
                if (ev.key === 'Escape') { resetCapture(); return; }
                if (ev.key === 'Backspace' || ev.key === 'Delete') { apply(''); return; }
                if (ev.key === 'Enter' && draft.length) { finish(); return; }
            }
            const chord = keyEventToChord(ev);
            if (!chord) { return; }
            clearTimeout(timer);
            lastKey = ev.code || ev.key;
            draft.push(chord);
            input.value = formatSequence(draft);
            if (draft.length === MAX_CHORDS) { finish(); }
        });
        input.addEventListener('keyup', (ev) => {
            if (lastKey && (ev.code || ev.key) === lastKey) {
                clearTimeout(timer);
                timer = setTimeout(finish, timeoutMs);
            }
        });
        input.addEventListener('blur', finish);
        setValue(row.value);
        return { el: input, setValue };
    }

    /**
     * Font family input backed by the host's catalog.fonts (native QFontDatabase list,
     * delivered by the panel — never a copy kept here). Free typing stays allowed;
     * a family that is not in the catalog only shows a hint, like Designer's combo
     * accepting an editable current text.
     */
    function createFontFamilyEditor(opts) {
        const doc = opts.doc;
        const post = opts.post;
        const row = opts.row;
        const fonts = Array.isArray(opts.fonts) ? opts.fonts : [];
        const tr = (key, ...args) => t(opts, key, ...args);
        const listId = 'qtui-font-families';
        const wrap = doc.createElement('span');
        wrap.classList.add('qtui-fontfamily');
        const input = doc.createElement('input');
        input.type = 'text';
        input.dataset.family = 'input';
        input.setAttribute('list', listId);
        input.setAttribute('aria-label', tr('Font family'));
        const list = doc.createElement('datalist');
        list.id = listId;
        for (const name of fonts) {
            const option = doc.createElement('option');
            option.value = name;
            list.appendChild(option);
        }
        const hint = doc.createElement('span');
        hint.classList.add('qtui-fontfamily-hint');
        hint.dataset.family = 'hint';
        hint.hidden = true;
        wrap.appendChild(input);
        wrap.appendChild(list);
        wrap.appendChild(hint);
        const known = new Set(fonts);
        function refresh() {
            const value = input.value.trim();
            const unknown = fonts.length > 0 && value !== '' && !known.has(value);
            hint.hidden = !unknown;
            if (unknown) { hint.textContent = tr('Not an installed font family'); }
            return unknown;
        }
        input.addEventListener('input', refresh);
        input.addEventListener('change', () => {
            refresh();
            postValue(input.value.trim());
        });
        function postValue(value) {
            if (!value) { return; }
            post(Object.assign({ type: 'setProp', path: row.path, prop: row.prop,
                kind: row.kind, field: row.field || 'family', value },
                row.otherValues ? { otherValues: row.otherValues } : {}));
        }
        input.value = String(row.value ?? '');
        refresh();
        return { el: wrap, input, setValue: (v) => { input.value = String(v ?? ''); refresh(); } };
    }

    return {
        MAX_CHORDS, MOD_ORDER, KEY_CANON, QT515_UNPARSEABLE,
        parseChord, parseSequence, formatChord, formatSequence, normalizeKeySequence,
        keyEventToChord, createKeySequenceEditor, createFontFamilyEditor,
    };
}));
