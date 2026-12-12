#!/usr/bin/env node
/**
 * End-to-end smoke test: no VS Code, a fake vscode module loads the extension and
 * runs the whole chain: activate -> build renderer -> open panel -> render -> select -> edit -> reveal.
 *
 * Usage: node test/smoke.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const projectRoot = path.join(__dirname, 'fixtures');
const sampleUi = path.join(projectRoot, 'SearchListWindow.ui');

const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qtui-smoke-'));
const messages = [];
const commands = {};
const state = { lastEdit: null, revealed: null, panels: [] };
let clipboardText = '';
const logs = [];
const contextKeys = {};

// --------------------------------------------------------------- vscode stub

class Position {
    constructor(line, character) { this.line = line; this.character = character; }
}
class Range {
    constructor(a, b, c, d) {
        if (typeof a === 'number') {
            this.start = new Position(a, b);
            this.end = new Position(c, d);
        } else {
            this.start = a;
            this.end = b;
        }
    }
}
class Selection extends Range { }
class WorkspaceEdit {
    constructor() { this.ops = []; }
    replace(uri, range, text) { this.ops.push({ uri, range, text }); }
    createFile(uri, options) { this.ops.push({ uri, create: true, options }); }
}

function makeUri(p) {
    return {
        scheme: 'file',
        fsPath: p,
        path: p,
        toString() { return 'file://' + p; },
    };
}

const Uri = {
    file: makeUri,
    joinPath(uri, ...parts) { return makeUri(path.join(uri.fsPath, ...parts)); },
};

const docTexts = new Map();
const changeListeners = [];
const saveListeners = [];
/** Handlers the extension registered for saved settings (qtDesigner.* look changes) */
const configChangeListeners = [];
const dirtyFiles = new Set();

/** (line, character) to offset; the stub has no TextDocument.offsetAt */
function offsetOf(text, pos) {
    let line = 0;
    let off = 0;
    while (line < pos.line) {
        const nl = text.indexOf('\n', off);
        if (nl < 0) { return text.length; }
        off = nl + 1;
        line++;
    }
    return Math.min(text.length, off + pos.character);
}


function makeDoc(uri) {
    const text = docTexts.has(uri.fsPath)
        ? docTexts.get(uri.fsPath)
        : fs.readFileSync(uri.fsPath, 'utf8');
    return {
        uri,
        fileName: uri.fsPath,
        get isDirty() { return dirtyFiles.has(uri.fsPath); },
        eol: text.includes('\r\n') ? 2 : 1,
        getText() { return text; },
        positionAt(offset) {
            const before = text.slice(0, offset);
            const lines = before.split('\n');
            return new Position(lines.length - 1, lines[lines.length - 1].length);
        },
    };
}

function makePanel(id, title, options) {
    const panel = {
        title,
        active: true,
        // per-panel message list: with several sessions the global messages array gets mixed up
        _msgs: [],
        _options: options,
        webview: {
            html: '',
            cspSource: 'vscode-webview:',
            asWebviewUri: (u) => ({ toString: () => 'vscode-webview://media' + u.fsPath }),
            postMessage: async (m) => {
                // real VS Code asserts (assertNotDisposed) when the webview API is used after disposal
                if (panel._disposed) {
                    throw new Error('Assertion Failed: Argument is `undefined` or `null`.');
                }
                messages.push(m);
                panel._msgs.push(m);
                return true;
            },
            onDidReceiveMessage: (cb) => { panel._receive = cb; return { dispose() { } }; },
        },
        reveal() { },
        onDidDispose: (cb) => { panel._onDispose = cb; return { dispose() { } }; },
        onDidChangeViewState: (cb) => {
            panel._viewState = cb;
            // simulate a panel that is active right away (VS Code dispatches this in the real thing)
            Promise.resolve().then(() => cb({ webviewPanel: panel }));
            return { dispose() { } };
        },
        dispose() {
            panel._disposed = true;
            if (panel._onDispose) { panel._onDispose(); }
        },
    };
    panel._activate = () => {
        if (panel._viewState) { panel._viewState({ webviewPanel: panel }); }
    };
    state.panels.push(panel);
    return panel;
}

/** Open a .ui through the custom editor (same as a user double-clicking it) */
async function openUi(uiPath) {
    messages.length = 0;
    const panel = makePanel('qtui.editor', path.basename(uiPath), {});
    state.provider.resolveCustomTextEditor(
        makeDoc(makeUri(uiPath)), panel,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { } }) });
    // resolveCustomTextEditor returns immediately and rendering is async, so wait for this
    // panel's own first render. Waiting on the global messages would pick up another session.
    for (let i = 0; i < 600; i++) {
        if (panel._msgs.some((m) => m.type === 'render')) { break; }
        await new Promise((r) => setTimeout(r, 25));
    }
    return panel;
}

const config = {
    'qtDesigner.liveUpdate': true,
    'qtDesigner.qmakePath': process.env.QTUI_QMAKE || '',
    'qtDesigner.extraRcc': [],
    'qtDesigner.canvasColor': '',
};

const vscodeStub = {
    env: { clipboard: { readText: async () => clipboardText, writeText: async (text) => { clipboardText = text; } } },
    ViewColumn: { One: 1, Two: 2, Beside: -2 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    ProgressLocation: { Window: 10, Notification: 15 },
    // vscode.l10n: the stub returns the English source (same as an English UI)
    l10n: {
        t: (message, ...args) => {
            let out = String(message);
            args.forEach((v, i) => { out = out.split('{' + i + '}').join(String(v)); });
            return out;
        },
    },
    TextEditorRevealType: { InCenter: 2 },
    FileType: { File: 1, Directory: 2 },
    EndOfLine: { LF: 1, CRLF: 2 },
    Position,
    Range,
    Selection,
    WorkspaceEdit,
    Uri,
    QuickPickItemKind: { Separator: -1, Default: 0 },
    RelativePattern: class {
        constructor(folder, pattern) { this.folder = folder; this.pattern = pattern; }
    },
    workspace: {
        fs: { stat: async (uri) => ({ type: fs.statSync(uri.fsPath).isDirectory() ? 2 : 1 }) },
        workspaceFolders: [{ uri: makeUri(projectRoot), name: 'p', index: 0 }],
        getConfiguration: (section) => ({
            get: (key, defaultValue) => {
                const fullKey = `${section}.${key}`;
                return fullKey in config ? config[fullKey] : defaultValue;
            },
            inspect: () => undefined,
            update: async (key, value) => { config[`${section}.${key}`] = value; },
        }),
        onDidChangeTextDocument: (cb) => { changeListeners.push(cb); return { dispose() { } }; },
        onDidSaveTextDocument: (cb) => { saveListeners.push(cb); return { dispose() { } }; },
        onDidCloseTextDocument: () => ({ dispose() { } }),
        onDidChangeConfiguration: (cb) => { configChangeListeners.push(cb); return { dispose() { } }; },
        openTextDocument: async (uri) => makeDoc(uri),
        applyEdit: async (edit) => {
            for (const op of edit.ops || []) {
                if (op.create) {
                    try { fs.writeFileSync(op.uri.fsPath, op.options.contents, { flag: 'wx' }); }
                    catch (err) { if (err.code === 'EEXIST') { return false; } throw err; }
                    continue;
                }
                // real VS Code replaces by range and the write-back only sends a minimal diff,
                // the stub has to do the same or the full new text is never available
                const cur = docTexts.get(op.uri.fsPath) ?? fs.readFileSync(op.uri.fsPath, 'utf8');
                const startOff = offsetOf(cur, op.range.start);
                const endOff = offsetOf(cur, op.range.end);
                const normalized = op.text.replace(/\r?\n/g, cur.includes('\r\n') ? '\r\n' : '\n');
                const next = cur.slice(0, startOff) + normalized + cur.slice(endOff);
                docTexts.set(op.uri.fsPath, next);
                dirtyFiles.add(op.uri.fsPath);
                state.lastEdit = {
                    ops: [{ uri: op.uri, text: next, insertText: op.text, range: op.range }],
                };
                // in real VS Code applyEdit dispatches the document change synchronously, do the same,
                // otherwise the "our edit vs the user typed" mix-up cannot be tested (undo stack cleared)
                for (const cb of changeListeners) {
                    cb({ document: makeDoc(op.uri), contentChanges: [{ text: op.text }] });
                }
            }
            return true;
        },
    },
    window: {
        activeTextEditor: undefined,
        showQuickPick: async (options) => options.find((item) => item.cls === state.newFormClass),
        showInputBox: async (options) => state.newFormInput?.shift() ?? options.value,
        createOutputChannel: (name) => {
            state.outputChannelName = name;
            return {
                append(s) { logs.push(String(s)); }, appendLine(s) { logs.push(String(s)); },
                show() { }, dispose() { },
            };
        },
        createWebviewPanel: (id, title, col, options) => makePanel(id, title, options),
        registerWebviewViewProvider: (viewId, provider, opts) => {
            state.viewProvider = provider;
            state.viewProviderId = viewId;
            state.viewProviderOpts = opts;
            return { dispose() { } };
        },
        registerCustomEditorProvider: (viewType, provider, opts) => {
            state.provider = provider;
            state.providerOpts = opts;
            return { dispose() { } };
        },
        onDidChangeActiveColorTheme: () => ({ dispose() { } }),
        showErrorMessage: async (m) => { state.errorMessage = m; return undefined; },
        showWarningMessage: async () => undefined,
        showInformationMessage: async () => undefined,
        setStatusBarMessage: (m) => { state.status = m; return { dispose() { } }; },
        showTextDocument: async (doc) => {
            state.revealed = doc;
            return {
                selection: null,
                revealRange() { },
            };
        },
        withProgress: async (_opts, task) => task(),
    },
    commands: {
        registerCommand: (id, fn) => {
            commands[id] = fn;
            return { dispose() { } };
        },
        executeCommand: async (id, ...args) => {
            if (id === 'setContext') { contextKeys[args[0]] = args[1]; }
            if (id === 'vscode.openWith') { state.openedWith = args; }
            return undefined;
        },
    },
};

// hijack require('vscode')
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'vscode') { return vscodeStub; }
    return origLoad.call(this, request, parent, isMain);
};

// ----------------------------------------------------------------- assertions

let failures = 0;
function check(name, cond, detail) {
    if (cond) {
        console.log(`  ✓ ${name}`);
    } else {
        failures++;
        console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
    }
}

/**
 * Save settings the way VS Code does: the new values are already in `config`, this only fires
 * the event every handler registered for. `affectsConfiguration` keeps the real semantics: a
 * section matches a changed key when it is that key, one of its parents or one of its children.
 */
async function changeSettings(...keys) {
    const event = {
        affectsConfiguration: (section) => keys.some((key) => key === section
            || key.startsWith(section + '.') || section.startsWith(key + '.')),
    };
    for (const notify of configChangeListeners) { await notify(event); }
}

async function main() {
    console.log('End-to-end smoke test\n');

    const extension = require('../out/extension.js');
    const context = {
        extensionPath: path.join(__dirname, '..'),
        extensionUri: makeUri(path.join(__dirname, '..')),
        globalStorageUri: makeUri(storageDir),
        workspaceState: {
            _m: new Map(),
            get(k, d) { return this._m.has(k) ? this._m.get(k) : d; },
            update(k, v) { this._m.set(k, v); return Promise.resolve(); },
            keys() { return [...this._m.keys()]; },
        },
        subscriptions: [],
    };

    extension.activate(context);
    check('extension activated', true);
    check('open designer command registered', typeof commands['qtui.openDesigner'] === 'function');
    check('refresh command registered', typeof commands['qtui.refresh'] === 'function');

    // open the designer for the sample form
    await openUi(sampleUi);

    const render = messages.find((m) => m.type === 'render');
    check('a render was sent to the webview', !!render);
    if (!render) {
        console.log('\nExtension log:\n' + logs.join('\n'));
        return finish();
    }

    const p = render.payload;
    check('render succeeded (no error)', !p.error, p.error);
    check('size is 800x600', p.width === 800 && p.height === 600, `${p.width}x${p.height}`);
    check('PNG is not empty', typeof p.png === 'string' && p.png.length > 1000, `${p.png && p.png.length} chars`);
    check('widget tree is not empty', Array.isArray(p.widgets) && p.widgets.length > 5, `${p.widgets.length} widgets`);
    check('class name resolved', p.className === 'SearchListWindow', p.className);
    check('custom widgets were degraded', Object.keys(p.customWidgets).length >= 2,
        JSON.stringify(p.customWidgets));
    check('the degrade note went to the output panel (no longer in the corner)',
        logs.some((l) => l.includes('[degrade]')), 'no [degrade] log');
    check('widgets carry a source line', p.widgets.some((w) => w.line > 0));

    const btn = p.widgets.find((w) => w.name === 'btn_ok_');
    check('btn_ok_ found', !!btn);
    check('btn_ok_ geometry is right', btn && btn.x === 480 && btn.y === 550 && btn.w === 160 && btn.h === 50,
        btn ? `${btn.x},${btn.y} ${btn.w}×${btn.h}` : 'missing');

    const panel = state.panels[0];
    check('the webview HTML has a CSP', panel.webview.html.includes('Content-Security-Policy'));
    // the custom editor loads the extension's own media/ through asWebviewUri (with localResourceRoots)
    check('the HTML references preview.css', panel.webview.html.includes('preview.css'));
    check('the HTML references client.js', panel.webview.html.includes('client.js'));
    check('the HTML references tree.js', panel.webview.html.includes('tree.js'));

    // the toolbar must follow its content: buttons wrap on a narrow panel, otherwise body
    // overflow:hidden clips them and they can never be clicked again.
    {
        const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'preview.css'), 'utf8');
        const block = (sel) => {
            const i = css.indexOf(sel + ' {');
            return i < 0 ? '' : css.slice(i, css.indexOf('}', i));
        };
        const bar = block('#bar');
        check('#bar wraps (buttons are not clipped on a narrow panel)',
            /flex-wrap:\s*wrap/.test(bar), bar.trim().slice(0, 60));
        check('#bar buttons are not squeezed (squeezed text gets clipped)',
            /flex:\s*0 0 auto/.test(block('#bar button')));
        check('#bar title can shrink to an ellipsis',
            /text-overflow:\s*ellipsis/.test(block('#bar .title')));
        check('#alignBar scrolls horizontally at a stable height on narrow panels',
            /overflow:\s*auto hidden/.test(block('#alignBar')) && /\bheight:\s*\d+px/.test(block('#alignBar')));
        // bold alone was too easy to miss: an explicitly set property also gets an asterisk marker
        // in the row gutter and the theme's "modified" colour
        const marker = block('.prop-modified::before');
        check('a modified property row shows an asterisk marker',
            /content:\s*'\*'/.test(marker), marker.trim().slice(0, 60));
        check('the marker sits in the row gutter so the names stay aligned',
            /position:\s*absolute/.test(marker) && /inset-inline-start/.test(marker));
        check('the modified property name uses the theme modified colour',
            /gitDecoration-modifiedResourceForeground/.test(block('.prop-modified .prop-name')));
    }

    // naming: the extension is no longer a "preview" - extension / editor / panel / output are Qt Designer
    {
        const root = path.join(__dirname, '..');
        const readJson = (f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
        const pkg = readJson('package.json');
        // package.json uses %key% placeholders, the real name comes from package.nls*.json
        const nls = readJson('package.nls.json');
        const nlsZh = readJson('package.nls.zh-cn.json');
        const tr = (v) => String(v).replace(/%([^%]+)%/g,
            (m, k) => (nls[k] !== undefined ? nls[k] : m));
        check('the extension name is qt-designer', pkg.name === 'qt-designer', pkg.name);
        check('the display name is Qt Designer', tr(pkg.displayName) === 'Qt Designer', tr(pkg.displayName));
        check('the custom editor is called UI Editor',
            tr(pkg.contributes.customEditors[0].displayName) === 'UI Editor',
            tr(pkg.contributes.customEditors[0].displayName));
        // Native menus never render a category, so a command that appears in one carries its
        // context in the title; everything else takes the prefix from the category.
        const menuCommandIds = new Set(['editor/context', 'explorer/context']
            .flatMap((menu) => (pkg.contributes.menus[menu] || []).map((entry) => entry.command)));
        const menuCommands = pkg.contributes.commands.filter((c) => menuCommandIds.has(c.command));
        const trZh = (v) => String(v).replace(/%([^%]+)%/g,
            (m, k) => (nlsZh[k] !== undefined ? nlsZh[k] : m));
        check('context-menu commands name Qt in the title and take no category',
            menuCommands.length === 2 && menuCommands.every((c) => /Qt/.test(tr(c.title))
                && /Qt/.test(trZh(c.title)) && !c.category),
            JSON.stringify(menuCommands.map((c) => tr(c.title) + '|' + trZh(c.title) + '|' + (c.category || ''))));
        check('every other command takes its prefix from the category, not from the title',
            pkg.contributes.commands.filter((c) => !menuCommandIds.has(c.command))
                .every((c) => tr(c.category) === 'Qt Designer' && !/^Qt Designer: /.test(tr(c.title))),
            JSON.stringify(pkg.contributes.commands.map((c) => tr(c.category) + '|' + tr(c.title))));
        // no custom title-bar buttons: switching editors is the built-in editor picker's job
        check('no custom title-bar buttons are contributed',
            (pkg.contributes.menus['editor/title'] || []).length === 0,
            JSON.stringify(pkg.contributes.menus['editor/title']));
        check('undo and redo are not contributed commands any more',
            !pkg.contributes.commands.some((c) => /^qtui\.(undo|redo)$/.test(c.command)),
            JSON.stringify(pkg.contributes.commands.map((c) => c.command)));
        check('the canvas has no undo/redo buttons and no Ctrl+Shift+V keybinding',
            !panel.webview.html.includes('id="undo"') && !panel.webview.html.includes('id="redo"')
            && !(pkg.contributes.keybindings || []).some((k) => k.key === 'ctrl+shift+v'));
        // the arrow-key nudge entry point is only reachable through keybindings
        check('the internal nudge command is hidden from the palette',
            (pkg.contributes.menus.commandPalette || [])
                .some((m) => m.command === 'qtui.nudge' && m.when === 'false'),
            JSON.stringify(pkg.contributes.menus.commandPalette));
        check('the settings page title is Qt Designer',
            tr(pkg.contributes.configuration.title) === 'Qt Designer',
            tr(pkg.contributes.configuration.title));
        // every placeholder needs an English and a Chinese translation
        {
            const keys = new Set();
            const walk = (v) => {
                if (typeof v === 'string') {
                    const m = /%([^%]+)%/.exec(v);
                    if (m) { keys.add(m[1]); }
                } else if (Array.isArray(v)) { v.forEach(walk); }
                else if (v && typeof v === 'object') { Object.values(v).forEach(walk); }
            };
            walk(pkg);
            const missingEn = [...keys].filter((k) => nls[k] === undefined);
            const missingZh = [...keys].filter((k) => nlsZh[k] === undefined);
            check('every package.json placeholder has an English translation', missingEn.length === 0, missingEn.join(','));
            check('every package.json placeholder has a Chinese translation', missingZh.length === 0, missingZh.join(','));
        }
        // runtime strings go through vscode.l10n: English is the source, Chinese lives in bundle.l10n.zh-cn.json
        {
            const en = readJson('l10n/bundle.l10n.json');
            const zh = readJson('l10n/bundle.l10n.zh-cn.json');
            check('l10n has a Chinese bundle', Object.keys(zh).length > 20, String(Object.keys(zh).length));
            check('every Chinese key exists in the default bundle',
                Object.keys(zh).every((k) => en[k] !== undefined),
                Object.keys(zh).filter((k) => en[k] === undefined).join(' | ').slice(0, 120));
        }
        check('the webview title is Qt Designer',
            panel.webview.html.includes('<title>Qt Designer</title>'));
        check('the tab title is just the file name (no prefix)',
            String(panel.title || '') === 'SearchListWindow.ui', String(panel.title));
        check('the output channel is called Qt Designer', state.outputChannelName === 'Qt Designer',
            String(state.outputChannelName));
    }
    check('registered as a custom editor',
        !!state.provider
        && state.providerOpts?.webviewOptions?.retainContextWhenHidden === true);
    // scripts are disabled by default in a custom editor webview: without this client.js never runs
    check('the webview enables scripts', panel.webview.options?.enableScripts === true,
        JSON.stringify(panel.webview.options));
    check('the webview may read the extension folder',
        (panel.webview.options?.localResourceRoots || [])
            .some((u) => u.fsPath === path.join(__dirname, '..')));


    // webview reload (switch away and back): ready must resend the last result.
    // The first postMessage while opening the panel is very likely sent before the script is
    // ready and dropped; without the resend the panel stays empty.
    messages.length = 0;
    await panel._receive({ type: 'ready' });
    const resent = messages.find((m) => m.type === 'render');
    check('the render is resent after ready', !!resent && resent.payload.widgets.length > 0);


    // simulate: a widget was clicked in the webview
    messages.length = 0;
    await panel._receive({ type: 'select', path: btn.path });
    const sel = messages.find((m) => m.type === 'select');
    check('selection info came back', !!sel);
    if (sel) {
        check('btn_ok_ is selected', sel.payload.info.name === 'btn_ok_');
        const textProp = sel.payload.props.find((r) => r.name === 'text');
        check('the property table has text', !!textProp);
        check('text is editable', textProp && textProp.editable && textProp.kind === 'string');

        // property order: common first (like Qt Designer), the rest in QMetaObject declaration order
        const names = sel.payload.props.map((r) => r.name);
        check('objectName comes first', names[0] === 'objectName', names.slice(0, 3).join(','));
        check('text comes before geometry',
            names.indexOf('text') >= 0 && names.indexOf('text') < names.indexOf('geometry'),
            `text@${names.indexOf('text')} geometry@${names.indexOf('geometry')}`);
        check('not alphabetical', names.join(',') !== names.slice().sort().join(','));
        const firstOther = sel.payload.props.findIndex((r) => r.section === 'other');
        check('an \"Other properties\" group exists', firstOther > 0, String(firstOther));
        check('the common group comes before the others',
            firstOther > 0 && sel.payload.props.slice(firstOther).every((r) => r.section === 'other'));
        check('properties carry the declaring class', sel.payload.props.some((r) => typeof r.declaringClass === 'string'));

        const alignProp = sel.payload.props.find((r) => r.name === 'focusPolicy');
        check('enum properties carry their options', alignProp && Array.isArray(alignProp.options) && alignProp.options.length > 1);
    }

    // simulate: edit the text property
    const textBeforeEdit = docTexts.get(sampleUi) ?? fs.readFileSync(sampleUi, 'utf8');
    messages.length = 0;
    await panel._receive({ type: 'setProp', path: btn.path, prop: 'text', kind: 'string', value: '确定' });
    check('a document edit was produced', !!state.lastEdit && state.lastEdit.ops.length === 1);
    if (state.lastEdit) {
        const newText = state.lastEdit.ops[0].text;
        check('the written text contains the new value', newText.includes('<string>确定</string>'));
        // only that one property may change: swapping the value back must reproduce the original.
        // (this used to compare lengths - "OK" and "确定" are both 2 JS chars, so it "passed"
        //  only because the indentation bug had already inflated the file.)
        check('the rest of the file is untouched',
            newText.replace('<string>确定</string>', '<string>OK</string>') === textBeforeEdit,
            `length ${textBeforeEdit.length} -> ${newText.length}`);
        check('the write did not inflate the file', newText.length === textBeforeEdit.length,
            `${textBeforeEdit.length} → ${newText.length}`);
        // the write sends a minimal diff: a full replace makes VS Code re-diff the XML, slow on big files
        const insert = state.lastEdit.ops[0].insertText;
        check('the write replaces only the changed range',
            typeof insert === 'string' && insert.length < 200,
            `inserted ${insert === undefined ? '?' : insert.length} bytes of ${newText.length}`);
    }

    // simulate: edit the geometry (rect)
    state.lastEdit = null;
    messages.length = 0;
    await panel._receive({
        type: 'setProp', path: btn.path, prop: 'geometry', kind: 'rect', value: '480,540,160,60',
    });
    check('geometry written back', !!state.lastEdit);
    if (state.lastEdit) {
        const t = state.lastEdit.ops[0].text;
        check('the rect is updated', /<x>480<\/x>\s*<y>540<\/y>/.test(t.replace(/\s+/g, ' '))
            || t.includes('<y>540</y>'));
    }

    // ------------------------------------------ a button with empty text is editable too
    {
        const bare = path.join(os.tmpdir(), 'qtui-empty-text.ui');
        fs.writeFileSync(bare, `<?xml version="1.0" encoding="UTF-8"?>
<ui version="4.0">
 <class>Bare</class>
 <widget class="QWidget" name="Bare">
  <property name="geometry">
   <rect><x>0</x><y>0</y><width>300</width><height>200</height></rect>
  </property>
  <widget class="QPushButton" name="btnEmpty">
   <property name="geometry">
    <rect><x>20</x><y>20</y><width>120</width><height>40</height></rect>
   </property>
  </widget>
 </widget>
</ui>
`, 'utf8');
        const barePanel = await openUi(bare);
        const rB = barePanel._msgs.filter((m) => m.type === 'render').pop();
        const bEmpty = rB && rB.payload.widgets.find((w) => w.name === 'btnEmpty');
        check('opened a button without a text property', !!bEmpty);
        if (bEmpty) {
            const before = docTexts.get(bare) ?? fs.readFileSync(bare, 'utf8');
            check('the original file really has no text property', !before.includes('name="text"'));
            barePanel._msgs.length = 0;
            await barePanel._receive({ type: 'editText', path: bEmpty.path });
            const teB = barePanel._msgs.find((m) => m.type === 'textEdit');
            check('a button with empty text is editable too',
                !!teB && teB.prop === 'text' && teB.value === '',
                teB ? `${teB.prop}=${JSON.stringify(teB.value)}` : 'none');
            if (teB) {
                await barePanel._receive({
                    type: 'setProp', path: teB.path, prop: 'text', kind: 'string', value: '新文本',
                });
                const after = docTexts.get(bare);
                check('the text property is added on write',
                    !!after && after.includes('<string>新文本</string>'));
            }
        }
        barePanel.dispose();
        try { fs.unlinkSync(bare); } catch { /* ignore */ }
    }

    // -------------------------------------------------- add a widget from the widget box
    {
        const before = docTexts.get(sampleUi) ?? fs.readFileSync(sampleUi, 'utf8');
        const saved = docTexts.get(sampleUi);
        messages.length = 0;
        await panel._receive({ type: 'addWidget', cls: 'QLabel' });
        const after = docTexts.get(sampleUi);
        check('a QLabel was added to the file',
            !!after && /<widget class="QLabel" name="label"/.test(after));
        const ux = require('../out/uiXml.js');
        check('the widget count grew by one',
            !!after && ux.indexUi(ux.parseXml(after)).ordered.length
                === ux.indexUi(ux.parseXml(before)).ordered.length + 1);
        check('adding did not break the file',
            !!after && after.includes('<class>SearchListWindow</class>'));
        await new Promise((r) => setTimeout(r, 700));
        const rAdd = messages.filter((m) => m.type === 'render').pop();
        check('it re-renders automatically and carries the new widget',
            !!rAdd && rAdd.payload.widgets.some((w) => /^label/.test(w.name)),
            rAdd ? String(rAdd.payload.widgets.length) : 'no render');
        // later cases count widgets on the "original" file, restore the document here
        if (saved === undefined) { docTexts.delete(sampleUi); }
        else { docTexts.set(sampleUi, saved); }
        await panel._receive({ type: 'refresh' });
    }

    // ------------------------------------------- changing height must go into the <rect>
    {
        const before = docTexts.get(sampleUi) ?? fs.readFileSync(sampleUi, 'utf8');
        messages.length = 0;
        await panel._receive({
            type: 'setProp', path: btn.path, prop: 'height', kind: 'number', value: '100',
        });
        const after = docTexts.get(sampleUi);
        const uiXmlH = require('../out/uiXml.js');
        const idxH = uiXmlH.indexUi(uiXmlH.parseXml(after));
        const gH = idxH.widgets.get('btn_ok_')[0].props.get('geometry').value.split(',').map(Number);
        check('the new height went into the geometry <rect>', gH[3] === 100, JSON.stringify(gH));
        check('no useless <property name="height"> was written',
            !/<property name="height">/.test(after), 'found bogus property');
        check('changing the height barely changed the file length',
            Math.abs(after.length - before.length) <= 2,
            `${before.length} → ${after.length}`);
        // the render must follow
        await new Promise((r) => setTimeout(r, 600));
        const rH = messages.filter((m) => m.type === 'render').pop();
        const wH = rH && rH.payload.widgets.find((w) => w.name === 'btn_ok_');
        check('the rendered height changed too', !!wH && wH.h === 100,
            wH ? String(wH.h) : 'no render');
        // like Qt Designer, a property without a setter is not listed at all
        messages.length = 0;
        await panel._receive({ type: 'select', path: btn.path });
        const selH = messages.find((m) => m.type === 'select');
        const hint = selH && selH.payload.props.find((r) => r.name === 'sizeHint');
        check('READ-only properties such as sizeHint are not listed, writable ones are',
            !hint && !!selH && selH.payload.props.some((r) => r.name === 'text' && r.editable),
            hint ? JSON.stringify({ editable: hint.editable }) : 'sizeHint missing');
    }

    // ------------------------------------------------------------- multi-selection align
    const uiXml = require('../out/uiXml.js');
    const origIdx = uiXml.indexUi(uiXml.parseXml(fs.readFileSync(sampleUi, 'utf8')));
    const cancel = p.widgets.find((w) => w.name === 'btn_cancel_');
    check('btn_cancel_ found', !!cancel);

    state.lastEdit = null;
    messages.length = 0;
    await panel._receive({ type: 'align', mode: 'left', paths: [btn.path, cancel.path] });
    check('left align produced an edit', !!state.lastEdit);
    if (state.lastEdit) {
        const idx = uiXml.indexUi(uiXml.parseXml(state.lastEdit.ops[0].text));
        const gOk = idx.widgets.get('btn_ok_')[0].props.get('geometry').value;
        const gCancel = idx.widgets.get('btn_cancel_')[0].props.get('geometry').value;
        check('btn_ok_ aligned to 480', gOk.startsWith('480,'), gOk);
        check('btn_cancel_ aligned to 480', gCancel.startsWith('480,'), gCancel);
        check('the widget count is unchanged after aligning', idx.ordered.length === origIdx.ordered.length,
            `${origIdx.ordered.length} -> ${idx.ordered.length}`);
    }

    // three widgets with equal horizontal spacing
    const listW = p.widgets.find((w) => w.name === 'listWidget');
    check('listWidget found', !!listW);
    state.lastEdit = null;
    messages.length = 0;
    await panel._receive({
        type: 'align', mode: 'hdistribute',
        paths: [listW.path, btn.path, cancel.path],
    });
    check('equal spacing produced an edit', !!state.lastEdit);
    if (state.lastEdit) {
        const idx = uiXml.indexUi(uiXml.parseXml(state.lastEdit.ops[0].text));
        const rs = ['listWidget', 'btn_ok_', 'btn_cancel_'].map((n) => {
            const v = idx.widgets.get(n)[0].props.get('geometry').value.split(',').map(Number);
            return { x: v[0], w: v[2] };
        }).sort((a, b) => a.x - b.x);
        const gaps = [rs[1].x - (rs[0].x + rs[0].w), rs[2].x - (rs[1].x + rs[1].w)];
        check('the gaps are equal', Math.abs(gaps[0] - gaps[1]) <= 1, JSON.stringify(gaps));
        check('the widget count is unchanged', idx.ordered.length === origIdx.ordered.length);
    }

    // only the root plus one button -> too few usable widgets, no edit expected
    state.lastEdit = null;
    await panel._receive({ type: 'align', mode: 'left', paths: [btn.path, []] });
    check('too few usable widgets produce no edit', state.lastEdit === null);

    // ------------------------------------------------------- multi-selection property edit
    messages.length = 0;
    await panel._receive({ type: 'selectMany', paths: [btn.path, cancel.path] });
    const many = messages.find((m) => m.type === 'selectMany');
    check('multi-selection properties came back', !!many && many.payload.count === 2);
    if (many) {
        const textRow = many.payload.props.find((r) => r.name === 'text');
        check('the multi-selection has text', !!textRow);
        check('differing values are marked mixed', !!textRow && textRow.mixed === true);
        check('the multi-selection shows its object names and shared designable properties', many.payload.props.every((r) =>
            r.name === 'objectName' || r.editable || r.disabled
            || (r.expandable && many.payload.props.some((part) => part.parent === r.name && (part.editable || part.disabled)))));
        const checked = many.payload.props.find((row) => row.name === 'checked');
        check('multi-select keeps checked visible and disabled for non-checkable buttons',
            checked?.disabled && !checked.editable && !checked.resettable);

        // the multi-selection must follow the same "common first" order, not alphabetical
        const multiNames = many.payload.props.map((r) => r.name);
        const singleOrder = (sel ? sel.payload.props : []).map((r) => r.name);
        const expected = singleOrder.filter((n) => multiNames.includes(n));
        check('the multi-selection order matches the single selection',
            JSON.stringify(multiNames) === JSON.stringify(expected),
            `multi ${multiNames.slice(0, 6).join(',')} / single ${singleOrder.slice(0, 6).join(',')}`);
        check('objectName comes first and is read-only in the multi-selection',
            multiNames[0] === 'objectName' && many.payload.props[0].editable === false,
            multiNames.slice(0, 3).join(','));
        check('text comes before geometry in the multi-selection',
            multiNames.indexOf('text') >= 0
            && multiNames.indexOf('text') < multiNames.indexOf('geometry'),
            `text@${multiNames.indexOf('text')} geometry@${multiNames.indexOf('geometry')}`);
        check('the multi-selection is not alphabetical', multiNames.join(',') !== multiNames.slice().sort().join(','));
        const multiFirstOther = many.payload.props.findIndex((r) => r.section === 'other');
        check('the multi-selection has an \"Other properties\" group', multiFirstOther > 0, String(multiFirstOther));
        check('the common group comes before the others',
            multiFirstOther > 0
            && many.payload.props.slice(multiFirstOther).every((r) => r.section === 'other'));
    }

    state.lastEdit = null;
    await panel._receive({
        type: 'setPropMany', paths: [btn.path, cancel.path],
        prop: 'text', kind: 'string', value: '同款',
    });
    check('the batch edit produced an edit', !!state.lastEdit);
    if (state.lastEdit) {
        const idx = uiXml.indexUi(uiXml.parseXml(state.lastEdit.ops[0].text));
        check('both buttons got the new text',
            idx.widgets.get('btn_ok_')[0].props.get('text').value === '同款'
            && idx.widgets.get('btn_cancel_')[0].props.get('text').value === '同款');
        check('the widget count is unchanged after the batch edit', idx.ordered.length === origIdx.ordered.length);
    }

    // ------------------------------------------------------------------- drag
    state.lastEdit = null;
    await panel._receive({ type: 'dragCommit', path: btn.path, rect: '500,540,180,60' });
    check('the drag commit produced an edit', !!state.lastEdit);
    if (state.lastEdit) {
        const idx = uiXml.indexUi(uiXml.parseXml(state.lastEdit.ops[0].text));
        const g = idx.widgets.get('btn_ok_')[0].props.get('geometry').value;
        check('the geometry was written after the drag', g === '500,540,180,60', g);
    }

    messages.length = 0;
    state.lastEdit = null;
    await panel._receive({ type: 'dragCapture', request: 1, path: btn.path, rect: '100,100,160,50' });
    const capture = messages.find((m) => m.type === 'dragCapture');
    check('the capture drops the widget background and per-widget images',
        capture?.png.length > 1000 && capture.dragImages?.[btn.name]?.length > 100);
    check('the capture echoes the request id', capture?.request === 1);
    check('the capture does not write the file', state.lastEdit === null);

    await panel._receive({ type: 'dragCapture', request: 20, resize: true, path: btn.path, rect: '100,100,220,70' });
    const resized = messages.find((m) => m.type === 'dragCapture' && m.request === 20);
    const previewWidget = Buffer.from(resized?.dragImages?.[btn.name] ?? '', 'base64');
    const resizeSize = resized?.dragImageSizes?.[btn.name];
    check('Qt paints a resize preview at the requested widget geometry', resized?.png && previewWidget.length >= 24
        && resizeSize?.w === 220 && resizeSize.h === 70
        && previewWidget.readUInt32BE(16) >= 220 && previewWidget.readUInt32BE(20) >= 70 && state.lastEdit === null);
    await panel._receive({ type: 'dragCapture', request: 21, resize: true, spriteOnly: true, path: btn.path, rect: '100,100,240,80' });
    const nextResize = messages.find((m) => m.type === 'dragCapture' && m.request === 21);
    const nextWidget = Buffer.from(nextResize?.dragImages?.[btn.name] ?? '', 'base64');
    const nextSize = nextResize?.dragImageSizes?.[btn.name];
    check('subsequent resize frames update only the widget and leave the file untouched', nextResize?.png === ''
        && nextWidget.length >= 24 && nextSize?.w === 240 && nextSize.h === 80
        && nextWidget.readUInt32BE(16) >= 240 && nextWidget.readUInt32BE(20) >= 80 && state.lastEdit === null);

    messages.length = 0;
    await panel._receive({ type: 'dragCommit', request: 2, path: [9999], rect: '100,100,160,50' });
    check('an invalid drag commit tells the client to restore the picture', messages.some(
        (m) => m.type === 'dragRejected' && m.request === 2));

    const beforeGroupDrag = docTexts.get(sampleUi);
    state.lastEdit = null;
    await panel._receive({ type: 'dragCommit', moves: [
        { path: btn.path, name: btn.name, rect: '490,530,180,60' },
        { path: cancel.path, name: cancel.name, rect: '280,530,180,60' },
    ] });
    const grouped = docTexts.get(sampleUi);
    const groupedIndex = uiXml.indexUi(uiXml.parseXml(grouped));
    check('a group drag writes both widgets at once', state.lastEdit?.ops.length === 1
        && groupedIndex.widgets.get(btn.name)?.[0].props.get('geometry')?.value === '490,530,180,60'
        && groupedIndex.widgets.get(cancel.name)?.[0].props.get('geometry')?.value === '280,530,180,60');
    await panel._receive({ type: 'undo' });
    check('a group drag needs a single undo', docTexts.get(sampleUi) === beforeGroupDrag);

    // -------------------------------------------------- distribute inside the parent
    state.lastEdit = null;
    await panel._receive({
        type: 'align', mode: 'hspaceEven',
        paths: [listW.path, btn.path, cancel.path],
    });
    check('spacing produced an edit', !!state.lastEdit);
    if (state.lastEdit) {
        const idx = uiXml.indexUi(uiXml.parseXml(state.lastEdit.ops[0].text));
        const rootW = Number(origIdx.ordered[0].props.get('geometry').value.split(',')[2]);
        const rs = ['listWidget', 'btn_ok_', 'btn_cancel_'].map((n) => {
            const v = idx.widgets.get(n)[0].props.get('geometry').value.split(',').map(Number);
            return { x: v[0], w: v[2] };
        }).sort((a, b) => a.x - b.x);
        const g = [
            rs[0].x,
            rs[1].x - (rs[0].x + rs[0].w),
            rs[2].x - (rs[1].x + rs[1].w),
            rootW - (rs[2].x + rs[2].w),
        ];
        check('all four gaps are equal', Math.max(...g) - Math.min(...g) <= 1, JSON.stringify(g));
    }

    // ------------------------------------------------------- QTabWidget pages
    {
        const paneForm = (background) => '<ui version="4.0"><class>Form</class><widget class="QWidget" name="Form">'
            + '<property name="geometry"><rect><x>0</x><y>0</y><width>300</width><height>200</height></rect></property>'
            + '<widget class="QTabWidget" name="tabs"><property name="geometry"><rect><x>10</x><y>10</y>'
            + '<width>280</width><height>180</height></rect></property><widget class="QWidget" name="page">'
            + (background ? '<property name="autoFillBackground"><bool>true</bool></property>' : '')
            + '<attribute name="title"><string>Tab 1</string></attribute></widget></widget></widget></ui>';
        const defaultPane = path.join(storageDir, 'default-tab-pane.ui');
        const explicitPane = path.join(storageDir, 'explicit-tab-pane.ui');
        fs.writeFileSync(defaultPane, paneForm(false));
        fs.writeFileSync(explicitPane, paneForm(true));
        const defaultPanel = await openUi(defaultPane);
        const explicitPanel = await openUi(explicitPane);
        const initial = defaultPanel._msgs.findLast((m) => m.type === 'render')?.payload;
        const explicit = explicitPanel._msgs.findLast((m) => m.type === 'render')?.payload;
        check('plain tab pages paint a Window background like Designer', !!initial?.png && initial.png === explicit?.png);
        const page = initial?.widgets.find((w) => w.name === 'page');
        if (page) { await defaultPanel._receive({ type: 'select', path: page.path }); }
        const autoFill = defaultPanel._msgs.findLast((m) => m.type === 'select')?.payload.props
            .find((row) => row.name === 'autoFillBackground');
        check('the design-time fill does not enable autoFillBackground in the properties or the file',
            autoFill?.value === 'false' && !autoFill.modified && !docTexts.has(defaultPane));
        defaultPanel.dispose();
        explicitPanel.dispose();
    }
    const tabUi = path.join(projectRoot, 'TabbedForm.ui');
    messages.length = 0;
    const tabPanel = await openUi(tabUi);
    const tabRender = messages.filter((m) => m.type === 'render').pop();
    check('opened a file with a QTabWidget', !!tabRender && !tabRender.payload.error,
        tabRender ? String(tabRender.payload.error) : 'no render');

    let tabWidget = null;
    if (tabRender && tabRender.payload.widgets) {
        tabWidget = tabRender.payload.widgets.find((w) => w.tabs && w.tabs.length > 0);
    }
    check('the render carries tab rects', !!tabWidget, tabWidget ? `${tabWidget.tabs.length} tabs` : 'none');
    if (tabRender) {
        const uxT = require('../out/uiXml.js');
        const xmlNames = new Set(uxT.indexUi(uxT.parseXml(
            docTexts.get(tabUi) ?? fs.readFileSync(tabUi, 'utf8'))).ordered.map((w) => w.name));
        const inner = tabRender.payload.widgets.filter((w) => w.internal);
        check('internal Qt widgets are marked (not declared in the .ui, must not show)', inner.length > 0,
            String(inner.length));
        // the test is "is it declared in the .ui", not the name prefix:
        // qt_tabwidget_stackedwidget has a qt_ prefix, QComboBoxPrivateContainer has no name at all
        check('internal = widgets that cannot be found in the .ui',
            tabRender.payload.widgets.every((w) => w.internal === !xmlNames.has(w.name)),
            'mismatch');
        check('nameless internal widgets are marked too',
            tabRender.payload.widgets.some((w) => !w.name && w.internal));
        check('nothing declared in the .ui is marked by mistake',
            tabRender.payload.widgets.filter((w) => xmlNames.has(w.name)).every((w) => !w.internal));
    }

    if (tabWidget) {
        check('tabs have text and size',
            typeof tabWidget.tabs[0].text === 'string' && tabWidget.tabs[0].w > 0,
            JSON.stringify(tabWidget.tabs[0]));

        const pngBefore = tabRender.payload.png;
        state.lastEdit = null;
        messages.length = 0;
        await tabPanel._receive({ type: 'setCurrentIndex', path: tabWidget.path, index: 3 });
        const afterTab = messages.filter((m) => m.type === 'render').pop();
        check('switching the page re-renders', !!afterTab);
        check('the picture changed after switching', !!afterTab && afterTab.payload.png !== pngBefore);
        check('switching does not write the file', state.lastEdit === null);

        messages.length = 0;
        await tabPanel._receive({ type: 'select', path: tabWidget.path });
        const selTab = messages.find((m) => m.type === 'select');
        const ci = selTab && selTab.payload.props.find((r) => r.name === 'currentIndex');
        check('currentIndex = 3 after switching', !!ci && ci.value === '3', ci ? ci.value : 'missing');
    }

    // ------------------------- selecting a widget on another page switches to it
    if (tabWidget && tabRender) {
        // the page was switched to 3 above, go back to page 0 for a "page 0 is shown" payload
        await tabPanel._receive({ type: 'setCurrentIndex', path: tabWidget.path, index: 0 });
        await new Promise((r) => setTimeout(r, 500));
        const frame = tabPanel._msgs.filter((m) => m.type === 'render').pop() || tabRender;
        const base = tabWidget.path.length;
        const head = tabWidget.path.join('.');
        const sameHead = (w) => w.path.length >= base + 2
            && w.path.slice(0, base).join('.') === head;
        // the page number can only come from the renderer: QUiLoader creates the children before
        // insertWidget and the QObject order may differ from the layout order (the 5 tab pages of
        // this file come out reversed), so "the nth child" is the wrong page number
        const pageOfChild = new Map();
        for (const w of frame.payload.widgets) {
            if (!sameHead(w) || w.path.length !== base + 2) { continue; }
            // only real pages count: a QTabWidget also has a tab bar (internal) with an empty page
            if (w.page === undefined) { continue; }
            pageOfChild.set(w.path[base + 1], w.page);
        }
        const pageOf = (w) => pageOfChild.get(w.path[base + 1]);
        const shownPage = frame.payload.widgets.find((w) => sameHead(w)
            && w.path.length === base + 2 && w.visible !== false);
        check('the page number matches the page that is shown (page === pages.index)',
            !!shownPage && shownPage.page === 0,
            shownPage ? `page=${shownPage.page}` : 'none');
        const onPage0 = frame.payload.widgets.find((w) => sameHead(w)
            && w.path.length > base + 2 && pageOf(w) === 0 && w.visible !== false);
        check('found a widget on page 0 (the page that is shown)', !!onPage0,
            onPage0 ? onPage0.name : 'none');
        const onPage2 = frame.payload.widgets.find((w) => sameHead(w)
            && w.path.length > base + 2 && pageOf(w) === 2);
        check('found a widget on page 2', !!onPage2, onPage2 ? onPage2.name : 'none');

        // regression: clicking a widget on the current page must not switch pages.
        // It used to take "the nth child" as the page number, so a widget on the current page
        // counted as being on another one and the view jumped.
        if (onPage0) {
            tabPanel._msgs.length = 0;
            await tabPanel._receive({ type: 'select', path: onPage0.path });
            await new Promise((r) => setTimeout(r, 400));
            check('selecting a widget on the current page does not re-render (no page switch)',
                tabPanel._msgs.filter((m) => m.type === 'render').length === 0,
                JSON.stringify(tabPanel._msgs.map((m) => m.type)));
            tabPanel._msgs.length = 0;
            await tabPanel._receive({ type: 'select', path: tabWidget.path });
            const ciNow = (tabPanel._msgs.find((m) => m.type === 'select')
                || { payload: { props: [] } }).payload.props.find((r) => r.name === 'currentIndex');
            check('the view stays on page 0', !!ciNow && ciNow.value === '0',
                ciNow ? ciNow.value : 'missing');

            // the page was switched to 3 above, now select a widget on page 0 from the tree
            await tabPanel._receive({ type: 'setCurrentIndex', path: tabWidget.path, index: 3 });
            await new Promise((r) => setTimeout(r, 400));
            await tabPanel._receive({ type: 'select', path: onPage0.path, fromTree: true });
            await new Promise((r) => setTimeout(r, 700));
            tabPanel._msgs.length = 0;
            await tabPanel._receive({ type: 'select', path: tabWidget.path });
            const selT = tabPanel._msgs.find((m) => m.type === 'select');
            const ciT = selT && selT.payload.props.find((r) => r.name === 'currentIndex');
            check('selecting a widget on another page from the tree switches to it',
                !!ciT && ciT.value === '0', ciT ? ciT.value : 'missing');
            // after a manual page switch the selection must not drag the page back
            await tabPanel._receive({ type: 'setCurrentIndex', path: tabWidget.path, index: 3 });
            await new Promise((r) => setTimeout(r, 400));
            tabPanel._msgs.length = 0;
            await tabPanel._receive({ type: 'select', path: tabWidget.path });
            const ciManual = (tabPanel._msgs.find((m) => m.type === 'select')
                || { payload: { props: [] } }).payload.props.find((r) => r.name === 'currentIndex');
            check('a manual page switch is not dragged back by the selection',
                !!ciManual && ciManual.value === '3', ciManual ? ciManual.value : 'missing');

            // selecting widgets on different pages in quick succession must settle on the last one
            if (onPage2) {
                await Promise.all([
                    tabPanel._receive({ type: 'select', path: onPage0.path, fromTree: true }),
                    tabPanel._receive({ type: 'select', path: onPage2.path, fromTree: true }),
                ]);
                await new Promise((r) => setTimeout(r, 900));
                tabPanel._msgs.length = 0;
                await tabPanel._receive({ type: 'select', path: tabWidget.path });
                const sm2 = tabPanel._msgs.find((m) => m.type === 'select');
                const ci2 = sm2 && sm2.payload.props.find((r) => r.name === 'currentIndex');
                check('switching back and forth settles on the last one',
                    !!ci2 && ci2.value === '2', ci2 ? ci2.value : 'missing');
            }
        }
    }

    // ------------------- switching a page must not change the widget paths
    // QStackedLayout calls raise() on the current page when switching, and raise() moves that
    // child to the end of the QObject child list. The path (a list of child indices) is the only
    // identity the client has, so a changed order breaks the selection box, dragging and pages.
    if (tabWidget) {
        const sigOf = (frame) => frame.payload.widgets
            .map((w) => w.path.join('.') + '=' + w.name).join(';');
        const lastFrame = () => tabPanel._msgs.filter((m) => m.type === 'render').pop();
        // switch to page 0 first to get a baseline frame (it was on another page, this re-renders)
        tabPanel._msgs.length = 0;
        await tabPanel._receive({ type: 'setCurrentIndex', path: tabWidget.path, index: 0 });
        await new Promise((r) => setTimeout(r, 500));
        const before = lastFrame();
        tabPanel._msgs.length = 0;
        await tabPanel._receive({ type: 'setCurrentIndex', path: tabWidget.path, index: 1 });
        await new Promise((r) => setTimeout(r, 500));
        const after = lastFrame();
        check('the picture really switched pages',
            !!before && !!after && before.payload.png !== after.payload.png);
        check('the widget paths are unchanged after switching (stable child order)',
            !!before && !!after && sigOf(before) === sigOf(after),
            before && after ? `${before.payload.widgets.length} → ${after.payload.widgets.length}` : 'no frame');
    }

    // ------------------------------------ the page title of a QTabWidget is editable too
    // its text is not on the widget itself but on each page as <attribute name="title">
    if (tabWidget) {
        messages.length = 0;
        await tabPanel._receive({ type: 'editText', path: tabWidget.path });
        const te = messages.find((m) => m.type === 'textEdit');
        check('double-clicking a QTabWidget returns the page title',
            !!te && te.isAttribute === true && te.prop === 'title', JSON.stringify(te));
        check('editing a container uses the current preview page',
            te?.value === tabWidget.tabs.find((tab) => tab.i === 1)?.text && te?.anchor?.fontPx > 0,
            JSON.stringify(te?.anchor));
        await tabPanel._receive({ type: 'menuAction', id: 'editText', path: tabWidget.path, tab: 0 });
        const otherTitle = messages.findLast((m) => m.type === 'textEdit');
        check('the context menu edits the explicitly given tab title',
            otherTitle?.value === tabWidget.tabs.find((tab) => tab.i === 0)?.text && otherTitle?.anchor?.fontPx > 0);
        if (te) {
            const layoutBefore = docTexts.get(tabUi);
            await tabPanel._receive({ type: 'dragCommit', path: te.path, rect: '1,2,100,100' });
            check('a layout-managed page cannot get a manual geometry', docTexts.get(tabUi) === layoutBefore);
        }
        check('the title lands on the page widget (not on the tabWidget itself)',
            !!te && Array.isArray(te.path)
            && te.path.length > tabWidget.path.length
            && te.path.join('.') !== tabWidget.path.join('.'),
            te ? JSON.stringify(te.path) : 'none');
        if (te) {
            check('the title has content', typeof te.value === 'string' && te.value.length > 0,
            String(te.value));
        check('the page title editor is centred too', !!te && te.align === 'center',
            te ? String(te.align) : 'none');
            const before = docTexts.get(tabUi) ?? fs.readFileSync(tabUi, 'utf8');
            await tabPanel._receive({
                type: 'setProp', path: te.path, prop: 'title', kind: 'string',
                value: '改过的标题', isAttribute: true,
            });
            const after = docTexts.get(tabUi);
            check('the page title was written back',
                !!after && after.includes('<string>改过的标题</string>'));
            const idx2 = uiXml.indexUi(uiXml.parseXml(after));
            const others = idx2.ordered.filter((w) => w.attrs.has('title')
                && !w.attrs.get('title').value.includes('改过的标题'));
            check('the other page titles were not touched', others.length > 0, String(others.length));
            check('only the title bytes were added',
                Math.abs(after.length - before.length) < 40,
                `${before.length} → ${after.length}`);
        }
    }

    // ------------------------------------------- QStackedWidget pages
    const stackUi = path.join(projectRoot, 'StackedForm.ui');
    messages.length = 0;
    const stackPanel = await openUi(stackUi);
    const stackRender = messages.filter((m) => m.type === 'render').pop();
    const stackWidget = stackRender && stackRender.payload.widgets
        .find((w) => w.pages && w.pages.count > 1);
    check('a QStackedWidget carries page info', !!stackWidget,
        stackWidget ? JSON.stringify(stackWidget.pages) : 'none');
    if (stackWidget) {
        const beforeStack = stackRender.payload.png;
        messages.length = 0;
        await stackPanel._receive({
            type: 'setCurrentIndex', path: stackWidget.path,
            index: (stackWidget.pages.index + 1) % stackWidget.pages.count,
        });
        const afterStack = messages.filter((m) => m.type === 'render').pop();
        check('the picture changed after switching the page', !!afterStack && afterStack.payload.png !== beforeStack);
    }

    // Edit the direct XML pages through the same menu messages used by the Webview.
    for (const [cls, attr] of [['QTabWidget', 'title'], ['QStackedWidget', null], ['QToolBox', 'label']]) {
        const fixture = path.join(storageDir, cls + '.ui');
        const title = attr ? '<attribute name="' + attr + '"><string>First</string></attribute>' : '';
        const contents = '<widget class="QLabel" name="inside"><property name="text"><string>'
            + 'Long page contents '.repeat(100) + '</string></property></widget>';
        const source = '<ui version="4.0"><class>TestPages</class><widget class="' + cls
            + '" name="container"><property name="currentIndex"><number>0</number></property>'
            + '<widget class="QWidget" name="first">' + title + contents + '</widget></widget></ui>';
        fs.writeFileSync(fixture, source);
        const pgPanel = await openUi(fixture);
        const latest = () => pgPanel._msgs.filter((m) => m.type === 'render').pop()?.payload;
        const pageState = () => latest()?.widgets.find((w) => w.name === 'container')?.pages;
        const edit = (id, tab) => pgPanel._receive({ type: 'menuAction', id, path: [], tab });
        const xml = () => uiXml.indexUi(uiXml.parseXml(docTexts.get(fixture)));
        const names = () => xml().widgets.get('container')?.[0].node.children
            .filter((child) => child.tag === 'widget').map((child) => child.attrs.name).join(',');
        check(cls + ' exposes the current page even with only one page',
            pageState()?.count === 1 && pageState()?.index === 0);
        await pgPanel._receive({ type: 'contextMenu', path: [], tab: 0 });
        const entries = pgPanel._msgs.find((m) => m.type === 'menu')?.items
            .find((item) => item.id === 'pageActions')?.items.map((item) => item.id) ?? [];
        check(cls + ' offers append, insert before, insert after and delete',
            ['appendPage', 'insertPageBefore', 'insertPageAfter', 'deletePage'].every((id) => entries.includes(id)));

        await edit('deletePage', 0);
        const empty = docTexts.get(fixture);
        check(cls + ' can delete its only page with contents', names() === '' && pageState()?.count === 0,
            latest()?.error);
        await pgPanel._receive({ type: 'undo' });
        check(cls + ' undo restores the entire page with one edit', docTexts.get(fixture) === source);
        await pgPanel._receive({ type: 'redo' });
        await pgPanel._receive({ type: 'refresh' });
        check(cls + ' redo restores the empty container', docTexts.get(fixture) === empty);
        await pgPanel._receive({ type: 'contextMenu', path: [] });
        const emptyMenu = pgPanel._msgs.findLast((m) => m.type === 'menu')?.items
            .find((item) => item.id === 'pageActions')?.items.map((item) => item.id) ?? [];
        check(cls + ' can append a page again from its empty menu',
            emptyMenu.includes('appendPage') && !emptyMenu.includes('deletePage'));
        await edit('appendPage');
        await edit('insertPageBefore', 0);
        await edit('insertPageAfter', 0);
        await edit('appendPage');
        check(cls + ' inserts pages in the requested order and opens the new page',
            names() === 'page_2,page_3,page,page_4' && pageState()?.index === 3, names());
        const visiblePage = latest()?.widgets.find((w) => w.name === 'page_4');
        check(cls + ' uses the container for page selection and the page for widget drops',
            visiblePage?.pageOwner?.length === 0 && visiblePage.acceptsDrop && visiblePage.visible);
        if (attr) {
            check(cls + ' writes the proper tab caption attribute',
                xml().widgets.get('page_4')?.[0].attrs.get(attr)?.value === 'Page 4');
        }
        const beforeMove = docTexts.get(fixture);
        await pgPanel._receive({ type: 'contextMenu', path: [], tab: 3 });
        const lastMenu = pgPanel._msgs.findLast((m) => m.type === 'menu')?.items
            .find((item) => item.id === 'pageActions')?.items;
        check(cls + ' exposes only the valid reorder direction at a page boundary',
            lastMenu?.some((item) => item.id === 'movePageEarlier') && !lastMenu.some((item) => item.id === 'movePageLater'));
        await edit('movePageEarlier', 3);
        check(cls + ' can move an active page earlier while it stays active',
            names() === 'page_2,page_3,page_4,page' && pageState()?.index === 2
            && (!attr || xml().widgets.get('page_4')?.[0].attrs.get(attr)?.value === 'Page 4'));
        await pgPanel._receive({ type: 'undo' });
        await pgPanel._receive({ type: 'refresh' });
        check(cls + ' page reorder is one undo step', docTexts.get(fixture) === beforeMove && pageState()?.index === 3);

        await edit('deletePage', 0);
        check(cls + ' keeps the same active page when deleting an earlier one',
            names() === 'page_3,page,page_4' && pageState()?.index === 2);
        await edit('deletePage', 2);
        check(cls + ' shows the preceding page after deleting the active last page',
            names() === 'page_3,page' && pageState()?.index === 1);
        pgPanel.dispose();
    }

    // Inline editors use the Qt text band rather than the widget's outer rectangle.
    {
        const ui = path.join(storageDir, 'InlineTextGeometry.ui');
        const geometry = (x, y, w, h) => '<property name="geometry"><rect><x>' + x + '</x><y>' + y
            + '</y><width>' + w + '</width><height>' + h + '</height></rect></property>';
        const control = (cls, name, y, props = '', h = 48) =>
            '<widget class="' + cls + '" name="' + name + '">' + geometry(30, y, 210, h) + props + '</widget>';
        const title = (value) => '<property name="text"><string>' + value + '</string></property>';
        const contents = control('QGroupBox', 'group', 10,
            '<property name="checkable"><bool>true</bool></property>'
            + '<property name="title"><string>Group title</string></property>'
            + '<property name="alignment"><set>Qt::AlignHCenter</set></property>', 130)
            + control('QLabel', 'label', 150, title('Bottom line')
                + '<property name="alignment"><set>Qt::AlignRight|Qt::AlignBottom</set></property>'
                + '<property name="margin"><number>7</number></property>')
            + control('QCheckBox', 'check', 198, title('Check the box'))
            + control('QRadioButton', 'radio', 246, title('Radio label'))
            + control('QPushButton', 'push', 294, title('Centered button'))
            + control('QLineEdit', 'line', 342, title('Editable'))
            + control('QSpinBox', 'spin', 390, '<property name="suffix"><string> mm</string></property>')
            + control('QDoubleSpinBox', 'decimal', 438)
            + control('QDateEdit', 'date', 486) + control('QTimeEdit', 'time', 534)
            + control('QDateTimeEdit', 'dateTime', 582)
            + control('QPlainTextEdit', 'plain', 630,
                '<property name="plainText"><string>First line&#10;Second line</string></property>')
            + control('QTextEdit', 'rich', 678, '<property name="html"><string>&lt;b&gt;Sample&lt;/b&gt;</string></property>')
            + control('QTabWidget', 'tabs', 726,
                '<property name="tabPosition"><enum>QTabWidget::West</enum></property>'
                + '<widget class="QWidget" name="tabPage"><attribute name="title"><string>A vertical tab</string></attribute></widget>', 120)
            + control('QToolBox', 'toolbox', 846,
                '<widget class="QWidget" name="toolPage"><attribute name="label"><string>A toolbox tab</string></attribute></widget>', 120)
            + control('QProgressBar', 'progress', 966, '<property name="value"><number>33</number></property>');
        fs.writeFileSync(ui, '<ui version="4.0"><class>InlineTextGeometry</class><widget class="QWidget" name="form">'
            + geometry(0, 0, 260, 1025) + contents + '</widget></ui>');
        const inlinePanel = await openUi(ui);
        const display = inlinePanel._msgs.find((m) => m.type === 'render')?.payload;
        for (const [name, fits] of [
            ['group', (a, w) => a.x > w.x + w.w / 4 && a.y < w.y + 24 && a.w < w.w && a.h < w.h / 4],
            ['label', (a, w) => a.y + a.h === w.y + w.h - 7 && a.align === 'right' && a.x === w.x + 7],
            ['check', (a, w) => a.x > w.x + 10 && a.align === 'left'],
            ['radio', (a, w) => a.x > w.x + 10 && a.align === 'left'],
            ['push', (a, w) => a.align === 'center' && a.y > w.y && a.h < w.h],
            ['line', (a, w) => a.x > w.x && a.y > w.y],
            ['spin', (a, w) => a.w < w.w - 20 && a.y > w.y],
            ['decimal', (a, w) => a.w < w.w && a.y > w.y],
            ['date', (a, w) => a.w < w.w && a.y > w.y],
            ['time', (a, w) => a.w < w.w && a.y > w.y],
            ['dateTime', (a, w) => a.w < w.w && a.y > w.y],
            ['plain', (a, w) => a.multiline && a.x > w.x && a.y < w.y + 10],
            ['rich', (a, w) => a.multiline && a.x > w.x && a.y < w.y + 10],
            ['tabs', (a, w, m) => a.rotation === -90 && m.isAttribute],
            ['toolbox', (a, w, m) => a.y < w.y + 30 && m.isAttribute && m.prop === 'label'],
            ['progress', (a, w, m) => a.align === 'center' && m.prop === 'format' && m.value.includes('%p')],
        ]) {
            const w = display?.widgets.find((widget) => widget.name === name);
            const offset = inlinePanel._msgs.length;
            if (w) { await inlinePanel._receive({ type: 'editText', path: w.path, tab: w.tabs ? 0 : undefined }); }
            const m = inlinePanel._msgs.slice(offset).find((msg) => msg.type === 'textEdit');
            const a = m?.anchor;
            check(name + ' uses the styled Qt text area', !!a && a.fontPx > 0 && a.ascent > 0 && fits(a, w, m),
                JSON.stringify(a));
        }

        // A Q_PROPERTY without WRITE has no setter, so QUiLoader drops such a <property> and Qt
        // Designer leaves it out of the property editor. The panel does the same, on every class.
        for (const [name, names] of Object.entries({
            progress: ['text'], line: ['displayText', 'selectedText'],
            spin: ['cleanText', 'acceptableInput'], plain: ['blockCount'], tabs: ['count'],
        })) {
            const w = display?.widgets.find((widget) => widget.name === name);
            const mark = inlinePanel._msgs.length;
            if (w) { await inlinePanel._receive({ type: 'select', path: w.path }); }
            const rows = inlinePanel._msgs.slice(mark).filter((m) => m.type === 'select').pop()?.payload?.props ?? [];
            const listed = names.filter((n) => rows.some((r) => r.name === n));
            // rows.length > 0: the widget must still have its own editable rows
            check(name + ' leaves the READ-only Qt properties out like Designer does',
                !!w && rows.length > 0 && listed.length === 0, JSON.stringify(listed));
        }
        {
            const progress = display?.widgets.find((widget) => widget.name === 'progress');
            const mark = inlinePanel._msgs.length;
            if (progress) { await inlinePanel._receive({ type: 'select', path: progress.path }); }
            const rows = inlinePanel._msgs.slice(mark).filter((m) => m.type === 'select').pop()?.payload?.props ?? [];
            const format = rows.find((r) => r.name === 'format');
            check('the progress bar keeps its writable format and value',
                !!format && format.editable === true && format.kind === 'string'
                && rows.some((r) => r.name === 'value' && r.editable)
                && !rows.some((r) => r.name === 'text'), 'text row: ' + rows.some((r) => r.name === 'text'));
            const saved = docTexts.get(ui);
            const before = saved ?? fs.readFileSync(ui, 'utf8');
            if (progress) {
                await inlinePanel._receive({ type: 'setProp', path: progress.path, prop: 'text', kind: 'string', value: '42%' });
                check('writing the READ-only progress text does not touch the file',
                    (docTexts.get(ui) ?? fs.readFileSync(ui, 'utf8')) === before);
                await inlinePanel._receive({ type: 'setProp', path: progress.path, prop: 'value', kind: 'number', value: '75' });
                const after = docTexts.get(ui) ?? fs.readFileSync(ui, 'utf8');
                const at = after.indexOf('name="progress"');
                const around = after.slice(at, at + 320).replace(/\s+/g, ' ');
                check('a writable property of the same widget still writes',
                    /<property name="value">\s*<number>75<\/number>/.test(around), around.slice(0, 240));
            }
            if (saved === undefined) { docTexts.delete(ui); } else { docTexts.set(ui, saved); }
        }
        inlinePanel.dispose();
    }

    {
        const folder = fs.mkdtempSync(path.join(storageDir, 'new-ui-'));
        for (const cls of ['QMainWindow', 'QDialog', 'QWidget']) {
            const name = 'New_' + cls;
            const filename = path.join(folder, name + '.ui');
            state.newFormClass = cls;
            state.newFormInput = ['450 × 280', name];
            await commands['qtui.createForm'](makeUri(folder));
            const created = fs.existsSync(filename);
            check(cls + ' creates and opens a new UI form from Explorer',
                created && state.openedWith?.[0]?.fsPath === filename && state.openedWith?.[1] === 'qtui.editor');
            if (!created) { continue; }
            const createdPanel = await openUi(filename);
            const frame = createdPanel._msgs.find((msg) => msg.type === 'render')?.payload;
            check(cls + ' opens at the requested size', frame?.width === 450 && frame?.height === 280 && frame.rootClass === cls);
            if (cls === 'QMainWindow') {
                check('the new main window has a usable central widget',
                    frame?.widgets.some((w) => w.name === 'centralwidget' && w.acceptsDrop));
            }
            createdPanel.dispose();
            state.newFormInput = ['999 × 999', name + '.ui'];
            await commands['qtui.createForm'](makeUri(filename));
            check(cls + ' creation cannot overwrite an existing form', fs.readFileSync(filename, 'utf8').includes('<width>450</width>'));
        }
    }

    {
        const filename = path.join(storageDir, 'ContainerAndStack.ui');
        const geo = (x, y, w, h) => '<property name="geometry"><rect><x>' + x + '</x><y>' + y
            + '</y><width>' + w + '</width><height>' + h + '</height></rect></property>';
        const widget = (cls, name, x, y, w, h, children = '') =>
            '<widget class="' + cls + '" name="' + name + '">' + geo(x, y, w, h) + children + '</widget>';
        const source = '<ui version="4.0"><class>Form</class>' + widget('QWidget', 'form', 0, 0, 440, 310,
            widget('QPushButton', 'first', 20, 20, 90, 25, '<property name="text"><string>First</string></property>')
            + widget('QPushButton', 'second', 20, 20, 90, 25)
            + widget('QGroupBox', 'group', 180, 55, 210, 200)
            + widget('QStackedWidget', 'nestedStack', 250, 10, 170, 40)
            + widget('QWidget', 'layoutHost', 10, 110, 140, 130,
                '<layout class="QGridLayout" name="grid"><item row="0" column="0">'
                + '<widget class="QLabel" name="existing"/></item></layout>')
            + '<zorder>first</zorder><zorder>second</zorder><zorder>group</zorder><zorder>layoutHost</zorder>')
            + '<tabstops><tabstop>first</tabstop><tabstop>second</tabstop></tabstops></ui>';
        fs.writeFileSync(filename, source);
        const box = await openUi(filename);
        const latest = () => box._msgs.filter((msg) => msg.type === 'render').pop()?.payload;
        const find = (name) => latest()?.widgets.find((w) => w.name === name);
        const xml = () => uiXml.indexUi(uiXml.parseXml(docTexts.get(filename) ?? source));
        const stackOrder = () => latest()?.widgets.filter((w) => ['first','second'].includes(w.name)).map((w) => w.name).join(',');
        const act = (id, name) => {
            const p = find(name)?.path;
            return box._receive({ type: 'menuAction', id, path: p, paths: [p] });
        };
        await box._receive({ type: 'contextMenu', path: find('first')?.path, paths: [find('first')?.path] });
        const items = box._msgs.find((m) => m.type === 'menu')?.items.map((item) => item.id) ?? [];
        check('sibling widgets can go to front or back from the context menu', items.includes('bringToFront') && items.includes('sendToBack'));
        await act('bringToFront', 'first');
        check('bring to front changes the rendered overlap order', stackOrder() === 'second,first', stackOrder());
        await act('sendToBack', 'first');
        check('send to back changes the rendered overlap order', stackOrder() === 'first,second', stackOrder());
        const drop = (request, name, destination, rect) => box._receive({
            type: 'dragCommit', request, path: find(name)?.path, name, rect,
            destination: find(destination)?.path, destinationName: destination,
        });
        check('the canvas can distinguish free-positioning and layout drop targets',
            find('group')?.acceptsDrop && !find('group')?.laysOutChildren
            && find('layoutHost')?.acceptsDrop && find('layoutHost')?.laysOutChildren);
        const beforeMove = docTexts.get(filename);
        await drop(1, 'first', 'group', '210,90,90,25');
        const afterMove = xml().widgets.get('first')?.[0];
        check('dropping into a group reparents the actual XML and uses group-relative geometry',
            afterMove?.parent?.attrs.name === 'group' && afterMove.props.get('geometry')?.value === '30,35,90,25'
            && find('first')?.x === 210 && find('first')?.y === 90);
        check('reparenting keeps the widget text and tab order', afterMove?.props.get('text')?.value === 'First'
            && docTexts.get(filename).includes('<tabstop>first</tabstop>')
            && !docTexts.get(filename).includes('<zorder>first</zorder>'));
        await box._receive({ type: 'undo' });
        await box._receive({ type: 'refresh' });
        check('one undo restores the original parent and stacking XML', docTexts.get(filename) === beforeMove);
        await drop(2, 'first', 'layoutHost', '45,155,90,25');
        const grid = xml().widgets.get('layoutHost')?.[0].node.children.find((child) => child.tag === 'layout');
        check('a grid layout gets a new row and owns the dropped widget geometry',
            grid?.children.some((child) => child.tag === 'item' && child.attrs.row === '1'
                && child.children.some((item) => item.attrs.name === 'first')) && find('first')?.inLayout);
        await drop(3, 'first', 'group', '215,95,90,25');
        const pulled = xml().widgets.get('first')?.[0];
        check('moving out of a grid removes its source item and restores free positioning',
            pulled?.parent?.attrs.name === 'group' && !pulled.inLayout
            && find('first')?.x === 215 && find('first')?.y === 95
            && !docTexts.get(filename).includes('row="1"'));
        const beforeBad = docTexts.get(filename);
        await drop(4, 'group', 'group', '195,75,210,200');
        check('a widget cannot be reparented into itself', docTexts.get(filename) === beforeBad);
        await act('appendPage', 'nestedStack');
        const stack = find('nestedStack');
        const page = find('page');
        check('the new stack page identifies the nested stack owner', !!stack && page?.pageOwner?.join('.') === stack.path.join('.'));
        if (stack) {
            await box._receive({ type: 'dragCommit', request: 5, path: stack.path, name: stack.name, rect: '240,20,170,40' });
        }
        check('moving the stack after adding a page keeps the page and moves both into position',
            find('nestedStack')?.x === 240 && find('nestedStack')?.y === 20 && find('page')?.x === 240);
        box.dispose();
    }

    // -------------------------------------------- in-page nudge entry points + logging
    check('the toolbar has no nudge buttons any more',
        !panel.webview.html.includes('data-nudge'));
    check('the canvas has a grid layer', panel.webview.html.includes('id="grid"'));
    check('the top bar has a grid size input', panel.webview.html.includes('id="gridInput"'));
    check('the align bar has text widgets and uses icons', /id="alignBar"[\s\S]+?id="textAlign"[\s\S]+?toolbar-icon/.test(panel.webview.html));
    // The generated align bar: icon-only buttons, tooltips and grouped layout tools.
    {
        const html = panel.webview.html;
        const at = html.indexOf('id="alignBar"');
        const bar = at < 0 ? '' : html.slice(at, html.indexOf('<main', at));
        const alignIn = (src) => [...src.matchAll(/data-align="([^"]*)"/g)].map((m) => m[1]);
        const taIn = (src) => [...src.matchAll(/data-ta="([^"]*)"/g)].map((m) => m[1]);
        const starts = [...bar.matchAll(/role="group"/g)].map((m) => m.index);
        const groups = starts.map((i, n) => bar.slice(i, starts[n + 1] ?? bar.length));
        const textGroup = groups.find((g) => taIn(g).length);
        check('the align bar holds thirteen layout and three text buttons',
            alignIn(bar).length === 13 && taIn(bar).length === 3,
            `${alignIn(bar).length} align + ${taIn(bar).length} ta in ${groups.length} groups`);
        check('the layout tools are four groups with the exact button order',
            JSON.stringify(groups.filter((g) => g !== textGroup).map(alignIn)) === JSON.stringify([
                ['left', 'hcenter', 'right'], ['top', 'vcenter', 'bottom'],
                ['sameWidth', 'sameHeight', 'sameSize'],
                ['hdistribute', 'vdistribute', 'hspaceEven', 'vspaceEven'],
            ]) && groups.every((g) => /aria-label="[^"]/.test(g.slice(0, g.indexOf('<button')))),
            groups.map((g) => alignIn(g).join(',')).join(' | '));
        check('text alignment stays its own group away from the layout buttons',
            !!textGroup && taIn(textGroup).join(',') === 'left,hcenter,right'
            && !alignIn(textGroup).length && groups.filter((g) => taIn(g).length).length === 1);
        const icons = [...bar.matchAll(/<button\b[^>]*data-(?:align|ta)="[^"]*"[^>]*>([\s\S]*?)<\/button>/g)];
        const caption = (body) => body.replace(/<svg\b[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, '').trim();
        const kept = (m) => /\stitle="[^"]/.test(m[0]) && /aria-label="[^"]/.test(m[0])
            && /<svg\b/.test(m[0]) && caption(m[1]) === '';
        const dropped = icons.filter((m) => !kept(m));
        check('every align button is an icon that keeps its tooltip and accessible name',
            icons.length === 16 && !dropped.length,
            `${icons.length} buttons, ${dropped.length} wrong: ${dropped.map((m) => m[0].slice(0, 60)).join(' / ')}`);
    }
    check('the top bar offers a style dropdown and a grid toggle',
        panel.webview.html.includes('id="previewStyle"') && panel.webview.html.includes('id="gridToggle"'));
    const headerIcons = [...panel.webview.html.matchAll(/<button\b[^>]*id="(?:fit|refresh)"[^>]*>([\s\S]*?)<\/button>/g)];
    check('the fit and refresh buttons are icons that keep their tooltip and accessible name',
        headerIcons.length === 2 && headerIcons.every((m) => /aria-label="[^"]/.test(m[0])
            && /title="[^"]/.test(m[0]) && /<svg\b/.test(m[0])
            && m[1].replace(/<svg\b[\s\S]*?<\/svg>/g, '').replace(/<[^>]*>/g, '').trim() === ''),
        `${headerIcons.length} buttons`);
    const peerPath = path.join(storageDir, 'toolbar-peer.ui');
    fs.copyFileSync(sampleUi, peerPath);
    const peerPanel = await openUi(peerPath);
    const peerMessageCount = peerPanel._msgs.length;
    messages.length = 0;
    await panel._receive({ type: 'setGridVisibility', visible: false });
    check('the grid toggle updates the open designer without saving a setting', !('qtDesigner.showGrid' in config)
        && messages.some((m) => m.type === 'gridVisibility' && !m.showGrid));
    await panel._receive({ type: 'setGridVisibility', visible: true });
    check('the left of the toolbar shows the selection readout', panel.webview.html.includes('id="selCount"'));
    check('the render payload carries the grid size',
        render.payload.gridSize === 10 && render.payload.showGrid === true,
        `${render.payload.gridSize} / ${render.payload.showGrid}`);
    // The overlay and keyboard step can update without re-rendering the Qt image.
    messages.length = 0;
    await panel._receive({ type: 'setGridSize', size: 24 });
    const gridUpdate = messages.findLast((m) => m.type === 'gridSize');
    check('the grid updates directly without rendering Qt again',
        gridUpdate?.gridSize === 24 && !messages.some((m) => m.type === 'render')
        && !('qtDesigner.gridSize' in config));
    await panel._receive({ type: 'refresh' });
    check('the grid size survives a refresh of the same designer',
        panel._msgs.findLast((m) => m.type === 'render')?.payload.gridSize === 24);
    messages.length = 0;
    await panel._receive({ type: 'setGridSize', size: 999 });
    check('an out-of-range grid size is ignored', !messages.some((m) => m.type === 'gridSize'));
    check('toolbar grid changes stay in their own editor', peerPanel._msgs.length === peerMessageCount);
    await panel._receive({ type: 'setGridSize', size: 10 });
    peerPanel.dispose();

    state.errorMessage = undefined;
    await panel._receive({ type: 'webviewError', message: 'boom', where: 'client.js:1' });
    check('webview script errors are logged', logs.some((l) => l.includes('[webview] script error: boom')),
        logs.filter((l) => l.includes('[webview]')).slice(-2).join(' / '));
    check('webview script errors show a message',
        typeof state.errorMessage === 'string' && state.errorMessage.includes('boom'),
        String(state.errorMessage));

    // An edit rejected by VS Code must not consume a history entry.
    {
        const fixture = path.join(storageDir, 'history-retry.ui');
        fs.writeFileSync(fixture, ['<ui version="4.0"><class>Form</class><widget class="QWidget" name="Form">',
            '<widget class="QPushButton" name="button"><property name="text"><string>Original</string></property>',
            '</widget></widget></ui>', ''].join('\r\n'));
        const historyPanel = await openUi(fixture);
        const button = historyPanel._msgs.findLast((m) => m.type === 'render')?.payload.widgets
            .find((widget) => widget.name === 'button');
        const propsText = () => historyPanel._msgs.findLast((m) => m.type === 'select')?.payload.props
            .find((prop) => prop.name === 'text')?.value;
        config['qtDesigner.liveUpdate'] = false;
        const read = () => docTexts.get(fixture) ?? fs.readFileSync(fixture, 'utf8');
        if (button) {
            await historyPanel._receive({ type: 'select', path: button.path });
            const source = read();
            await historyPanel._receive({ type: 'setProp', path: button.path, kind: 'string', prop: 'text', value: 'Edited' });
            for (let i = 0; i < 40 && propsText() !== 'Edited'; i++) {
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            check('designer edits refresh even with manual XML live updates turned off', propsText() === 'Edited');
            const edited = read();
            check('CRLF XML remains CRLF when a property is edited', !/(?<!\r)\n/.test(edited));
            const checkpoint = historyPanel._msgs.length;
            dirtyFiles.delete(fixture);
            for (const cb of saveListeners) { cb(makeDoc(makeUri(fixture))); }
            check('saving an already rendered document only updates its dirty flag',
                historyPanel._msgs.slice(checkpoint).some((m) => m.type === 'dirty' && m.dirty === false)
                && !historyPanel._msgs.slice(checkpoint).some((m) => m.type === 'render'));
            const apply = vscodeStub.workspace.applyEdit;
            try {
                vscodeStub.workspace.applyEdit = async () => false;
                await historyPanel._receive({ type: 'undo' });
                check('a rejected undo keeps the current XML', read() === edited);
                vscodeStub.workspace.applyEdit = apply;
                await historyPanel._receive({ type: 'undo' });
                check('a rejected undo can be retried', read() === source);
                vscodeStub.workspace.applyEdit = async () => false;
                await historyPanel._receive({ type: 'redo' });
                vscodeStub.workspace.applyEdit = apply;
                await historyPanel._receive({ type: 'redo' });
                check('a rejected redo can be retried', read() === edited);
            } finally {
                vscodeStub.workspace.applyEdit = apply;
            }
            docTexts.set(fixture, edited.replace('Edited', 'External edit'));
            for (const cb of changeListeners) {
                cb({ document: makeDoc(makeUri(fixture)), contentChanges: [{ text: 'External edit' }] });
            }
            await historyPanel._receive({ type: 'refresh' });
            check('refresh pulls externally edited values into the selected property table', propsText() === 'External edit');
            await historyPanel._receive({ type: 'setProp', path: button.path, kind: 'string', prop: 'objectName',
                widgetName: 'button', value: 'renamedButton' });
            await historyPanel._receive({ type: 'refresh' });
            const renamed = historyPanel._msgs.findLast((m) => m.type === 'render')?.payload.widgets.find((w) => w.name === 'renamedButton');
            check('renaming through the property editor keeps the control visible and addressable',
                renamed && !renamed.internal && read().includes('name="renamedButton"')
                && historyPanel._msgs.some((m) => m.type === 'renameWidget' && m.previous === 'button'));
        } else {
            check('the history fixture contains its editable button', false);
        }
        config['qtDesigner.liveUpdate'] = true;
        historyPanel.dispose();
    }

    // ------------------------------------------ arrow-key nudge + undo / redo
    const geomOf = (name) => {
        const text = docTexts.get(sampleUi) ?? fs.readFileSync(sampleUi, 'utf8');
        const idx = uiXml.indexUi(uiXml.parseXml(text));
        return idx.widgets.get(name)[0].props.get('geometry').value.split(',').map(Number);
    };

    const g0 = geomOf('btn_ok_');
    await panel._receive({ type: 'nudge', paths: [btn.path], dx: 7, dy: -3 });
    const g1 = geomOf('btn_ok_');
    check('the arrow key writes the geometry',
        g1[0] === g0[0] + 7 && g1[1] === g0[1] - 3, `${g0} → ${g1}`);

    await panel._receive({ type: 'undo' });
    const g2 = geomOf('btn_ok_');
    check('undo goes back to before the nudge', g2[0] === g0[0] && g2[1] === g0[1], `${g2}`);

    await panel._receive({ type: 'redo' });
    const g3 = geomOf('btn_ok_');
    check('redo goes back to after the nudge', g3[0] === g1[0] && g3[1] === g1[1], `${g3}`);

    const g4 = geomOf('btn_ok_');
    await panel._receive({ type: 'nudge', paths: [btn.path], dx: 2, dy: 0 });
    await panel._receive({ type: 'nudge', paths: [btn.path], dx: 2, dy: 0 });
    await panel._receive({ type: 'undo' });
    const g5 = geomOf('btn_ok_');
    check('consecutive nudges merge into one undo step',
        g5[0] === g4[0] && g5[1] === g4[1], `${g4} → ${g5}`);

    // command nudge: this is the path the arrow-key keybinding takes, no webview focus needed
    panel._activate(); // make the first panel the "active panel"
    const g6 = geomOf('btn_ok_');
    await commands['qtui.nudge']({ dx: -4, dy: 6 });
    const previewNudge = panel._msgs.findLast((m) => m.type === 'nudgeSelection');
    check('the nudge command goes to the webview first to update the preview', previewNudge?.dx === -4 && previewNudge?.dy === 6);
    if (previewNudge) {
        await panel._receive({ ...previewNudge, type: 'nudge', paths: [btn.path] });
    }
    const g7 = geomOf('btn_ok_');
    check('the qtui.nudge command works',
        g7[0] === g6[0] - 4 && g7[1] === g6[1] + 6, `${g6} → ${g7}`);

    // concurrent nudges (holding the key): must be serialized, otherwise they compute on the same text
    const g8 = geomOf('btn_ok_');
    await Promise.all([
        panel._receive({ type: 'nudge', paths: [btn.path], dx: 1, dy: 0 }),
        panel._receive({ type: 'nudge', paths: [btn.path], dx: 2, dy: 0 }),
        panel._receive({ type: 'nudge', paths: [btn.path], dx: 3, dy: 0 }),
    ]);
    const g9 = geomOf('btn_ok_');
    check('concurrent nudges lose nothing (+1+2+3)', g9[0] === g8[0] + 6, `${g8[0]} -> ${g9[0]}`);
    check('every nudge is logged', logs.some((l) => l.includes('[nudge] dx=')),
        logs.filter((l) => l.includes('[nudge]')).slice(-2).join(' / '));

    // a render frame must say "which moment of the file this is": the client uses it to decide
    // whether its optimistic shift is on disk. The number must be snapshotted with the text,
    messages.length = 0;
    await panel._receive({ type: 'nudge', paths: [btn.path], dx: 1, dy: 0, seq: 42 });
    const wantSeq = (m) => m.type === 'render' && m.payload.nudgeSeq === 42;
    for (let i = 0; i < 80 && !messages.some(wantSeq); i++) {
        await new Promise((r) => setTimeout(r, 50));
    }
    const seqRender = messages.filter(wantSeq).pop();
    check('the render frame carries the nudge sequence', !!seqRender,
        messages.filter((m) => m.type === 'render').map((m) => m.payload.nudgeSeq).join(','));

    // holding the key must merge a burst of presses into very few file writes
    state.lastEdit = null;
    let editCount = 0;
    const origApply = vscodeStub.workspace.applyEdit;
    vscodeStub.workspace.applyEdit = async (e) => { editCount++; return origApply(e); };
    const gBurst = geomOf('btn_ok_');
    const burst = [];
    for (let i = 0; i < 40; i++) {
        burst.push(panel._receive({ type: 'nudge', paths: [btn.path], dx: 1, dy: 0, seq: 100 + i }));
    }
    await Promise.all(burst);
    vscodeStub.workspace.applyEdit = origApply;
    const gBurstAfter = geomOf('btn_ok_');
    check('40 bursts of nudges all take effect', gBurstAfter[0] === gBurst[0] + 40,
        `${gBurst[0]} → ${gBurstAfter[0]}`);
    check('40 bursts merge into very few file writes', editCount > 0 && editCount <= 5, `${editCount} writes`);

    // ---------------------------------------- tree and properties live in the editor page
    // not in an activity bar panel: the tree and the property table are in the right column of the page
    check('no activity bar inspector view is registered', state.viewProviderId === undefined,
        String(state.viewProviderId));
    check('the editor HTML has a widget tree sidebar',
        panel.webview.html.includes('id="side"')
        && panel.webview.html.includes('id="tree"')
        && panel.webview.html.includes('id="props"'));
    // the tree and the properties are separate tabs, no longer split top/bottom
    check('the tree and the properties are two separate tabs',
        panel.webview.html.includes('id="sideTabs"')
        && panel.webview.html.includes('data-pane="tree"')
        && panel.webview.html.includes('data-pane="props"'));
    check('both have a search box',
        panel.webview.html.includes('id="treeSearch"')
        && panel.webview.html.includes('id="propSearch"'));
    check('each pane gets the full column',
        panel.webview.html.includes('id="paneTree"')
        && panel.webview.html.includes('id="paneProps"'));
    check('the render payload no longer asks to hide the sidebar', render.payload.hideSidebar === undefined,
        JSON.stringify(render.payload.hideSidebar));

    // simulate: reveal in source
    state.revealed = null;
    messages.length = 0;
    await panel._receive({ type: 'reveal', path: btn.path });
    check('revealed in source', !!state.revealed);

    // ------------------------------------- after disposal the webview must not be touched (asserts)
    {
        // use a copy that was never opened so attach really runs
        const deadPath = path.join(os.tmpdir(), 'qtui-dead-panel.ui');
        fs.copyFileSync(sampleUi, deadPath);
        const deadPanel = await openUi(deadPath);
        messages.length = 0;
        deadPanel.dispose();
        let threw = null;
        try {
            // webview reload / user actions arriving after the panel was closed
            await deadPanel._receive({ type: 'ready' });
            await deadPanel._receive({ type: 'refresh' });
            await deadPanel._receive({ type: 'select', path: [0] });
        } catch (e) {
            threw = e;
        }
        check('messages after disposal do not throw', threw === null,
            threw ? String(threw.message) : '');
        check('nothing is sent to the webview after disposal', messages.length === 0,
            JSON.stringify(messages.map((m) => m.type)));
        try { fs.unlinkSync(deadPath); } catch { /* ignore */ }
    }

    // --------------------------------------------- temp files must not pile up forever
    {
        const tmpDir = path.join(storageDir, 'tmp');
        fs.mkdirSync(tmpDir, { recursive: true });
        for (let i = 0; i < 210; i++) {
            fs.writeFileSync(path.join(tmpDir, `junk-${i}.ui`), 'x', 'utf8');
        }
        check('210 temp files were created first', fs.readdirSync(tmpDir).length >= 210,
            String(fs.readdirSync(tmpDir).length));
        // the session may be busy (render only queues while busy), try a few times
        let left = fs.readdirSync(tmpDir).length;
        for (let i = 0; i < 25 && left > 45; i++) {
            await panel._receive({ type: 'refresh' });
            await new Promise((r) => setTimeout(r, 80));
            left = fs.readdirSync(tmpDir).length;
        }
        // the last 40 are kept plus the one written by this render
        check('rendering prunes the old temp files (last 40 kept)', left <= 45, `${left} files`);
    }

    // Qt draws the command-link title with a style font while keeping the QWidget font editable.
    {
        const ui = path.join(storageDir, 'CommandLinkFont.ui');
        fs.writeFileSync(ui, '<ui version="4.0"><class>Form</class><widget class="QWidget" name="Form">'
            + '<property name="geometry"><rect><x>0</x><y>0</y><width>360</width><height>120</height></rect></property>'
            + '<property name="font"><font><pointsize>15</pointsize></font></property>'
            + '<widget class="QCommandLinkButton" name="link"><property name="geometry"><rect>'
            + '<x>20</x><y>10</y><width>300</width><height>80</height></rect></property>'
            + '<property name="text"><string>Open</string></property>'
            + '<property name="description"><string>Open the selected file</string></property>'
            + '</widget></widget></ui>', 'utf8');
        config['qtDesigner.style'] = 'fusion';
        const commandPanel = await openUi(ui);
        const link = commandPanel._msgs.findLast((m) => m.type === 'render')?.payload.widgets.find((w) => w.name === 'link');
        if (link) { await commandPanel._receive({ type: 'select', path: link.path }); }
        const props = commandPanel._msgs.findLast((m) => m.type === 'select')?.payload.props ?? [];
        const titleFont = props.find((row) => row.name === 'font.rendered.title');
        const descriptionFont = props.find((row) => row.name === 'font.rendered.description');
        const bold = props.find((row) => row.name === 'font.bold');
        const size = props.find((row) => row.name === 'font.pointsize');
        check('Fusion reports the painted title separately from the editable QWidget font',
            !!titleFont && titleFont.value.endsWith(', Bold') && !titleFont.editable
            && !!descriptionFont && !descriptionFont.editable && bold?.editable && bold.label === 'Bold'
            && bold.value === 'false' && !bold.modified && !bold.resettable && size?.value === '15');
        check('Designer hides flat on Command Link Button', !props.some((row) => row.name === 'flat'));
        const defaults = [['text', 'string', 'PushButton']];
        await commandPanel._receive({ type: 'palettePreview', cls: 'QPushButton', defaults, request: 31 });
        const preview = commandPanel._msgs.findLast((m) => m.type === 'palettePreview' && m.request === 31);
        const previewPng = Buffer.from(preview?.png ?? '', 'base64');
        await commandPanel._receive({ type: 'addWidget', cls: 'QPushButton', defaults, path: [], x: 30, y: 90, exactPosition: true });
        const added = uiXml.indexUi(uiXml.parseXml(docTexts.get(ui) ?? '')).widgets.get('pushButton')?.[0];
        check('drag preview and drop share the native palette footprint despite an inherited 15-point font',
            previewPng.length >= 24 && preview?.width === 75 && preview?.height === 23
            && previewPng.readUInt32BE(16) >= preview.width && previewPng.readUInt32BE(20) >= preview.height
            && added?.props.get('geometry')?.value === '30,90,75,23'
            && !added.props.has('font'));
        const styles = commandPanel._msgs.findLast((m) => m.type === 'render')?.payload.availableStyles ?? [];
        config['qtDesigner.style'] = styles.find((style) => /^windowsvista$/i.test(style)) ?? 'fusion';
        config['qtDesigner.styleSheet'] = 'QCheckBox { border: 0; }';
        const refreshLink = async () => {
            await commandPanel._receive({ type: 'refresh' });
            await new Promise((r) => setTimeout(r, 400));
            await commandPanel._receive({ type: 'select', path: link.path });
            return commandPanel._msgs.findLast((m) => m.type === 'select').payload.props;
        };
        const styledDefaults = await refreshLink();
        const expectedTitleWeight = /^windowsvista$/i.test(config['qtDesigner.style']) ? ', Regular' : ', Bold';
        check('an unrelated checkbox rule preserves the native command-link title weight',
            styledDefaults.find((row) => row.name === 'font.bold')?.value === 'false'
            && styledDefaults.find((row) => row.name === 'font.rendered.title')?.value.endsWith(expectedTitleWeight));
        for (const value of ['false', 'true']) {
            await commandPanel._receive({ type: 'setProp', path: link.path, prop: 'font', field: 'bold', kind: 'bool', value });
            const current = await refreshLink();
            const font = uiXml.indexUi(uiXml.parseXml(docTexts.get(ui))).widgets.get('link')[0].props.get('font');
            check(`Command Link title bold=${value} keeps the inherited 15 points in ${config['qtDesigner.style']} with QSS`,
                current.find((row) => row.name === 'font.bold')?.value === value
                && current.find((row) => row.name === 'font.pointsize')?.value === '15'
                && font.node.children[0].children.map((n) => n.tag).join() === 'bold');
        }
        await commandPanel._receive({ type: 'resetProp', path: link.path, name: 'font.bold' });
        const reset = await refreshLink();
        check('Command Link bold reset restores the native font property and the platform title weight',
            reset.find((row) => row.name === 'font.bold')?.value === 'false'
            && !reset.find((row) => row.name === 'font.bold')?.modified
            && reset.find((row) => row.name === 'font.rendered.title')?.value.endsWith(expectedTitleWeight));
        commandPanel.dispose();
        config['qtDesigner.style'] = '';
        config['qtDesigner.styleSheet'] = '';
    }

    // A stylesheet must not turn a partial font override back into the application default.
    {
        const ui = path.join(storageDir, 'InheritedFont.ui');
        fs.writeFileSync(ui, '<ui version="4.0"><class>Form</class><widget class="QWidget" name="Form">'
            + '<property name="font"><font><pointsize>15</pointsize></font></property>'
            + '<widget class="QPushButton" name="button"><property name="text"><string>Button</string></property></widget>'
            + '</widget></ui>', 'utf8');
        config['qtDesigner.styleSheet'] = 'QWidget QPushButton { color: rgb(20, 30, 40); }';
        const fontPanel = await openUi(ui);
        const pathToButton = fontPanel._msgs.findLast((m) => m.type === 'render')?.payload.widgets
            .find((w) => w.name === 'button').path;
        const rows = () => fontPanel._msgs.findLast((m) => m.type === 'select').payload.props;
        const row = (name) => rows().find((entry) => entry.name === name);
        const refresh = async () => {
            await fontPanel._receive({ type: 'refresh' });
            await new Promise((r) => setTimeout(r, 400));
            await fontPanel._receive({ type: 'select', path: pathToButton });
        };
        await fontPanel._receive({ type: 'select', path: pathToButton });
        check('Designer marks the inherited 15-point field without marking the whole font as explicitly set',
            row('font.pointsize').value === '15' && row('font.pointsize').modified && row('font.pointsize').resettable
            && !row('font').modified && row('text').resettable);
        check('the button hides window-only and non-designable properties and disables checked',
            ['windowIcon', 'windowIconText', 'windowTitle', 'windowOpacity', 'windowFilePath', 'windowModified',
                'windowModality', 'visible', 'x', 'width'].every((name) => !row(name))
            && row('checked').disabled && !row('checked').editable);
        const beforeReset = docTexts.get(ui);
        await fontPanel._receive({ type: 'resetProp', path: pathToButton, name: 'font.pointsize' });
        check('resetting an inherited field preserves its value without writing an override',
            docTexts.get(ui) === beforeReset && row('font.pointsize').value === '15' && row('font.pointsize').modified);
        await fontPanel._receive({ type: 'select', path: [] });
        check('the form exposes its title, icon, opacity and modality but not windowIconText',
            ['windowTitle', 'windowIcon', 'windowOpacity', 'windowModality', 'windowFilePath'].every((name) => row(name))
            && !row('windowIconText') && row('geometry.x').disabled && row('geometry.width').editable);
        await fontPanel._receive({ type: 'select', path: pathToButton });
        await fontPanel._receive({ type: 'setProp', path: pathToButton, prop: 'font', field: 'bold', kind: 'bool', value: 'true' });
        await refresh();
        const buttonXml = () => uiXml.indexUi(uiXml.parseXml(docTexts.get(ui) ?? fs.readFileSync(ui, 'utf8'))).widgets.get('button')[0];
        check('setting bold preserves the inherited size with a global stylesheet',
            row('font.pointsize').value === '15' && row('font.pointsize').resettable
            && row('font.bold').value === 'true' && row('font.bold').resettable
            && buttonXml().props.get('font').node.children[0].children.map((n) => n.tag).join() === 'bold');
        await fontPanel._receive({ type: 'setProp', path: pathToButton, prop: 'font', field: 'italic', kind: 'bool', value: 'true' });
        await refresh();
        await fontPanel._receive({ type: 'resetProp', path: pathToButton, name: 'font.bold' });
        await refresh();
        check('resetting bold restores inheritance and keeps italic', row('font.bold').value === 'false'
            && !row('font.bold').modified && row('font.italic').modified && row('font.pointsize').value === '15');
        await fontPanel._receive({ type: 'setProp', path: pathToButton, prop: 'font', field: 'pointsize', kind: 'number', value: '18' });
        await refresh();
        check('explicit 18-point size overrides the parent', row('font.pointsize').value === '18');
        await fontPanel._receive({ type: 'resetProp', path: pathToButton, name: 'font.pointsize' });
        await refresh();
        check('reset of an explicit point size returns to 15 and leaves the inherited field highlighted',
            row('font.pointsize').value === '15' && row('font.pointsize').modified
            && row('font.italic').modified && !buttonXml().props.get('font').node.children[0].children.some((n) => n.tag === 'pointsize'));
        await fontPanel._receive({ type: 'resetProp', path: pathToButton, name: 'font' });
        await fontPanel._receive({ type: 'resetProp', path: pathToButton, name: 'text' });
        await refresh();
        check('resetting the font and text removes their explicit XML overrides', !buttonXml().props.has('font')
            && !buttonXml().props.has('text') && !row('font').modified && row('text').value === '');
        fontPanel.dispose();
        config['qtDesigner.styleSheet'] = '';
    }

    // -------------------------------------------- preview look (style / font / qss)
    {
        check('the renderer reported the effective style', typeof render.payload.style === 'string'
            && render.payload.style.length > 0, render.payload.style);
        const style = render.payload.availableStyles?.find((name) =>
            name.toLowerCase() !== render.payload.style.toLowerCase()) ?? render.payload.style;
        config['qtDesigner.style'] = style;
        config['qtDesigner.font'] = 'Sans,15';
        messages.length = 0;
        await panel._receive({ type: 'refresh' });
        await new Promise((r) => setTimeout(r, 600));
        const styled = messages.filter((m) => m.type === 'render').pop();
        check('setting qtDesigner.style switches the preview style',
            !!styled && styled.payload.style.toLowerCase() === style.toLowerCase(),
            styled ? String(styled.payload.style) : 'no render');
        check('setting qtDesigner.font switches the font too',
            !!styled && /Sans,15/.test(String(styled.payload.font)),
            styled ? String(styled.payload.font) : 'no render');
        config['qtDesigner.style'] = '';
        config['qtDesigner.font'] = '';
        await panel._receive({ type: 'refresh' });
        await new Promise((r) => setTimeout(r, 600));
    }

    // ---------------------------------------------- inline global style sheet (no .qss file)
    {
        config['qtDesigner.styleSheet'] = 'QPushButton { color: rgb(200, 0, 0); }';
        messages.length = 0;
        await panel._receive({ type: 'refresh' });
        await new Promise((r) => setTimeout(r, 600));
        const inlined = messages.filter((m) => m.type === 'render').pop();
        check('qtDesigner.styleSheet takes the sheet text itself, not only a path',
            !!inlined && inlined.payload.styleSheet === true,
            inlined ? String(inlined.payload.styleSheet) : 'no render');
        check('the inline sheet is written to a temp file the helper can open',
            logs.some((l) => l.includes('inline style sheet written to')));
        config['qtDesigner.styleSheet'] = 'there-is-no-such-file.qss';
        messages.length = 0;
        await panel._receive({ type: 'refresh' });
        await new Promise((r) => setTimeout(r, 600));
        const missing = messages.filter((m) => m.type === 'render').pop();
        check('a path that does not exist is still reported and skipped',
            !!missing && missing.payload.styleSheet === false
            && logs.some((l) => l.includes('style sheet not found')));
        config['qtDesigner.styleSheet'] = '';
        await panel._receive({ type: 'refresh' });
        await new Promise((r) => setTimeout(r, 600));
    }

    const styleOptions = render.payload.availableStyles || [];
    check('the style list comes from the Qt renderer', styleOptions.some((style) => /^fusion$/i.test(style)));
    messages.length = 0;
    const chosenStyle = styleOptions.find((style) => /^windows$/i.test(style)) || styleOptions[0];
    if (chosenStyle) {
        const otherDesigner = await openUi(peerPath);
        const peerRenderCount = otherDesigner._msgs.filter((m) => m.type === 'render').length;
        await panel._receive({ type: 'setPreviewStyle', style: chosenStyle.toLowerCase() });
        await new Promise((resolve) => setTimeout(resolve, 500));
        check('choosing a style refreshes the preview without saving a setting', config['qtDesigner.style'] === ''
            && messages.some((m) => m.type === 'render' && m.payload.configuredStyle === chosenStyle
                && m.payload.style.toLowerCase() === chosenStyle.toLowerCase()));
        check('changing the preview style leaves the other designer alone',
            otherDesigner._msgs.filter((m) => m.type === 'render').length === peerRenderCount);
        config['qtDesigner.style'] = 'fusion';
        await panel._receive({ type: 'setPreviewStyle', style: '' });
        check('selecting system default overrides the configured style only for this designer',
            config['qtDesigner.style'] === 'fusion'
            && panel._msgs.findLast((m) => m.type === 'render')?.payload.configuredStyle === '');
        config['qtDesigner.style'] = '';
        otherDesigner.dispose();
    }

    // ------------------------------------------------ resident renderer (drag performance)
    {
        check('the resident renderer is used (no Qt startup per frame)',
            logs.some((l) => l.includes('resident renderer started')),
            logs.filter((l) => l.includes('[render]')).slice(-3).join(' / '));
        const countStarts = () => logs.filter((l) => l.includes('resident renderer started')).length;
        const beforeStarts = countStarts();
        for (let i = 0; i < 3; i++) { await panel._receive({ type: 'refresh' }); }
        await new Promise((r) => setTimeout(r, 400));
        check('consecutive renders reuse the same process (no restarts)',
            countStarts() === beforeStarts, `${beforeStarts} → ${countStarts()}`);
    }

    // ---------------------------------------------------- Esc clears the selection
    {
        messages.length = 0;
        await panel._receive({ type: 'select', path: btn.path });
        check('hasSelection = true after selecting', contextKeys['qtui.hasSelection'] === true,
            JSON.stringify(contextKeys['qtui.hasSelection']));
        await panel._receive({ type: 'clearSelection' });
        check('hasSelection = false after Esc',
            contextKeys['qtui.hasSelection'] === false,
            JSON.stringify(contextKeys['qtui.hasSelection']));
        // the selection is needed later, restore it
        await panel._receive({ type: 'select', path: btn.path });
    }

    // --------------------------------------- context menu / delete / double-click edit
    {
        const editPath = path.join(os.tmpdir(), 'qtui-menu-test.ui');
        fs.copyFileSync(sampleUi, editPath);
        const menuPanel = await openUi(editPath);
        const r0 = menuPanel._msgs.filter((m) => m.type === 'render').pop();
        const target = r0 && r0.payload.widgets.find((w) => w.name === 'btn_ok_');
        check('a copy was opened for the delete test', !!target);
        if (target) {
            messages.length = 0;
            await menuPanel._receive({ type: 'contextMenu', path: target.path, paths: [target.path] });
            const menu = messages.find((m) => m.type === 'menu');
            check('the context menu returns items', !!menu && Array.isArray(menu.items));
            if (menu) {
                const byId = (id) => menu.items.find((i) => i.id === id);
                check('"Edit text" is available on a button', !!byId('editText') && byId('editText').enabled);
                check('"Go to source" is available', !!byId('reveal') && byId('reveal').enabled);
                check('"Delete widget" is available', !!byId('delete') && byId('delete').enabled);
                check('the menu has a separator', menu.items.some((i) => i.sep));
                check('the menu has "Properties"', !!byId('props') && byId('props').enabled);
                check('Cut, Copy, and Paste are grouped together in Qt Designer order',
                    menu.items.slice(menu.items.indexOf(byId('cut')), menu.items.indexOf(byId('cut')) + 3)
                        .map(i => i.id).join(',') === 'cut,copy,paste'
                    && byId('cut').enabled && byId('copy').enabled && !byId('paste').enabled);
            }

            messages.length = 0;
            await menuPanel._receive({ type: 'contextMenu', path: [], paths: [[]] });
            const rootMenu = messages.find((m) => m.type === 'menu');
            check('the root menu has no "Delete"',
                !!rootMenu && !rootMenu.items.some((i) => i.id === 'delete'));

            const act = (id, p) => menuPanel._receive({ type: 'menuAction', id, path: p, paths: [p] });
            const beforeClipboard = docTexts.get(editPath) ?? fs.readFileSync(editPath, 'utf8');
            await act('copy', target.path);
            check('Copy leaves the form intact and writes a Qt Designer widget fragment',
                (docTexts.get(editPath) ?? beforeClipboard) === beforeClipboard
                && clipboardText.includes('<widget name="__qt_fake_top_level">') && clipboardText.includes('name="btn_ok_"'));
            await menuPanel._receive({ type: 'contextMenu', path: [], paths: [[]] });
            check('Paste is enabled on the form after Copy',
                menuPanel._msgs.findLast(m => m.type === 'menu')?.items.find(i => i.id === 'paste')?.enabled);
            await act('paste', []);
            check('Paste preserves the contents and assigns a unique object name',
                uiXml.indexUi(uiXml.parseXml(docTexts.get(editPath))).widgets.get('btn_ok__2')?.[0]?.props.get('text')?.value === 'OK');
            await menuPanel._receive({ type: 'undo' });
            check('one undo reverses Paste', docTexts.get(editPath) === beforeClipboard);
            await menuPanel._receive({ type: 'refresh' });
            await act('cut', target.path);
            check('Cut removes the widget and keeps it on the clipboard',
                !uiXml.indexUi(uiXml.parseXml(docTexts.get(editPath))).widgets.has('btn_ok_') && clipboardText.includes('name="btn_ok_"'));
            await act('paste', []);
            check('Paste after Cut restores the original name',
                uiXml.indexUi(uiXml.parseXml(docTexts.get(editPath))).widgets.has('btn_ok_'));
            await menuPanel._receive({ type: 'undo' });
            await menuPanel._receive({ type: 'undo' });
            await menuPanel._receive({ type: 'refresh' });
            clipboardText = '';

            messages.length = 0;
            await menuPanel._receive({ type: 'editText', path: target.path });
            const te = messages.find((m) => m.type === 'textEdit');
            check('double-clicking a button returns textEdit', !!te && te.value === 'OK',
                te ? String(te.value) : 'none');
            check('the button editor is centred (matches the text in the widget)',
                !!te && te.align === 'center', te ? String(te.align) : 'none');
            check('the edit target carries the property name', !!te && te.prop === 'text' && te.isAttribute === false,
                te ? `${te.prop}/${te.isAttribute}` : 'none');

            const before = docTexts.get(editPath) ?? fs.readFileSync(editPath, 'utf8');
            await menuPanel._receive({ type: 'deleteWidget', paths: [target.path] });
            const after = docTexts.get(editPath);
            check('the widget is gone from the file',
                !!after && !after.includes('name="btn_ok_"'));
            check('the widget count went down by one',
                !!after && uiXml.indexUi(uiXml.parseXml(after)).ordered.length
                    === uiXml.indexUi(uiXml.parseXml(before)).ordered.length - 1);
            check('the other widgets are still there',
                !!after && after.includes('name="btn_cancel_"'));
            check('the XML still parses after deleting', !!after && !!uiXml.parseXml(after));
        }
        menuPanel.dispose();
        try { fs.unlinkSync(editPath); } catch { /* ignore */ }
    }

    // ------------------------------- paste follows Qt Designer's formwindow.cpp placement rules
    // The group's bounding box moves to the grid-snapped mouse point, is shifted diagonally while
    // its bottom-right corner sits on a visible child, and is never clamped into the container.
    {
        const pastePath = path.join(os.tmpdir(), 'qtui-paste-placement.ui');
        fs.writeFileSync(pastePath, '<?xml version="1.0" encoding="UTF-8"?>\n<ui version="4.0"><class>PasteForm</class>'
            + '<widget class="QWidget" name="PasteForm">\n'
            + ' <property name="geometry"><rect><x>0</x><y>0</y><width>400</width><height>300</height></rect></property>\n'
            + ' <widget class="QPushButton" name="src"><property name="geometry">'
            + '<rect><x>10</x><y>20</y><width>40</width><height>20</height></rect></property>'
            + '<property name="text"><string>A</string></property></widget>\n'
            + ' <widget class="QPushButton" name="other"><property name="geometry">'
            + '<rect><x>200</x><y>200</y><width>40</width><height>20</height></rect></property></widget>\n'
            + '</widget></ui>\n');
        const pastePanel = await openUi(pastePath);
        const frame0 = pastePanel._msgs.filter((m) => m.type === 'render').pop();
        const src = frame0 && frame0.payload.widgets.find((w) => w.name === 'src');
        const other = frame0 && frame0.payload.widgets.find((w) => w.name === 'other');
        check('the paste fixture rendered', !!src && !!other);
        const docText = () => docTexts.get(pastePath) ?? fs.readFileSync(pastePath, 'utf8');
        const geomOf = (name) => uiXml.indexUi(uiXml.parseXml(docText())).widgets.get(name)?.[0]
            ?.props.get('geometry')?.value;
        const waitFrame = async (from, accept) => {
            for (let i = 0; i < 400; i++) {
                const frame = pastePanel._msgs.filter((m) => m.type === 'render').slice(from).pop();
                if (frame && accept(frame)) { return frame; }
                await new Promise((r) => setTimeout(r, 25));
            }
            return undefined;
        };
        const waitMsg = async (type, from) => {
            for (let i = 0; i < 200; i++) {
                const msg = pastePanel._msgs.filter((m) => m.type === type).slice(from).pop();
                if (msg) { return msg; }
                await new Promise((r) => setTimeout(r, 25));
            }
            return undefined;
        };
        if (src && other) {
            // one widget: the group lands on the snapped point and becomes the selection
            await pastePanel._receive({ type: 'menuAction', id: 'copy', path: src.path, paths: [src.path] });
            const renders = pastePanel._msgs.filter((m) => m.type === 'render').length;
            const selects = pastePanel._msgs.filter((m) => m.type === 'select').length;
            await pastePanel._receive({
                type: 'menuAction', id: 'paste', path: [], paths: [[]],
                point: { x: 133, y: 47 }, selectionEpoch: 3,
            });
            const frame = await waitFrame(renders, (m) => !!m.payload.pasteSelection);
            check('the frame that carries the pasted widget reports the paste selection', !!frame);
            check('the pasted widget lands on the grid-snapped mouse point (133,47 -> 130,50)',
                geomOf('src_2') === '130,50,40,20', String(geomOf('src_2')));
            const pasted = frame && frame.payload.widgets.find((w) => w.name === 'src_2');
            check('the paste selection names the inserted widget, not its parent',
                !!pasted && JSON.stringify(frame.payload.pasteSelection.paths) === JSON.stringify([pasted.path]));
            check('the paste selection carries the client selection epoch',
                frame?.payload.pasteSelection?.selectionEpoch === 3,
                String(frame?.payload.pasteSelection?.selectionEpoch));
            const selected = await waitMsg('select', selects);
            check('the pasted widget is selected in canvas, tree and properties',
                !!pasted && JSON.stringify(selected?.payload?.path) === JSON.stringify(pasted.path),
                JSON.stringify(selected?.payload?.path));
            await pastePanel._receive({ type: 'refresh' });
            const later = pastePanel._msgs.filter((m) => m.type === 'render').pop();
            check('the paste selection is a one-shot (no later frame repeats it)',
                !later?.payload?.pasteSelection);

            // two widgets: both are selected, the relative geometry of the group is kept
            await pastePanel._receive({
                type: 'menuAction', id: 'copy', path: src.path, paths: [src.path, other.path],
            });
            const renders2 = pastePanel._msgs.filter((m) => m.type === 'render').length;
            const many = pastePanel._msgs.filter((m) => m.type === 'selectMany').length;
            await pastePanel._receive({
                type: 'menuAction', id: 'paste', path: [], paths: [[]],
                point: { x: 0, y: 0 }, selectionEpoch: 4,
            });
            const frame2 = await waitFrame(renders2, (m) => (m.payload.pasteSelection?.paths.length ?? 0) === 2);
            check('pasting two widgets selects both of them', !!frame2);
            check('the pasted group keeps the relative geometry of the clipboard',
                geomOf('src_3') === '0,0,40,20' && geomOf('other_2') === '190,180,40,20',
                `${geomOf('src_3')} / ${geomOf('other_2')}`);
            const selectedMany = await waitMsg('selectMany', many);
            check('the multi-selection reaches the properties panel',
                (selectedMany?.payload?.paths ?? []).length === 2,
                JSON.stringify(selectedMany?.payload?.paths));
            // a click after the paste request wins over the pending paste selection
            const renders3 = pastePanel._msgs.filter((m) => m.type === 'render').length;
            const selects3 = pastePanel._msgs.filter((m) => m.type === 'select').length;
            await pastePanel._receive({ type: 'menuAction', id: 'paste', path: [], paths: [[]], selectionEpoch: 5 });
            await pastePanel._receive({ type: 'select', path: other.path, selectionEpoch: 6 });
            await waitFrame(renders3, (m) => m.payload.widgets.some((w) => w.name === 'src_4'));
            const afterClick = await waitMsg('select', selects3);
            check('a click after the paste request is not overwritten by the paste selection',
                JSON.stringify(afterClick?.payload?.path) === JSON.stringify(other.path),
                JSON.stringify(afterClick?.payload?.path));
        }
        pastePanel.dispose();
        try { fs.unlinkSync(pastePath); } catch { /* ignore */ }

        // a form whose root has a layout: Qt Designer refuses the free paste with a hint
        const laidOutPath = path.join(os.tmpdir(), 'qtui-paste-layout.ui');
        fs.writeFileSync(laidOutPath, '<?xml version="1.0" encoding="UTF-8"?>\n<ui version="4.0"><class>LaidOut</class>'
            + '<widget class="QWidget" name="LaidOut">'
            + '<property name="geometry"><rect><x>0</x><y>0</y><width>300</width><height>200</height></rect></property>'
            + '<layout class="QVBoxLayout" name="vbox"><item><widget class="QPushButton" name="only"/></item></layout>'
            + '</widget></ui>\n');
        const laidOutPanel = await openUi(laidOutPath);
        const laidOutBefore = docTexts.get(laidOutPath) ?? fs.readFileSync(laidOutPath, 'utf8');
        state.status = null;
        await laidOutPanel._receive({
            type: 'menuAction', id: 'paste', path: [], paths: [[]], point: { x: 10, y: 10 },
        });
        check('a form whose root has a layout refuses the free paste',
            (docTexts.get(laidOutPath) ?? fs.readFileSync(laidOutPath, 'utf8')) === laidOutBefore);
        check('the refusal is a non-blocking hint (status bar, no modal dialog)',
            String(state.status ?? '').includes('no free space to paste into'), String(state.status));
        laidOutPanel.dispose();
        try { fs.unlinkSync(laidOutPath); } catch { /* ignore */ }
    }

    {
        // Qt Designer's widget task menu: "Change into" and "Promote to" (and "Go to base class")
        const fixture = path.join(storageDir, 'morph-promote.ui');
        fs.writeFileSync(fixture, '<?xml version="1.0" encoding="UTF-8"?>\n<ui version="4.0"><class>MorphForm</class>'
            + '<widget class="QWidget" name="MorphForm"><property name="geometry"><rect><x>0</x><y>0</y>'
            + '<width>300</width><height>200</height></rect></property>'
            + '<widget class="QPushButton" name="ok"><property name="geometry"><rect><x>10</x><y>10</y>'
            + '<width>80</width><height>30</height></rect></property>'
            + '<property name="text"><string>OK</string></property></widget>'
            + '</widget><customwidgets><customwidget><class>MyButton</class><extends>QPushButton</extends>'
            + '<header>mybutton.h</header></customwidget></customwidgets></ui>\n');
        const panel = await openUi(fixture);
        const clsOf = (name) => uiXml.indexUi(uiXml.parseXml(docTexts.get(fixture) ?? '')).widgets.get(name)?.[0]?.cls;
        const settle = async () => { await new Promise((r) => setTimeout(r, 450)); await panel._receive({ type: 'refresh' }); };
        const openMenu = async () => {
            const path = panel._msgs.findLast((m) => m.type === 'render')?.payload.widgets.find((w) => w.name === 'ok')?.path;
            await panel._receive({ type: 'contextMenu', path, paths: [path] });
            return panel._msgs.findLast((m) => m.type === 'menu')?.items ?? [];
        };
        const act = async (id) => {
            const path = panel._msgs.findLast((m) => m.type === 'render')?.payload.widgets.find((w) => w.name === 'ok')?.path;
            await panel._receive({ type: 'menuAction', id, path, paths: [path] });
            await settle();
        };
        let items = await openMenu();
        const morph = items.find((item) => item.id === 'morphMenu');
        const promote = items.find((item) => item.id === 'promoteMenu');
        check('the widget menu offers Change into and Promote to', !!morph && !!promote,
            JSON.stringify(items.map((item) => item.id)));
        check('Change into lists Qt classes for a button',
            !!morph?.items?.some((item) => item.id === 'morph:QToolButton'));
        check('Promote to lists the custom widget of the form and the dialog entry',
            !!promote?.items?.some((item) => item.id === 'promote:MyButton')
            && !!promote.items.some((item) => item.id === 'promoteCustom'));
        await act('promote:MyButton');
        check('Promote to rewrites the class and keeps the object name', clsOf('ok') === 'MyButton');
        items = await openMenu();
        check('a promoted widget offers Go to base class instead of the submenus',
            items.some((item) => item.id === 'demote')
            && !items.some((item) => item.id === 'morphMenu'));
        await act('demote');
        check('Go to base class restores the Qt class', clsOf('ok') === 'QPushButton');
        await openMenu();
        await act('morph:QToolButton');
        check('Change into rewrites the class and keeps the object name', clsOf('ok') === 'QToolButton');
        panel.dispose();
    }

    {
        // The pointer picks the paste container: pasting over another widget must not fall back
        // to the selected widget's container (which put the copy at that container's origin).
        const fixture = path.join(storageDir, 'paste-pointer.ui');
        fs.writeFileSync(fixture, '<?xml version="1.0" encoding="UTF-8"?>\n<ui version="4.0"><class>PointerForm</class>'
            + '<widget class="QWidget" name="PointerForm"><property name="geometry"><rect><x>0</x><y>0</y>'
            + '<width>400</width><height>300</height></rect></property>'
            + '<widget class="QGroupBox" name="box"><property name="geometry"><rect><x>50</x><y>60</y>'
            + '<width>150</width><height>100</height></rect></property>'
            + '<widget class="QPushButton" name="ok"><property name="geometry"><rect><x>10</x><y>10</y>'
            + '<width>80</width><height>30</height></rect></property>'
            + '<property name="text"><string>OK</string></property></widget></widget></widget></ui>\n');
        const panel = await openUi(fixture);
        const pathOf = (name) => panel._msgs.findLast((m) => m.type === 'render')
            ?.payload.widgets.find((w) => w.name === name)?.path;
        const geom = (name) => uiXml.indexUi(uiXml.parseXml(docTexts.get(fixture) ?? ''))
            .widgets.get(name)?.[0]?.props.get('geometry')?.value;
        const paste = async (point) => {
            await panel._receive({ type: 'menuAction', id: 'paste', path: pathOf('ok'),
                paths: [pathOf('ok')], point });
            await new Promise((r) => setTimeout(r, 450));
            await panel._receive({ type: 'refresh' });
        };
        await panel._receive({ type: 'menuAction', id: 'copy', path: pathOf('ok'), paths: [pathOf('ok')] });
        // the pointer is on the form background, away from the copied button's group box
        await paste({ x: 200, y: 200 });
        check('a paste with the pointer outside the selected container lands at the pointer',
            geom('ok_2') === '200,200,80,30', geom('ok_2'));
        // the pointer is over the group box (and over its button): the copy goes into that box
        await paste({ x: 120, y: 90 });
        check('a paste with the pointer over another container uses that container',
            geom('ok_3') === '70,30,80,30', geom('ok_3'));
        // the pointer is over the copied button inside the box, so the group's bottom-right
        // corner would sit on that button: Qt's shift loop pushes the group diagonally by the
        // grid, which moves it away from the pointer. A paste at the pointer must stay there.
        await paste({ x: 60, y: 70 });
        check('a paste at the pointer inside a container stays at the pointer (no diagonal shift)',
            geom('ok_4') === '10,10,80,30', geom('ok_4'));
        panel.dispose();
    }

    // ------------------------------- resource editor: create, attach, edit, detach and refresh
    {
        const dir = fs.mkdtempSync(path.join(storageDir, 'qrc-edit-'));
        const file = path.join(dir, 'resources.qrc');
        const image = path.join(dir, 'logo.png');
        const plainFile = path.join(dir, 'readme.txt');
        const uiFile = path.join(dir, 'form.ui');
        const otherFile = path.join(dir, 'other.ui');
        const source = '<ui version="4.0"><class>ResourceForm</class><widget class="QLabel" name="ResourceForm">'
            + '<property name="geometry"><rect><x>0</x><y>0</y><width>120</width><height>80</height></rect></property>'
            + '<property name="pixmap"><pixmap>:/logo.png</pixmap></property></widget></ui>';
        fs.writeFileSync(uiFile, source);
        fs.writeFileSync(otherFile, uiXml.includeUiResource(source, uiXml.parseXml(source), 'resources.qrc'));
        fs.copyFileSync(path.join(__dirname, '..', 'media', 'icon.png'), image);
        fs.writeFileSync(plainFile, 'not an image');
        const panel = await openUi(uiFile);
        const window = vscodeStub.window;
        const workspace = vscodeStub.workspace;
        const originalWindow = { ...window };
        const originalOpen = workspace.openTextDocument;
        const qrc = makeUri(file);
        let liveDoc;
        workspace.openTextDocument = async (uri) => {
            if (uri.fsPath !== file) { return originalOpen(uri); }
            if (!fs.existsSync(file)) { throw new Error('resource file missing'); }
            return liveDoc ??= {
                uri, get isDirty() { return dirtyFiles.has(file); }, get version() { return 1 + revisions; },
                getText: () => makeDoc(uri).getText(), positionAt: (offset) => makeDoc(uri).positionAt(offset),
                save: async () => {
                    fs.writeFileSync(file, docTexts.get(file)); dirtyFiles.delete(file);
                    for (const cb of saveListeners) { cb(liveDoc); }
                    return true;
                },
            };
        };
        let revisions = 0;
        const revision = (event) => { if (event.document.uri.fsPath === file) { revisions++; } };
        changeListeners.push(revision);
        workspace.textDocuments = [makeDoc(makeUri(uiFile)), makeDoc(makeUri(otherFile))];
        const warnings = [];
        let confirm = false;
        window.showWarningMessage = async (message, options, action) => {
            warnings.push([message, options?.detail]); return confirm ? action : undefined;
        };
        window.showSaveDialog = async () => qrc;
        window.showOpenDialog = async (options) => options.canSelectMany ? [makeUri(image), makeUri(plainFile)] : [qrc];
        const resourceLists = new Map();
        const run = async (...labels) => {
            window.showQuickPick = async (items, opts) => {
                if (items.some((item) => item.label === ':/logo.png')) { resourceLists.set(opts.title, items); }
                if (!labels.length) { return undefined; }
                const label = labels.shift();
                const selected = items.find((item) => item.label === label);
                if (!selected) { throw new Error('Missing resource action: ' + label); }
                return opts.canPickMany ? [selected] : selected;
            };
            await panel._receive({ type: 'openResources' });
        };
        let other;
        const frameCount = (p) => p._msgs.filter((m) => m.type === 'render').length;
        const lastFrame = (p) => p._msgs.findLast((m) => m.type === 'render')?.payload;
        try {
            await run('New Resource Collection…', 'Add Form Reference');
            const manifest = () => fs.readFileSync(file, 'utf8');
            check('the resource editor creates Qt XML and links it to the form', fs.existsSync(file)
                && manifest().startsWith('<!DOCTYPE RCC>') && docTexts.get(uiFile)?.includes('location="resources.qrc"'));
            other = await openUi(otherFile);
            await panel._receive({ type: 'refresh' });
            const before = [panel, other].map(lastFrame);
            const counts = [panel, other].map(frameCount);
            await run('resources.qrc', '/', 'Add Files…');
            for (let i = 0; i < 240 && [panel, other].some((p, at) => frameCount(p) <= counts[at]
                || lastFrame(p)?.png === before[at]?.png); i++) {
                await new Promise((r) => setTimeout(r, 25));
            }
            check('adding a file saves the QRC and updates both linked Qt previews', manifest().includes('<file>logo.png</file>')
                && [panel, other].every((p, at) => frameCount(p) > counts[at]
                    && !!lastFrame(p)?.png && lastFrame(p).png !== before[at]?.png));
            const populated = manifest();
            await run('New Resource Collection…');
            check('creating a QRC cannot overwrite an existing collection', manifest() === populated);
            await run('resources.qrc', '/', 'Edit File Alias…');
            await run('resources.qrc', '/', 'Copy Resource Path…');
            await run('resources.qrc', '/', 'Remove Files…', ':/logo.png');
            check('all resource file lists show images from their original file paths but skip non-images',
                ['Choose a File to Edit', 'Copy Resource Path', 'Remove Resource Entries'].every((title) => {
                    const rows = resourceLists.get(title);
                    return rows?.find((row) => row.label === ':/logo.png')?.iconPath?.fsPath === image
                        && rows.some((row) => row.label === ':/readme.txt' && !row.iconPath);
                }));
            check('canceling removal lists open references and preserves the QRC', manifest() === populated
                && warnings.some(([, detail]) => detail?.includes('form.ui') && detail.includes(':/logo.png')));
            confirm = true;
            await run('resources.qrc', 'Remove Form Reference…');
            check('unlinking only changes the current UI, not the collection or other UI', manifest() === populated
                && !docTexts.get(uiFile)?.includes('location="resources.qrc"') && fs.readFileSync(otherFile, 'utf8').includes('resources.qrc'));
            await run('Open Resource Collection…', '/', 'Remove Files…', ':/logo.png');
            check('confirming removal deletes the entry but not the file on disk',
                !manifest().includes('<file>logo.png</file>') && manifest().includes('<file>readme.txt</file>') && fs.existsSync(image));
        } finally {
            Object.assign(window, originalWindow);
            delete window.showSaveDialog;
            delete window.showOpenDialog;
            workspace.openTextDocument = originalOpen;
            delete workspace.textDocuments;
            changeListeners.splice(changeListeners.indexOf(revision), 1);
            other?.dispose();
            panel.dispose();
        }
    }

    // ------------------------ deleting a big widget (a whole QTabWidget) must not hit the size guard
    // a 5-page QTabWidget is most of the file, deleting it legitimately shrinks the file a lot;
    // the old "abort when the delta exceeds 50%" guard blocked that normal delete.
    {
        const bigPath = path.join(os.tmpdir(), 'qtui-delete-tab.ui');
        fs.copyFileSync(path.join(projectRoot, 'TabbedForm.ui'), bigPath);
        const bigPanel = await openUi(bigPath);
        const rb = bigPanel._msgs.filter((m) => m.type === 'render').pop();
        const tw = rb && rb.payload.widgets.find((w) => w.cls === 'QTabWidget');
        check('a copy with a big QTabWidget was opened', !!tw);
        if (tw) {
            const beforeText = docTexts.get(bigPath) ?? fs.readFileSync(bigPath, 'utf8');
            const beforeIdx = uiXml.indexUi(uiXml.parseXml(beforeText));
            const inTab = (w) => w.path.length > tw.path.length
                && w.path.slice(0, tw.path.length).join('.') === tw.path.join('.')
                && !w.internal;
            const pages = rb.payload.widgets.filter(inTab).length;
            bigPanel._msgs.length = 0;
            await bigPanel._receive({ type: 'deleteWidget', paths: [tw.path] });
            const afterText = docTexts.get(bigPath) ?? fs.readFileSync(bigPath, 'utf8');
            check('the whole QTabWidget is deleted (the huge shrink is allowed)',
                afterText.length < beforeText.length * 0.5,
                `${beforeText.length} → ${afterText.length}`);
            check('the file no longer has a tabWidget', !afterText.includes('name="tabWidget"'));
            check('all pages (children) are deleted with it',
                !afterText.includes('name="page4"') && !afterText.includes('name="page5"'),
                'Expected the last two fixture pages to be deleted');
            check('the zorder reference is gone too',
                !afterText.includes('<zorder>tabWidget</zorder>'));
            const afterIdx = uiXml.indexUi(uiXml.parseXml(afterText));
            check('no other widget was lost (only it and its children)',
                afterIdx.ordered.length === beforeIdx.ordered.length - 1 - pages,
                `${beforeIdx.ordered.length} - 1 - ${pages} = ${afterIdx.ordered.length}`);
            check('the XML still parses after deleting',
                !!afterIdx.ordered.length && afterText.trim().endsWith('</ui>'));
        }
        bigPanel.dispose();
        try { fs.unlinkSync(bigPath); } catch { /* ignore */ }
    }

    // ------------------- a parent and its children selected together: delete the parent only
    {
        const nestPath = path.join(os.tmpdir(), 'qtui-delete-nested.ui');
        fs.copyFileSync(path.join(projectRoot, 'TabbedForm.ui'), nestPath);
        const nestPanel = await openUi(nestPath);
        const rn = nestPanel._msgs.filter((m) => m.type === 'render').pop();
        const tw2 = rn && rn.payload.widgets.find((w) => w.cls === 'QTabWidget');
        const pageW = rn && rn.payload.widgets.find((w) => w.path.length === tw2.path.length + 2
            && w.path.slice(0, tw2.path.length).join('.') === tw2.path.join('.'));
        check('the tabWidget and one of its pages were found', !!tw2 && !!pageW);
        if (tw2 && pageW) {
            const beforeText = docTexts.get(nestPath) ?? fs.readFileSync(nestPath, 'utf8');
            const beforeIdx = uiXml.indexUi(uiXml.parseXml(beforeText));
            nestPanel._msgs.length = 0;
            // a rubber band easily selects both
            await nestPanel._receive({ type: 'deleteWidget', paths: [tw2.path, pageW.path] });
            const afterText = docTexts.get(nestPath) ?? fs.readFileSync(nestPath, 'utf8');
            const afterIdx = uiXml.indexUi(uiXml.parseXml(afterText));
            check('only the parent is deleted, the file stays intact',
                afterText.trim().endsWith('</ui>') && afterIdx.ordered.length > 0,
                `${beforeIdx.ordered.length} → ${afterIdx.ordered.length}`);
            check('no leftover tabWidget', !afterText.includes('name="tabWidget"'));
            check('the sibling widgets are still there',
                afterText.includes('name="btn_ok_"') && afterText.includes('name="btn_apply_"'));
        }
        nestPanel.dispose();
        try { fs.unlinkSync(nestPath); } catch { /* ignore */ }
    }

    // ------------------------------------------ item editing of a list widget (QComboBox)
    {
        const comboUi = path.join(os.tmpdir(), 'qtui-combo-test.ui');
        fs.copyFileSync(path.join(projectRoot, 'TabbedForm.ui'), comboUi);
        const comboPanel = await openUi(comboUi);
        const rc = comboPanel._msgs.filter((m) => m.type === 'render').pop();
        const cbb = rc && rc.payload.widgets.find((w) => w.cls === 'QComboBox');
        check('a QComboBox was found (degraded from FixtureComboBox)', !!cbb, cbb ? cbb.name : 'none');
        if (cbb) {
            comboPanel._msgs.length = 0;
            await comboPanel._receive({ type: 'select', path: cbb.path });
            const sel = comboPanel._msgs.find((m) => m.type === 'select');
            check('the selection payload carries the items',
                !!sel && Array.isArray(sel.payload.items) && sel.payload.items.length > 0,
                sel && sel.payload.items ? String(sel.payload.items.length) : 'none');
            const items0 = sel.payload.items.map((i) => i.text);
            const before = docTexts.get(comboUi) ?? fs.readFileSync(comboUi, 'utf8');

            // the context menu has "Edit items...", which pushes the items to the webview
            comboPanel._msgs.length = 0;
            await comboPanel._receive({ type: 'contextMenu', path: cbb.path, paths: [cbb.path] });
            const menu = comboPanel._msgs.find((m) => m.type === 'menu');
            const editItems = menu && menu.items.find((i) => i.id === 'editItems');
            check('the context menu has "Edit items..."', !!editItems && editItems.enabled,
                editItems ? editItems.label : 'none');
            check('a combo box menu has no "Edit text"',
                !!menu && !menu.items.some((i) => i.id === 'editText'),
                menu ? JSON.stringify(menu.items.map((i) => i.id)) : 'none');
            comboPanel._msgs.length = 0;
            await comboPanel._receive({ type: 'menuAction', id: 'editItems', path: cbb.path });
            const dlg = comboPanel._msgs.find((m) => m.type === 'itemsDialog');
            check('"Edit items..." pushes itemsDialog to the webview',
                !!dlg && Array.isArray(dlg.items) && dlg.items.length === items0.length,
                dlg ? String(dlg.items.length) : 'none');
            check('itemsDialog carries the path of this widget',
                !!dlg && dlg.path.join('.') === cbb.path.join('.'));
            // double-clicking a combo box means "edit items" too (it has no editable text)
            comboPanel._msgs.length = 0;
            await comboPanel._receive({ type: 'editText', path: cbb.path });
            const dbl = comboPanel._msgs.find((m) => m.type === 'itemsDialog');
            check('double-clicking a combo box opens the items dialog too', !!dbl && Array.isArray(dbl.items),
                JSON.stringify(comboPanel._msgs.map((m) => m.type)));

            await comboPanel._receive({
                type: 'itemOp', path: cbb.path, op: 'text', index: 0, text: '改过的选项',
            });
            const after1 = docTexts.get(comboUi);
            check('the item text was written back', !!after1 && after1.includes('<string>改过的选项</string>'));

            await comboPanel._receive({ type: 'itemOp', path: cbb.path, op: 'add', text: '新加的' });
            const after2 = docTexts.get(comboUi);
            check('the new item was written back', !!after2 && after2.includes('<string>新加的</string>'));

            await comboPanel._receive({ type: 'itemOp', path: cbb.path, op: 'remove', index: 0 });
            const after3 = docTexts.get(comboUi);
            check('the item was removed', !!after3 && !after3.includes('<string>改过的选项</string>'));
            check('the XML still parses and no widget was lost',
                !!after3 && uiXml.indexUi(uiXml.parseXml(after3)).ordered.length
                    === uiXml.indexUi(uiXml.parseXml(before)).ordered.length);

            await new Promise((r) => setTimeout(r, 600));
            const sel2 = comboPanel._msgs.filter((m) => m.type === 'select').pop();
            check('the item list is sent again after the edit (-1 +1 keeps the count)',
                !!sel2 && Array.isArray(sel2.payload.items)
                && sel2.payload.items.length === items0.length,
                sel2 && sel2.payload.items
                    ? JSON.stringify(sel2.payload.items.map((i) => i.text)) : 'none');

            // a plain widget carries no items
            const btnW = rc.payload.widgets.find((w) => w.cls === 'QPushButton');
            if (btnW) {
                comboPanel._msgs.length = 0;
                await comboPanel._receive({ type: 'select', path: btnW.path });
                const selB = comboPanel._msgs.find((m) => m.type === 'select');
                check('a plain widget carries no items', !!selB && selB.payload.items === undefined,
                    selB ? JSON.stringify(selB.payload.items) : 'none');
                comboPanel._msgs.length = 0;
                await comboPanel._receive({ type: 'contextMenu', path: btnW.path, paths: [btnW.path] });
                const menuB = comboPanel._msgs.find((m) => m.type === 'menu');
                const eiB = menuB && menuB.items.find((i) => i.id === 'editItems');
                check('a plain widget menu has no "Edit items"', !!menuB && !eiB,
                    menuB ? JSON.stringify(menuB.items.map((i) => i.id)) : 'none');
            }
        }
        comboPanel.dispose();
        try { fs.unlinkSync(comboUi); } catch { /* ignore */ }
    }

    // Item-view headers are stored as .ui attributes; QLabel buddy is a cstring property.
    {
        const ui = path.join(storageDir, 'DesignerProperties.ui');
        const rect = (x) => `<property name="geometry"><rect><x>${x}</x><y>10</y><width>90</width><height>60</height></rect></property>`;
        const control = (cls, name, x) => `<widget class="${cls}" name="${name}">${rect(x)}</widget>`;
        fs.writeFileSync(ui, '<ui version="4.0"><class>Form</class><widget class="QWidget" name="Form">'
            + '<property name="geometry"><rect><x>0</x><y>0</y><width>700</width><height>100</height></rect></property>'
            + control('QTableWidget', 'table1', 10) + control('QTableView', 'table2', 110)
            + control('QTreeView', 'tree1', 210) + control('QLabel', 'label1', 310)
            + control('QLineEdit', 'input1', 410) + control('QKeySequenceEdit', 'key1', 510)
            + control('QPushButton', 'button1', 610) + '</widget></ui>', 'utf8');
        const view = await openUi(ui);
        const widgets = view._msgs.findLast((m) => m.type === 'render')?.payload.widgets ?? [];
        const find = (name) => widgets.find((w) => w.name === name)?.path;
        const current = () => uiXml.indexUi(uiXml.parseXml(docTexts.get(ui) ?? fs.readFileSync(ui, 'utf8')));
        const select = async (target) => {
            await view._receive({ type: 'select', path: target });
            return view._msgs.findLast((m) => m.type === 'select')?.payload.props ?? [];
        };
        const table1 = find('table1');
        const table2 = find('table2');
        const prop = 'horizontalHeaderVisible';
        const row = (rows, name) => rows.find((p) => p.name === name);
        const rowOf = async (target, name) => row(await select(target), name);
        // Qt answers a property read asynchronously and render() is serialized: while a render is
        // busy a refresh only queues and returns early, so a select fired right after it still
        // reads the previous run state. Poll the observed value with a bounded wait instead of
        // sleeping a fixed time.
        const waitFor = async (read, accept) => {
            let seen = await read();
            for (let i = 0; i < 200 && !accept(seen); i++) {
                await new Promise((resolve) => setTimeout(resolve, 25));
                seen = await read();
            }
            return seen;
        };
        const settle = async (read, accept) => {
            await view._receive({ type: 'refresh' });
            return waitFor(read, accept);
        };
        const header = row(await select(table1), prop);
        check('table header exposes the native visibility in the Header group',
            header?.value === 'true' && header.editable && header.declaringClass === 'Header');
        check('tree header exposes its native size', row(await select(find('tree1')), 'headerDefaultSectionSize')?.editable);
        await view._receive({ type: 'setPropMany', paths: [table1, table2], prop, kind: 'bool', value: 'false' });
        check('batch header edit writes Qt UI attributes',
            ['table1', 'table2'].every((name) => current().widgets.get(name)?.[0].attrs.get(prop)?.value === 'false'));
        // Qt applies the edit and re-renders asynchronously: wait (bounded) for the value the
        // inspector actually reports instead of sleeping a fixed time and reading stale state.
        const hidden = await settle(() => rowOf(table1, prop), (r) => r?.value === 'false' && !!r.resettable);
        check('edited header visibility comes back from Qt and can be reset', hidden?.value === 'false' && hidden.resettable);
        await view._receive({ type: 'resetProp', path: table1, name: prop });
        check('header reset removes only the selected view attribute', !current().widgets.get('table1')?.[0].attrs.has(prop)
            && current().widgets.get('table2')?.[0].attrs.has(prop));
        const label = find('label1');
        const buddyRow = await waitFor(() => rowOf(label, 'buddy'), (r) => r?.kind === 'cstring');
        check('Label buddy is available before it is authored', buddyRow?.kind === 'cstring');
        await view._receive({ type: 'setProp', path: label, prop: 'buddy', kind: 'cstring', value: 'input1' });
        check('Label buddy writes a native Qt reference', current().widgets.get('label1')?.[0].props.get('buddy')?.value === 'input1');
        const key = find('key1');
        const button = find('button1');
        const keyRow = await waitFor(() => rowOf(key, 'keySequence'), (r) => !!r?.editable);
        const shortcutRow = await waitFor(() => rowOf(button, 'shortcut'), (r) => !!r?.editable);
        check('Designer key sequences can be edited through their portable string representation',
            !!keyRow?.editable && !!shortcutRow?.editable);
        await view._receive({ type: 'setProp', path: key, prop: 'keySequence', kind: 'string', value: 'Ctrl+K, Ctrl+C' });
        await view._receive({ type: 'setProp', path: button, prop: 'shortcut', kind: 'string', value: 'Alt+T' });
        const buddyBack = await settle(() => rowOf(label, 'buddy'), (r) => r?.value === 'input1');
        check('Label buddy resolves to the target after loading', buddyBack?.value === 'input1');
        const strokes = await settle(async () => ({
            key: row(await select(key), 'keySequence')?.value,
            shortcut: row(await select(button), 'shortcut')?.value,
        }), (v) => v.key === 'Ctrl+K, Ctrl+C' && v.shortcut === 'Alt+T');
        check('Qt reloads the multi-stroke key sequence and button shortcut',
            strokes.key === 'Ctrl+K, Ctrl+C' && strokes.shortcut === 'Alt+T');
        view.dispose();
    }

    // -------------------------------------- flag properties (alignment and friends)
    {
        const alignUi = path.join(os.tmpdir(), 'qtui-align-test.ui');
        fs.copyFileSync(sampleUi, alignUi);
        const alignPanel = await openUi(alignUi);
        const ra = alignPanel._msgs.filter((m) => m.type === 'render').pop();
        // SearchLineEdit degrades to QLineEdit, which has alignment (Qt::Alignment)
        const lab = ra && ra.payload.widgets.find((w) => w.cls === 'QLineEdit' && !w.internal);
        check('a QLineEdit was found (degraded from the custom SearchLineEdit)', !!lab, lab ? lab.name : 'none');
        if (lab) {
            alignPanel._msgs.length = 0;
            await alignPanel._receive({ type: 'select', path: lab.path });
            const selL = alignPanel._msgs.find((m) => m.type === 'select');
            const al = selL && selL.payload.props.find((r) => r.name === 'alignment');
            const alH = selL && selL.payload.props.find((r) => r.name === 'alignment.horizontal');
            const alV = selL && selL.payload.props.find((r) => r.name === 'alignment.vertical');
            check('alignment appears in the property table', !!al, selL ? String(selL.payload.props.length) : 'none');
            // split into tree sub-rows like Qt Designer: the parent shows the merged value read-only
            check('split into a horizontal and a vertical row', !!alH && !!alV);
            check('the parent row shows the merged value read-only',
                !!al && al.editable === false && /^Qt::Align\w+\|Qt::Align\w+$/.test(al.value),
                al ? `${al.editable} ${al.value}` : 'none');
            check('the sub-row writes alignment (not alignment.horizontal)',
                !!alH && alH.editable === true && alH.prop === 'alignment' && alH.kind === 'set',
                alH ? `${alH.prop}/${alH.kind}` : 'none');
            check('the sub-rows carry the tree indent and short name',
                !!alH && alH.indent === 1 && alH.label === 'horizontal'
                && !!alV && alV.label === 'vertical');
            check('4 horizontal directions / 4 vertical directions',
                !!alH && alH.options.length === 4 && !!alV && alV.options.length === 4,
                alH && alV ? `${alH.options.length}/${alV.options.length}` : 'none');
            check('the current value is one of the options (no stray entry)',
                !!alH && alH.options.indexOf(alH.value) >= 0
                && !!alV && alV.options.indexOf(alV.value) >= 0,
                alH && alV ? `${alH.value} / ${alV.value}` : 'none');
            check('values use the fully qualified Qt:: spelling (like <set> in the .ui)',
                !!alH && /^Qt::Align/.test(alH.value), alH ? alH.value : 'none');

            state.lastEdit = null;
            await alignPanel._receive({
                type: 'setProp', path: lab.path, prop: 'alignment', kind: 'set',
                value: 'Qt::AlignHCenter|Qt::AlignTop',
            });
            const after = state.lastEdit ? state.lastEdit.ops[0].text : null;
            check('alignment is written back as <set>',
                !!after && after.includes('<set>Qt::AlignHCenter|Qt::AlignTop</set>'),
                after ? after.slice(0, 60) : 'no edit');
            check('the XML still parses after writing', !!after && !!uiXml.parseXml(after));
        }
        alignPanel.dispose();
        try { fs.unlinkSync(alignUi); } catch { /* ignore */ }
    }

    // ------------------------------------------------ oversized files are rejected
    // a past bug turned a 2.3 KB .ui into 452 MB; parsing such a file freezes the extension host
    {
        const hugePath = path.join(os.tmpdir(), 'qtui-huge-test.ui');
        const big = '<?xml version="1.0"?>\n<ui version="4.0">\n'
            + ' <widget class="QWidget" name="w"/>\n'.repeat(200000)
            + '</ui>\n';
        fs.writeFileSync(hugePath, big, 'utf8');
        check('an oversized .ui was created', big.length > 4 * 1024 * 1024,
            `${(big.length / 1048576).toFixed(1)} MB`);
        messages.length = 0;
        const hugePanel = await openUi(hugePath);
        const hugeRender = messages.filter((m) => m.type === 'render'
            && String(m.payload && m.payload.fileName || '').includes('qtui-huge-test')).pop();
        check('the oversized file is rejected with an explanation',
            !!hugeRender && /MB/.test(String(hugeRender.payload.error)),
            hugeRender ? String(hugeRender.payload.error).slice(0, 60) : 'no render');
        check('an oversized file produces no widget tree',
            !!hugeRender && Array.isArray(hugeRender.payload.widgets)
            && hugeRender.payload.widgets.length === 0);
        check('an oversized file is not written', docTexts.get(hugePath) === undefined);
        hugePanel.dispose();
        try { fs.unlinkSync(hugePath); } catch { /* ignore */ }
    }

    // ------------------------------------- view state is not remembered per file
    // remembering selection/expansion/zoom per file is pointless and often restores a mess
    // wait for the in-flight render first: otherwise it pushes messages after dispose
    await new Promise((r) => setTimeout(r, 600));
    messages.length = 0;
    await panel._receive({ type: 'viewState', expanded: ['', '0'], zoom: 1.5, autoFit: false });
    await panel._receive({ type: 'select', path: btn.path });
    panel.dispose(); // close the tab

    messages.length = 0;
    const reopened = await openUi(sampleUi);
    const reopenRender = messages.filter((m) => m.type === 'render').pop();
    check('reopening does not restore the view state',
        !!reopenRender && reopenRender.payload.restore === undefined,
        reopenRender ? JSON.stringify(reopenRender.payload.restore) : 'no render');
    check('reopening does not restore the selection',
        !messages.some((m) => m.type === 'select'));

    // widgets inside a layout: the layout owns the position, a nudge must write nothing
    const layoutPath = (() => {
        const idx = uiXml.indexUi(uiXml.parseXml(docTexts.get(sampleUi) ?? fs.readFileSync(sampleUi, 'utf8')));
        const w = idx.ordered.find((x) => x.inLayout);
        return w ? w.name : undefined;
    })();
    if (layoutPath) {
        const target = reopenRender && reopenRender.payload.widgets
            .find((w) => w.name === layoutPath);
        if (target) {
            const beforeLayout = docTexts.get(sampleUi) ?? fs.readFileSync(sampleUi, 'utf8');
            await reopened._receive({ type: 'nudge', paths: [target.path], dx: 5, dy: 5 });
            check('nudging a widget inside a layout writes nothing',
                (docTexts.get(sampleUi) ?? fs.readFileSync(sampleUi, 'utf8')) === beforeLayout);
            check('nudging a widget inside a layout shows a hint',
                /layout/.test(String(state.status || '')), String(state.status));
        }
    }

    // after reopening the page can still be nudged
    messages.length = 0;
    await reopened._receive({ type: 'ready' });
    const btnReopened = (messages.filter((m) => m.type === 'render').pop() || { payload: {} })
        .payload.widgets.find((w) => w.name === 'btn_ok_');
    check('btn_ok_ is found after reopening', !!btnReopened);
    if (btnReopened) {
        const gReopen = geomOf('btn_ok_');
        await reopened._receive({ type: 'nudge', paths: [btnReopened.path], dx: 3, dy: -2 });
        const gAfterReopen = geomOf('btn_ok_');
        check('nudging still works after reopening',
            gAfterReopen[0] === gReopen[0] + 3 && gAfterReopen[1] === gReopen[1] - 2,
            `${gReopen} → ${gAfterReopen}`);
    }
    reopened.dispose();

    const multiAlignUi = path.join(storageDir, 'multi-text-align.ui');
    const multiAlignSource = '<ui version="4.0"><class>Form</class><widget class="QWidget" name="Form">'
        + '<widget class="QLabel" name="first"><property name="alignment">'
        + '<set>Qt::AlignLeft|Qt::AlignTop|Qt::AlignAbsolute</set></property></widget>'
        + '<widget class="QLabel" name="second"><property name="alignment">'
        + '<set>Qt::AlignCenter</set></property></widget><widget class="QPushButton" name="other"/>'
        + '</widget><resources/><connections/></ui>';
    fs.writeFileSync(multiAlignUi, multiAlignSource, 'utf8');
    const multiAlignPanel = await openUi(multiAlignUi);
    const targets = multiAlignPanel._msgs.find((m) => m.type === 'render')?.payload.widgets ?? [];
    const first = targets.find((w) => w.name === 'first');
    const second = targets.find((w) => w.name === 'second');
    const other = targets.find((w) => w.name === 'other');
    check('the multi-selection text align widgets were found', !!first && !!second && !!other);
    if (first && second && other) {
        const paths = [first.path, second.path];
        await multiAlignPanel._receive({ type: 'selectMany', paths });
        const response = multiAlignPanel._msgs.findLast((m) => m.type === 'selectMany');
        check('the multi-selection reports differing horizontal alignments', response?.payload.props
            .find((row) => row.name === 'alignment.horizontal')?.mixed === true);
        await multiAlignPanel._receive({ type: 'setPropMany', paths, prop: 'alignment',
            kind: 'set', axis: 'h', value: 'Qt::AlignRight' });
        const text = docTexts.get(multiAlignUi);
        check('the batch edit keeps each vertical value and the extra flags', text?.includes(
            '<set>Qt::AlignRight|Qt::AlignTop|Qt::AlignAbsolute</set>')
            && text.includes('<set>Qt::AlignRight|Qt::AlignVCenter</set>'));
        await multiAlignPanel._receive({ type: 'setPropMany', paths: [first.path, other.path],
            prop: 'alignment', kind: 'set', axis: 'h', value: 'Qt::AlignLeft' });
        check('the whole batch is skipped when a widget does not support alignment', docTexts.get(multiAlignUi) === text);
        await multiAlignPanel._receive({ type: 'undo' });
        check('the multi-selection text align needs a single undo', docTexts.get(multiAlignUi) === multiAlignSource);
    }
    multiAlignPanel.dispose();

    const valuesUi = path.join(storageDir, 'typed-control-values.ui');
    const rect = '<property name="geometry"><rect><x>5</x><y>5</y><width>180</width><height>24</height></rect></property>';
    const dt = '<property name="dateTime"><datetime><year>2025</year><month>1</month><day>2</day>'
        + '<hour>12</hour><minute>20</minute><second>45</second></datetime></property>';
    const cases = [
        ['QLabel', 'label', '<property name="text"><string>Light On</string></property>',
            'text', 'string', undefined, 'Light On', 'Light Off', 'Light Off'],
        ['QSpinBox', 'spin', '<property name="value"><number>7</number></property><property name="prefix"><string>$</string></property>',
            'value', 'number', 'number', '7', '17', '17'],
        ['QDoubleSpinBox', 'doubleSpin', '<property name="value"><double>1.25</double></property>',
            'value', 'double', 'number', '1.25', '2.75', '2.75'],
        ['QDateEdit', 'date', dt, 'date', 'date', 'date', '2025-01-02', '2025-12-08', '2025-12-08'],
        ['QTimeEdit', 'clock', dt, 'time', 'time', 'time', '12:20:45', '08:09', '08:09:00'],
        ['QDateTimeEdit', 'dateAndClock', dt
            + '<property name="date"><date><year>2025</year><month>2</month><day>3</day></date></property>',
            'dateTime', 'datetime', 'datetime-local', '2025-02-03T12:20:45', '2025-12-08T08:09:17', '2025-12-08T08:09:17'],
    ];
    fs.writeFileSync(valuesUi, '<ui version="4.0"><class>Form</class><widget class="QWidget" name="Form">'
        + cases.map(([cls, name, props]) => '<widget class="' + cls + '" name="' + name + '">' + rect + props + '</widget>').join('')
        + '</widget><resources/><connections/></ui>', 'utf8');
    const valuesPanel = await openUi(valuesUi);
    const valueWidgets = valuesPanel._msgs.find((m) => m.type === 'render')?.payload.widgets ?? [];
    for (const [cls, name, , prop, kind, editorType, initial, next] of cases) {
        const item = valueWidgets.find((w) => w.name === name);
        check('found ' + cls, !!item);
        if (!item) { continue; }
        await valuesPanel._receive({ type: 'editText', path: item.path });
        const target = valuesPanel._msgs.findLast((m) => m.type === 'textEdit');
        check(cls + ' double-click opens the editor for its value',
            target?.prop === prop && target?.kind === kind && target?.value === initial
            && target?.editor?.type === editorType && !target?.multiline, JSON.stringify(target));
        await valuesPanel._receive({ type: 'setProp', path: item.path, prop, kind, value: next });
    }
    const valuesIndex = uiXml.indexUi(uiXml.parseXml(docTexts.get(valuesUi) ?? ''));
    check('editing the date keeps the time of the original dateTime',
        valuesIndex.widgets.get('date')?.[0].props.get('dateTime')?.value === '2025-12-08T12:20:45');
    check('editing the time keeps the date of the original dateTime',
        valuesIndex.widgets.get('clock')?.[0].props.get('dateTime')?.value === '2025-01-02T08:09:00');
    await new Promise((r) => setTimeout(r, 450));
    await valuesPanel._receive({ type: 'refresh' });
    for (const [cls, name, , prop, , , , , expected] of cases) {
        const item = valueWidgets.find((w) => w.name === name);
        if (!item) { continue; }
        await valuesPanel._receive({ type: 'editText', path: item.path });
        const target = valuesPanel._msgs.findLast((m) => m.type === 'textEdit');
        check(cls + ' writes back and Qt reads the new value', target?.prop === prop && target?.value === expected,
            JSON.stringify(target));
    }
    const spin = valueWidgets.find((w) => w.name === 'spin');
    if (spin) {
        const before = docTexts.get(valuesUi);
        await valuesPanel._receive({ type: 'setProp', path: spin.path, prop: 'value', kind: 'number', value: '1000' });
        check('the spin box rejects out-of-range input', docTexts.get(valuesUi) === before);
    }
    valuesPanel.dispose();

    const dropUi = path.join(storageDir, 'palette-drop.ui');
    fs.writeFileSync(dropUi, '<ui version="4.0"><class>Form</class><widget class="QWidget" name="Form">'
        + '<property name="geometry"><rect><x>0</x><y>0</y><width>500</width><height>300</height></rect></property>'
        + '<widget class="QGroupBox" name="box"><property name="geometry"><rect><x>100</x><y>80</y><width>300</width>'
        + '<height>160</height></rect></property><widget class="QLabel" name="leaf">'
        + rect + '</widget></widget>'
        + '<widget class="QWidget" name="layoutArea"><layout class="QVBoxLayout" name="rows">'
        + '<item><widget class="QSlider" name="managedSlider">' + rect
        + '<property name="orientation"><enum>Qt::Horizontal</enum></property>'
        + '</widget></item></layout></widget><widget class="QDialogButtonBox" name="emptyBox"/>'
        + '<widget class="QScrollBar" name="brokenBar"><property name="geometry"><rect><x>10</x><y>10</y>'
        + '<width>240</width><height>16</height></rect></property>'
        + '<property name="orientation"><enum>Qt::Vertical</enum></property></widget>'
        + '</widget><resources/><connections/></ui>', 'utf8');
    const dropPanel = await openUi(dropUi);
    const dropWidgets = dropPanel._msgs.find((m) => m.type === 'render')?.payload.widgets ?? [];
    const box = dropWidgets.find((w) => w.name === 'box');
    const leaf = dropWidgets.find((w) => w.name === 'leaf');
    check('widget box entries are draggable and their icons are decorative',
        /class="pal-item" draggable="true"/.test(dropPanel.webview.html)
        && /class="pal-icon"[^>]*aria-hidden="true" focusable="false"/.test(dropPanel.webview.html));
    const paletteIcons = [...dropPanel.webview.html.matchAll(/<span class="pal-ico">(<svg.*?<\/svg>)<\/span>/g)];
    check('all 54 entries use project artwork, including distinct layouts and vertical variants',
        paletteIcons.length === 54 && !dropPanel.webview.html.includes('widgetbox/')
        && paletteIcons.filter(([, icon]) => icon.includes('rotate(90 8 8)')).length === 4
        && new Set(paletteIcons.slice(0, 4).map(([, icon]) => icon)).size === 4);
    check("the widget box footprints follow Qt Designer's widgetbox.xml",
        /data-cls="QScrollBar"[^>]*data-width="16" data-height="160"/.test(dropPanel.webview.html)
        && /data-cls="QSlider"[^>]*data-width="16" data-height="160"/.test(dropPanel.webview.html)
        && /data-cls="Line"[^>]*data-width="118" data-height="3"/.test(dropPanel.webview.html)
        && /data-cls="Line"[^>]*data-width="3" data-height="61"/.test(dropPanel.webview.html)
        && /data-cls="QComboBox"[^>]*data-width="67" data-height="22"/.test(dropPanel.webview.html)
        && /data-cls="QLineEdit"[^>]*data-width="113" data-height="20"/.test(dropPanel.webview.html));
    check('containers accept drops, a plain label does not', box?.acceptsDrop && leaf?.acceptsDrop === false);
    if (box && leaf) {
        const before = docTexts.get(dropUi) ?? fs.readFileSync(dropUi, 'utf8');
        await dropPanel._receive({ type: 'addWidget', cls: 'QLabel', path: leaf.path, x: 23, y: 24 });
        check('adding to a leaf widget is refused', (docTexts.get(dropUi) ?? before) === before);
        await dropPanel._receive({ type: 'addWidget', cls: 'QLabel', path: box.path, x: 23, y: 24 });
        const latest = docTexts.get(dropUi) ?? '';
        const dropIndex = uiXml.indexUi(uiXml.parseXml(latest));
        const newLabel = dropIndex.widgets.get('label')?.[0];
        const boxNode = dropIndex.widgets.get('box')?.[0]?.node;
        check('the drop writes to the target container, snapped to the grid',
            newLabel?.props.get('geometry')?.value.startsWith('20,20,')
            && boxNode?.children.includes(newLabel.node));
        await dropPanel._receive({
            type: 'addWidget', cls: 'QLabel', path: box.path, x: 31, y: 30, exactPosition: true,
        });
        const aligned = uiXml.indexUi(uiXml.parseXml(docTexts.get(dropUi) ?? '')).widgets.get('label_2')?.[0];
        check('a drop aligned to a guide is saved without a second grid snap',
            aligned?.props.get('geometry')?.value.startsWith('31,30,') && aligned.parent?.attrs.name === 'box');
        // widgetbox.xml gives the combo box a 67×22 template. The form font and the style sheet
        // change how it is painted, never how large it is previewed and dropped.
        await dropPanel._receive({ type: 'palettePreview', cls: 'QComboBox', request: 13 });
        const comboPreview = dropPanel._msgs.findLast((m) => m.type === 'palettePreview' && m.request === 13);
        await dropPanel._receive({
            type: 'addWidget', cls: 'QComboBox', path: box.path, x: 200, y: 20, exactPosition: true,
        });
        const combo = uiXml.indexUi(uiXml.parseXml(docTexts.get(dropUi) ?? '')).widgets.get('comboBox')?.[0];
        check('a combo box is previewed and dropped at the official 67×22 widget-box size',
            !!comboPreview?.png && comboPreview.width === 67 && comboPreview.height === 22
            && combo?.props.get('geometry')?.value === '200,20,67,22',
            JSON.stringify({ preview: comboPreview && [comboPreview.width, comboPreview.height],
                geometry: combo?.props.get('geometry')?.value ?? 'missing' }));
    }
    const buttonBoxBefore = docTexts.get(dropUi);
    await dropPanel._receive({ type: 'palettePreview', cls: 'QDialogButtonBox', request: 11 });
    const buttonBoxPreview = dropPanel._msgs.findLast((m) => m.type === 'palettePreview' && m.request === 11);
    const previewXml = uiXml.indexUi(uiXml.parseXml(uiXml.singleWidgetUi('QDialogButtonBox', 'box', 220, 40)));
    check('the dialog button box drag preview includes OK and Cancel', !!buttonBoxPreview?.png
        && previewXml.ordered[0]?.props.get('standardButtons')?.value === uiXml.DEFAULT_DIALOG_BUTTONS
        && docTexts.get(dropUi) === buttonBoxBefore);
    await dropPanel._receive({ type: 'addWidget', cls: 'QDialogButtonBox', path: [], x: 250, y: 250 });
    // The render is asynchronous: give the frame time to carry the new button box before the
    // refresh, otherwise the payload can still be the one from before the drop.
    await new Promise((r) => setTimeout(r, 450));
    await dropPanel._receive({ type: 'refresh' });
    const buttonBoxXml = uiXml.indexUi(uiXml.parseXml(docTexts.get(dropUi) ?? ''));
    const dialogButtons = buttonBoxXml.widgets.get('buttonBox')?.[0]?.props.get('standardButtons');
    const rendered = dropPanel._msgs.findLast((m) => m.type === 'render')?.payload.widgets ?? [];
    const renderedBox = rendered.find((w) => w.name === 'buttonBox');
    const buttonCount = rendered.filter((w) => renderedBox && w.cls === 'QPushButton' && w.visible
        && w.path.length === renderedBox.path.length + 1
        && renderedBox.path.every((part, i) => part === w.path[i])).length;
    check('the dropped dialog button box persists the flags and renders two buttons',
        dialogButtons?.kind === 'set' && dialogButtons.value === uiXml.DEFAULT_DIALOG_BUTTONS && buttonCount === 2,
        String(buttonCount));
    const emptyBox = rendered.find((w) => w.name === 'emptyBox');
    if (emptyBox) {
        await dropPanel._receive({ type: 'select', path: emptyBox.path });
    }
    const emptyButtons = dropPanel._msgs.findLast((m) => m.type === 'select')?.payload.props
        .find((row) => row.name === 'standardButtons');
    check('an existing empty button box can be repaired from standardButtons',
        !!emptyBox && !!emptyButtons?.expandable && ['Ok','Cancel'].every((key) =>
            dropPanel._msgs.findLast((m) => m.type === 'select').payload.props.some((r) => r.parent === 'standardButtons'
                && r.field === 'QDialogButtonBox::' + key && r.kind === 'bool' && r.editable)));
    const previewBefore = docTexts.get(dropUi);
    await dropPanel._receive({ type: 'palettePreview', cls: 'QSlider', request: 10 });
    const preview = dropPanel._msgs.findLast((m) => m.type === 'palettePreview' && m.request === 10);
    const bytes = Buffer.from(preview?.png ?? '', 'base64');
    check('Qt generates a PNG for the 160×16 logical horizontal slider', bytes.length > 24
        && preview.width === 160 && preview.height === 16
        && bytes.readUInt32BE(16) >= 160 && bytes.readUInt32BE(20) >= 16);
    check('requesting a palette preview does not alter the form', docTexts.get(dropUi) === previewBefore);
    if (box) {
        await dropPanel._receive({ type: 'addWidget', cls: 'QSlider', path: box.path, x: 53, y: 24 });
        await dropPanel._receive({ type: 'addWidget', cls: 'QProgressBar', path: box.path, x: 93, y: 44 });
        const propOf = (name, prop) => uiXml.indexUi(uiXml.parseXml(docTexts.get(dropUi) ?? ''))
            .widgets.get(name)?.[0]?.props.get(prop)?.value;
        check('new slider starts horizontal at the same size as the preview',
            propOf('horizontalSlider', 'orientation') === 'Qt::Horizontal'
            && propOf('horizontalSlider', 'geometry') === '50,20,160,16');

        await new Promise((r) => setTimeout(r, 450));
        await dropPanel._receive({ type: 'refresh' });
        const widgets = dropPanel._msgs.findLast((m) => m.type === 'render')?.payload.widgets ?? [];
        const sliderPath = widgets.find((w) => w.name === 'horizontalSlider')?.path;
        const barPath = widgets.find((w) => w.name === 'progressBar')?.path;
        const managedPath = widgets.find((w) => w.name === 'managedSlider')?.path;
        check('new slider, progress bar and layout slider are available', !!sliderPath && !!barPath && !!managedPath);
        if (sliderPath && barPath && managedPath) {
            const vertical = (path) => dropPanel._receive({
                type: 'setProp', path, prop: 'orientation', kind: 'enum', value: 'Qt::Vertical',
            });
            await vertical(sliderPath);
            check('vertical slider swaps width and height and keeps its origin',
                propOf('horizontalSlider', 'geometry') === '50,20,16,160');
            await vertical(sliderPath);
            check('selecting the same orientation does not swap again',
                propOf('horizontalSlider', 'geometry') === '50,20,16,160');
            await dropPanel._receive({ type: 'undo' });
            check('undo restores both the original direction and size',
                propOf('horizontalSlider', 'orientation') === 'Qt::Horizontal'
                && propOf('horizontalSlider', 'geometry') === '50,20,160,16');

            await dropPanel._receive({ type: 'setPropMany', paths: [sliderPath, barPath, managedPath],
                prop: 'orientation', kind: 'enum', value: 'Qt::Vertical' });
            check('multi-edit swaps both slider and progress bar, including implicit horizontal default',
                propOf('horizontalSlider', 'geometry') === '50,20,16,160'
                && propOf('progressBar', 'geometry') === '90,40,23,118');
            check('layout-managed slider keeps its stored geometry',
                propOf('managedSlider', 'orientation') === 'Qt::Vertical'
                && propOf('managedSlider', 'geometry') === '5,5,180,24');

            // The vertical bar entries are the same class with the orientation turned around, so
            // their box has to turn around with it — on the canvas and in the drag preview.
            const verticalBar = [['orientation', 'enum', 'Qt::Vertical']];
            await dropPanel._receive({ type: 'addWidget', cls: 'QScrollBar', path: box.path,
                x: 46, y: 66, defaults: verticalBar });
            const barGeometry = propOf('verticalScrollBar', 'geometry')?.split(',').map(Number);
            check('the vertical scroll bar entry keeps its length and fits the Qt style thickness',
                propOf('verticalScrollBar', 'orientation') === 'Qt::Vertical'
                && barGeometry?.[0] === 50 && barGeometry[1] === 70 && barGeometry[2] >= 16 && barGeometry[3] === 160);
            await dropPanel._receive({ type: 'palettePreview', cls: 'QScrollBar',
                defaults: verticalBar, request: 12 });
            const bar = dropPanel._msgs.findLast((m) => m.type === 'palettePreview' && m.request === 12);
            const barSize = bar?.png ? `${bar.width}×${bar.height}` : 'no preview';
            check('the vertical scroll bar preview matches the size written on drop',
                barSize === `${barGeometry?.[2]}×160`, barSize);

            await new Promise((r) => setTimeout(r, 450));
            await dropPanel._receive({ type: 'refresh' });
            const renderedBars = dropPanel._msgs.findLast((m) => m.type === 'render')?.payload;
            const bars = renderedBars?.widgets ?? [];
            const scroll = bars.find((w) => w.name === 'verticalScrollBar');
            const scrollPath = scroll?.path;
            const frames = scroll?.hoverFrames ?? [];
            check('Qt supplies separate hover images for the scrollbar ends and handle',
                frames.length >= 4 && frames.every((frame) => frame.png && frame.w > 0 && frame.h > 0));
            if (/^(windowsvista|fusion)$/i.test(renderedBars?.style ?? '')) {
                check('scrollbar hover snapshots show the native state for each arrow',
                    frames.length >= 2 && frames[0].png !== frames[1].png);
            }
            const brokenPath = bars.find((w) => w.name === 'brokenBar')?.path;
            check('the created and the imported scroll bar are both available', !!scrollPath && !!brokenPath);
            if (scrollPath && brokenPath) {
                await dropPanel._receive({ type: 'setProp', path: scrollPath, prop: 'orientation',
                    kind: 'enum', value: 'Qt::Horizontal' });
                check('turning a coherent vertical bar around swaps its box',
                    propOf('verticalScrollBar', 'orientation') === 'Qt::Horizontal'
                    && propOf('verticalScrollBar', 'geometry') === `50,70,160,${barGeometry?.[2]}`);
                await dropPanel._receive({ type: 'setProp', path: brokenPath, prop: 'orientation',
                    kind: 'enum', value: 'Qt::Horizontal' });
                check('a box that contradicts its orientation keeps its length instead of mirroring',
                    propOf('brokenBar', 'orientation') === 'Qt::Horizontal'
                    && propOf('brokenBar', 'geometry') === '10,10,240,16');
                await dropPanel._receive({ type: 'setProp', path: brokenPath, prop: 'orientation',
                    kind: 'enum', value: 'Qt::Vertical' });
                check('the repaired bar turns around like any other bar afterwards',
                    propOf('brokenBar', 'geometry') === '10,10,16,240');
            }
        }

        // A vertical Line is the same class with the orientation turned around, and QUiLoader
        // cannot apply that Designer-only property to a QFrame: the renderer has to read it from
        // the .ui, or the bar is drawn as a horizontal line inside a 3px wide box.
        await dropPanel._receive({ type: 'addWidget', cls: 'Line', path: box.path, x: 20, y: 130,
            defaults: [['orientation', 'enum', 'Qt::Vertical']] });
        await new Promise((r) => setTimeout(r, 450));
        await dropPanel._receive({ type: 'refresh' });
        const lineWidget = (dropPanel._msgs.findLast((m) => m.type === 'render')?.payload.widgets ?? [])
            .find((w) => w.declaredClass === 'Line');
        if (lineWidget) {
            await dropPanel._receive({ type: 'select', path: lineWidget.path });
        }
        const lineProps = dropPanel._msgs.findLast((m) => m.type === 'select')?.payload.props ?? [];
        check('a vertical line is created 3×61 and uses Designer property visibility',
            !!lineWidget && propOf(lineWidget.name, 'geometry') === '20,130,3,61'
            && !lineProps.some((row) => row.name === 'frameShape')
            && lineProps.some((row) => row.name === 'windowModality'),
            JSON.stringify({ name: lineWidget?.name,
                geometry: lineWidget ? propOf(lineWidget.name, 'geometry') : 'missing' }));

        // Designer shows a line's direction as an editable enum and turns the box around.
        const lineOrientation = dropPanel._msgs.findLast((m) => m.type === 'select')?.payload.props
            ?.find((row) => row.name === 'orientation');
        check('a line exposes its direction with both enum values',
            lineOrientation?.value === 'Qt::Vertical'
            && lineOrientation.options?.includes('Qt::Horizontal'),
            JSON.stringify(lineOrientation && { value: lineOrientation.value, options: lineOrientation.options }));
        if (lineWidget) {
            await dropPanel._receive({ type: 'setProp', path: lineWidget.path, prop: 'orientation',
                kind: 'enum', value: 'Qt::Horizontal' });
        }
        check('turning a line around swaps its box', !!lineWidget
            && propOf(lineWidget.name, 'geometry') === '20,130,61,3',
            lineWidget ? propOf(lineWidget.name, 'geometry') : 'missing');

        // Designer's widget-box templates: the pages / contents widget come along with the
        // container, otherwise there is nothing to drop a child widget into.
        const templateCounts = [];
        let templateNames = true;
        for (const [cls, base, count] of [['QTabWidget', 'tab', 2], ['QStackedWidget', 'page', 2],
            ['QToolBox', 'page', 2], ['QScrollArea', 'scrollAreaWidgetContents', 1],
            ['QDockWidget', 'dockWidgetContents', 1]]) {
            await dropPanel._receive({ type: 'addWidget', cls, path: box.path, x: 20, y: 150 });
            const created = uiXml.indexUi(uiXml.parseXml(docTexts.get(dropUi) ?? ''));
            const host = [...created.widgets.values()].flat().filter((w) => w.cls === cls).pop();
            const kids = host ? host.node.children.filter((node) => node.tag === 'widget') : [];
            templateCounts.push(cls + ':' + kids.length);
            if (kids.length !== count || !kids[0].attrs.name.startsWith(base)) { templateNames = false; }
        }
        check("containers are created with Designer's pages and contents widgets",
            templateNames && templateCounts.join(',') === 'QTabWidget:2,QStackedWidget:2,QToolBox:2,'
                + 'QScrollArea:1,QDockWidget:1',
            templateCounts.join(',') + ' names=' + templateNames);
    }
    dropPanel.dispose();

    // A large form font changes how a dragged button is painted, never how large it is dropped:
    // widgetbox.xml declares 75×23 for QPushButton, so both the drag ghost and the <geometry>
    // written on the drop follow that template instead of the live sizeHint of the big font.
    {
        const buttonDefaults = [['text', 'string', 'PushButton']];
        const dropAtFont = async (tag, pointSize) => {
            const ui = path.join(storageDir, `palette-footprint-${tag}.ui`);
            fs.writeFileSync(ui, '<ui version="4.0"><class>Form</class><widget class="QWidget" name="Form">'
                + '<property name="geometry"><rect><x>0</x><y>0</y><width>320</width><height>140</height></rect></property>'
                + (pointSize ? '<property name="font"><font><pointsize>' + pointSize
                    + '</pointsize></font></property>' : '')
                + '<widget class="QGroupBox" name="host"><property name="geometry"><rect>'
                + '<x>10</x><y>10</y><width>300</width><height>120</height></rect></property></widget>'
                + '</widget><resources/><connections/></ui>', 'utf8');
            const view = await openUi(ui);
            const host = (view._msgs.find((m) => m.type === 'render')?.payload.widgets ?? [])
                .find((w) => w.name === 'host');
            await view._receive({ type: 'palettePreview', cls: 'QPushButton', defaults: buttonDefaults, request: 41 });
            const preview = view._msgs.findLast((m) => m.type === 'palettePreview' && m.request === 41);
            await view._receive({ type: 'addWidget', cls: 'QPushButton', defaults: buttonDefaults,
                path: host ? host.path : [], x: 20, y: 30, exactPosition: true });
            const stored = uiXml.indexUi(uiXml.parseXml(docTexts.get(ui) ?? '')).widgets.get('pushButton')?.[0];
            // The render after the drop is asynchronous: give it the frame that carries the button.
            await new Promise((r) => setTimeout(r, 450));
            await view._receive({ type: 'refresh' });
            const drawn = (view._msgs.findLast((m) => m.type === 'render')?.payload.widgets ?? [])
                .find((w) => w.name === 'pushButton');
            if (drawn) { await view._receive({ type: 'select', path: drawn.path }); }
            const rows = view._msgs.findLast((m) => m.type === 'select')?.payload.props ?? [];
            const png = Buffer.from(preview?.png ?? '', 'base64');
            const pixels = png.length > 28 ? [png.readUInt32BE(16), png.readUInt32BE(20)] : [0, 0];
            const result = {
                box: preview ? `${preview.width}×${preview.height}` : 'no preview',
                // the captured PNG really carries pixels for that box (device pixel ratio aside)
                pngOk: pixels[0] >= 75 && pixels[1] >= 23,
                pixels: pixels.join('×'),
                geometry: stored?.props.get('geometry')?.value ?? 'missing',
                ownFont: stored?.props.has('font') ?? false,
                // the box Qt itself kept for the created widget, and the font it paints with
                drawn: drawn ? `${drawn.w}×${drawn.h}` : 'not rendered',
                inherited: rows.find((row) => row.name === 'font.pointsize')?.value ?? 'none',
            };
            view.dispose();
            return result;
        };
        const plain = await dropAtFont('default-font', 0);
        const huge = await dropAtFont('thirty-two-pt', 32);
        check('a dragged button previews and drops at the official 75×23 box at the default font',
            plain.box === '75×23' && plain.pngOk && plain.geometry === '20,30,75,23',
            JSON.stringify(plain));
        check('the same drag on a 32pt form keeps the 75×23 template instead of growing with the font',
            huge.box === '75×23' && huge.pngOk && huge.geometry === '20,30,75,23' && huge.box === plain.box,
            JSON.stringify(huge));
        check('Qt keeps the dropped box while the 32pt font really is inherited from the form',
            huge.drawn === '75×23' && Number(huge.inherited) === 32
            && Number(huge.inherited) > Number(plain.inherited) && !huge.ownFont,
            JSON.stringify({ huge, plain }));
    }

    {
        // Use the actual Qt renderer for empty and populated layout containers.
        const layoutsUi = path.join(storageDir, 'layout-authoring.ui');
        const geometry = (x, y, w, h) => '<property name="geometry"><rect><x>' + x + '</x><y>' + y
            + '</y><width>' + w + '</width><height>' + h + '</height></rect></property>';
        fs.writeFileSync(layoutsUi, '<ui version="4.0"><class>Form</class><widget class="QWidget" name="Form">'
            + geometry(0, 0, 740, 660)
            + '<widget class="QPushButton" name="one">' + geometry(20, 25, 90, 30) + '</widget>'
            + '<widget class="QPushButton" name="two">' + geometry(125, 25, 90, 30) + '</widget>'
            + '<zorder>one</zorder><zorder>two</zorder>'
            + '</widget><tabstops><tabstop>one</tabstop><tabstop>two</tabstop></tabstops><connections/></ui>', 'utf8');
        const layoutsPanel = await openUi(layoutsUi);
        const layoutFrame = () => layoutsPanel._msgs.findLast((m) => m.type === 'render')?.payload;
        const layoutWidget = (name) => layoutFrame()?.widgets.find((w) => w.name === name);
        const readLayouts = () => uiXml.indexUi(uiXml.parseXml(docTexts.get(layoutsUi) ?? fs.readFileSync(layoutsUi, 'utf8')));
        const layoutAdd = async (cls, target, x, y) => {
            await layoutsPanel._receive({ type: 'addWidget', cls, path: target, x, y, exactPosition: true });
            // The render is asynchronous: a second drop into the same layout is placed from the
            // rendered boxes, so let the frame settle before the next one.
            await new Promise((r) => setTimeout(r, 450));
            await layoutsPanel._receive({ type: 'refresh' });
        };
        const initialText = docTexts.get(layoutsUi) ?? fs.readFileSync(layoutsUi, 'utf8');
        const currentText = () => docTexts.get(layoutsUi) ?? fs.readFileSync(layoutsUi, 'utf8');
        await layoutAdd('HorizontalSpacer', [], 225, 26);
        let draft = layoutWidget('horizontalSpacer');
        check('a free spacer appears on the canvas without changing the document',
            draft?.draftSpacer && !draft.inLayout && draft.x === 225 && draft.y === 26 && currentText() === initialText);
        if (draft) {
            await layoutsPanel._receive({ type: 'setProp', path: draft.path, prop: 'sizeType', value: 'QSizePolicy::Fixed' });
            await layoutsPanel._receive({ type: 'dragCommit', request: 37, path: draft.path,
                name: draft.name, rect: '100,28,40,20' });
            draft = layoutWidget('horizontalSpacer');
            check('a free spacer can be dragged without writing geometry to XML',
                draft?.x === 100 && draft.y === 28 && currentText() === initialText);
            if (draft) {
                const button = layoutWidget('one');
                const paths = [button.path, draft.path];
                await layoutsPanel._receive({ type: 'contextMenu', path: draft.path, paths });
                check('selecting a free spacer with a widget offers layout actions',
                    layoutsPanel._msgs.findLast((m) => m.type === 'menu')?.items
                        .find((item) => item.id === 'layoutActions')?.items.some((item) => item.id === 'QHBoxLayout'));
                await layoutsPanel._receive({ type: 'menuAction', id: 'QHBoxLayout', path: draft.path, paths });
                check('group layout writes the spacer as a Qt item with its edited policy',
                    readLayouts().spacers.get('horizontalSpacer')?.[0]?.props.get('sizeType')?.value === 'QSizePolicy::Fixed'
                    && layoutWidget('horizontalSpacer')?.inLayout && !layoutWidget('horizontalSpacer')?.draftSpacer);
                await layoutsPanel._receive({ type: 'undo' });
                check('undo restores the free spacer and the original XML',
                    layoutWidget('horizontalSpacer')?.draftSpacer && currentText() === initialText);
                await layoutsPanel._receive({ type: 'redo' });
                const laidOut = layoutWidget('horizontalSpacer');
                check('redo reinstates the native layout spacer', laidOut?.inLayout && !laidOut.draftSpacer);
                if (laidOut) {
                    await layoutsPanel._receive({ type: 'dragCommit', request: 38, path: laidOut.path, name: laidOut.name,
                        destination: [], destinationName: 'Form', rect: '230,30,40,20' });
                    check('moving a native spacer out of a layout converts it to a draft and removes the layout item',
                        layoutWidget('horizontalSpacer')?.draftSpacer && !readLayouts().spacers.has('horizontalSpacer'));
                    await layoutsPanel._receive({ type: 'undo' });
                }
                await layoutsPanel._receive({ type: 'undo' });
            }
            const free = layoutWidget('horizontalSpacer');
            if (free?.draftSpacer) {
                await layoutsPanel._receive({ type: 'deleteWidget', path: free.path, paths: [free.path] });
            }
            check('a draft can be deleted without modifying XML',
                !layoutWidget('horizontalSpacer') && currentText() === initialText);
        }
        const types = [['QHBoxLayout', 'horizontalLayoutWidget', 10], ['QVBoxLayout', 'verticalLayoutWidget', 100],
            ['QGridLayout', 'gridLayoutWidget', 285], ['QFormLayout', 'formLayoutWidget', 465]];
        check('all four layout types are available as draggable palette entries',
            types.every(([cls]) => layoutsPanel.webview.html.includes('data-cls="' + cls + '" data-layout="true"')));
        for (const [cls, name, y] of types) {
            await layoutAdd(cls, [], 350, y);
            const widget = layoutWidget(name);
            check(cls + ' creates a real empty layout in a resized container',
                widget?.layoutClass === cls && widget.emptyLayout && widget.acceptsDrop && widget.w > 0);
        }
        const marginExample = path.join(storageDir, 'box-spacing.ui');
        fs.writeFileSync(marginExample, '<ui version="4.0"><class>Form</class><widget class="QWidget" name="Form">'
            + geometry(0, 0, 120, 154) + '<layout class="QVBoxLayout" name="testLayout">'
            + Object.entries({ leftMargin: 10, topMargin: 0, rightMargin: 20, bottomMargin: 0, spacing: 0 })
                .map(([name, value]) => '<property name="' + name + '"><number>' + value + '</number></property>').join('')
            + '<item><widget class="QPushButton" name="a"/></item><item><widget class="QPushButton" name="b"/></item>'
            + '</layout></widget></ui>', 'utf8');
        const examplePanel = await openUi(marginExample);
        const example = examplePanel._msgs.findLast((m) => m.type === 'render')?.payload.widgets[0];
        const firstRect = example?.layoutItems?.[0]?.rect;
        const secondRect = example?.layoutItems?.[1]?.rect;
        const content = example?.layoutContentsRect;
        check('Qt loads the configured zero spacing and distributes the unused height inside the margins',
            content?.x === 10 && content.y === 0 && content.w === 90 && content.h === 154
            && example.layoutSpacing === 0 && firstRect?.x === 10 && secondRect?.x === 10
            && firstRect.y > 0 && secondRect.y > firstRect.y + firstRect.h
            && secondRect.y + secondRect.h < content.h, JSON.stringify({ content, firstRect, secondRect }));
        const packing = (value) => examplePanel._receive({ type: 'setProp', path: [], widgetName: 'Form',
            layoutName: 'testLayout', prop: 'packToStart', kind: 'bool', value });
        await packing('true');
        await examplePanel._receive({ type: 'refresh' });
        const packed = () => examplePanel._msgs.findLast((m) => m.type === 'render')?.payload.widgets[0];
        const [a, b, spring] = packed()?.layoutItems?.map((item) => item.rect) ?? [];
        await examplePanel._receive({ type: 'contextMenu', path: [] });
        check('packed layouts can still be broken from the context menu',
            examplePanel._msgs.findLast((msg) => msg.type === 'menu')?.items
                .find((item) => item.id === 'layoutActions')?.items.some((item) => item.id === 'breakLayout'));
        check('packed zero-spacing boxes put all unused height after the two buttons',
            a?.y === 0 && b?.y === a.h && spring?.y === b.y + b.h && spring.h > 40,
            JSON.stringify(packed()?.layoutItems));
        await examplePanel._receive({ type: 'addWidget', cls: 'QPushButton', path: [],
            x: 20, y: 145, exactPosition: true, layoutSlot: { count: 3, before: null } });
        await examplePanel._receive({ type: 'refresh' });
        check('adding to a packed box keeps the trailing spring last', packed()?.layoutTrailingIndex === 3);
        await packing('false');
        await examplePanel._receive({ type: 'refresh' });
        check('turning off packing removes the generated spring', packed()?.layoutItems?.length === 3
            && !docTexts.get(marginExample).includes('qtuiTrailingSpacer'));
        examplePanel.dispose();

        const hBox = layoutWidget('horizontalLayoutWidget');
        if (hBox) {
            await layoutAdd('QPushButton', hBox.path, Math.max(20, hBox.w - 20), 20);
            await layoutAdd('QLabel', hBox.path, 2, 20);
            const ordered = readLayouts().widgets.get('horizontalLayoutWidget')[0].node.children.find((node) => node.tag === 'layout')
                .children.filter((node) => node.tag === 'item').map((node) => node.children[0].attrs.name);
            check('a horizontal layout inserts a drop before the hovered item when appropriate',
                ordered.join(',') === 'label,pushButton' && layoutWidget('label')?.inLayout, ordered.join(','));
        }
        check('the palette contains horizontal and vertical spacers',
            layoutsPanel.webview.html.includes('data-cls="HorizontalSpacer" data-spacer="horizontal"')
            && layoutsPanel.webview.html.includes('data-cls="VerticalSpacer" data-spacer="vertical"'));
        if (hBox) {
            const left = layoutWidget('label');
            const right = layoutWidget('pushButton');
            const middle = left && right ? Math.round((left.x + left.w / 2 + right.x + right.w / 2) / 2 - hBox.x) : 130;
            await layoutAdd('HorizontalSpacer', hBox.path, middle, 20);
            const spacer = layoutWidget('horizontalSpacer');
            const native = readLayouts().spacers.get('horizontalSpacer')?.[0];
            const owner = readLayouts().widgets.get('horizontalLayoutWidget')[0];
            const order = owner.node.children.find((node) => node.tag === 'layout').children
                .filter((node) => node.tag === 'item').map((node) => node.children[0].attrs.name);
            check('Qt lays out a native expanding horizontal spacer between its neighbours',
                spacer?.spacer === 'horizontal' && spacer.w > 40 && spacer.inLayout
                && native?.props.get('sizeType')?.value === 'QSizePolicy::Expanding'
                && order.join(',') === 'label,horizontalSpacer,pushButton', JSON.stringify({ spacer, order }));
            if (spacer) {
                await layoutsPanel._receive({ type: 'select', path: spacer.path });
                const selected = layoutsPanel._msgs.findLast((m) => m.type === 'select')?.payload;
                check('a spacer exposes its native size policy in the property panel',
                    selected?.info.name === 'horizontalSpacer' && selected.props.some((row) => row.name === 'sizeType' && row.editable));
                await layoutsPanel._receive({ type: 'setProp', path: spacer.path, prop: 'sizeType', kind: 'enum', value: 'QSizePolicy::Fixed' });
                await layoutsPanel._receive({ type: 'refresh' });
                check('changing the spacer policy is applied by Qt',
                    readLayouts().spacers.get('horizontalSpacer')?.[0]?.props.get('sizeType')?.value === 'QSizePolicy::Fixed'
                    && layoutWidget('horizontalSpacer')?.w === 40);
                await layoutsPanel._receive({ type: 'menuAction', id: 'delete', path: spacer.path, paths: [spacer.path] });
                await layoutsPanel._receive({ type: 'refresh' });
                check('deleting a spacer removes its entire item and leaves its neighbours',
                    !readLayouts().spacers.has('horizontalSpacer') && !!layoutWidget('label') && !!layoutWidget('pushButton'));
            }
        }
        const vBox = layoutWidget('verticalLayoutWidget');
        if (vBox) {
            await layoutAdd('VerticalSpacer', [], 267, 261);
            const free = layoutWidget('verticalSpacer');
            if (free) {
                await layoutsPanel._receive({ type: 'nudge', paths: [free.path], dx: 0, dy: 10, seq: 1 });
                await layoutsPanel._receive({ type: 'refresh' });
                check('an arrow key also moves a free spacer', layoutWidget('verticalSpacer')?.y === free.y + 10);
                await layoutsPanel._receive({ type: 'dragCommit', request: 39, path: free.path, name: free.name,
                    destination: vBox.path, destinationName: vBox.name, layoutSlot: { count: 0, before: null },
                    rect: [vBox.x + 10, vBox.y + 10, free.w, free.h].join(',') });
            }
            const spring = layoutWidget('verticalSpacer');
            check('a free vertical spacer dropped into an existing layout becomes a native expanding item',
                spring?.spacer === 'vertical' && spring.h > 40 && readLayouts().spacers.has('verticalSpacer'));
        }
        const grid = layoutWidget('gridLayoutWidget');
        if (grid) {
            await layoutAdd('QLabel', grid.path, 5, 12);
            const label = layoutWidget('label_2');
            await layoutAdd('QLineEdit', grid.path, 200, Math.round((label?.y ?? grid.y) - grid.y + 3));
            const index = readLayouts();
            const item = (name) => index.widgets.get(name)?.[0]?.layoutItem?.attrs;
            check('grid drops can populate separate columns of the same row',
                item('label_2')?.column === '0' && item('lineEdit')?.column === '1'
                && item('label_2')?.row === item('lineEdit')?.row);
        }
        if (hBox && grid) {
            const layoutNode = (name) => readLayouts().widgets.get(name)?.[0]?.node.children.find((node) => node.tag === 'layout');
            const names = (name) => layoutNode(name)?.children.filter((node) => node.tag === 'item')
                .map((node) => node.children[0].attrs.name);
            const drag = async (name, destination, layoutSlot, request) => {
                const from = layoutWidget(name);
                const into = layoutWidget(destination);
                if (!from || !into) { return; }
                await layoutsPanel._receive({ type: 'dragCommit', request, path: from.path, name,
                    destination: into.path, destinationName: destination, layoutSlot,
                    rect: [into.x + 30, into.y + 25, from.w, from.h].join(','),
                });
            };
            await layoutsPanel._receive({ type: 'select', path: hBox.path });
            const props = layoutsPanel._msgs.findLast((m) => m.type === 'select')?.payload.props;
            const margin = props?.find((row) => row.name === 'layout.leftMargin');
            check('a layout owner exposes the actual Qt margins and spacing', margin?.editable
                && Number(margin.value) >= 0 && props.some((row) => row.name === 'layout.spacing'));
            const setLayout = (prop, value) => layoutsPanel._receive({ type: 'setProp', path: hBox.path,
                widgetName: 'horizontalLayoutWidget', layoutName: margin?.layoutName, prop, value });
            await setLayout('leftMargin', '31');
            await setLayout('stretch', '1,3');
            await layoutsPanel._receive({ type: 'refresh' });
            check('editing the layout margin updates Qt geometry without editing the host QWidget',
                layoutNode('horizontalLayoutWidget').children.some((node) => node.attrs.name === 'leftMargin' && node.children[0]?.text === '31')
                && layoutWidget('label')?.x - hBox.x === 31);
            await drag('label', 'horizontalLayoutWidget', { count: 2, before: null }, 41);
            check('reordering within the same box updates XML, stretch factors and rendered order',
                names('horizontalLayoutWidget')?.join(',') === 'pushButton,label'
                && layoutNode('horizontalLayoutWidget').attrs.stretch === '3,1' && layoutWidget('pushButton').x < layoutWidget('label').x);
            await drag('label_2', 'gridLayoutWidget', { count: 2, row: 0, column: 1 }, 42);
            const placed = (name) => readLayouts().widgets.get(name)?.[0]?.layoutItem?.attrs;
            check('dragging onto an occupied grid cell swaps two single-cell items',
                placed('label_2')?.column === '1' && placed('lineEdit')?.column === '0');
            const labelPath = layoutWidget('label_2').path;
            await layoutsPanel._receive({ type: 'select', path: labelPath });
            const gridProps = layoutsPanel._msgs.findLast((msg) => msg.type === 'select')?.payload.props;
            check('grid item properties use one-based row and column numbers', gridProps?.find((row) => row.name === 'grid.row')?.value === '1'
                && gridProps?.find((row) => row.name === 'grid.column')?.value === '2');
            const setGrid = (prop, value) => layoutsPanel._receive({ type: 'setProp', path: labelPath,
                widgetName: 'label_2', gridItem: true, prop, value, kind: 'number' });
            await setGrid('column', '1');
            check('an occupied grid position is rejected', placed('label_2')?.column === '1');
            await setGrid('row', '2');
            await setGrid('column', '3');
            await setGrid('columns', '2');
            await layoutsPanel._receive({ type: 'refresh' });
            check('grid item position and span are saved as Qt item attributes',
                placed('label_2')?.row === '1' && placed('label_2')?.column === '2' && placed('label_2')?.colspan === '2');
            await drag('lineEdit', 'horizontalLayoutWidget', { count: 2, before: 1 }, 43);
            check('dragging between layouts inserts at the indicated position',
                names('horizontalLayoutWidget')?.join(',') === 'pushButton,lineEdit,label'
                && layoutNode('horizontalLayoutWidget').attrs.stretch === '3,0,1'
                && names('gridLayoutWidget')?.join(',') === 'label_2');
            await layoutsPanel._receive({ type: 'contextMenu', path: grid.path, paths: [grid.path] });
            const entries = layoutsPanel._msgs.findLast((msg) => msg.type === 'menu')?.items
                .find((item) => item.id === 'layoutActions')?.items ?? [];
            check('the grid context menu exposes empty row and column commands',
                ['addGridRow', 'addGridColumn'].every((id) => entries.some((entry) => entry.id === id)));
            const addTrack = (id) => layoutsPanel._receive({ type: 'menuAction', id, path: grid.path, paths: [grid.path] });
            await addTrack('addGridRow');
            await addTrack('addGridColumn');
            const expanded = layoutWidget('gridLayoutWidget');
            check('the new empty row and column have persistent layout dimensions',
                expanded?.gridDimensions?.rows === 3 && expanded.gridDimensions.columns === 5
                && expanded.layoutTracks?.rows?.[2]?.[1] >= 20 && expanded.layoutTracks?.columns?.[4]?.[1] >= 20
                && layoutNode('gridLayoutWidget').attrs.rowminimumheight === '0,0,20'
                && layoutNode('gridLayoutWidget').attrs.columnminimumwidth === '0,0,0,0,20');
            const dropIn = async (cls, layoutSlot) => {
                await layoutsPanel._receive({ type: 'addWidget', cls, path: grid.path, x: 10, y: 10, exactPosition: true, layoutSlot });
                await layoutsPanel._receive({ type: 'refresh' });
            };
            await dropIn('QPushButton', { count: 1, row: 2, column: 4 });
            check('a widget can drop into the empty cell at the new row and column',
                placed('pushButton_2')?.row === '2' && placed('pushButton_2')?.column === '4');
            const beforeInsert = docTexts.get(layoutsUi);
            await dropIn('QToolButton', { count: 2, row: 2, column: 4, insert: { axis: 'column', index: 4 } });
            check('inserting a grid column shifts existing widgets, retaining their row',
                placed('toolButton')?.row === '2' && placed('toolButton')?.column === '4'
                && placed('pushButton_2')?.row === '2' && placed('pushButton_2')?.column === '5'
                && layoutNode('gridLayoutWidget').attrs.columnminimumwidth === '0,0,0,0,0,20');
            await layoutsPanel._receive({ type: 'undo' });
            await layoutsPanel._receive({ type: 'refresh' });
            check('grid line insertion and adding the widget undo together', docTexts.get(layoutsUi) === beforeInsert);
        }
        const form = layoutWidget('formLayoutWidget');
        if (form) {
            await layoutAdd('QLabel', form.path, 5, 12);
            const label = layoutWidget('label_3');
            await layoutAdd('QLineEdit', form.path, 220, Math.round((label?.y ?? form.y) - form.y + 3));
            const index = readLayouts();
            const item = (name) => index.widgets.get(name)?.[0]?.layoutItem?.attrs;
            check('form drops pair a label and editor in the same row',
                item('label_3')?.column === '0' && item('lineEdit_2')?.column === '1'
                && item('label_3')?.row === item('lineEdit_2')?.row);
        }
        const first = layoutWidget('one');
        const second = layoutWidget('two');
        if (first && second) {
            const paths = [second.path, first.path];
            await layoutsPanel._receive({ type: 'contextMenu', path: first.path, paths });
            const menu = layoutsPanel._msgs.findLast((m) => m.type === 'menu');
            const layouts = menu?.items.find((item) => item.id === 'layoutActions')?.items;
            check('same-parent selections offer all four layouts', types.every(([cls]) => layouts?.some((item) => item.id === cls)));
            await layoutsPanel._receive({ type: 'menuAction', id: 'QHBoxLayout', path: first.path, paths });
            const grouped = readLayouts().widgets.get('one')?.[0];
            const owner = grouped && layoutWidget(grouped.parent?.attrs.name);
            const afterOne = layoutWidget('one');
            const afterTwo = layoutWidget('two');
            check('laying out a selection uses visual order and preserves its tab order',
                owner?.layoutClass === 'QHBoxLayout' && afterOne?.inLayout && afterTwo?.inLayout
                && afterOne.x < afterTwo.x && docTexts.get(layoutsUi).includes('<tabstop>one</tabstop><tabstop>two</tabstop>'));
            if (owner && afterOne && afterTwo) {
                await layoutsPanel._receive({ type: 'menuAction', id: 'breakLayout', path: owner.path, paths: [owner.path] });
                const freeOne = layoutWidget('one');
                const freeTwo = layoutWidget('two');
                check('breaking a flat layout retains widgets and rendered positions',
                    freeOne && freeTwo && !freeOne.inLayout && !freeTwo.inLayout
                    && freeOne.x === afterOne.x && freeTwo.x === afterTwo.x && freeOne.y === afterOne.y);
            }
        }
        layoutsPanel.dispose();
    }

    {
        const fixture = path.join(storageDir, 'stylesheet-resources.ui');
        const manifest = path.join(storageDir, 'app-resources.qrc');
        const picture = path.join(storageDir, 'indicator.png');
        fs.writeFileSync(manifest, '<RCC><qresource prefix="/app"><file alias="indicator.png">indicator.png</file></qresource></RCC>');
        // Two solid 12x12 PNGs make QSS resource changes visible without using palette artwork.
        const blueIndicator = 'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAYAAABWdVznAAAAHElEQVR4nGOUy7vzn4EEwESKYhAY1UAMGA6hBACbMQJ/vedOHwAAAABJRU5ErkJggg==';
        const orangeIndicator = 'iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAYAAABWdVznAAAAHElEQVR4nGP82i73n4EEwESKYhAY1UAMGA6hBAAPSQKxvdXeUAAAAABJRU5ErkJggg==';
        fs.writeFileSync(picture, blueIndicator, 'base64');
        fs.writeFileSync(fixture, '<ui version="4.0"><class>Form</class><widget class="QWidget" name="form">'
            + '<widget class="QCheckBox" name="check"><property name="geometry"><rect><x>10</x><y>10</y>'
            + '<width>150</width><height>40</height></rect></property></widget></widget><resources/></ui>');
        config['qtDesigner.styleSheet'] = 'QCheckBox::indicator { width: 16px; height: 16px; image: url(":app/indicator"); }';
        const folders = vscodeStub.workspace.workspaceFolders;
        vscodeStub.workspace.workspaceFolders = [{ uri: makeUri(storageDir), name: 'resources', index: 0 }];
        let workspaceScans = 0;
        let exposedManifests = [manifest];
        vscodeStub.workspace.findFiles = async (pattern) => {
            workspaceScans++;
            if (pattern.folder.uri.fsPath !== storageDir || pattern.pattern !== '**/*.qrc') { return []; }
            return exposedManifests.map(makeUri);
        };
        const stylePanel = await openUi(fixture);
        const image = () => stylePanel._msgs.findLast((m) => m.type === 'render')?.payload.png;
        const withoutResources = image();
        const sheetPayload = () => stylePanel._msgs.findLast((m) => m.type === 'render')?.payload;
        const sheetWarnings = (p) => p?.styleSheetWarnings ?? [];
        // A quoted QSS resource url is legal Qt QSS: the preview has to be a real, non-empty
        // image and the payload may not complain about the sheet (the pixel swap below shows Qt
        // really read the quoted url, so an empty warning list here is a meaningful assertion).
        const cleanQss = (p) => !!p?.png && !p?.error
            && (p.warnings ?? []).length === 0 && sheetWarnings(p).length === 0;
        const qssDetail = (p) => JSON.stringify({ png: !!p?.png, error: p?.error,
            warnings: p?.warnings, styleSheetWarnings: p?.styleSheetWarnings });
        check('the preview stays a non-empty image while the quoted url cannot resolve yet',
            !!withoutResources && !sheetPayload()?.error, qssDetail(sheetPayload()));
        check('QSS does not scan the workspace by default', workspaceScans === 0);
        config['qtDesigner.extraRcc'] = ['app-resources.qrc'];
        await stylePanel._receive({ type: 'refresh' });
        const explicitlyLoaded = image();
        check('explicit QSS resources render without any workspace scan', !!explicitlyLoaded
            && explicitlyLoaded !== withoutResources && workspaceScans === 0);
        check('a resolved quoted QSS resource url draws without warnings',
            cleanQss(sheetPayload()) && sheetPayload().png === explicitlyLoaded, qssDetail(sheetPayload()));
        config['qtDesigner.extraRcc'] = [];
        config['qtDesigner.autoDiscoverStyleResources'] = true;
        await stylePanel._receive({ type: 'refresh' });
        const first = image();
        check('global QSS loads an extensionless Qt resource even when the form imports no QRC',
            !!first && !!withoutResources && first !== withoutResources);
        check('the discovered QSS preview is a non-empty image with no warnings',
            cleanQss(sheetPayload()) && sheetPayload().png === first, qssDetail(sheetPayload()));
        const checkBox = stylePanel._msgs.findLast((m) => m.type === 'render')?.payload.widgets.find((w) => w.name === 'check');
        if (checkBox) { await stylePanel._receive({ type: 'select', path: checkBox.path }); }
        const sheet = stylePanel._msgs.findLast((m) => m.type === 'select')?.payload.props.find((row) => row.name === 'styleSheet');
        check('scoped preview QSS does not appear as a widget-local property', sheet?.value === '' && !sheet.modified);
        check('the styleSheet row does not expose a separate XML block', sheet && sheet.declared === undefined);
        fs.writeFileSync(picture, orangeIndicator, 'base64');
        await stylePanel._receive({ type: 'refresh' });
        check('QSS indicator pixels update when the discovered resource changes', !!image() && image() !== first);
        check('the swapped-in resource keeps the quoted url warning-free',
            cleanQss(sheetPayload()) && sheetPayload().png === image(), qssDetail(sheetPayload()));
        check('automatic style resources do not edit the form', !docTexts.has(fixture));
        config['qtDesigner.autoDiscoverStyleResources'] = false;
        const scansAfterQss = workspaceScans;
        await stylePanel._receive({ type: 'refresh' });
        check('turning discovery off drops previously discovered QSS resources',
            image() === withoutResources && workspaceScans === scansAfterQss);
        const originalPick = vscodeStub.window.showQuickPick;
        const originalFolder = vscodeStub.workspace.getWorkspaceFolder;
        try {
            vscodeStub.workspace.getWorkspaceFolder = () => vscodeStub.workspace.workspaceFolders[0];
            // A second bundle with the same alias must be identified by its own manifest.
            const duplicate = path.join(storageDir, 'alternate.qrc');
            fs.copyFileSync(manifest, duplicate);
            exposedManifests = [duplicate, manifest];
            const pickGroups = [];
            config['qtDesigner.extraRcc'] = ['alternate.qrc'];
            vscodeStub.window.showQuickPick = async (items) => {
                pickGroups.push(items);
                return items.find((i) => i.source === 'resource'); // cancel the resource list
            };
            await stylePanel._receive({ type: 'chooseImage', path: checkBox.path, prop: 'icon', kind: 'iconset' });
            check('cancelling shows configured resources without searching or importing',
                workspaceScans === scansAfterQss && !docTexts.has(fixture)
                && pickGroups.at(-1).some((i) => i.label === 'Configured preview resources')
                && pickGroups.at(-1).some((i) => i.description === 'alternate.qrc'));
            config['qtDesigner.extraRcc'] = [];
            vscodeStub.window.showQuickPick = async (items) => {
                pickGroups.push(items);
                return items.find((i) => i.source === 'resource') ?? items.find((i) => i.description === 'app-resources.qrc')
                    ?? items.find((i) => i.action === 'search');
            };
            await stylePanel._receive({ type: 'chooseImage', path: checkBox.path, prop: 'icon', kind: 'iconset' });
            const result = docTexts.get(fixture) ?? '';
            check('choosing a workspace icon writes its Qt path and imports its manifest',
                result.includes('<normaloff>:/app/indicator.png</normaloff>')
                && result.includes('<include location="app-resources.qrc"/>'));
            const change = (field, value) => stylePanel._receive({ type: 'chooseImage', path: checkBox.path,
                prop: 'icon', kind: 'iconset', field, value });
            await change('theme', 'edit-copy');
            await change('disabledon', undefined);
            check('workspace search lists both sources of the same alias; linked picks need no further scan',
                workspaceScans === scansAfterQss + 1 && pickGroups.some((items) =>
                    items.filter((i) => i.label === ':/app/indicator.png').map((i) => i.description).join(',')
                        === 'alternate.qrc,app-resources.qrc')
                && pickGroups.at(-1).some((i) => i.label === 'Referenced by this form'));
            // Wait for the post-render property update, not the snapshot from before the XML edits.
            const latestRows = () => stylePanel._msgs.findLast((m) => m.type === 'select').payload.props;
            for (let i = 0; i < 200 && !latestRows().some((r) => r.name === 'icon.disabledon' && r.value); i++) {
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            const rows = latestRows();
            const fields = rows.filter((r) => r.parent === 'icon');
            check('icon expands to Theme and eight mode/state properties in Designer order',
                rows.find((r) => r.name === 'icon')?.expandable && fields.map((r) => r.field).join(',') ===
                'theme,normaloff,normalon,disabledoff,disabledon,activeoff,activeon,selectedoff,selectedon');
            check('only explicit icon subproperties are marked for reset', fields.filter((r) => r.resettable)
                .map((r) => r.field).join(',') === 'theme,normaloff,disabledon');
            await change('disabledon', '');
            const cleared = docTexts.get(fixture);
            check('resetting Disabled On preserves Theme and Normal Off', !cleared.includes('<disabledon>')
                && cleared.includes('theme="edit-copy"') && cleared.includes('<normaloff>:/app/indicator.png</normaloff>'));

            const openSheet = async () => {
                await stylePanel._receive({ type: 'menuAction', id: 'editStyleSheet', path: checkBox.path, paths: [checkBox.path] });
                return stylePanel._msgs.findLast((m) => m.type === 'styleSheetDialog');
            };
            await stylePanel._receive({ type: 'contextMenu', path: checkBox.path, paths: [checkBox.path] });
            const actionIds = stylePanel._msgs.findLast((m) => m.type === 'menu').items.map((i) => i.id);
            check('a QWidget context menu offers Designer common actions alongside the local style editor',
                ['designer:objectName', 'designer:toolTip', 'designer:whatsThis', 'designer:sizeConstraints', 'editStyleSheet']
                    .every((id) => actionIds.includes(id)));
            for (const prop of ['toolTip', 'whatsThis']) {
                const previous = docTexts.get(fixture);
                await stylePanel._receive({ type: 'menuAction', id: 'designer:' + prop, path: checkBox.path, paths: [checkBox.path] });
                const menuDraft = stylePanel._msgs.findLast((m) => m.type === 'richTipDialog');
                check('the menu opens a rich text editor for ' + prop, menuDraft?.name === prop && !!menuDraft.token);
                const value = '<p>Menu <b>' + prop + '</b></p>';
                await stylePanel._receive({ type: 'saveRichTip', token: menuDraft?.token, value });
                check('saving from the menu writes rich text for ' + prop,
                    docTexts.get(fixture).includes('&lt;p&gt;Menu &lt;b&gt;' + prop + '&lt;/b&gt;&lt;/p&gt;')
                    && docTexts.get(fixture) !== previous);
                await stylePanel._receive({ type: 'openRichTip', path: checkBox.path, prop });
                const inspectorDraft = stylePanel._msgs.findLast((m) => m.type === 'richTipDialog');
                check('the inspector opens the same editor with the saved ' + prop,
                    inspectorDraft?.name === prop && inspectorDraft?.value === value && inspectorDraft?.token !== menuDraft?.token);
                const saved = docTexts.get(fixture);
                await stylePanel._receive({ type: 'closeRichTip', token: inspectorDraft?.token });
                await stylePanel._receive({ type: 'saveRichTip', token: inspectorDraft?.token, value: 'discarded' });
                check('closing the rich text editor discards changes to ' + prop, docTexts.get(fixture) === saved);
            }
            const beforeDraft = docTexts.get(fixture);
            const draft = await openSheet();
            check('the style editor opens on widget-local QSS, not global QSS', draft?.name === 'check' && draft.value === '');
            const sheetManifest = path.join(storageDir, 'sheet.qrc');
            fs.writeFileSync(sheetManifest, '<RCC><qresource prefix="/sheet"><file>indicator.png</file></qresource></RCC>');
            exposedManifests = [sheetManifest];
            vscodeStub.window.showQuickPick = async (items) => items.find((i) => i.action === 'search')
                ?? items.find((i) => i.description === 'sheet.qrc');
            await stylePanel._receive({ type: 'styleSheetResource', token: draft.token });
            const resource = stylePanel._msgs.findLast((m) => m.type === 'styleSheetResourceResult');
            check('browsing a stylesheet resource does not change the .ui', resource.path === ':/sheet/indicator.png'
                && docTexts.get(fixture) === beforeDraft);
            const localQss = `QCheckBox {\n  background-image: url("${resource.path}");\n}`;
            await stylePanel._receive({ type: 'saveStyleSheet', token: draft.token, value: localQss, close: false });
            const applied = docTexts.get(fixture);
            check('Apply writes the local QSS and used resource together', applied.includes('<include location="sheet.qrc"/>')
                && applied.includes('<string notr="true">' + localQss) && config['qtDesigner.styleSheet'].includes('QCheckBox::indicator'));
            await stylePanel._receive({ type: 'refresh' });
            await stylePanel._receive({ type: 'select', path: checkBox.path });
            const localSheet = latestRows().find((r) => r.name === 'styleSheet');
            check('a multiline local styleSheet stays in one row without a duplicate XML block',
                localSheet?.modified && !localSheet.multiline && localSheet.declared === undefined);
            await stylePanel._receive({ type: 'closeStyleSheet', token: draft.token });
            await stylePanel._receive({ type: 'saveStyleSheet', token: draft.token, value: 'ignored', close: true });
            check('a dismissed editor cannot overwrite the last Apply', docTexts.get(fixture) === applied);
            const reopened = await openSheet();
            await change('theme', 'edit-paste');
            const intervening = docTexts.get(fixture);
            await stylePanel._receive({ type: 'saveStyleSheet', token: reopened.token, value: 'color: red;', close: true });
            check('stale stylesheet drafts cannot overwrite an intervening edit', docTexts.get(fixture) === intervening
                && stylePanel._msgs.findLast((m) => m.type === 'styleSheetSaved')?.ok === false);
        } finally {
            vscodeStub.window.showQuickPick = originalPick;
            if (originalFolder) { vscodeStub.workspace.getWorkspaceFolder = originalFolder; }
            else { delete vscodeStub.workspace.getWorkspaceFolder; }
        }
        stylePanel.dispose();
        config['qtDesigner.styleSheet'] = '';
        vscodeStub.workspace.workspaceFolders = folders;
        delete vscodeStub.workspace.findFiles;
    }

    {
        // Global qtDesigner.styleSheet diagnostics: a bad setting has to be reported in the render
        // payload (payload.styleSheetWarnings) and must never stop the form from being drawn.
        const fixture = path.join(storageDir, 'global-stylesheet.ui');
        fs.writeFileSync(fixture, '<ui version="4.0"><class>Form</class><widget class="QWidget" name="form">'
            + '<widget class="QCheckBox" name="check"><property name="geometry"><rect><x>10</x><y>10</y>'
            + '<width>150</width><height>40</height></rect></property></widget></widget></ui>');
        const missingQss = path.join(storageDir, 'no-such-theme.qss');
        const diagPanel = await openUi(fixture);
        const diag = () => diagPanel._msgs.findLast((m) => m.type === 'render')?.payload;
        const warns = (p) => p?.styleSheetWarnings ?? [];
        const diagDetail = (p) => JSON.stringify({ png: !!p?.png, error: p?.error,
            styleSheetWarnings: p?.styleSheetWarnings });
        // The extension subscribes to configuration events, so *saving the settings* is enough
        // here - no explicit refresh message and no reopening the designer. Renders are still
        // throttled and a frame can be queued behind a render in flight, so a change counts as
        // applied only once a *new* payload object arrived for this panel.
        const applySheet = async (value) => {
            config['qtDesigner.styleSheet'] = value;
            const previous = diag();
            await changeSettings('qtDesigner.styleSheet');
            for (let i = 0; i < 800 && diag() === previous; i++) {
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            return diag();
        };
        const baseline = diag();
        check('a form with no global style sheet renders clean',
            !!baseline?.png && !baseline?.error && warns(baseline).length === 0, diagDetail(baseline));
        // An unreadable .qss (here: a path that does not exist) has to be reported, and the form
        // is still drawn exactly as if no sheet had been configured.
        const missing = await applySheet(missingQss);
        check('a missing global .qss is reported as a style sheet warning',
            warns(missing).length > 0, diagDetail(missing));
        check('a missing global .qss still renders the form',
            !!missing?.png && !missing?.error, diagDetail(missing));
        // The supported form of the setting is the rule block itself; a background is asserted
        // rather than a text colour so a real pixel change is required.
        const bare = 'QCheckBox { background: #ff00ff; }';
        const themed = await applySheet(bare);
        check('a bare inline QCheckBox rule changes the background pixels',
            !!themed?.png && themed.png !== baseline?.png, diagDetail(themed));
        check('a bare inline QCheckBox rule raises no style sheet warning',
            warns(themed).length === 0, diagDetail(themed));
        // The usual paste accident: the sheet text still carries its literal outer double quotes.
        // Qt drops the whole sheet, so the preview stays at the baseline and has to say why.
        const quoted = await applySheet('"' + bare + '"');
        check('a style sheet wrapped in literal quotes is reported',
            warns(quoted).length > 0, diagDetail(quoted));
        check('a wholly quoted style sheet leaves the preview at the baseline',
            !!quoted?.png && !quoted?.error && quoted.png === baseline?.png, diagDetail(quoted));
        // An unclosed rule block is the same class of mistake: reported, preview still produced.
        const broken = await applySheet('QCheckBox { background: #00ff00;');
        check('an unclosed style sheet block is reported', warns(broken).length > 0, diagDetail(broken));
        check('an unclosed style sheet block still renders', !!broken?.png && !broken?.error, diagDetail(broken));
        // Repairing the text clears the complaint, and so does clearing the setting.
        const repaired = await applySheet(bare);
        check('closing the rule block clears the style sheet warning',
            warns(repaired).length === 0 && repaired?.png === themed?.png, diagDetail(repaired));
        const cleared = await applySheet('');
        check('clearing the global style sheet clears the warning and the styling',
            warns(cleared).length === 0 && cleared?.png === baseline?.png && !cleared?.error, diagDetail(cleared));
        // ---- the saved setting itself has to reach an open preview: no reopen, no reload ----
        const sheetHtml = diagPanel.webview.html;
        const restyled = await applySheet(bare);
        check('a saved qtDesigner.styleSheet restyles the open preview without a reopen',
            !!restyled?.png && restyled.png === themed?.png && warns(restyled).length === 0,
            diagDetail(restyled));
        check('applying a saved setting does not reload the preview webview',
            diagPanel.webview.html === sheetHtml);
        // An unrelated setting has to leave every preview alone: each frame costs a Qt process.
        const untouched = diag();
        await changeSettings('editor.tabSize');
        await new Promise((resolve) => setTimeout(resolve, 150));
        check('a setting outside qtDesigner does not repaint the preview',
            diag() === untouched, diagDetail(untouched));
        // A style picked in the panel toolbar outranks qtDesigner.style: saving that setting may
        // neither reset the pick nor spend a frame that could not look any different.
        await diagPanel._receive({ type: 'setPreviewStyle', style: '' });
        const overridden = diag();
        config['qtDesigner.style'] = 'fusion';
        await changeSettings('qtDesigner.style');
        await new Promise((resolve) => setTimeout(resolve, 150));
        check('qtDesigner.style neither resets the toolbar style nor repaints that panel',
            diag() === overridden && overridden?.configuredStyle === '', diagDetail(overridden));
        config['qtDesigner.style'] = '';
        // A second designer that happens to be open follows the very same saved change. It is a
        // different form (its own XML and its own picture, so its frames can never be confused
        // with the first one's) and it starts unstyled: the sheet is cleared in the settings
        // *without* an event, so its first frame is the clean form.
        const peerFixture = path.join(storageDir, 'global-stylesheet-peer.ui');
        fs.writeFileSync(peerFixture, '<ui version="4.0"><class>PeerForm</class><widget class="QWidget" name="PeerForm">'
            + '<property name="geometry"><rect><x>0</x><y>0</y><width>220</width><height>90</height></rect></property>'
            + '<widget class="QCheckBox" name="otherCheck"><property name="geometry"><rect><x>20</x><y>20</y>'
            + '<width>180</width><height>60</height></rect></property></widget></widget></ui>');
        config['qtDesigner.styleSheet'] = '';
        const peer = await openUi(peerFixture);
        const peerPng = () => peer._msgs.findLast((m) => m.type === 'render')?.payload?.png;
        // A fresh panel can answer its open sequence with more than one frame, so the baseline is
        // taken after the peer settled - otherwise the second frame of the open itself would look
        // like the repaint this check waits for.
        await new Promise((resolve) => setTimeout(resolve, 250));
        const peerClean = peerPng();
        const localBefore = diag();
        // A third sheet: now *both* panels have to move - the peer away from its clean frame, the
        // first panel away from the magenta one. Pixels are the condition, not "a new payload
        // arrived": a frame that was already in flight before the change counts as new as well,
        // and that is exactly what made this check flaky for two designers on the same XML.
        const green = 'QCheckBox { background: #00ff00; }';
        config['qtDesigner.styleSheet'] = green;
        await changeSettings('qtDesigner.styleSheet');
        for (let i = 0; i < 800 && (peerPng() === peerClean || diag()?.png === themed?.png); i++) {
            await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const peerThemed = peer._msgs.findLast((m) => m.type === 'render')?.payload;
        const localAfter = diag();
        check('every open designer repaints from the saved setting with its own new frame',
            !!peerClean && !!peerThemed?.png && peerThemed.png !== peerClean
            && peerThemed.png !== themed?.png && !peerThemed?.error
            && (peerThemed?.styleSheetWarnings ?? []).length === 0
            && localAfter !== localBefore && !!localAfter?.png && localAfter.png !== themed?.png,
            JSON.stringify({
                peerChangedFrame: peerThemed?.png !== peerClean,
                peerNotMagentaFrame: peerThemed?.png !== themed?.png,
                peerHasPng: !!peerThemed?.png,
                peerHead: String(peerThemed?.png).slice(0, 32),
                cleanHead: String(peerClean).slice(0, 32),
                localNewPayload: localAfter !== localBefore,
                localLeftMagentaFrame: localAfter?.png !== themed?.png,
                localHead: String(localAfter?.png).slice(0, 32),
                peerWarnings: peerThemed?.styleSheetWarnings ?? [],
                peerError: peerThemed?.error,
            }));
        peer.dispose();
        config['qtDesigner.styleSheet'] = '';
        diagPanel.dispose();
    }

    {
        // settings.json side of the same setting: the JSONC scanner of styleSheetSettings.ts. It is
        // required product code (the extension registers its diagnostics), so the module is loaded
        // without a fallback - a missing build has to fail the run, not skip quietly. The scanner
        // itself is a pure text function: no Qt and no VS Code needed for these cases.
        const findSetting = require('../out/styleSheetSettings.js').findStyleSheetSetting;
        const plain = '{\n  "editor.tabSize": 4,\n  "qtDesigner.styleSheet": "themes/dark.qss"\n}\n';
        const hit = findSetting(plain);
        check('the settings.json scanner reads the value and its exact range',
            hit?.value === 'themes/dark.qss'
            && plain.slice(hit.start, hit.end) === '"themes/dark.qss"', JSON.stringify(hit));
        const commented = findSetting('{\n  /* the sheet of this project */\n'
            + '  "qtDesigner.styleSheet": "QCheckBox { background: #ff00ff; }",\n}\n');
        check('comments, braces in the sheet and a trailing comma do not hide the setting',
            commented?.value === 'QCheckBox { background: #ff00ff; }', JSON.stringify(commented));
        const elsewhere = findSetting('{\n  "editor.rulers": [],\n  "notes": "qtDesigner.styleSheet is unset"\n}\n');
        check('the setting name inside another value is not the setting', elsewhere === undefined,
            JSON.stringify(elsewhere));
        const twice = findSetting('{\n  "qtDesigner.styleSheet": "first.qss",\n'
            + '  "qtDesigner.styleSheet": "second.qss"\n}\n');
        check('a duplicated key keeps the last value, like JSON.parse',
            twice?.value === 'second.qss', JSON.stringify(twice));
    }
    {
        // Pure checks of the runtime setting-problem reporting. Both functions judge values
        // that were already probed and run no command - the same contract that keeps the
        // warning strip honest in the product code.
        const { lookSettingWarnings } = require('../out/panel.js');
        const { qmakeFallbackNote } = require('../out/toolchain.js');
        const known = ['Windows', 'Fusion'];
        const two = lookSettingWarnings({
            style: 'NoSuchStyleA', paletteFrom: 'NoSuchStyleB',
            availableStyles: known, appliedStyle: 'windows',
        });
        check('an unknown style and an unknown paletteFrom each report one problem',
            two.length === 2 && two[0].includes('NoSuchStyleA') && two[0].includes('windows')
            && two[1].includes('NoSuchStyleB'), JSON.stringify(two));
        check('known style names are judged case insensitively',
            lookSettingWarnings({ style: 'fusion', paletteFrom: 'WINDOWS', availableStyles: known }).length === 0);
        check('an empty style/paletteFrom is the platform default, not a problem',
            lookSettingWarnings({ style: '', paletteFrom: '   ', availableStyles: known }).length === 0);
        check('without a real style catalog there is no verdict',
            lookSettingWarnings({ style: 'NoSuchStyleA', paletteFrom: 'NoSuchStyleB', availableStyles: [] }).length === 0
            && lookSettingWarnings({ style: 'NoSuchStyleA', availableStyles: undefined }).length === 0);
        check('no fallback note for a configured qmake that is the one in use',
            qmakeFallbackNote('', { qmake: '/usr/bin/qmake' }) === undefined
            && qmakeFallbackNote('/opt/Qt/6.5.3/gcc_64/bin/qmake', { qmake: '/opt/Qt/6.5.3/gcc_64/bin/qmake' }) === undefined);
        const qnote = qmakeFallbackNote('/no/such/qmake', { qmake: '/usr/bin/qmake', overrideIssue: 'the file does not exist' });
        check('an unused explicit qmake names both paths and the probe reason',
            typeof qnote === 'string' && qnote.includes('/no/such/qmake') && qnote.includes('/usr/bin/qmake')
            && qnote.includes('the file does not exist'), qnote);
        const qbare = qmakeFallbackNote('/other/bin/qmake', { qmake: '/usr/bin/qmake' });
        check('a fallback without a recorded reason still names the qmake in use',
            typeof qbare === 'string' && qbare.includes('/other/bin/qmake') && qbare.includes('/usr/bin/qmake'), qbare);
        check('nothing detected yet means no note to give',
            qmakeFallbackNote('/no/such/qmake', undefined) === undefined);
    }

    {
        // qtDesigner.style / qtDesigner.paletteFrom at runtime: QStyleFactory ignores an
        // unknown name in silence, so the preview has to say that the setting did not apply -
        // and go quiet again once it is repaired. These join the styleSheetWarnings strip the
        // QSS contract uses; the form must still render, never a render error.
        const fixture = path.join(storageDir, 'look-settings.ui');
        fs.writeFileSync(fixture, '<ui version="4.0"><class>Form</class><widget class="QWidget" name="form">'
            + '<property name="geometry"><rect><x>0</x><y>0</y><width>200</width><height>80</height></rect></property>'
            + '<widget class="QPushButton" name="btn"><property name="geometry"><rect><x>10</x><y>10</y>'
            + '<width>120</width><height>40</height></rect></property><property name="text"><string>Go</string></property>'
            + '</widget></widget></ui>');
        const lookPanel = await openUi(fixture);
        const look = () => lookPanel._msgs.findLast((m) => m.type === 'render')?.payload;
        const lookWarns = (p) => p?.styleSheetWarnings ?? [];
        const lookDetail = (p) => JSON.stringify({ png: !!p?.png, error: p?.error, style: p?.style,
            availableStyles: p?.availableStyles, styleSheetWarnings: p?.styleSheetWarnings });
        // Same rule as the style sheet tests: a change counts as applied only once a *new*
        // payload object arrived for this panel (renders are throttled and queue-jump).
        const applyLook = async (key, value) => {
            config[`qtDesigner.${key}`] = value;
            const previous = look();
            await changeSettings(`qtDesigner.${key}`);
            for (let i = 0; i < 800 && look() === previous; i++) {
                await new Promise((resolve) => setTimeout(resolve, 25));
            }
            return look();
        };
        const clean = look();
        check('clean look settings render without setting problems',
            !!clean?.png && !clean?.error && lookWarns(clean).length === 0, lookDetail(clean));
        const badStyle = await applyLook('style', 'NoSuchStyleA');
        check('an unknown qtDesigner.style is reported and the form still renders',
            lookWarns(badStyle).some((w) => w.includes('NoSuchStyleA')) && !!badStyle?.png && !badStyle?.error,
            lookDetail(badStyle));
        const badBoth = await applyLook('paletteFrom', 'NoSuchStyleB');
        check('an unknown qtDesigner.paletteFrom joins the style problem',
            lookWarns(badBoth).some((w) => w.includes('NoSuchStyleB'))
            && lookWarns(badBoth).some((w) => w.includes('NoSuchStyleA'))
            && !!badBoth?.png && !badBoth?.error, lookDetail(badBoth));
        // Recovery: a style the running Qt really has (from its own catalog), then back to the
        // default palette. An unavailable first style must not block the second from clearing.
        const real = (badBoth?.availableStyles ?? [])[0] ?? '';
        check('the helper reports the style catalog it really has', !!real, lookDetail(badBoth));
        const fixedStyle = await applyLook('style', real);
        check('a valid style clears its problem and leaves only the palette one',
            !lookWarns(fixedStyle).some((w) => w.includes('NoSuchStyleA'))
            && lookWarns(fixedStyle).some((w) => w.includes('NoSuchStyleB')), lookDetail(fixedStyle));
        const clearedLook = await applyLook('paletteFrom', '');
        check('clearing paletteFrom restores a clean warning strip',
            lookWarns(clearedLook).length === 0 && !!clearedLook?.png && !clearedLook?.error, lookDetail(clearedLook));
        lookPanel.dispose();
        config['qtDesigner.style'] = '';
        config['qtDesigner.paletteFrom'] = '';
    }

    let blueResourcePng;
    {
        // Updating an asset without touching its QRC manifest must change the preview on refresh.
        const fixture = path.join(storageDir, 'resource-refresh.ui');
        const manifest = path.join(storageDir, 'preview.qrc');
        const picture = path.join(storageDir, 'pixel.ppm');
        fs.writeFileSync(manifest, '<RCC><qresource prefix="/audit"><file>pixel.ppm</file></qresource></RCC>');
        const pixel = (rgb) => 'P3\n2 2\n255\n' + Array(4).fill(rgb).join('\n') + '\n';
        fs.writeFileSync(picture, pixel('255 0 0'));
        fs.writeFileSync(fixture, '<ui version="4.0"><class>Form</class><widget class="QLabel" name="form"><property name="pixmap">'
            + '<pixmap resource="preview.qrc">:/audit/pixel.ppm</pixmap></property></widget><resources>'
            + '<include location="preview.qrc"/></resources></ui>');
        const resourcePanel = await openUi(fixture);
        const image = () => resourcePanel._msgs.findLast((m) => m.type === 'render')?.payload.png;
        const before = image();
        fs.writeFileSync(picture, pixel('0 0 255'));
        await resourcePanel._receive({ type: 'refresh' });
        check('refresh recompiles changed QRC assets, even when the manifest stays the same',
            !!before && !!image() && before !== image());
        blueResourcePng = image();
        resourcePanel.dispose();
    }

    {
        // qtDesigner.extraRcc may name an already compiled .rcc. It has to be registered as it is:
        // running rcc on a binary bundle fails with "RCC Parse Error", and the form then renders
        // without any of its :/ resources (stylesheet images fall back to the style's own drawing).
        const rccDir = path.join(storageDir, 'rcc');
        const built = fs.existsSync(rccDir)
            ? fs.readdirSync(rccDir).filter((f) => f.endsWith('.rcc')).map((f) => path.join(rccDir, f))
                .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
            : undefined;
        const fixture = path.join(storageDir, 'rcc-only.ui');
        fs.writeFileSync(fixture, '<ui version="4.0"><class>Form</class><widget class="QLabel" name="form">'
            + '<property name="pixmap"><pixmap resource="preview.qrc">:/audit/pixel.ppm</pixmap></property>'
            + '</widget></ui>');
        config['qtDesigner.extraRcc'] = built ? [built] : [];
        const rccPanel = await openUi(fixture);
        const rendered = rccPanel._msgs.findLast((m) => m.type === 'render')?.payload;
        check('a compiled .rcc listed in qtDesigner.extraRcc is registered as it is',
            !!built && !!blueResourcePng && rendered?.png === blueResourcePng,
            built ? String(rendered?.png === blueResourcePng) : 'no compiled rcc to test with');
        config['qtDesigner.extraRcc'] = [];
        rccPanel.dispose();
    }

    {
        // Settings are hand-typed JSON: a wrong type must cost the one value, never the whole
        // preview. Both helpers read a setting and decide whether to trust it.
        const renderMod = require('../out/render.js');
        check('a QSS value that is nothing but comments is not read as a path',
            renderMod.commentOnlyStyleSheet('/* themes/dark.qss */') === true
            && renderMod.commentOnlyStyleSheet(' /* a */\n/* b */ ') === true
            && renderMod.commentOnlyStyleSheet('themes/dark.qss') === false
            && renderMod.commentOnlyStyleSheet('QPushButton { color: red } /* note */') === false
            && renderMod.commentOnlyStyleSheet('/* unclosed') === false
            && renderMod.commentOnlyStyleSheet(42) === false
            && renderMod.commentOnlyStyleSheet(null) === false);
        const { configuredQmakePath } = require('../out/toolchain.js');
        const qmakeWas = config['qtDesigner.qmakePath'];
        config['qtDesigner.qmakePath'] = '  C:/Qt/bin/qmake.exe  ';
        const trimmedQmake = configuredQmakePath();
        config['qtDesigner.qmakePath'] = 42;
        const junkQmake = configuredQmakePath();
        config['qtDesigner.qmakePath'] = '   ';
        const blankQmake = configuredQmakePath();
        if (qmakeWas === undefined) { delete config['qtDesigner.qmakePath']; }
        else { config['qtDesigner.qmakePath'] = qmakeWas; }
        check('qtDesigner.qmakePath is trimmed, a non-string or blank counts as unset',
            trimmedQmake === 'C:/Qt/bin/qmake.exe' && junkQmake === undefined && blankQmake === undefined,
            `${trimmedQmake} / ${String(junkQmake)} / ${String(blankQmake)}`);
    }

    {
        // A canvas colour typed as a number used to throw while the panel HTML was built and left
        // every preview closed; a commented-out style sheet was hunted as a file. Both settings
        // now travel to the open panel without a frame when they are saved.
        const fixture = path.join(storageDir, 'saved-settings.ui');
        fs.writeFileSync(fixture, '<ui version="4.0"><class>Form</class><widget class="QWidget" name="form">'
            + '<property name="geometry"><rect><x>0</x><y>0</y><width>40</width><height>20</height></rect>'
            + '</property></widget></ui>');
        const canvasWas = config['qtDesigner.canvasColor'];
        const sheetWas = config['qtDesigner.styleSheet'];
        config['qtDesigner.canvasColor'] = 42;
        config['qtDesigner.styleSheet'] = '/* themes/dark.qss */';
        const savedPanel = await openUi(fixture);
        const frame = savedPanel._msgs.findLast((m) => m.type === 'render')?.payload;
        check('a non-string canvas colour and a commented-out style sheet still open the preview',
            !!frame?.png && !frame?.error && frame?.canvasColor === ''
            && !(frame?.styleSheetWarnings ?? []).some((w) => String(w).includes('dark.qss')),
            `${String(frame?.error)} ${JSON.stringify(frame?.styleSheetWarnings)}`);
        const frames = savedPanel._msgs.filter((m) => m.type === 'render').length;
        config['qtDesigner.canvasColor'] = ' #123456 ';
        await changeSettings('qtDesigner.canvasColor');
        const recolored = savedPanel._msgs.findLast((m) => m.type === 'canvasColor');
        config['qtDesigner.showGrid'] = false;
        await changeSettings('qtDesigner.showGrid');
        const hiddenGrid = savedPanel._msgs.findLast((m) => m.type === 'gridVisibility');
        check('a saved canvas colour and grid setting reach the open panel without another frame',
            recolored?.canvasColor === '#123456' && hiddenGrid?.showGrid === false
            && savedPanel._msgs.filter((m) => m.type === 'render').length === frames,
            JSON.stringify({ recolored: recolored?.canvasColor, hiddenGrid: hiddenGrid?.showGrid, frames }));
        savedPanel.dispose();
        if (canvasWas === undefined) { delete config['qtDesigner.canvasColor']; }
        else { config['qtDesigner.canvasColor'] = canvasWas; }
        if (sheetWas === undefined) { delete config['qtDesigner.styleSheet']; }
        else { config['qtDesigner.styleSheet'] = sheetWas; }
        delete config['qtDesigner.showGrid'];
    }

    {
        // qtDesigner.extraRcc is typed by hand as well: junk entries must not stop a render, and
        // an absolute manifest is a manifest - it used to be looked up inside the workspace
        // folders only, so this one (storageDir is outside test/fixtures) never reached the helper.
        const outside = path.join(storageDir, 'outside');
        fs.mkdirSync(outside, { recursive: true });
        const manifest = path.join(outside, 'outside.qrc');
        fs.writeFileSync(manifest, '<RCC><qresource prefix="/audit"><file>pixel.ppm</file></qresource></RCC>');
        fs.writeFileSync(path.join(outside, 'pixel.ppm'),
            'P3\n2 2\n255\n' + Array(4).fill('0 0 255').join('\n') + '\n');
        const fixture = path.join(storageDir, 'extra-rcc-absolute.ui');
        fs.writeFileSync(fixture, '<ui version="4.0"><class>Form</class><widget class="QLabel" name="form">'
            + '<property name="pixmap"><pixmap>:/audit/pixel.ppm</pixmap></property></widget></ui>');
        const extraWas = config['qtDesigner.extraRcc'];
        config['qtDesigner.extraRcc'] = [42, null, '   ', {}];
        const junkPanel = await openUi(fixture);
        const junkFrame = junkPanel._msgs.findLast((m) => m.type === 'render')?.payload;
        junkPanel.dispose();
        config['qtDesigner.extraRcc'] = [42, null, '   ', manifest, manifest];
        const mixedPanel = await openUi(fixture);
        const mixedFrame = mixedPanel._msgs.findLast((m) => m.type === 'render')?.payload;
        mixedPanel.dispose();
        if (extraWas === undefined) { delete config['qtDesigner.extraRcc']; }
        else { config['qtDesigner.extraRcc'] = extraWas; }
        check('a mixed qtDesigner.extraRcc list renders, its absolute entry arrives from outside the folder',
            !!junkFrame?.png && !junkFrame?.error && !!mixedFrame?.png && !mixedFrame?.error
            // The strict half only means something when rcc really produced the blue frame above.
            && (!blueResourcePng
                || (mixedFrame?.png === blueResourcePng && junkFrame?.png !== mixedFrame?.png)),
            JSON.stringify({ junk: String(junkFrame?.error), mixed: String(mixedFrame?.error) }));
    }

    await require('./inspector-roundtrip')({ openUi, storageDir, docTexts });
    const beforeBuilds = logs.filter((entry) => entry.includes('[toolchain] build finished')).length;
    await commands['qtui.rebuildRenderer']();
    check('rebuild runs the native compiler even when there is already a built helper',
        logs.filter((entry) => entry.includes('[toolchain] build finished')).length === beforeBuilds + 1);

    return finish();
}

function finish() {
    console.log(`\n${failures === 0 ? 'All passed' : failures + ' failed'}`);
    try { fs.rmSync(storageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error('smoke test crashed:', e);
    process.exit(1);
});
