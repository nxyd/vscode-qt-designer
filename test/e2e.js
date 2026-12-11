#!/usr/bin/env node
/**
 * Two-way end-to-end test: the real media/client.js (running in a DOM sandbox) and the real
 * extension side (vscode stub + out/*.js) wired into one loop:
 *
 *   webview keyboard/mouse events -> client.js -> postMessage -> panel.ts -> writes the .ui file
 *                                                          ↓
 *   client.js repaints <- postMessage <- panel.ts <- re-render <-
 *
 * test/client.js only checks "which messages did I send", test/smoke.js only checks "what does the
 * extension do with a message". Bugs like the arrow keys live exactly on the seam (a message nobody
 * handles / handled but the UI lags / de-duplicated when sent twice), so both ends must run together. Usage: node test/e2e.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const Module = require('module');

const { El, buildDom } = require('./_dom.js');

const projectRoot = path.join(__dirname, 'fixtures');
// Uses the sample file by default; QTUI_E2E_UI=<path> runs the same cases on a real .ui
const sampleUi = process.env.QTUI_E2E_UI
    ? path.resolve(process.env.QTUI_E2E_UI)
    : path.join(projectRoot, 'SearchListWindow.ui');
const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qtui-e2e-'));
const logs = [];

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
}

function makeUri(p) {
    return { scheme: 'file', fsPath: p, path: p, toString() { return 'file://' + p; } };
}
const Uri = {
    file: makeUri,
    joinPath(uri, ...parts) { return makeUri(path.join(uri.fsPath, ...parts)); },
};

const docTexts = new Map();
const changeListeners = [];
let editCount = 0;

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
        isDirty: false,
        getText() { return text; },
        positionAt(offset) {
            const before = text.slice(0, offset);
            const lines = before.split('\n');
            return new Position(lines.length - 1, lines[lines.length - 1].length);
        },
    };
}

/** Text of the current .ui file "on disk" */
function currentText(p) {
    return docTexts.has(p) ? docTexts.get(p) : fs.readFileSync(p, 'utf8');
}

// ------------------------------------------------------------------ Webview

/** The webview client that is currently attached (only one file is tested at a time) */
let client = null;

function makePanel() {
    const panel = {
        viewColumn: 1,
        active: true,
        visible: true,
        webview: {
            html: '',
            cspSource: 'vscode-webview:',
            options: undefined,
            asWebviewUri: (u) => ({ toString: () => 'vscode-webview://media/' + path.basename(u.fsPath) }),
            postMessage: async (m) => {
                // real VS Code asserts (assertNotDisposed) when the webview API is used after disposal
                if (panel._disposed) {
                    throw new Error('Assertion Failed: Argument is `undefined` or `null`.');
                }
                // In real VS Code a message sent before the script is ready is dropped; do the same,
                // which also exercises the "resend on ready" path.
                if (client) { client.deliver(m); }
                return true;
            },
            onDidReceiveMessage: (cb) => { panel._receive = cb; return { dispose() { } }; },
        },
        reveal() { },
        onDidDispose: (cb) => { panel._onDispose = cb; return { dispose() { } }; },
        onDidChangeViewState: (cb) => {
            panel._viewState = cb;
            Promise.resolve().then(() => cb({ webviewPanel: panel }));
            return { dispose() { } };
        },
        dispose() {
            panel._disposed = true;
            if (panel._onDispose) { panel._onDispose(); }
        },
    };
    return panel;
}

/** Start the real media/client.js in a DOM sandbox and wire it to the panel */
function bootClient(panel) {
    const ids = buildDom();
    ids.viewport.clientWidth = 1000;
    ids.viewport.clientHeight = 800;
    const body = new El('body');
    const posted = [];
    const winListeners = {};
    const docListeners = {};

    const sandbox = {
        console,
        document: {
            body,
            getElementById: (id) => ids[id] || null,
            createElement: (t) => new El(t),
            createTextNode: (t) => { const n = new El('#text'); n.textContent = t; return n; },
            hasFocus: () => true,
            addEventListener: (t, fn) => { (docListeners[t] = docListeners[t] || []).push(fn); },
        },
        window: {
            devicePixelRatio: 1,
            addEventListener: (t, fn) => { (winListeners[t] = winListeners[t] || []).push(fn); },
            removeEventListener() { },
        },
        getComputedStyle: () => ({ fontFamily: 'sans-serif', color: '#cccccc' }),
        acquireVsCodeApi: () => ({
            postMessage: (m) => {
                posted.push(m);
                if (panel._receive) { return panel._receive(m); }
                return undefined;
            },
        }),
        setTimeout, clearTimeout, Math, Set, Map, JSON, String, Number, Object, Array,
        Boolean, parseInt, parseFloat, isNaN, isFinite, RegExp, Error,
    };
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);

    const received = [];
    const api = {
        ids,
        posted,
        received,
        sandbox,
        deliver: (msg) => {
            received.push(msg);
            for (const fn of winListeners.message || []) { fn({ data: msg }); }
        },
        key: (key, opts) => {
            const ev = {
                key,
                shiftKey: false, ctrlKey: false, metaKey: false, altKey: false,
                target: { tagName: 'BODY' },
                prevented: false,
                preventDefault() { ev.prevented = true; },
                stopPropagation() { },
                ...(opts || {}),
            };
            for (const fn of winListeners.keydown || []) { fn(ev); }
            return ev;
        },
        mouse: (type, ev) => {
            for (const fn of winListeners[type] || []) {
                fn({ stopPropagation() { }, preventDefault() { }, ...ev });
            }
        },
        /** Click the hotspot of a widget path (same as a user clicking it on the canvas) */
        clickHotspot(widgetPath) {
            const key = widgetPath.join('.');
            const h = ids.hotspots.children.find((c) => c.dataset.key === key);
            if (!h) { return false; }
            h.dispatch('click', { stopPropagation() { }, preventDefault() { }, ctrlKey: false, metaKey: false });
            return true;
        },
        hotspot(widgetPath) {
            const key = widgetPath.join('.');
            return ids.hotspots.children.find((c) => c.dataset.key === key);
        },
        /** Last render payload received */
        lastRender() {
            for (let i = received.length - 1; i >= 0; i--) {
                if (received[i].type === 'render') { return received[i].payload; }
            }
            return undefined;
        },
        messages(type) { return received.filter((m) => m.type === type); },
    };

    client = api;
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'media', 'tree.js'), 'utf8'),
        sandbox, { filename: 'tree.js' });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'media', 'client.js'), 'utf8'),
        sandbox, { filename: 'client.js' });
    return api;
}

const config = {
    'qtDesigner.liveUpdate': true,
    'qtDesigner.gridSize': 1,     // main cases use 1px for easy assertions; the grid is tested later
    'qtDesigner.showGrid': true,
    'qtDesigner.qmakePath': process.env.QTUI_QMAKE || '',
    'qtDesigner.extraRcc': [],
    'qtDesigner.canvasColor': '',
};

const commands = {};
const contextKeys = {};
const state = { errorMessage: undefined };

const vscodeStub = {
    env: { clipboard: { readText: async () => '' } },
    ViewColumn: { One: 1, Two: 2, Beside: -2 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    ProgressLocation: { Window: 10, Notification: 15 },
    TextEditorRevealType: { InCenter: 2 },
    Position, Range, Selection, WorkspaceEdit, Uri,
    workspace: {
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
        onDidSaveTextDocument: () => ({ dispose() { } }),
        onDidCloseTextDocument: () => ({ dispose() { } }),
        openTextDocument: async (uri) => makeDoc(uri),
        applyEdit: async (edit) => {
            editCount++;
            for (const op of edit.ops || []) {
                const cur = docTexts.get(op.uri.fsPath) ?? fs.readFileSync(op.uri.fsPath, 'utf8');
                const startOff = offsetOf(cur, op.range.start);
                const endOff = offsetOf(cur, op.range.end);
                docTexts.set(op.uri.fsPath, cur.slice(0, startOff) + op.text + cur.slice(endOff));
                for (const cb of changeListeners) {
                    cb({ document: makeDoc(op.uri), contentChanges: [{ text: op.text }] });
                }
            }
            return true;
        },
    },
    // vscode.l10n: the stub returns the English source (same as an English UI)
    l10n: {
        t: (message, ...args) => {
            let out = String(message);
            args.forEach((v, i) => { out = out.split('{' + i + '}').join(String(v)); });
            return out;
        },
    },
    window: {
        activeTextEditor: undefined,
        createOutputChannel: () => ({
            append(s) { logs.push(String(s)); }, appendLine(s) { logs.push(String(s)); },
            show() { }, dispose() { },
        }),
        createWebviewPanel: () => makePanel(),
        registerWebviewViewProvider: () => ({ dispose() { } }),
        registerCustomEditorProvider: (viewType, provider) => {
            vscodeStub._provider = provider;
            return { dispose() { } };
        },
        onDidChangeActiveColorTheme: () => ({ dispose() { } }),
        showErrorMessage: async (m) => { state.errorMessage = m; return undefined; },
        showWarningMessage: async () => undefined,
        showInformationMessage: async () => undefined,
        setStatusBarMessage: () => ({ dispose() { } }),
        showTextDocument: async (doc) => ({ selection: null, revealRange() { } }),
        withProgress: async (_o, task) => task(),
    },
    commands: {
        registerCommand: (id, fn) => { commands[id] = fn; return { dispose() { } }; },
        executeCommand: async (id, ...args) => {
            if (id === 'setContext') { contextKeys[args[0]] = args[1]; return undefined; }
            if (commands[id]) { return commands[id](...args); }
            return undefined;
        },
    },
};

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
        console.log(`  ✗ ${name}${detail !== undefined ? ' — ' + detail : ''}`);
    }
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitFor(fn, ms = 4000, step = 20) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
        if (fn()) { return true; }
        await sleep(step);
    }
    return false;
}

// --------------------------------------------------------------- main flow

async function main() {
    console.log('Two-way end-to-end test\n');

    if (!fs.existsSync(sampleUi)) {
        console.log(`Sample file not found: ${sampleUi}`);
        process.exit(1);
    }

    const extension = require('../out/extension.js');
    const uiXml = require('../out/uiXml.js');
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

    const provider = vscodeStub._provider;
    const panel = makePanel();
    provider.resolveCustomTextEditor(
        makeDoc(makeUri(sampleUi)), panel,
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { } }) });

    // ---- 1. client startup: ready -> the extension resends the render
    const c = bootClient(panel);
    // The first run compiles the renderer on the spot, give it time
    const gotRender = await waitFor(() => !!c.lastRender(), 180000, 100);
    check('render received after the webview starts', gotRender);
    if (!gotRender) {
        console.log('\nExtension log:\n' + logs.join('\n'));
        return finish();
    }
    const p0 = c.lastRender();
    check('render has no error', !p0.error, p0.error);
    check('widget hotspots were created', c.ids.hotspots.children.length > 3,
        String(c.ids.hotspots.children.length));

    const geomOf = (name) => {
        const idx = uiXml.indexUi(uiXml.parseXml(currentText(sampleUi)));
        const w = idx.widgets.get(name);
        return w && w[0] && w[0].props.get('geometry')
            ? w[0].props.get('geometry').value.split(',').map(Number)
            : undefined;
    };
    const widgetCount = () => uiXml.indexUi(uiXml.parseXml(currentText(sampleUi))).ordered.length;

    const btnName = process.env.QTUI_E2E_WIDGET || 'btn_ok_';
    const btn = p0.widgets.find((w) => w.name === btnName);
    check(`the render contains ${btnName}`, !!btn);
    if (!btn) { return finish(); }
    const count0 = widgetCount();

    // ---- 2. click a hotspot to select
    check('the button hotspot can be clicked', c.clickHotspot(btn.path));
    await waitFor(() => c.messages('select').length > 0);
    check('the extension returned the properties', c.messages('select').length > 0);
    check('a selection box appears on the canvas', c.ids.markers.children.length > 0,
        String(c.ids.markers.children.length));

    // the tree and the properties must live in the page (right column), not in an activity bar panel
    check('the widget tree is rendered in the page', c.ids.tree.children.length > 3,
        String(c.ids.tree.children.length));
    check('the property table is rendered in the page', c.ids.props.children.length > 1,
        String(c.ids.props.children.length));
    check('the property table names the current widget', /btn_ok_/.test(c.ids.propFor.textContent),
        c.ids.propFor.textContent);
    const findRow = (node, name) => node.classList.contains('prop-row') && node.children[0]?.textContent === name
        ? node : node.children.map((child) => findRow(child,name)).find(Boolean);
    const textGroup = c.ids.props.children.find((group) => group.tagName === 'DETAILS' && findRow(group,'text'));
    check('property groups are expanded by default', textGroup?.open === true);
    const font = c.ids.props.children.flatMap((g) => g.children).find((p) =>
        p.classList.contains('prop-compound') && p.children[0]?.textContent.startsWith('font'));
    check('the font fields are collapsed by default', font?.open === false);
    font?.children[0].dispatch('click');
    check('the font fields can be expanded', font?.open === true);
    const textRow = textGroup && findRow(textGroup,'text');
    check('the property table has a text row', !!textRow);
    if (textRow) {
        const inp = textRow.children.find((x) => x.tagName === 'INPUT');
        check('the text row is an editable input', !!inp);
        if (inp) {
            const pngBefore = (c.messages('render').slice(-1)[0] || {}).payload.png;
            const selBefore = c.messages('select').length;
            inp.value = '确定';
            inp.dispatch('keydown', { key: 'Enter', preventDefault() { }, stopPropagation() { } });
            const okWrite = await waitFor(
                () => currentText(sampleUi).includes('<string>确定</string>'), 5000);
            check('editing a property in the page writes the .ui', okWrite);

            // it must re-render, and the picture must really change (different PNG)
            const repainted = await waitFor(() => {
                const r = c.messages('render').slice(-1)[0];
                return r && r.payload.png !== pngBefore;
            }, 8000);
            check('the canvas really repainted after the edit', repainted);

            // the property table must get the new value too (not the old one)
            await waitFor(() => c.messages('select').length > selBefore, 5000);
            const selMsg = c.messages('select').slice(-1)[0];
            const textProp = selMsg && (selMsg.payload.props || []).find((r) => r.name === 'text');
            check('the property table echoes the new value', !!textProp && textProp.value === '确定',
                textProp ? String(textProp.value) : 'none');
        }
    }

    const pointSizeRow = font?.children.find((row) => row.children.some((node) => node.textContent === 'Point size'));
    const pointSize = pointSizeRow?.children.find((node) => node.tagName === 'INPUT');
    check('the font fields expand and the point size is editable', pointSize?.type === 'number');
    if (pointSize) {
        const next = String((Number(pointSize.value) || 12) + 2);
        const from = c.messages('select').length;
        pointSize.value = next;
        pointSize.dispatch('change');
        check('editing the point size writes the font field', await waitFor(() =>
            currentText(sampleUi).includes('<pointsize>' + next + '</pointsize>'), 5000));
        check('the preview re-renders and echoes the point size', await waitFor(() => c.messages('select').slice(from).some((m) =>
            m.payload.props.some((row) => row.name === 'font.pointsize' && row.value === next)), 8000));
    }

    // ---- 3. arrow key, 1px
    const g0 = geomOf(btnName);
    check('initial geometry is available', !!g0, JSON.stringify(g0));
    const ev = c.key('ArrowRight');
    check('the webview intercepts the arrow key (no page scroll)', ev.prevented === true);
    const nudgeSprite = c.ids.nudgeLayer.children.find((child) => child.dataset.key === btn.path.join('.'));
    check('the arrow key moves the widget image immediately', !!nudgeSprite
        && nudgeSprite.style.transform === 'translate3d(' + (g0[0] + 1) + 'px, ' + g0[1] + 'px, 0)');
    await waitFor(() => (geomOf(btnName) || [])[0] === g0[0] + 1);
    const g1 = geomOf(btnName);
    check('-> x grows by 1', g1[0] === g0[0] + 1, `${g0[0]} -> ${g1[0]}`);
    check('-> y / width / height unchanged', g1[1] === g0[1] && g1[2] === g0[2] && g1[3] === g0[3], JSON.stringify(g1));
    check('the widget count is unchanged after a nudge', widgetCount() === count0);

    // ---- 3b. the property panel must not flicker while nudging: no DOM rebuild, no re-request
    {
        // let the property resend caused by the previous edit settle, then take the baseline
        await panel._receive({ type: 'refresh' });
        await sleep(400);
        const propsRoot = c.ids.props.children[0];
        const treeRoot = c.ids.tree.children[0];
        const selMsgsBefore = c.messages('select').length;
        const gBefore = geomOf(btnName);
        c.key('ArrowRight');
        await waitFor(() => (geomOf(btnName) || [])[0] === gBefore[0] + 1, 5000);
        await sleep(400);   // wait for this frame to come back
        check('the property panel is not rebuilt while nudging',
            c.ids.props.children[0] === propsRoot,
            `children=${c.ids.props.children.length}`);
        check('the widget tree is not rebuilt while nudging',
            c.ids.tree.children[0] === treeRoot,
            `children=${c.ids.tree.children.length}`);
        check('an unchanged selection does not re-request the properties',
            c.messages('select').length === selMsgsBefore,
            `${selMsgsBefore} → ${c.messages('select').length}`);
        // the "position" row must follow, but not by rebuilding
        const expected = `${gBefore[0] + 1}, ${gBefore[1]}`;
        check('the position row updates in place',
            String(c.ids.props.textContent).includes(expected),
            `could not find ${expected}`);
    }

    // ---- 4. holding a key (simulated keydown auto-repeat)
    const before = geomOf(btnName);
    for (let i = 0; i < 15; i++) { c.key('ArrowRight'); }
    const ok15 = await waitFor(() => (geomOf(btnName) || [])[0] === before[0] + 15, 6000);
    const after = geomOf(btnName);
    check('15 presses -> x + 15 (none lost)', ok15, `${before[0]} -> ${after[0]}`);

    // ---- 4b. holding: 60 repeats must move exactly 60px and never jump back
    const beforeHold = geomOf(btnName);
    editCount = 0;
    for (let i = 0; i < 60; i++) { c.key('ArrowRight'); }
    const okHold = await waitFor(() => (geomOf(btnName) || [])[0] === beforeHold[0] + 60, 20000);
    check('60 repeats move exactly 60px', okHold,
        `${beforeHold[0]} → ${geomOf(btnName)[0]}`);
    check('repeats are merged into very few file writes', editCount > 0 && editCount <= 5, `${editCount} writes`);
    // the selection box on screen must match the file: otherwise a local shift is unconfirmed
    await waitFor(() => c.lastRender() && c.lastRender().nudgeSeq >= 60, 8000);
    const boxLeft = () => {
        const box = c.ids.markers.children.find((b) => b.classList.contains('primary'))
            || c.ids.markers.children[0];
        return box ? parseInt(String(box.style.left), 10) : NaN;
    };
    check('after holding, the screen matches the file (no leftover local shift)',
        boxLeft() === geomOf(btnName)[0],
        `box ${boxLeft()} vs file ${geomOf(btnName)[0]}`);

    // the whole chain must still work after holding
    const afterHold = geomOf(btnName);
    c.key('ArrowLeft');
    check('the arrow keys still work after holding',
        await waitFor(() => (geomOf(btnName) || [])[0] === afterHold[0] - 1, 6000),
        `${afterHold[0]} → ${geomOf(btnName)[0]}`);

    // ---- 4c. realistic hold: one key every 30ms, like browser auto-repeat
    const beforeReal = geomOf(btnName);
    const boxPos = () => {
        const box = c.ids.markers.children.find((b) => b.classList.contains('primary'))
            || c.ids.markers.children[0];
        return box ? {
            left: parseInt(String(box.style.left), 10),
            top: parseInt(String(box.style.top), 10),
        } : { left: NaN, top: NaN };
    };
    let minTop = Infinity;
    let maxTop = -Infinity;
    let wentBack = 0;
    const rendersBeforeHold = c.messages('render').length;
    const holdStart = Date.now();
    for (let i = 0; i < 40; i++) {
        c.key('ArrowDown');
        await sleep(30);
        const t = boxPos().top;
        if (t < minTop) { minTop = t; }
        if (t < maxTop) { wentBack++; }      // smaller than the previous frame = jumped back
        maxTop = Math.max(maxTop, t);
    }
    const holdMs = Date.now() - holdStart;
    const rendersDuringHold = c.messages('render').length - rendersBeforeHold;
    check('the selection box never jumps back while holding', wentBack === 0, `${wentBack} jumps back`);
    // every render spawns a Qt process: unthrottled, 40 key presses start 40 processes and peg the CPU
    if (process.env.QTUI_VERBOSE) { console.log(`  - hold ${holdMs}ms -> ${rendersDuringHold} renders`); }
    check('renders are throttled while holding (not one per key)',
        rendersDuringHold <= 20, `${rendersDuringHold} renders in ${holdMs}ms`);
    const okReal = await waitFor(() => (geomOf(btnName) || [])[1] === beforeReal[1] + 40, 20000);
    check('40 realistic repeats: the file grows by exactly 40', okReal,
        `${beforeReal[1]} → ${geomOf(btnName)[1]}`);
    await waitFor(() => {
        const r = c.lastRender();
        const w = r && r.widgets.find((x) => x.name === btnName);
        return w && w.y === geomOf(btnName)[1];
    }, 8000);
    check('after release the screen matches the file', boxPos().top === geomOf(btnName)[1],
        `box ${boxPos().top} vs file ${geomOf(btnName)[1]}`);

    // ---- 5. Shift = 1px fine adjustment (without Shift the grid step is used)
    const beforeShift = geomOf(btnName);
    c.key('ArrowDown', { shiftKey: true });
    await waitFor(() => (geomOf(btnName) || [])[1] === beforeShift[1] + 1);
    const afterShift = geomOf(btnName);
    check('Shift+down moves 1px', afterShift[1] === beforeShift[1] + 1,
        `${beforeShift[1]} → ${afterShift[1]}`);

    // ---- 6. selection and picture must follow after a nudge
    const reRendered = await waitFor(() => {
        const r = c.lastRender();
        const w = r && r.widgets.find((x) => x.name === btnName);
        return w && w.x === afterShift[0];
    });
    check('the extension re-renders and pushes the new picture', reRendered,
        JSON.stringify((c.lastRender() || {}).widgets?.find((x) => x.name === btnName)));
    check('the selection box is still there after the re-render', c.ids.markers.children.length > 0,
        String(c.ids.markers.children.length));
    check('nudging still works after the re-render (selection kept)',
        (() => { const b = geomOf(btnName); c.key('ArrowLeft'); return b; })() !== undefined);
    await waitFor(() => (geomOf(btnName) || [])[0] === afterShift[0] - 1);
    check('<- x shrinks by 1', geomOf(btnName)[0] === afterShift[0] - 1,
        `${afterShift[0]} → ${geomOf(btnName)[0]}`);

    // ---- 7. undo: consecutive nudges merge into one step, one undo goes back to the start
    await panel._receive({ type: 'undo' });
    await sleep(200);
    const gUndo = geomOf(btnName);
    check('one undo goes back to before the nudges (merged into one step)',
        gUndo[0] === g0[0] && gUndo[1] === g0[1],
        `${JSON.stringify(g0)} → ${JSON.stringify(gUndo)}`);

    // ---- 8. arrow key during a drag: commit the drag first, never swallow the key
    const h = c.hotspot(btn.path);
    const beforeDrag = geomOf(btnName);
    h.dispatch('mousedown', {
        button: 0, shiftKey: false, clientX: 10, clientY: 10,
        preventDefault() { }, stopPropagation() { },
    });
    c.mouse('mousemove', { clientX: 40, clientY: 10, buttons: 1 });
    c.key('ArrowRight');
    await waitFor(() => (geomOf(btnName) || [])[0] > beforeDrag[0], 4000);
    const afterDragKey = geomOf(btnName);
    check('an arrow key during a drag is not swallowed', afterDragKey[0] > beforeDrag[0],
        `${beforeDrag[0]} → ${afterDragKey[0]}`);
    check('an arrow key during a drag commits the drag first', afterDragKey[0] - beforeDrag[0] >= 20,
        `moved only ${afterDragKey[0] - beforeDrag[0]}`);

    // ---- 8b. releasing outside the webview (the iframe sees no mouseup) must recover
    const dragId = c.posted.findLast((m) => m.type === 'dragCommit')?.request;
    check('the drag layer is cleaned up when the commit frame arrives', await waitFor(() => c.lastRender()?.dragSeq === dragId
        && c.ids.dragLayer.children.length === 0, 5000));
    const h2 = c.hotspot(btn.path);
    const beforeStuck = geomOf(btnName);
    h2.dispatch('mousedown', {
        button: 0, shiftKey: false, clientX: 10, clientY: 10,
        preventDefault() { }, stopPropagation() { },
    });
    c.mouse('mousemove', { clientX: 50, clientY: 10, buttons: 1 });
    // the button is already released (outside the webview), the next mousemove has buttons = 0
    c.mouse('mousemove', { clientX: 60, clientY: 10, buttons: 0 });
    await sleep(150);
    const afterStuck = geomOf(btnName);
    c.key('ArrowRight');
    const recovered = await waitFor(() => (geomOf(btnName) || [])[0] === afterStuck[0] + 1, 4000);
    check('the arrow keys still work after a lost mouseup (drag state recovers)', recovered,
        `${afterStuck[0]} → ${geomOf(btnName)[0]}`);
    check('the drag itself was not lost either', afterStuck[0] > beforeStuck[0],
        `${beforeStuck[0]} → ${afterStuck[0]}`);

    // ---- 8c. grid size input in the top bar: applies to the current preview
    check('the toolbar has no nudge buttons any more',
        c.ids.alignBar.children.filter((b) => b.dataset.nudge !== undefined).length === 0);
    check('the top bar has the grid input', !!c.ids.gridInput);
    if (c.ids.gridInput) {
        const g0 = geomOf(btnName);
        c.ids.gridInput.value = '7';
        c.ids.gridInput.dispatch('change', {});
        check('the new grid size stays in the current preview',
            await waitFor(() => c.messages('gridSize').at(-1)?.gridSize === 7, 5000)
            && config['qtDesigner.gridSize'] === 1);
        c.key('ArrowRight');
        check('the arrow key moves 7px with the new grid',
            await waitFor(() => (geomOf(btnName) || [])[0] === g0[0] + 7, 6000),
            `${g0[0]} → ${geomOf(btnName)[0]}`);
        c.ids.gridInput.value = '1';
        c.ids.gridInput.dispatch('change', {});
        await waitFor(() => c.messages('gridSize').at(-1)?.gridSize === 1, 5000);
    }

    // ---- 9. typing in an input must not nudge
    const beforeInput = geomOf(btnName);
    const inpEv = c.key('ArrowRight', { target: { tagName: 'INPUT' } });
    await sleep(120);
    check('arrow keys inside an input do not nudge', geomOf(btnName)[0] === beforeInput[0]);
    check('arrow keys inside an input are not intercepted', inpEv.prevented === false);

    // ---- 10. keybinding path: nudge works when the focus is not in the webview
    check('the qtui.nudge command is registered', typeof commands['qtui.nudge'] === 'function');
    check('selecting sets qtui.hasSelection', contextKeys['qtui.hasSelection'] === true,
        JSON.stringify(contextKeys['qtui.hasSelection']));
    const beforeCmd = geomOf(btnName);
    await commands['qtui.nudge']({ dx: 0, dy: 1 });
    await waitFor(() => (geomOf(btnName) || [])[1] === beforeCmd[1] + 1);
    check('the qtui.nudge command (keybinding path) nudges too',
        geomOf(btnName)[1] === beforeCmd[1] + 1,
        `${beforeCmd[1]} → ${geomOf(btnName)[1]}`);
    check('the picture updates after a command nudge', await waitFor(() => {
        const w = (c.lastRender() || {}).widgets?.find((x) => x.name === btnName);
        return w && w.y === beforeCmd[1] + 1;
    }));

    // ---- 10b. grid: 10px by default, the arrow keys follow the grid
    {
        await panel._receive({ type: 'setGridSize', size: 10 });
        await panel._receive({ type: 'refresh' });
        await waitFor(() => (c.lastRender() || {}).gridSize === 10, 8000);
        check('the render payload carries the grid size', (c.lastRender() || {}).gridSize === 10,
            String((c.lastRender() || {}).gridSize));
        check('the grid spacing reaches the CSS variable',
            c.ids.grid.style['--qtui-grid'] === '10px',
            String(c.ids.grid.style['--qtui-grid']));

        const gGrid = geomOf(btnName);
        c.key('ArrowRight');
        check('the arrow key moves by the 10px grid',
            await waitFor(() => (geomOf(btnName) || [])[0] === gGrid[0] + 10, 6000),
            `${gGrid[0]} → ${geomOf(btnName)[0]}`);

        const gFine = geomOf(btnName);
        c.key('ArrowRight', { shiftKey: true });
        check('Shift+arrow is a 1px fine adjustment',
            await waitFor(() => (geomOf(btnName) || [])[0] === gFine[0] + 1, 6000),
            `${gFine[0]} → ${geomOf(btnName)[0]}`);

        await panel._receive({ type: 'setGridSize', size: 1 });
        await panel._receive({ type: 'refresh' });
        await waitFor(() => (c.lastRender() || {}).gridSize === 1, 8000);
    }

    const keyboardSelectAll = c.key('a', { ctrlKey: true });
    check('the webview takes over Ctrl+A on the canvas', keyboardSelectAll.prevented);
    const all = c.posted.findLast((m) => m.type === 'selectMany');
    check('select-all includes the visible widgets and skips the root',
        all?.paths.some((selected) => JSON.stringify(selected) === JSON.stringify(btn.path))
        && all.paths.every((selected) => selected.length > 0));
    c.key('Escape');
    await commands['qtui.selectAll']();
    check('the VS Code select-all command triggers the same selection', c.posted.at(-1)?.type === 'selectMany'
        && JSON.stringify(c.posted.at(-1).paths) === JSON.stringify(all?.paths));

    // ---- 11. the rest of the file is untouched
    check('the widget count never changed', widgetCount() === count0,
        `${count0} → ${widgetCount()}`);

    panel.dispose();
    client = null;

    // Use the native Qt tracks, the actual canvas gesture, and an XML write in one test.
    {
        const file = path.join(storageDir, 'GridDrop.ui');
        const rect = (x, y, w, h) => '<property name="geometry"><rect><x>' + x + '</x><y>' + y
            + '</y><width>' + w + '</width><height>' + h + '</height></rect></property>';
        fs.writeFileSync(file, '<ui version="4.0"><class>Form</class><widget class="QWidget" name="Form">'
            + rect(0, 0, 700, 440) + '<widget class="QPushButton" name="moving">' + rect(20, 50, 80, 29) + '</widget>'
            + '<widget class="QWidget" name="host">' + rect(130, 50, 500, 320)
            + '<layout class="QGridLayout" name="grid"><item row="0" column="0"><widget class="QPushButton" name="existing"/>'
            + '</item></layout></widget></widget></ui>', 'utf8');
        const gridPanel = makePanel();
        provider.resolveCustomTextEditor(makeDoc(makeUri(file)), gridPanel, {
            isCancellationRequested: false, onCancellationRequested: () => ({ dispose() { } }),
        });
        const web = bootClient(gridPanel);
        const widget = (name) => web.lastRender()?.widgets.find((w) => w.name === name);
        const attrs = () => uiXml.indexUi(uiXml.parseXml(currentText(file))).widgets.get('moving')?.[0]?.layoutItem?.attrs;
        const ready = await waitFor(() => widget('host'));
        check('the grid fixture opens in the canvas', ready);
        if (ready) {
            const hostPath = widget('host').path;
            for (const id of ['addGridRow', 'addGridColumn']) {
                await gridPanel._receive({ type: 'menuAction', id, path: hostPath, paths: [hostPath] });
            }
            const tracks = await waitFor(() => widget('host')?.layoutTracks?.rows?.[1]?.[1] >= 20
                && widget('host')?.layoutTracks?.columns?.[1]?.[1] >= 20);
            check('right-click-added empty rows and columns have native Qt hit geometry', tracks,
                JSON.stringify(widget('host')?.layoutTracks));
            if (tracks) {
                // A 20px native track is only about 8px on screen at this zoom.
                for (let i = 0; i < 4; i++) { web.ids.zoomOut.dispatch('click', {}); }
                const pointer = (x, y, buttons) => ({
                    button: 0, clientX: x * Number(web.ids.stage.style.zoom),
                    clientY: y * Number(web.ids.stage.style.zoom), buttons,
                    preventDefault() { }, stopPropagation() { },
                });
                const start = () => {
                    const w = widget('moving');
                    web.hotspot(w.path).dispatch('mousedown', pointer(w.x + w.w / 2, w.y + w.h / 2, 1));
                };
                const hover = (x, y) => web.mouse('mousemove', pointer(x, y, 1));
                const release = (x, y) => web.mouse('mouseup', pointer(x, y, 0));
                const center = ([position, length]) => position + length / 2;
                const marker = () => web.ids.guides.children.find((node) => node.classList.contains('layout-drop-marker'));
                let host = widget('host');
                let x = center(host.layoutTracks.columns[1]);
                let y = center(host.layoutTracks.rows[1]);
                start();
                hover(x, y);
                check('hovering the center of the narrow empty cell targets the cell at reduced zoom',
                    marker()?.dataset.kind === 'cell' && web.ids.coords.textContent === 'Row 2, column 2',
                    web.ids.coords.textContent);
                release(x, y);
                check('dragging an existing free widget into the narrow cell writes its exact row and column',
                    await waitFor(() => attrs()?.row === '1' && attrs()?.column === '1'), JSON.stringify(attrs()));
                await waitFor(() => widget('moving')?.inLayout && web.ids.dragLayer.children.length === 0);
                host = widget('host');
                x = center(host.layoutTracks.columns[1]);
                y = center(host.layoutTracks.rows[0]);
                start();
                hover(x, y);
                release(x, y);
                check('the same widget moves again within the grid to the empty cell',
                    await waitFor(() => attrs()?.row === '0' && attrs()?.column === '1'), JSON.stringify(attrs()));
                check('the property inspector shows the new row after moving within the same grid',
                    await waitFor(() => web.messages('select').at(-1)?.payload.props
                        .some((prop) => prop.name === 'grid.row' && prop.value === '1')));
                await waitFor(() => web.ids.dragLayer.children.length === 0);
                host = widget('host');
                x = center(host.layoutTracks.columns[0]);
                y = host.y + host.layoutContentsRect.y + host.layoutContentsRect.h;
                start();
                hover(x, y);
                const rails = web.ids.guides.children.find((node) => node.classList.contains('grid-drop-overlay'));
                check('the drag shows only the insertion rail and labels the row insertion',
                    rails?.children.some((node) => node.dataset.axis === 'row' && !node.children.length)
                    && marker()?.dataset.kind === 'horizontal' && web.ids.coords.textContent === 'Insert row 3',
                    web.ids.coords.textContent);
                release(x, y);
                check('dropping onto the visible insertion line inserts a row and places the widget',
                    await waitFor(() => attrs()?.row === '2' && attrs()?.column === '0'), JSON.stringify(attrs()));
            }
        }
        gridPanel.dispose();
    }

    return finish();
}

function finish() {
    console.log('');
    if (failures) {
        console.log(`x ${failures} failed`);
        if (logs.length) { console.log('\nExtension log:\n' + logs.slice(-40).join('\n')); }
        process.exit(1);
    }
    console.log('v All passed');
    process.exit(0);
}

main().catch((e) => {
    console.error(e);
    if (logs.length) { console.log('\nExtension log:\n' + logs.slice(-40).join('\n')); }
    process.exit(1);
});
