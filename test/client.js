#!/usr/bin/env node
/**
 * Webview client logic test: load the real media/client.js + tree.js on a minimal DOM stub,
 * feed it the messages the extension sends and check the render/select/page paths.
 *
 * Bugs of this kind (a state field that was never initialized) only blow up in the browser,
 * and the symptom is a blank panel that is very hard to trace back. Usage: node test/client.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const mediaDir = path.join(__dirname, '..', 'media');

// ------------------------------------------------------------------ DOM stub

function makeCtx2d() {
    return {
        setTransform() { }, clearRect() { }, beginPath() { }, moveTo() { }, lineTo() { },
        stroke() { }, fillRect() { }, fillText() { }, save() { }, restore() { },
        translate() { }, rotate() { },
        strokeStyle: '', fillStyle: '', lineWidth: 1, font: '', globalAlpha: 1,
        textAlign: '', textBaseline: '',
    };
}

class El {
    constructor(tag) {
        this.tagName = String(tag).toUpperCase();
        this.children = [];
        this.parentNode = null;
        this.style = {};
        // CSS custom properties can only be set through setProperty, add it to the stub
        this.style.setProperty = (k, v) => { this.style[k] = String(v); };
        this.style.getPropertyValue = (k) => (this.style[k] === undefined ? '' : String(this.style[k]));
        this.dataset = {};
        this.attributes = {};
        this._classes = new Set();
        this._text = '';
        this._listeners = {};
        this.hidden = false;
        this.disabled = false;
        this.title = '';
        this.width = 0;
        this.height = 0;
        const self = this;
        this.classList = {
            add: (c) => self._classes.add(c),
            remove: (c) => self._classes.delete(c),
            contains: (c) => self._classes.has(c),
            toggle: (c, on) => {
                if (on === undefined) {
                    if (self._classes.has(c)) { self._classes.delete(c); } else { self._classes.add(c); }
                } else if (on) { self._classes.add(c); } else { self._classes.delete(c); }
            },
        };
    }

    get className() { return [...this._classes].join(' '); }
    set className(v) { this._classes = new Set(String(v).split(/\s+/).filter(Boolean)); }

    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }

    appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
    insertBefore(child, next) {
        const i = this.children.indexOf(next);
        if (i < 0) { return this.appendChild(child); }
        this.children.splice(i, 0, child);
        child.parentNode = this;
        return child;
    }
    removeChild(c) {
        const i = this.children.indexOf(c);
        if (i >= 0) { this.children.splice(i, 1); c.parentNode = null; }
        return c;
    }
    get lastChild() { return this.children.length ? this.children[this.children.length - 1] : null; }
    get firstChild() { return this.children.length ? this.children[0] : null; }
    contains(node) { return node === this || this.children.some((child) => child.contains(node)); }
    addEventListener(t, fn) { (this._listeners[t] = this._listeners[t] || []).push(fn); }
    dispatch(type, ev) {
        for (const fn of this._listeners[type] || []) {
            fn(ev || { stopPropagation() { }, preventDefault() { } });
        }
    }
    getContext() { return makeCtx2d(); }
    getBoundingClientRect() { return { left: 0, top: 0, width: this.width, height: this.height }; }
    scrollIntoView() { }
    focus() { }
    removeAttribute() { }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    closest() { return null; }

    querySelectorAll(sel) {
        const out = [];
        const attr = /^\[data-([\w-]+)="([^"]*)"\]$/.exec(sel);
        const tagAttr = /^(\w+)\[data-([\w-]+)\]$/.exec(sel);
        const walk = (n) => {
            for (const c of n.children) {
                if (attr && c.dataset[attr[1]] === attr[2]) { out.push(c); }
                if (tagAttr && c.tagName === tagAttr[1].toUpperCase()
                    && c.dataset[tagAttr[2]] !== undefined) { out.push(c); }
                walk(c);
            }
        };
        walk(this);
        return out;
    }

    querySelector(sel) {
        const all = this.querySelectorAll(sel);
        return all.length ? all[0] : null;
    }
}

function buildDom() {
    const ids = {};
    const need = [
        'bar', 'title', 'meta', 'alignBar', 'selCount', 'viewport', 'stage', 'shot',
        'dragLayer', 'nudgeLayer', 'nativeHover', 'hotspots', 'layoutDecorations', 'guides', 'markers', 'band', 'tree', 'props', 'propFor', 'hud',
        'error', 'status', 'zoomLabel', 'rulerH', 'rulerV', 'coords', 'pageCtl', 'textAlign',
        'zoomIn', 'zoomOut', 'fit', 'refresh', 'treeExpand', 'treeCollapse', 'undo', 'redo',
        'gridToggle', 'previewStyle', 'layoutTools',
    ];
    for (const id of need) { ids[id] = new El(id === 'rulerH' || id === 'rulerV' ? 'canvas' : 'div'); }

    const modes = ['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom',
        'sameWidth', 'sameHeight', 'sameSize', 'hdistribute', 'vdistribute',
        'hspaceEven', 'vspaceEven'];
    const layoutGroup = new El('div');
    ids.alignBar.appendChild(ids.textAlign);
    ids.alignBar.appendChild(ids.layoutTools);
    ids.layoutTools.appendChild(layoutGroup);
    for (const m of modes) {
        const b = new El('button');
        b.dataset.align = m;
        layoutGroup.appendChild(b);
    }

    for (const ta of ['left', 'hcenter', 'right']) {
        const b = new El('button');
        b.dataset.ta = ta;
        ids.textAlign.appendChild(b);
    }
    ids.palette = new El('aside');
    ids.paletteToggle = new El('button');
    ids.paletteSearch = new El('input');
    ids.paletteEmpty = new El('div');
    ids.paletteEmpty.hidden = true;
    const group = new El('section');
    ids.palette.appendChild(group);
    for (const [cls, label] of [['QPushButton', 'Button'], ['QLabel', 'Label'], ['QTabWidget', 'Tab Widget']]) {
        const b = new El('button');
        b.dataset.cls = cls;
        b.textContent = label;
        group.appendChild(b);
    }
    const queryPalette = ids.palette.querySelectorAll.bind(ids.palette);
    ids.palette.querySelectorAll = (selector) => selector === '[data-palette-group]'
        ? [group] : queryPalette(selector);
    ids.gridInput = new El('input');
    ids.gridInput.value = '10';
    ids.treeSearch = new El('input');
    ids.treeSearch.value = '';
    ids.propSearch = new El('input');
    ids.propSearch.value = '';
    ids.grid = new El('div');
    ids.designerMain = new El('main');
    ids.side = new El('aside');
    ids.sidePin = new El('button');
    ids.sideContent = new El('div');
    ids.designerMain.appendChild(ids.viewport);
    ids.designerMain.appendChild(ids.side);
    ids.sideTabs = new El('div');
    ids.side.appendChild(ids.sideTabs);
    ids.side.appendChild(ids.sidePin);
    ids.side.appendChild(ids.sideContent);
    for (const name of ['tree', 'props']) {
        const b = new El('button');
        b.dataset.pane = name;
        if (name === 'tree') { b.classList.add('active'); }
        ids.sideTabs.appendChild(b);
    }
    ids.paneTree = new El('div');
    ids.paneProps = new El('div');
    ids.sideContent.appendChild(ids.paneTree);
    ids.sideContent.appendChild(ids.paneProps);
    ids.paneProps.hidden = true;
    ids.hover = new El('div');
    ids.ghost = new El('div');
    ids.ghost.hidden = true;
    ids.hover.hidden = true;
    return ids;
}

// ------------------------------------------------------------------- run it

const ids = buildDom();
ids.viewport.clientWidth = 1000;
ids.viewport.clientHeight = 800;
const body = new El('body');
const posted = [];
const winListeners = {};
let webviewState = { otherState: true };

const sandbox = {
    console,
    document: {
        body,
        getElementById: (id) => ids[id] || null,
        createElement: (t) => new El(t),
        createTextNode: (t) => { const n = new El('#text'); n.textContent = t; return n; },
        hasFocus: () => true,
        addEventListener() { },
    },
    window: {
        devicePixelRatio: 1,
        addEventListener: (t, fn) => { (winListeners[t] = winListeners[t] || []).push(fn); },
        removeEventListener() { },
    },
    getComputedStyle: () => ({ fontFamily: 'sans-serif', color: '#cccccc' }),
    acquireVsCodeApi: () => ({
        postMessage: (m) => posted.push(m),
        getState: () => webviewState,
        setState: (value) => { webviewState = value; },
    }),
    setTimeout,
    clearTimeout,
    Math, Set, Map, JSON, String, Number, Object, Array, Boolean,
    parseInt, parseFloat, isNaN, isFinite, RegExp, Error,
};
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

vm.runInContext(fs.readFileSync(path.join(mediaDir, 'tree.js'), 'utf8'), sandbox, { filename: 'tree.js' });
vm.runInContext(fs.readFileSync(path.join(mediaDir, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' });

function dispatchWindow(type, ev) {
    for (const fn of winListeners[type] || []) { fn(ev); }
}
function sendToClient(msg) {
    dispatchWindow('message', { data: msg });
}

// ----------------------------------------------------------------- assertions

let failures = 0;
function ok(name, cond, detail) {
    if (cond) { console.log(`  ✓ ${name}`); } else { failures++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}
function eq(name, actual, expected) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) { console.log(`  ✓ ${name}`); } else { failures++; console.log(`  ✗ ${name}\n      expected ${e}\n      actual   ${a}`); }
}

const payload = {
    fileName: 'Demo.ui', className: 'Root', rootClass: 'QWidget', width: 400, height: 300,
    style: 'fusion', elapsedMs: 12, dirty: false, png: 'AAAA', warnings: [], customWidgets: {},
    gridSize: 1, showGrid: true,
    widgets: [
        { path: [], depth: 0, name: 'root', cls: 'QWidget', x: 0, y: 0, w: 400, h: 300, childCount: 3, nameIndex: 0 },
        { path: [0], depth: 1, name: 'btn', cls: 'QPushButton', x: 10, y: 10, w: 80, h: 30, childCount: 0, nameIndex: 0, line: 5 },
        {
            path: [1], depth: 1, name: 'tabs', cls: 'QTabWidget', x: 10, y: 60, w: 200, h: 100,
            childCount: 0, nameIndex: 0,
            tabs: [{ i: 0, text: 'Tab 1', x: 10, y: 60, w: 50, h: 20 }, { i: 1, text: 'Tab 2', x: 60, y: 60, w: 50, h: 20 }],
        },
        {
            path: [2], depth: 1, name: 'stack', cls: 'QStackedWidget', x: 220, y: 60, w: 160, h: 100,
            childCount: 0, nameIndex: 0, pages: { count: 3, index: 1 },
        },
    ],
};

console.log('Render');
ok('client.js sends ready right after loading', posted.some((m) => m.type === 'ready'));
ok('a fresh preview starts with both inspector pages collapsed and the edge tabs available',
    ids.designerMain.classList.contains('inspector-auto-hide') && ids.sideContent.hidden
    && ids.sidePin.hidden && ids.paneTree.hidden && ids.paneProps.hidden
    && ids.sideTabs.children.length === 2);

posted.length = 0;
sendToClient({ type: 'render', payload });

ok('the image is set', String(ids.shot.src).startsWith('data:image/png;base64,'));
eq('hotspot count (4 widgets + 2 tabs)', ids.hotspots.children.length, 6);
eq('everything is expanded by default', ids.tree.children.length, 4);
ok('no collapse hint while expanded',
    !ids.tree.children.some((c) => c.classList.contains('tree-hint')));
ok('the rulers are drawn', ids.rulerH.style.display === 'block' && ids.rulerV.style.display === 'block');
ok('the zoom label is updated', /%$/.test(ids.zoomLabel.textContent));

ok('the multi-selection tools are hidden without a selection', ids.layoutTools.hidden);
sendToClient({ type: 'selectPath', path: [0] });
ok('the multi-selection tools are hidden for a single selection', ids.layoutTools.hidden);
sendToClient({ type: 'selectPath', path: [1], additive: true });
const alignButton = (mode) => ids.alignBar.querySelector('[data-align="' + mode + '"]');
ok('two siblings show the align tools', !ids.layoutTools.hidden && !alignButton('left').hidden);
ok('the three-item distribute tool is hidden for two widgets', alignButton('hdistribute').hidden);
sendToClient({ type: 'selectPath', path: [2], additive: true });
ok('three siblings show the distribute tool', !alignButton('hdistribute').hidden);
sendToClient({ type: 'render', payload: {
    ...payload, widgets: payload.widgets.map((w) => w.path.length && w.path[0] < 2 ? { ...w, inLayout: true } : w),
} });
ok('in-layout widgets that cannot be aligned do not count towards the threshold', ids.layoutTools.hidden);
sendToClient({ type: 'selectPath', path: [0] });
sendToClient({ type: 'render', payload: {
    ...payload, configuredStyle: 'fusion', availableStyles: ['Windows', 'Fusion'],
} });
eq('the style dropdown uses the options Qt returned', ids.previewStyle.children.map((entry) => entry.value), ['', 'Fusion', 'Windows']);
eq('the case of the configured style does not affect the selection', ids.previewStyle.value, 'Fusion');
posted.length = 0;
ids.previewStyle.value = 'Windows';
ids.previewStyle.dispatch('change');
eq('changing the style sends the choice to the extension', posted.find((m) => m.type === 'setPreviewStyle')?.style, 'Windows');
ids.gridToggle.dispatch('click');
ok('toggling the grid hides it immediately', ids.grid.hidden);
eq('the grid visibility preference is saved', posted.find((m) => m.type === 'setGridVisibility')?.visible, false);
sendToClient({ type: 'gridVisibility', showGrid: true });
ok('a grid sync message can show it again', !ids.grid.hidden);
// A saved qtDesigner.showGrid arrives as a small message, not as a render: it has to land in the
// frame that is on screen too, or a later replay of that frame (a deferred drag frame) would
// switch the old value back.
const hiddenFrame = { ...payload, showGrid: false, configuredStyle: 'fusion', availableStyles: ['Windows', 'Fusion'] };
sendToClient({ type: 'render', payload: hiddenFrame });
ok('a frame with showGrid false hides the dots', ids.grid.hidden);
sendToClient({ type: 'gridVisibility', showGrid: true });
ok('a grid sync message shows them again', !ids.grid.hidden);
eq('the grid sync is written back into the payload', hiddenFrame.showGrid, true);
sendToClient({ type: 'gridVisibility', showGrid: false });
eq('the same for hiding it', hiddenFrame.showGrid, false);
sendToClient({ type: 'gridVisibility', showGrid: true });

// the degrade note of custom widgets must not sit in the corner
sendToClient({
    type: 'render',
    payload: { ...payload, warnings: ['custom widgets rendered as their base class: SearchLineEdit->QLineEdit'] },
});
eq('the degrade note is not shown in the corner', ids.status.textContent, '');
sendToClient({ type: 'render', payload });

console.log('\nClicking a widget');
posted.length = 0;
const btnHotspot = ids.hotspots.children.find((h) => h.dataset.key === '0');
ok('the btn hotspot was found', !!btnHotspot);
btnHotspot.dispatch('click', { stopPropagation() { }, preventDefault() { }, ctrlKey: false, metaKey: false });

const selMsg = posted.find((m) => m.type === 'select');
ok('a select message was sent', !!selMsg, JSON.stringify(posted.map((m) => m.type)));
eq('the select path', selMsg && selMsg.path, [0]);
ok('the selection box is drawn', ids.markers.children.length === 1);
ok('the selection box carries a label', ids.markers.children[0].dataset.label && ids.markers.children[0].dataset.label.includes('btn'));
eq('ancestors are expanded automatically: root + three children', ids.tree.children.length, 4);
ok('the hint row is gone', !ids.tree.children.some((c) => c.classList.contains('tree-hint')));
ok('the ruler highlight does not crash', true);

console.log('\nProperty panel');
const propGroups = () => ids.props.children.filter((c) => c.tagName === 'DETAILS');
const collectPropertyRows = (nodes) => nodes.flatMap((node) =>
    node.classList.contains('prop-row') ? [node] : collectPropertyRows(node.children));
const propertyRows = () => collectPropertyRows(propGroups());
const compoundRows = () => propGroups().flatMap((g) => g.children.filter((c) => c.classList.contains('prop-compound')));
ids.props.children = [];
const groupedProps = {
    type: 'select',
    payload: {
        path: [0],
        info: { name: 'btn', cls: 'QPushButton', geometry: { x: 10, y: 10, w: 80, h: 30 }, line: 5 },
        props: [
            { name: 'objectName', type: 'QString', value: 'btn', editable: true, kind: 'string', declaringClass: 'QObject' },
            { name: 'text', type: 'QString', value: 'OK', editable: true, kind: 'string', declaringClass: 'QAbstractButton' },
            { name: 'checked', type: 'bool', value: 'false', editable: true, kind: 'bool', declaringClass: 'QAbstractButton' },
            { name: 'font', type: 'QFont', value: 'Sans, 12 pt', editable: false, declaringClass: 'QWidget' },
            { name: 'font.pointsize', prop: 'font', parent: 'font', field: 'pointsize', label: 'Point size',
                type: 'number', kind: 'number', value: '12', editable: true, declaringClass: 'QWidget', min: 1 },
            { name: 'zOrder', type: 'uint', value: '0', editable: false },
        ],
    },
};
{
    const icon = { name: 'icon', type: 'QIcon', kind: 'iconset', value: '', editable: true, expandable: true };
    const child = { ...icon, name: 'icon.disabledon', prop: 'icon', parent: 'icon', field: 'disabledon',
        label: 'Disabled On', expandable: false, resettable: true, value: 'disabled.png' };
    sendToClient({ type: 'select', payload: { ...groupedProps.payload, props: [icon, child] } });
    const group = compoundRows()[0];
    ok('icon states start collapsed', group && !group.open);
    group.children[0].dispatch('click', { preventDefault() {} });
    ok('clicking the icon summary expands its states', group.open);
    const row = propertyRows().find((r) => r.children[0].textContent === 'Disabled On');
    row.children[1].children[1].dispatch('click', { stopPropagation() {} });
    const choose = posted.at(-1);
    eq('the child picker targets Disabled On directly', [choose.type, choose.prop, choose.field],
        ['chooseImage', 'icon', 'disabledon']);
    row.children[2].dispatch('click', { stopPropagation() {} });
    const clear = posted.at(-1);
    eq('the child reset clears only Disabled On', [clear.type, clear.field, clear.value], ['chooseImage', 'disabledon', '']);
    const missing = ':/missing.png';
    const imageRows = [icon, { ...child, value: missing }, { ...child, name: 'icon.theme', field: 'theme', value: missing },
        { name: 'pixmap', kind: 'pixmap', value: `<pixmap>${missing}</pixmap>`, resourcePath: missing, editable: true },
        { name: 'spritePath', kind: 'string', value: missing, editable: true },
        { name: 'text', kind: 'string', value: missing, editable: true }];
    const props = { type: 'select', payload: { ...groupedProps.payload, props: imageRows } };
    sendToClient(props);
    const hinted = () => propertyRows().filter((r) => r.children.some((c) => c.classList.contains('prop-resource-hint') && !c.hidden))
        .map((r) => r.children[0].textContent).sort();
    eq('no resource diagnostic is inferred by the webview', hinted(), []);
    sendToClient({ type: 'render', payload: { ...payload, missingImageResources: [missing] } });
    eq('only image path rows receive the native hint', hinted(), ['Disabled On', 'pixmap', 'spritePath']);
    sendToClient({ ...props, payload: { ...props.payload, props: imageRows.map((r) => ({ ...r, mixed: true })) } });
    eq('mixed rows cannot inherit a single resource diagnostic', hinted(), []);
    sendToClient(props);
    sendToClient({ type: 'render', payload });
    eq('a new frame without a missing resource clears the existing hint', hinted(), []);
}
{
    const sheet = { name: 'styleSheet', type: 'QString', kind: 'string', editable: true, value: 'color: red;' };
    sendToClient({ type: 'select', payload: { ...groupedProps.payload, props: [sheet] } });
    const row = propertyRows()[0];
    row.children[1].children[1].dispatch('click', { stopPropagation() {} });
    eq('the stylesheet property opens the widget editor', posted.at(-1), { type: 'openStyleSheet', path: [0] });
    const tip = { ...sheet, name: 'toolTip', editor: 'richTip', value: 'line 1\npath\\name' };
    const status = { ...sheet, name: 'statusTip', value: 'Ready' };
    sendToClient({ type: 'select', payload: { ...groupedProps.payload, props: [tip, status] } });
    const tipRow = propertyRows().find(row => row.children[0].textContent === 'toolTip');
    const input = tipRow.children[1].children[0];
    eq('rich tips display escaped line breaks in a single-line input', [input.tagName, input.value], ['INPUT', 'line 1\\npath\\\\name']);
    input.value += '\\nnext'; input.dispatch('change');
    eq('rich tip inline writes decode line breaks and backslashes', posted.at(-1).value, 'line 1\npath\\name\nnext');
    tipRow.children[1].children[1].dispatch('click', { stopPropagation() {} });
    eq('only the rich tip opens an editor', posted.at(-1).type, 'openRichTip');
    eq('statusTip keeps an unadorned single-line input', propertyRows().find(r => r.children[0].textContent === 'statusTip').children[1].tagName, 'INPUT');
}
sendToClient(groupedProps);
ok('the property panel has content', ids.props.children.length > 1, String(ids.props.children.length));
eq('grouped by declaring class, XML dynamic properties on their own', propGroups().map((g) => g.children[0].textContent),
    ['QObject', 'QWidget', 'QAbstractButton', 'Dynamic properties']);
ok('class groups are expanded by default', propGroups().every((g) => g.open));
ok('class groups and compound properties share a decorative chevron in their summary',
    [...propGroups(), ...compoundRows()].every((group) => group.children[0].tagName === 'SUMMARY'
        && group.children[0].children[0].classList.contains('disclosure-icon')
        && group.children[0].children[0].getAttribute('aria-hidden') === 'true'));
ok('compound property fields are collapsed by default', compoundRows().length === 1 && !compoundRows()[0].open);
ids.propSearch.value = 'point';
ids.propSearch.dispatch('input');
ok('searching a field keeps the parent and expands it', compoundRows().length === 1 && compoundRows()[0].open);
ids.propSearch.value = '';
ids.propSearch.dispatch('input');
ok('clearing the search restores the collapsed state', !compoundRows()[0].open);
compoundRows()[0].children[0].dispatch('click', { preventDefault() {} });
ok('clicking the font row expands its fields', compoundRows()[0].open);
const sizeEditor = compoundRows()[0].children[1].children[1];
ok('the point size uses a number input', sizeEditor.type === 'number' && sizeEditor.min === '1');
posted.length = 0;
sizeEditor.value = '15';
sizeEditor.dispatch('change');
const fontEdit = posted.find((m) => m.type === 'setProp');
ok('editing the point size only sends the font field', fontEdit?.prop === 'font' && fontEdit.field === 'pointsize' && fontEdit.value === '15');
const sizeStep = compoundRows()[0].children[1].children[2].children[0];
sizeEditor.stepUp = () => { sizeEditor.value = String(Number(sizeEditor.value) + 1); };
sizeStep.dispatch('click');
eq('the themed spinner submits the stepped input value once',
    [sizeStep.dataset.direction, posted.filter((m) => m.type === 'setProp').map((m) => m.value)],
    ['up', ['15', '16']]);
const sizeRow = sizeEditor.parentNode;
const sizeReset = sizeRow.children.find((child) => child.classList.contains('prop-reset'));
ok('an inherited field has no visible reset button', sizeReset.hidden);
sendToClient({ ...groupedProps, payload: { ...groupedProps.payload, props: groupedProps.payload.props.map((row) =>
    row.name === 'font.pointsize' ? { ...row, modified: true, resettable: true } : row) } });
ok('an overridden field is emphasized and can be reset without rebuilding its editor',
    sizeRow.classList.contains('prop-modified') && !sizeReset.hidden && sizeRow.children[1] === sizeEditor);
ok('the tooltip of an overridden field says it is set explicitly in the .ui file',
    String(sizeRow.children[0].title).includes('set explicitly in the .ui file'));
sizeReset.dispatch('click');
ok('the reset button sends the exact subproperty name', posted.some((m) =>
    m.type === 'resetProp' && m.name === 'font.pointsize' && m.path[0] === 0));
sendToClient(groupedProps);
ok('clearing the override removes the emphasis, the reset button and the hint',
    !sizeRow.classList.contains('prop-modified') && sizeReset.hidden
    && !String(sizeRow.children[0].title).includes('set explicitly in the .ui file'));
ok('refreshing the values keeps the compound field expanded', compoundRows()[0].open);
sendToClient({ ...groupedProps, payload: { ...groupedProps.payload, path: [1] } });
ok('selecting another widget collapses the compound field again', !compoundRows()[0].open);

console.log('\nItems dialog (right click -> Edit items...)');
{
    // items are no longer in the property panel but in a dialog from the context menu
    ids.props.children = [];
    posted.length = 0;
    sendToClient({
        type: 'select',
        payload: {
            path: [0],
            info: { name: 'cbb', cls: 'QComboBox' },
            props: [],
            items: [{ text: 'A' }, { text: 'B' }],
        },
    });
    ok('the property panel no longer shows the item list',
        !ids.props.children.some((c) => c.classList.contains('item-list')));

    // right click "Edit items..." -> the extension answers itemsDialog -> the dialog opens
    sendToClient({ type: 'itemsDialog', path: [0], items: [{ text: 'A' }, { text: 'B' }] });
    const backdrop = body.children.find((c) => c.classList.contains('modal-backdrop'));
    ok('itemsDialog opens the modal layer', !!backdrop);
    const card = backdrop.children[0];
    eq('the dialog has a title bar / body / footer', card.children.length, 3);
    eq('the title is "Edit Items"', card.children[0].children[0].textContent, 'Edit Items');
    const dlgBody = card.children[1];
    const dlgList = dlgBody.children[0];
    eq('the dialog lists two items', dlgList.children.length, 2);
    eq('the first row is A', dlgList.children[0].children[0].value, 'A');
    eq('the up button of the first row is disabled', dlgList.children[0].children[1].disabled, true);
    eq('the down button of the last row is disabled', dlgList.children[1].children[2].disabled, true);

    posted.length = 0;
    const dlgInp = dlgList.children[0].children[0];
    dlgInp.value = 'A2';
    dlgInp.dispatch('change', {});
    eq('editing the text sends itemOp', posted[0] && { op: posted[0].op, index: posted[0].index, text: posted[0].text },
        { op: 'text', index: 0, text: 'A2' });
    eq('the widget path is included', posted[0] && posted[0].path, [0]);
    posted.length = 0;
    dlgInp.dispatch('blur', {});
    eq('change + blur submits only once', posted.length, 0);

    posted.length = 0;
    dlgList.children[0].children[2].dispatch('click', { stopPropagation() { } });
    eq('the down button sends move', posted[0] && { op: posted[0].op, index: posted[0].index, to: posted[0].to },
        { op: 'move', index: 0, to: 1 });
    posted.length = 0;
    dlgList.children[0].children[3].dispatch('click', { stopPropagation() { } });
    eq('the delete button sends remove', posted[0] && { op: posted[0].op, index: posted[0].index },
        { op: 'remove', index: 0 });
    posted.length = 0;
    const addBtn = dlgBody.children[1];
    eq('the "+ Add item" button is there', addBtn && addBtn.textContent, '+ Add item');
    addBtn.dispatch('click', { stopPropagation() { } });
    eq('adding sends add', posted[0] && { op: posted[0].op, text: posted[0].text },
        { op: 'add', text: '' });

    // while the dialog is open only Esc is handled
    posted.length = 0;
    dispatchWindow('keydown', {
        key: 'Delete', target: { tagName: 'DIV' },
        preventDefault() { }, stopPropagation() { },
    });
    eq('Delete does not remove the widget while the dialog is open', posted.length, 0);

    // the extension pushes a new list (the refresh after the same right click) -> rebuild
    sendToClient({
        type: 'itemsDialog', path: [0],
        items: [{ text: 'A2' }, { text: 'B' }, { text: 'C' }],
    });
    const dlgList2 = body.children
        .find((c) => c.classList.contains('modal-backdrop'))
        .children[0].children[1].children[0];
    eq('the dialog rebuilds after a new list', dlgList2.children.length, 3);

    // the select pushed after writing the .ui must refresh the dialog too
    sendToClient({
        type: 'select',
        payload: {
            path: [0], info: { name: 'cbb', cls: 'QComboBox' }, props: [],
            items: [{ text: 'A2' }, { text: 'B' }],
        },
    });
    const dlgList3 = body.children
        .find((c) => c.classList.contains('modal-backdrop'))
        .children[0].children[1].children[0];
    eq('a pushed select refreshes the dialog too', dlgList3.children.length, 2);

    dispatchWindow('keydown', {
        key: 'Escape', target: { tagName: 'DIV' },
        preventDefault() { }, stopPropagation() { },
    });
    ok('Esc closes the dialog',
        !body.children.some((c) => c.classList.contains('modal-backdrop')));

    // open it again and close it with the x
    sendToClient({ type: 'itemsDialog', path: [0], items: [{ text: 'A' }] });
    ok('it can be opened again', body.children.some((c) => c.classList.contains('modal-backdrop')));
    body.children.find((c) => c.classList.contains('modal-backdrop'))
        .children[0].children[0].children[1].dispatch('click', {});
    ok('the x closes it', !body.children.some((c) => c.classList.contains('modal-backdrop')));

    // switching the selection to another widget closes the dialog
    sendToClient({ type: 'itemsDialog', path: [0], items: [{ text: 'A' }] });
    sendToClient({
        type: 'select',
        payload: {
            path: [1], info: { name: 'other', cls: 'QComboBox' },
            props: [], items: [{ text: 'X' }],
        },
    });
    ok('switching the selection closes the dialog',
        !body.children.some((c) => c.classList.contains('modal-backdrop')));
}

console.log('\nText align buttons / alignment sub-rows');
{
    const taBtn = (k) => ids.textAlign.children.find((b) => b.dataset.ta === k);
    // the extension splits alignment into "parent row (merged value, read-only) + horizontal + vertical"
    const alignProps = (h, v) => [
        {
            name: 'alignment', type: 'Qt::Alignment', value: `${h}|${v}`,
            editable: false, kind: 'set', section: 'common',
        },
        {
            name: 'alignment.horizontal', label: 'horizontal', type: 'Qt::Alignment', value: h,
            editable: true, kind: 'set', prop: 'alignment', parent: 'alignment', axis: 'h', parts: { h, v }, indent: 1,
            options: ['Qt::AlignLeft', 'Qt::AlignHCenter', 'Qt::AlignRight', 'Qt::AlignJustify'],
            section: 'common',
        },
        {
            name: 'alignment.vertical', label: 'vertical', type: 'Qt::Alignment', value: v,
            editable: true, kind: 'set', prop: 'alignment', parent: 'alignment', axis: 'v', parts: { h, v }, indent: 1,
            options: ['Qt::AlignTop', 'Qt::AlignVCenter', 'Qt::AlignBottom', 'Qt::AlignBaseline'],
            section: 'common',
        },
    ];
    ids.textAlign.hidden = true;
    sendToClient({ type: 'selectPath', path: [0] });

    posted.length = 0;
    sendToClient({
        type: 'select',
        payload: {
            path: [0],
            info: { name: 'edit', cls: 'QLineEdit' },
            props: [
                { name: 'objectName', type: 'QString', value: 'edit', editable: true, kind: 'string', section: 'common' },
                ...alignProps('Qt::AlignRight', 'Qt::AlignVCenter'),
            ],
        },
    });
    ok('the align bar shows the text buttons when alignment exists',
        ids.textAlign.parentNode === ids.alignBar && ids.textAlign.hidden === false);
    ok('right aligned -> the right button is active', taBtn('right').classList.contains('active'));
    ok('the left button is not active', !taBtn('left').classList.contains('active'));

    const rowByLabel = (label) => propertyRows().find((c) => String(c.children[0].textContent).trim() === label);
    const alParent = rowByLabel('alignment');
    const alH = rowByLabel('horizontal');
    const alV = rowByLabel('vertical');
    ok('the alignment parent row shows the merged value read-only',
        !!alParent && /Qt::AlignRight\|Qt::AlignVCenter/.test(String(alParent.children[1].textContent)),
        alParent ? String(alParent.children[1].textContent) : 'none');
    ok('split into a horizontal and a vertical row', !!alH && !!alV);
    ok('the sub-rows carry the tree indent', !!alH && alH.classList.contains('prop-sub'));
    ok('the horizontal row is a select, not a text input',
        !!alH && alH.children[1].tagName === 'SELECT',
        alH ? alH.children[1].tagName : 'none');
    ok('the horizontal select lists 4 directions',
        !!alH && alH.children[1].children.length === 4,
        alH ? String(alH.children[1].children.length) : 'none');
    ok('the horizontal select has AlignRight selected',
        !!alH && alH.children[1].children.some((o) => o.value === 'Qt::AlignRight' && o.selected === true));
    ok('the vertical select has AlignVCenter selected',
        !!alV && alV.children[1].children.some((o) => o.value === 'Qt::AlignVCenter' && o.selected === true));

    // changing only the horizontal half must join the vertical one back
    posted.length = 0;
    const hSel = alH.children[1];
    hSel.value = 'Qt::AlignHCenter';
    hSel.dispatch('change', {});
    eq('changing the horizontal joins the vertical back',
        posted[0] && { prop: posted[0].prop, kind: posted[0].kind, value: posted[0].value },
        { prop: 'alignment', kind: 'set', value: 'Qt::AlignHCenter|Qt::AlignVCenter' });

    // the top bar button also changes the horizontal axis only
    posted.length = 0;
    taBtn('right').dispatch('click', { stopPropagation() { } });
    eq('the top bar right button also changes the horizontal axis only',
        posted[0] && posted[0].value, 'Qt::AlignRight|Qt::AlignVCenter');

    // the value changed but the structure did not (the panel patches values), the bar must follow
    sendToClient({
        type: 'select',
        payload: {
            path: [0], info: { cls: 'QLabel' },
            props: alignProps('Qt::AlignHCenter', 'Qt::AlignTop'),
        },
    });
    ok('the top bar highlight follows when the structure did not change', taBtn('hcenter').classList.contains('active')
        && !taBtn('right').classList.contains('active'));

    // a widget without alignment: hidden
    sendToClient({
        type: 'select',
        payload: {
            path: [0], info: { cls: 'QWidget' },
            props: [{ name: 'objectName', type: 'QString', value: 'w', editable: true, kind: 'string' }],
        },
    });
    ok('hidden when there is no alignment', ids.textAlign.hidden === true);

    sendToClient({ type: 'selectPath', path: [1], additive: true });
    const rows = alignProps('Qt::AlignRight', 'Qt::AlignBottom');
    const multiPayload = { paths: [[0], [1]], count: 2, props: rows };
    rows[1].mixed = true;
    sendToClient({ type: 'selectMany', payload: multiPayload });
    ok('the tools show when every selected widget has the same alignment', !ids.textAlign.hidden);
    ok('mixed horizontal alignment highlights nothing', ['left', 'hcenter', 'right'].every((k) => !taBtn(k).classList.contains('active')));
    posted.length = 0;
    taBtn('right').dispatch('click', { stopPropagation() { } });
    const update = posted.find((m) => m.type === 'setPropMany');
    eq('the multi-selection tool sends the horizontal alignment only', update && [update.axis, update.value, update.paths],
        ['h', 'Qt::AlignRight', [[0], [1]]]);
    rows[1].mixed = false;
    rows[2].mixed = true;
    sendToClient({ type: 'selectMany', payload: multiPayload });
    ok('highlighted when the horizontal alignment matches, the vertical does not matter', taBtn('right').classList.contains('active'));
    sendToClient({ type: 'selectMany', payload: { ...multiPayload, props: [] } });
    ok('the tools hide when some widgets do not support text alignment', ids.textAlign.hidden);
    sendToClient({ type: 'selectPath', path: [0] });
}

console.log('\n"Properties" in the context menu');
{
    posted.length = 0;
    // the tabs are bound to the container (they find the button with e.target.closest)
    const clickTab = (name) => {
        const tab = ids.sideTabs.children.find((b) => b.dataset.pane === name);
        ids.sideTabs.dispatch('click', {
            stopPropagation() { }, preventDefault() { },
            target: { closest: (sel) => (sel === 'button[data-pane]' ? tab : null) },
        });
    };
    clickTab('tree');
    ok('switched to the widget tree page first', ids.paneTree.hidden === false && ids.paneProps.hidden === true);
    ids.stage.dispatch('contextmenu', { clientX: 50 * (Number(ids.stage.style.zoom) || 1),
        clientY: 25 * (Number(ids.stage.style.zoom) || 1), preventDefault() {}, stopPropagation() {} });
    sendToClient({
        type: 'menu', path: [0],
        items: [{ id: 'props', label: 'Properties', enabled: true }],
    });
    const menu = body.children.find((c) => c.classList.contains('ctx-menu'));
    ok('the menu opens', !!menu && menu.children.length === 1);
    menu.children[0].dispatch('click', {});
    ok('clicking Properties switches to the properties page', ids.paneProps.hidden === false && ids.paneTree.hidden === true);
    ok('no menuAction is sent to the extension', !posted.some((x) => x.type === 'menuAction'),
        JSON.stringify(posted.map((x) => x.type)));
    // restore the default page, later cases check the initial state
    clickTab('tree');
}

console.log('\nQTabWidget pages');
posted.length = 0;
const tabHotspot = ids.hotspots.children.find((h) => h.classList.contains('tab-hotspot') && h.style.left === '60px');
ok('the second tab hotspot was found', !!tabHotspot);
tabHotspot.dispatch('click', { stopPropagation() { }, preventDefault() { } });
const tabMsg = posted.find((m) => m.type === 'setCurrentIndex');
ok('setCurrentIndex was sent', !!tabMsg, JSON.stringify(posted.map((m) => m.type)));
eq('the page switch arguments', tabMsg && { path: tabMsg.path, index: tabMsg.index }, { path: [1], index: 1 });

console.log('\nPage switcher (QStackedWidget)');
posted.length = 0;
eq('one page switcher is created', ids.pageCtl.children.length, 1);
{
    const ctl = ids.pageCtl.children[0];
    ok('the switcher has prev / label / next / manage pages', ctl.children.length === 4);
    ctl.children[3].dispatch('click', { stopPropagation() { } });
    const request = posted.find((m) => m.type === 'contextMenu');
    eq('Manage pages targets the current page', request && { path: request.path, tab: request.tab },
        { path: [2], tab: 1 });
    const label = ctl.children[1];
    eq('the label shows 2/3', label.textContent, '2/3');
    const prevBtn = ctl.children[0];
    const nextBtn = ctl.children[2];
    ok('prev is enabled on the second page (index=1)', prevBtn.disabled === false);
    nextBtn.dispatch('click', { stopPropagation() { }, preventDefault() { } });
    const msg = posted.find((m) => m.type === 'setCurrentIndex');
    ok('clicking next sends setCurrentIndex', !!msg);
    eq('the page switch arguments', msg && { path: msg.path, index: msg.index }, { path: [2], index: 2 });

    // always visible is noisy: only shown while hovering/selecting the container
    eq('hidden by default', ctl.hidden, true);
    const zoomP = Number(ids.stage.style.zoom) || 1;
    const moveP = (x, y) => ids.stage.dispatch('mousemove', {
        clientX: x * zoomP, clientY: y * zoomP,
        stopPropagation() { }, preventDefault() { },
    });
    moveP(300, 110);   // the stack spans 220..380 x 60..160
    eq('the switcher appears when hovering the container', ctl.hidden, false);
    moveP(100, 200);   // empty space
    eq('it hides again when moving away', ctl.hidden, true);
    ids.stage.dispatch('mouseleave', {});
    eq('it stays hidden after the mouse leaves the canvas', ctl.hidden, true);

    label.dispatch('click', { stopPropagation() { } });
    eq('clicking the page count selects the whole container', posted.filter((m) => m.type === 'select').pop()?.path, [2]);
    eq('it also appears when the container is selected', ctl.hidden, false);
    sendToClient({ type: 'selectPath', path: [0], additive: false });
    eq('it hides after selecting another widget', ctl.hidden, true);
}

console.log('\nTree interaction');
posted.length = 0;
ids.tree.children[0].querySelectorAll('[data-]');
const rootDisclosure = () => ids.tree.children.find((c) => c.classList.contains('tree-row')).children[0];
const clickTwisty = () => rootDisclosure().dispatch('click', { stopPropagation() {}, preventDefault() {} });
ok('the root has a labelled native button using the shared chevron',
    rootDisclosure().tagName === 'BUTTON' && rootDisclosure().children[0].classList.contains('disclosure-icon')
    && rootDisclosure().getAttribute('aria-label') === 'Collapse root');
eq('the tree button marks the expanded state', rootDisclosure().getAttribute('aria-expanded'), 'true');
clickTwisty();
ok('collapsing the root leaves the root + a hint', ids.tree.children.length === 2, String(ids.tree.children.length));
ok('a hint row appears after collapsing',
    ids.tree.children.some((c) => c.classList.contains('tree-hint')));
eq('the tree button reports the collapsed state', rootDisclosure().getAttribute('aria-expanded'), 'false');
clickTwisty();
ok('expanding again gives 4 rows', ids.tree.children.length === 4, String(ids.tree.children.length));
ok('leaf rows reserve the icon column without introducing a button',
    ids.tree.children[1].children[0].tagName === 'SPAN' && ids.tree.children[1].children[0].classList.contains('empty'));
ok('clicking the arrow does not select', !posted.some((m) => m.type === 'select'));

// after a manual collapse a structural change (a deleted widget) must not expand everything again
{
    const treeRows = () => ids.tree.children.filter((c) => c.classList.contains('tree-row'));
    const rootTwisty = () => ids.tree.children
        .find((c) => c.classList.contains('tree-row')).children[0];
    rootTwisty().dispatch('click', { stopPropagation() { }, preventDefault() { } });
    eq('only the root row is left after collapsing', treeRows().length, 1);
    // clear the selection first, otherwise "expand ancestors" re-expands the root (expected)
    dispatchWindow('keydown', {
        key: 'Escape', target: { tagName: 'BODY' },
        preventDefault() { }, stopPropagation() { },
    });
    const shrunk = JSON.parse(JSON.stringify(payload));
    shrunk.widgets = shrunk.widgets.filter((w) => w.path.join('.') !== '2');
    sendToClient({ type: 'render', payload: shrunk });
    eq('the manual collapse survives a structural change', treeRows().length, 1);
    rootTwisty().dispatch('click', { stopPropagation() { }, preventDefault() { } });
    ok('expanding shows the remaining widgets', treeRows().length > 1, String(treeRows().length));
    sendToClient({ type: 'render', payload });
}

console.log('\nDrag');
posted.length = 0;
const btnHot = ids.hotspots.children.find((h) => h.dataset.key === '0');
ok('the btn hotspot was found', !!btnHot);
btnHot.dispatch('mousedown', {
    button: 0, clientX: 20, clientY: 20, shiftKey: false,
    preventDefault() { }, stopPropagation() { },
});
dispatchWindow('mousemove', {
    clientX: 40, clientY: 30, preventDefault() { }, stopPropagation() { },
});
ok('the coordinates readout is shown while dragging', /\d/.test(ids.coords.textContent), ids.coords.textContent);
ok('the selection box follows while dragging', ids.markers.children.some((b) => b.classList.contains('primary')));

posted.length = 0;
dispatchWindow('mouseup', {});
const commit = posted.find((m) => m.type === 'dragCommit');
ok('releasing sends dragCommit', !!commit, JSON.stringify(posted.map((m) => m.type)));
eq('the rect after the drag (zoom=1, moved 20/10)', commit && commit.rect, '30,20,80,30');
sendToClient({ type: 'render', payload: { ...payload, dragSeq: commit?.request } });

console.log('\nKeyboard and undo/redo');
posted.length = 0;
dispatchWindow('keydown', { key: 'z', ctrlKey: true, shiftKey: false, target: body, preventDefault() { } });
ok('Ctrl+Z → undo', posted.some((m) => m.type === 'undo'));

posted.length = 0;
dispatchWindow('keydown', { key: 'z', ctrlKey: true, shiftKey: true, target: body, preventDefault() { } });
ok('Ctrl+Shift+Z → redo', posted.some((m) => m.type === 'redo'));

posted.length = 0;
dispatchWindow('keydown', { key: 'y', ctrlKey: true, shiftKey: false, target: body, preventDefault() { } });
ok('Ctrl+Y → redo', posted.some((m) => m.type === 'redo'));

posted.length = 0;
ids.undo.dispatch('click', {});
ok('the toolbar undo button sends undo', posted.some((m) => m.type === 'undo'));
posted.length = 0;
ids.redo.dispatch('click', {});
ok('the toolbar redo button sends redo', posted.some((m) => m.type === 'redo'));

posted.length = 0;
dispatchWindow('keydown', { key: 'ArrowRight', target: body, preventDefault() { } });
const nudge1 = posted.find((m) => m.type === 'nudge');
ok('-> nudge by 1px', !!nudge1 && nudge1.dx === 1 && nudge1.dy === 0, JSON.stringify(nudge1));
eq('the paths the nudge applies to', nudge1 && nudge1.paths, [[0]]);

posted.length = 0;
dispatchWindow('keydown', { key: 'ArrowUp', shiftKey: true, target: body, preventDefault() { } });
const nudge2 = posted.find((m) => m.type === 'nudge');
ok('Shift+up moves 1px', !!nudge2 && nudge2.dx === 0 && nudge2.dy === -1, JSON.stringify(nudge2));

posted.length = 0;
dispatchWindow('keydown', { key: 'ArrowRight', target: { tagName: 'INPUT' }, preventDefault() { } });
ok('arrow keys inside an input are not intercepted', !posted.some((m) => m.type === 'nudge'));

console.log('\nError handling');
try {
    sendToClient({ type: 'render', payload: { ...payload, png: '', error: 'boom', widgets: [] } });
    ok('an error payload does not throw', true);
    ok('the error box is shown', ids.error.hidden === false && ids.error.textContent.includes('boom'));
} catch (e) {
    ok('an error payload does not throw', false, String(e));
}

console.log('\nView state is not remembered per file');
{
    // run a fresh sandbox: an old payload carrying restore must be ignored
    const ids2 = buildDom();
    ids2.viewport.clientWidth = 1000;
    ids2.viewport.clientHeight = 800;
    const posted2 = [];
    const win2 = {};
    const sb = {
        console,
        document: {
            body: new El('body'),
            getElementById: (id) => ids2[id] || null,
            createElement: (t) => new El(t),
            createTextNode: (t) => { const n = new El('#text'); n.textContent = t; return n; },
            hasFocus: () => true,
            addEventListener() { },
        },
        window: {
            devicePixelRatio: 1,
            addEventListener: (t, fn) => { (win2[t] = win2[t] || []).push(fn); },
            removeEventListener() { },
        },
        getComputedStyle: () => ({ fontFamily: 'sans-serif', color: '#cccccc' }),
        acquireVsCodeApi: () => ({ postMessage: (m) => posted2.push(m) }),
        setTimeout, clearTimeout,
        Math, Set, Map, JSON, String, Number, Object, Array, Boolean,
        parseInt, parseFloat, isNaN, isFinite, RegExp, Error,
    };
    sb.self = sb;
    sb.globalThis = sb;
    vm.createContext(sb);
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'tree.js'), 'utf8'), sb, { filename: 'tree.js' });
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'client.js'), 'utf8'), sb, { filename: 'client.js' });

    const withRestore = {
        ...payload,
        restore: { expanded: ['', '0'], selection: [[0]], primary: [0], zoom: 1.5, autoFit: false },
    };
    for (const fn of win2.message || []) { fn({ data: { type: 'render', payload: withRestore } }); }

    eq('restore in an old payload is ignored (no selection restored)', ids2.markers.children.length, 0);
    eq('restore in an old payload is ignored (no zoom restored)', ids2.zoomLabel.textContent, '100%');
    ok('the client no longer reports viewState',
        !posted2.some((m) => m.type === 'viewState'),
        JSON.stringify(posted2.map((m) => m.type)));
}

console.log('\nLocal instant shift of the arrow keys');
{
    // nudgeLocal: shift locally first, do not wait for the extension to render
    const ids3 = buildDom();
    ids3.viewport.clientWidth = 1000;
    ids3.viewport.clientHeight = 800;
    const win3 = {};
    const posted3 = [];
    const sb = {
        console,
        document: {
            body: new El('body'),
            getElementById: (id) => ids3[id] || null,
            createElement: (t) => new El(t),
            createTextNode: (t) => { const n = new El('#text'); n.textContent = t; return n; },
            hasFocus: () => true,
            addEventListener() { },
        },
        window: {
            devicePixelRatio: 1,
            addEventListener: (t, fn) => { (win3[t] = win3[t] || []).push(fn); },
            removeEventListener() { },
        },
        getComputedStyle: () => ({ fontFamily: 'sans-serif', color: '#cccccc' }),
        acquireVsCodeApi: () => ({ postMessage: (m) => posted3.push(m) }),
        setTimeout, clearTimeout,
        Math, Set, Map, JSON, String, Number, Object, Array, Boolean,
        parseInt, parseFloat, isNaN, isFinite, RegExp, Error,
    };
    sb.self = sb;
    sb.globalThis = sb;
    vm.createContext(sb);
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'tree.js'), 'utf8'), sb, { filename: 'tree.js' });
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'client.js'), 'utf8'), sb, { filename: 'client.js' });

    // note: earlier cases mutate the coordinates in the payload, write them back explicitly here
    const pl = JSON.parse(JSON.stringify(payload));
    pl.widgets[1].x = 10; pl.widgets[1].y = 10;
    pl.widgets[2].x = 10; pl.widgets[2].y = 60;
    pl.widgets[1].inLayout = true;   // the button is inside a layout
    pl.widgets[2].inLayout = false;  // the tab is not
    for (const fn of win3.message || []) { fn({ data: { type: 'render', payload: pl } }); }

    const key = (k, extra) => {
        const ev = {
            key: k, shiftKey: false, ctrlKey: false, metaKey: false,
            target: { tagName: 'BODY' }, prevented: false,
            preventDefault() { ev.prevented = true; }, stopPropagation() { },
            ...(extra || {}),
        };
        for (const fn of win3.keydown || []) { fn(ev); }
        return ev;
    };
    const clickKey = (k) => {
        const h = ids3.hotspots.children.find((c) => c.dataset.key === k);
        if (h) { h.dispatch('click', { stopPropagation() { }, preventDefault() { }, ctrlKey: false }); }
        return !!h;
    };

    // select the button inside the layout -> no local shift, show a hint
    clickKey('0');
    posted3.length = 0;
    key('ArrowRight');
    eq('a widget inside a layout is not shifted locally', ids3.markers.children.length, 1);
    eq('its selection box stays where it is', ids3.markers.children[0].style.left, '10px');
    ok('a widget inside a layout shows a hint', /layout/.test(ids3.status.textContent), ids3.status.textContent);
    eq('the nudge is still sent to the extension', posted3.filter((m) => m.type === 'nudge').length, 1);
    eq('no drag layer is created for in-layout widgets', ids3.nudgeLayer.children.length, 0);

    // select a widget outside a layout -> shift locally right away
    clickKey('1');
    posted3.length = 0;
    key('ArrowRight');
    eq('a widget outside a layout is shifted locally right away', ids3.markers.children[0].style.left, '11px');
    const sprite = ids3.nudgeLayer.children.find((child) => child.classList.contains('drag-sprite'));
    eq('the widget image already moved on the first key press', sprite?.style.transform, 'translate3d(11px, 60px, 0)');
    key('ArrowRight');
    eq('two presses accumulate locally', ids3.markers.children[0].style.left, '12px');
    key('ArrowUp', { shiftKey: true });
    eq('Shift+arrow moves 1px', ids3.markers.children[0].style.top, '59px');
    eq('every press is sent to the extension', posted3.filter((m) => m.type === 'nudge').length, 3);
    eq('consecutive nudges reuse the same widget image', sprite?.style.transform, 'translate3d(12px, 59px, 0)');
    eq('consecutive nudges request a single Qt capture', posted3.filter((m) => m.type === 'dragCapture').length, 1);
    const hot = ids3.hotspots.children.find((c) => c.dataset.key === '1');
    eq('the hotspot moves along', hot.style.left, '12px');

    // toolbar readout: name + current geometry. A 1px move is invisible on screen,
    // this number is the most direct evidence that the arrow key did something.
    ok('the readout shows the widget name and geometry',
        String(ids3.selCount.textContent).includes('tabs  12,59  200×100'),
        ids3.selCount.textContent);
    // the top bar nudge buttons are gone, the arrow keys are used directly
    eq('the toolbar has no nudge buttons any more',
        ids3.alignBar.children.filter((b) => b.dataset.nudge !== undefined).length, 0);

    // ---- render frames lag behind the keys: an old frame must not undo the local shift ----
    const deliver = (pl2) => {
        for (const fn of win3.message || []) { fn({ data: { type: 'render', payload: pl2 } }); }
    };
    const clone = (p2) => JSON.parse(JSON.stringify(p2));

    const stale = clone(pl);
    stale.nudgeSeq = 0;                       // this frame contains no local nudge yet
    stale.widgets[2].x = 10;
    stale.widgets[2].y = 60;
    deliver(stale);
    eq('the local shift is re-applied when an old frame arrives',
        ids3.markers.children[0].style.left, '12px');
    eq('the vertical shift survives an old frame too', ids3.markers.children[0].style.top, '59px');
    eq('an old frame does not pull back the moving widget image', sprite?.style.transform, 'translate3d(12px, 59px, 0)');
    const partial = clone(pl);
    partial.nudgeSeq = 2;
    partial.widgets[2].x = 11;
    deliver(partial);
    eq('the image stays at the final local position after a partial ack', sprite?.style.transform, 'translate3d(12px, 59px, 0)');

    const confirmed = clone(pl);
    confirmed.nudgeSeq = 4;                   // request 1 was the attempt on an in-layout widget
    confirmed.widgets[2].x = 12;
    confirmed.widgets[2].y = 59;
    deliver(confirmed);
    eq('the position is unchanged once the confirming frame arrives', ids3.markers.children[0].style.left, '12px');
    eq('the local layer is removed once the confirming frame arrives', ids3.nudgeLayer.children.length, 0);

    const late = clone(pl);
    late.nudgeSeq = 1;                        // a late, even older frame
    late.widgets[2].x = 11;
    late.widgets[2].y = 51;
    deliver(late);
    eq('a late old frame is dropped', ids3.markers.children[0].style.left, '12px');
}

console.log('\nGrid dots and grid step');
{
    const ids5 = buildDom();
    ids5.viewport.clientWidth = 1000;
    ids5.viewport.clientHeight = 800;
    const win5 = {};
    const posted5 = [];
    const sb = {
        console,
        document: {
            body: new El('body'),
            getElementById: (id) => ids5[id] || null,
            createElement: (t) => new El(t),
            createTextNode: (t) => { const n = new El('#text'); n.textContent = t; return n; },
            hasFocus: () => true,
            addEventListener() { },
        },
        window: {
            devicePixelRatio: 1,
            addEventListener: (t, fn) => { (win5[t] = win5[t] || []).push(fn); },
            removeEventListener() { },
        },
        getComputedStyle: () => ({ fontFamily: 'sans-serif', color: '#cccccc' }),
        acquireVsCodeApi: () => ({ postMessage: (m) => posted5.push(m) }),
        setTimeout, clearTimeout,
        Math, Set, Map, JSON, String, Number, Object, Array, Boolean,
        parseInt, parseFloat, isNaN, isFinite, RegExp, Error,
    };
    sb.self = sb;
    sb.globalThis = sb;
    vm.createContext(sb);
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'tree.js'), 'utf8'), sb, { filename: 'tree.js' });
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'client.js'), 'utf8'), sb, { filename: 'client.js' });

    const deliver5 = (p2) => {
        for (const fn of win5.message || []) { fn({ data: { type: 'render', payload: p2 } }); }
    };
    const key5 = (k, extra) => {
        const ev = {
            key: k, shiftKey: false, ctrlKey: false, metaKey: false,
            target: { tagName: 'BODY' }, preventDefault() { }, stopPropagation() { },
            ...(extra || {}),
        };
        for (const fn of win5.keydown || []) { fn(ev); }
        return ev;
    };

    const grid10 = JSON.parse(JSON.stringify(payload));
    grid10.widgets[1].x = 10;
    grid10.widgets[1].y = 10;
    grid10.gridSize = 10;
    grid10.showGrid = true;
    deliver5(grid10);

    eq('the grid spacing reaches the CSS variable', ids5.grid.style['--qtui-grid'], '10px');
    // the dots are drawn in the cell centre by default, shift back half a cell to land on 0, 10, 20...
    eq('the grid dots line up with the coordinate origin', ids5.grid.style.backgroundPosition, '-5px -5px');
    ok('the grid dots are shown by default', ids5.grid.hidden === false, String(ids5.grid.hidden));

    // hover highlight: only the deepest widget under the mouse, never the root covering the canvas
    const zoom5 = Number(ids5.stage.style.zoom) || 1;
    const move5 = (x, y) => ids5.stage.dispatch('mousemove', {
        clientX: x * zoom5, clientY: y * zoom5,
        stopPropagation() { }, preventDefault() { },
    });
    move5(50, 25);
    eq('the hover highlight lands on the widget under the mouse',
        [ids5.hover.style.left, ids5.hover.style.top], ['10px', '10px']);
    eq('the hover highlight matches the widget size',
        [ids5.hover.style.width, ids5.hover.style.height], ['80px', '30px']);
    ok('the HUD shows the hovered widget', String(ids5.hud.textContent).includes('btn'),
        ids5.hud.textContent);
    move5(300, 250);
    eq('empty space does not highlight the root (the whole canvas would flicker)', ids5.hover.hidden, true);
    ok('the HUD hides after leaving the widget', ids5.hud.hidden === true, String(ids5.hud.hidden));

    const h = ids5.hotspots.children.find((c) => c.dataset.key === '0');
    h.dispatch('click', { stopPropagation() { }, preventDefault() { }, ctrlKey: false });
    posted5.length = 0;

    key5('ArrowRight');
    const n1 = posted5.find((m) => m.type === 'nudge');
    eq('the arrow key moves by the 10px grid', [n1 && n1.dx, n1 && n1.dy], [10, 0]);
    eq('the local shift is 10px too', ids5.markers.children[0].style.left, '20px');

    key5('ArrowDown', { shiftKey: true });
    const n2 = posted5.find((m) => m.type === 'nudge' && m.dy !== 0);
    eq('Shift+arrow is a 1px fine adjustment', [n2 && n2.dx, n2 && n2.dy], [0, 1]);

    // the grid input in the top bar writes the new value back to the settings
    eq('the input shows the current grid size', ids5.gridInput.value, '10');
    posted5.length = 0;
    ids5.gridInput.value = '20';
    ids5.gridInput.dispatch('change', {});
    const gs = posted5.find((m) => m.type === 'setGridSize');
    eq('editing the input writes the setting back', gs && gs.size, 20);
    posted5.length = 0;
    ids5.gridInput.value = '0';
    ids5.gridInput.dispatch('change', {});
    eq('an invalid value is not written', posted5.filter((m) => m.type === 'setGridSize').length, 0);
    eq('an invalid value falls back to the current one', ids5.gridInput.value, '10');

    const noGrid = JSON.parse(JSON.stringify(grid10));
    noGrid.showGrid = false;
    noGrid.gridSize = 25;
    deliver5(noGrid);
    eq('the grid layer is hidden when turned off', ids5.grid.hidden, true);
    eq('the custom spacing takes effect', ids5.grid.style['--qtui-grid'], '25px');
    eq('the dots line up with the origin at a custom spacing too',
        ids5.grid.style.backgroundPosition, '-12.5px -12.5px');
    posted5.length = 0;
    key5('ArrowRight');
    const n4 = posted5.find((m) => m.type === 'nudge');
    eq('the step follows the custom spacing', n4 && n4.dx, 25);
}

console.log('\nRender frames during a drag must not rebuild the DOM');
{
    // rebuilding hotspots and selection boxes during a drag invalidates the drag origin and the widget jumps back
    const ids4 = buildDom();
    ids4.viewport.clientWidth = 1000;
    ids4.viewport.clientHeight = 800;
    const win4 = {};
    const posted4 = [];
    const sb = {
        console,
        document: {
            body: new El('body'),
            getElementById: (id) => ids4[id] || null,
            createElement: (t) => new El(t),
            createTextNode: (t) => { const n = new El('#text'); n.textContent = t; return n; },
            hasFocus: () => true,
            addEventListener() { },
        },
        window: {
            devicePixelRatio: 1,
            addEventListener: (t, fn) => { (win4[t] = win4[t] || []).push(fn); },
            removeEventListener() { },
        },
        getComputedStyle: () => ({ fontFamily: 'sans-serif', color: '#cccccc' }),
        acquireVsCodeApi: () => ({ postMessage: (msg) => posted4.push(msg) }),
        setTimeout, clearTimeout,
        Math, Set, Map, JSON, String, Number, Object, Array, Boolean,
        parseInt, parseFloat, isNaN, isFinite, RegExp, Error,
    };
    sb.self = sb;
    sb.globalThis = sb;
    vm.createContext(sb);
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'tree.js'), 'utf8'), sb, { filename: 'tree.js' });
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'client.js'), 'utf8'), sb, { filename: 'client.js' });

    const pl4 = JSON.parse(JSON.stringify(payload));
    pl4.widgets[1].x = 10; pl4.widgets[1].y = 10;
    pl4.widgets[1].inLayout = false;
    const deliver4 = (p2) => {
        for (const fn of win4.message || []) { fn({ data: { type: 'render', payload: p2 } }); }
    };
    const fire4 = (type, ev) => {
        for (const fn of win4[type] || []) {
            fn({ stopPropagation() { }, preventDefault() { }, ...ev });
        }
    };
    deliver4(pl4);

    const hot = ids4.hotspots.children.find((c) => c.dataset.key === '0');
    ok('the button hotspot was found', !!hot);
    hot.dispatch('mousedown', { button: 0, shiftKey: false, clientX: 10, clientY: 10 });
    fire4('mousemove', { clientX: 40, clientY: 10, buttons: 1 });
    const boxDuringDrag = ids4.markers.children[0];
    ok('the selection box exists while dragging', !!boxDuringDrag);
    const sprite = ids4.dragLayer.children.find((node) => node.classList.contains('drag-sprite'));
    ok('the widget image is at the mouse position without waiting for Qt', sprite?.style.transform === 'translate3d(40px, 10px, 0)');
    fire4('mousemove', { clientX: 50, clientY: 20, buttons: 1, altKey: true });
    ok('the second move updates the same layer immediately', sprite?.style.transform === 'translate3d(50px, 20px, 0)');
    eq('a drag requests a single Qt capture', posted4.filter((m) => m.type === 'dragCapture').length, 1);

    const moved = JSON.parse(JSON.stringify(pl4));
    moved.widgets[1].x = 999;
    deliver4(moved);
    ok('rendering during a drag does not rebuild the hotspots',
        ids4.hotspots.children.includes(hot));
    ok('rendering during a drag does not rebuild the selection box',
        ids4.markers.children.includes(boxDuringDrag));
    // A saved qtDesigner.showGrid also arrives while a frame is deferred by the drag: the deferred
    // payload has to carry it, or the frame applied after the drag switches the old dots back on.
    for (const fn of win4.message || []) { fn({ data: { type: 'gridVisibility', showGrid: false } }); }
    ok('a grid message during a drag hides the dots at once', ids4.grid.hidden === true);

    fire4('mouseup', { clientX: 40, clientY: 10 });
    ok('the layer stays after release until Qt confirms the write', ids4.dragLayer.children.includes(sprite));
    eq('the release writes the actual release coordinates', posted4.find((m) => m.type === 'dragCommit')?.rect, '40,10,80,30');
    moved.dragSeq = posted4.find((m) => m.type === 'dragCommit')?.request;
    deliver4(moved);
    ok('a geometry change reuses the existing hotspot node', ids4.hotspots.children.includes(hot));
    for (const fn of win4.message || []) {
        fn({ data: { type: 'dragCapture', request: moved.dragSeq, png: 'late-frame', dragImages: { btn: 'late' } } });
    }
    ok('the final frame clears the local layer and ignores late captures', ids4.dragLayer.children.length === 0);
    ok('only the render after the write is applied',
        ids4.hotspots.children.some((c) => c.dataset.key === '0' && c.style.left === '999px'),
        JSON.stringify(ids4.hotspots.children.map((c) => [c.dataset.key, c.style.left])));
    ok('the frame that ends the drag keeps the grid the message asked for', ids4.grid.hidden === true);
    deliver4(pl4);
    const send4 = (data) => {
        for (const fn of win4.message || []) { fn({ data }); }
    };
    send4({ type: 'selectPath', path: [0] });
    send4({ type: 'selectPath', path: [2], additive: true });
    posted4.length = 0;
    hot.dispatch('mousedown', { button: 0, clientX: 12, clientY: 12 });
    fire4('mousemove', { clientX: 32, clientY: 12, buttons: 1, altKey: true });
    fire4('mouseup', {});
    const group = posted4.find((m) => m.type === 'dragCommit');
    eq('dragging a selected widget moves the whole selection', group?.moves?.map((m) => m.path), [[0], [2]]);
    eq('a group drag keeps the size of every widget', group?.moves?.map((m) => m.rect), ['30,10,80,30', '240,60,160,100']);
    eq('a group drag creates a follow layer per widget', ids4.dragLayer.children.length, 2);
    send4({ type: 'dragRejected', request: group?.request });
    eq('a failed write restores the original picture', ids4.dragLayer.children.length, 0);

    send4({ type: 'selectPath', path: [2], additive: true });
    send4({ type: 'selectPath', path: [0], additive: true });
    const cleared = posted4.findLast((m) => m.type === 'clearSelection');
    ok('Ctrl-removing the last selected widget notifies the extension', !!cleared);
    send4({ type: 'select', selectionEpoch: cleared?.selectionEpoch - 1, payload: {
        path: [0], info: { name: 'btn', cls: 'QPushButton' }, props: [],
    } });
    eq('property responses before the clear are ignored', ids4.props.children.length, 0);
    send4({ type: 'selectPath', path: [0] });
    send4({ type: 'selectPath', path: [2], additive: true });

    posted4.length = 0;
    hot.dispatch('mousedown', { button: 0, clientX: 12, clientY: 12 });
    fire4('mousemove', { clientX: 32, clientY: 12, buttons: 0 });
    fire4('mouseup', {});
    ok('releasing outside the window does not start a stuck drag', !posted4.some((m) => m.type === 'dragCommit'));

    hot.dispatch('mousedown', { button: 0, clientX: 12, clientY: 12 });
    fire4('mousemove', { clientX: 40, clientY: 12, buttons: 1 });
    fire4('keydown', { key: 'Escape', target: { tagName: 'BODY' } });
    fire4('mouseup', {});
    ok('Esc cancels the drag and keeps the selection', !posted4.some((m) => m.type === 'dragCommit') && ids4.markers.children.length === 2);

    send4({ type: 'selectPath', path: [0] });
    posted4.length = 0;
    const handle = ids4.markers.children[0].children.find((node) => node.dataset.handle === 'w');
    handle.dispatch('mousedown', { button: 0, clientX: 10, clientY: 20, preventDefault() {}, stopPropagation() {} });
    fire4('mousemove', { clientX: 200, clientY: 20, buttons: 1, altKey: true });
    const resizeSprite = ids4.dragLayer.children.find((node) => node.classList.contains('drag-sprite'));
    ok('shrinking moves the outline immediately and preserves the previous Qt frame intact',
        ids4.markers.children[0].style.width === '4px' && resizeSprite?.style.width === '80px'
        && resizeSprite.style.transform === 'translate3d(10px, 10px, 0)'
        && resizeSprite.children[0].style.transform === 'translate(-10px, -10px)');
    fire4('mousemove', { clientX: 210, clientY: 20, buttons: 1, altKey: true });
    const resizeRequests = posted4.filter((m) => m.type === 'dragCapture');
    ok('resizing asks Qt for the new geometry with one frame in flight',
        resizeRequests.length === 1 && resizeRequests[0].resize && resizeRequests[0].rect === '86,10,4,30');
    fire4('mouseup', {});
    const resize = posted4.find((m) => m.type === 'dragCommit');
    eq('shrinking inwards keeps the opposite edge fixed', resize?.rect, '86,10,4,30');
    send4({ type: 'dragRejected', request: resize?.request });

    posted4.length = 0;
    const tab = ids4.hotspots.children.filter((h) => h.classList.contains('tab-hotspot'))[1];
    tab.dispatch('dblclick');
    eq('double-clicking the second tab asks to edit that page title', posted4.find((m) => m.type === 'editText')?.tab, 1);

    const clipped = JSON.parse(JSON.stringify(pl4));
    clipped.widgets.push({
        path: [0, 0], name: 'clipped', cls: 'QLabel', x: 70, y: 20, w: 80, h: 60,
    });
    deliver4(clipped);
    const childHot = ids4.hotspots.children.find((h) => h.dataset.key === '0.0');
    eq('the child hotspot is clipped to the parent', [childHot.style.width, childHot.style.height], ['20px', '20px']);

}

console.log('\nRight column: widget tree / properties switch independently');
{
    const tabOf = (name) => ids.sideTabs.children.find((b) => b.dataset.pane === name);
    const clickTab = (name) => {
        const tab = tabOf(name);
        ids.sideTabs.dispatch('click', {
            stopPropagation() { }, preventDefault() { },
            target: { closest: (sel) => (sel === 'button[data-pane]' ? tab : null) },
        });
    };
    // one normal render plus one selection first, so both panes have content
    sendToClient({ type: 'render', payload: payload });
    sendToClient({ type: 'select', payload: { path: [0], info: { name: 'btn', cls: 'QPushButton', geometry: { x: 10, y: 10, w: 80, h: 30 } }, props: [] } });

    dispatchWindow('pointerdown', { target: ids.viewport });
    clickTab('tree');
    eq('the widget tree is shown when its edge tab is clicked',
        [ids.paneTree.hidden, ids.paneProps.hidden], [false, true]);
    ok('the widget tree tab is highlighted', tabOf('tree').classList.contains('active'));

    clickTab('props');
    eq('the tree is hidden after switching to the properties',
        [ids.paneTree.hidden, ids.paneProps.hidden], [true, false]);
    ok('the properties tab is highlighted', tabOf('props').classList.contains('active'));
    ok('the tree tab is no longer highlighted', !tabOf('tree').classList.contains('active'));

    clickTab('tree');
    eq('switching back to the tree', [ids.paneTree.hidden, ids.paneProps.hidden], [false, true]);

    // switching pages must not clear the content
    clickTab('props');
    ok('the property table still has content after switching', ids.props.children.length > 0,
        String(ids.props.children.length));
    ok('the widget tree still has content after switching', ids.tree.children.length > 0,
        String(ids.tree.children.length));

    ids.sidePin.dispatch('click');
    ok('pinning the initial overlay leaves its active page visible',
        !ids.designerMain.classList.contains('inspector-auto-hide') && !ids.paneProps.hidden
        && webviewState.inspector.pinned === true);
    ids.sidePin.dispatch('click');
    ok('unpinning immediately collapses the inspector and leaves the edge tabs',
        ids.designerMain.classList.contains('inspector-auto-hide') && ids.sideContent.hidden
        && ids.sidePin.hidden && ids.sideTabs.children.length === 2);
    eq('the pinned preference is saved alongside existing webview state',
        webviewState, { otherState: true, inspector: { pane: 'props', pinned: false } });
    clickTab('props');
    ok('the Properties tab opens the temporary inspector',
        !ids.sideContent.hidden && !ids.paneProps.hidden && ids.paneTree.hidden
        && tabOf('props').getAttribute('aria-expanded') === 'true');
    dispatchWindow('pointerdown', { target: ids.paneProps });
    ok('interacting inside the inspector keeps it open', !ids.sideContent.hidden);
    dispatchWindow('pointerdown', { target: ids.viewport });
    ok('a canvas click collapses the temporary inspector', ids.sideContent.hidden);
    clickTab('tree');
    clickTab('tree');
    ok('clicking the open edge tab again collapses the inspector', ids.sideContent.hidden);
    clickTab('props');
    ids.side.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
    ok('Escape collapses the temporary inspector', ids.sideContent.hidden);
    clickTab('props');
    ids.sidePin.dispatch('click');
    dispatchWindow('pointerdown', { target: ids.viewport });
    ok('pinning keeps the active page open when clicking the canvas',
        !ids.designerMain.classList.contains('inspector-auto-hide') && !ids.sideContent.hidden
        && !ids.paneProps.hidden && ids.sidePin.getAttribute('aria-pressed') === 'true');
    clickTab('tree');
}

console.log('\nContext menu / Delete / double-click text edit');
{
    const ev = (extra) => ({
        stopPropagation() { }, preventDefault() { }, ...(extra || {}),
    });
    const zoom = Number(ids.stage.style.zoom) || 1;
    const menuEl = () => body.children.find((c) => c.classList.contains('ctx-menu'));
    const editInput = () => body.children.find((c) => c.classList.contains('inline-edit'));

    sendToClient({ type: 'render', payload: payload });
    const hot = ids.hotspots.children.find((c) => c.dataset.key === '0');
    hot.dispatch('click', ev({ ctrlKey: false }));
    posted.length = 0;

    // right click on the canvas -> select the deepest widget and request the menu
    ids.stage.dispatch('contextmenu', ev({ clientX: 50 * zoom, clientY: 25 * zoom }));
    const req = posted.find((m) => m.type === 'contextMenu');
    ok('right clicking the canvas requests the menu', !!req, JSON.stringify(posted.map((m) => m.type)));
    eq('the request carries the selection', req && req.paths, [[0]]);

    // the extension answers with the menu
    sendToClient({
        type: 'menu', path: [0], items: [
            { id: 'editText', label: 'Edit text', enabled: true },
            { id: 'reveal', label: 'Go to source', enabled: true },
            { id: 'sep', label: '', enabled: false, sep: true },
            { id: 'delete', label: 'Delete widget', enabled: true },
            { id: 'layoutActions', label: 'Lay out', enabled: true, items: [
                { id: 'QHBoxLayout', label: 'Lay Out Horizontally', enabled: true },
            ] },
            { id: 'selectAncestor', label: 'Select Ancestor', enabled: true, items: [
                { id: 'selectAncestorPath', label: 'Form', enabled: true, path: [] },
            ] },
        ],
    });
    const m1 = menuEl();
    ok('the menu is rendered', !!m1, String(body.children.length));
    ok('the menu has a delete item',
        !!m1 && m1.children.some((c) => c.textContent === 'Delete widget'));
    ok('the menu has a separator', !!m1 && m1.children.some((c) => c.classList.contains('ctx-sep')));

    posted.length = 0;
    const layout = m1.children.find((c) => c.textContent === 'Lay out');
    layout.dispatch('pointerenter', ev());
    const childMenu = () => body.children.find((c) => c.classList.contains('ctx-menu-child'));
    ok('hovering Layout opens a separate panel while the main menu stays visible',
        !!childMenu()?.children.some((c) => c.textContent === 'Lay Out Horizontally') && menuEl() === m1
        && !posted.some((m) => m.type === 'menuAction'));
    dispatchWindow('mousedown', ev({ target: childMenu().children[0] }));
    ok('clicking inside the submenu is treated as clicking inside the menu', !!childMenu());
    const ancestor = m1.children.find((c) => c.textContent === 'Select Ancestor');
    ancestor.dispatch('pointerenter', ev());
    ok('hovering a different submenu switches immediately, without waiting for a timer',
        childMenu()?.children[0]?.textContent === 'Form'
        && ancestor.getAttribute('aria-expanded') === 'true' && layout.getAttribute('aria-expanded') === 'false');
    layout.dispatch('pointerenter', ev());
    childMenu().dispatch('keydown', ev({ key: 'ArrowLeft', target: childMenu().children[0] }));
    ok('Left closes only the submenu and resets the parent item',
        !childMenu() && menuEl() === m1 && layout.getAttribute('aria-expanded') === 'false');
    const delItem = menuEl().children.find((c) => c.textContent === 'Delete widget');
    delItem.dispatch('click', ev());
    const act = posted.find((m) => m.type === 'menuAction');
    ok('clicking delete sends menuAction', !!act && act.id === 'delete', JSON.stringify(act));
    eq('menuAction carries the paths', act && act.paths, [[0]]);
    ok('the menu closes after clicking', menuEl() === undefined);

    // right click on a widget tree row
    posted.length = 0;
    const row = ids.tree.querySelector('[data-key="0"]');
    ok('the tree has the button row', !!row);
    if (row) {
        row.dispatch('contextmenu', ev({ clientX: 10, clientY: 10 }));
        ok('right clicking the tree requests the menu too',
            posted.some((m) => m.type === 'contextMenu'),
            JSON.stringify(posted.map((m) => m.type)));
    }
    sendToClient({ type: 'menu', path: [0], items: [] });
    for (const [key, id] of [['x', 'cut'], ['c', 'copy'], ['v', 'paste']]) {
        posted.length = 0;
        dispatchWindow('keydown', ev({ key, ctrlKey: true, target: { tagName: 'BODY' } }));
        eq(key + ' sends the corresponding clipboard action', posted.find((m) => m.type === 'menuAction')?.id, id);
        posted.length = 0;
        dispatchWindow('keydown', ev({ key, ctrlKey: true, target: { tagName: 'TEXTAREA' } }));
        ok(key + ' leaves text input clipboard handling alone', !posted.some((m) => m.type === 'menuAction'));
    }

    // Qt: Paste lands where the menu was opened / at the pointer, and the copies become selected
    posted.length = 0;
    ids.stage.dispatch('contextmenu', ev({ clientX: 50 * zoom, clientY: 25 * zoom }));
    sendToClient({ type: 'menu', path: [0], items: [{ id: 'paste', label: 'Paste', enabled: true }] });
    menuEl().children.find((c) => c.textContent === 'Paste').dispatch('click', ev());
    const menuPaste = posted.find((m) => m.type === 'menuAction');
    eq('the context menu Paste uses the point the menu was opened at', menuPaste && menuPaste.point, { x: 50, y: 25 });
    ok('Paste carries the current selection epoch',
        menuPaste && typeof menuPaste.selectionEpoch === 'number');

    posted.length = 0;
    dispatchWindow('mousemove', ev({ clientX: 80 * zoom, clientY: 40 * zoom }));
    dispatchWindow('keydown', ev({ key: 'v', ctrlKey: true, target: { tagName: 'BODY' } }));
    const keyPaste = posted.find((m) => m.type === 'menuAction' && m.id === 'paste');
    eq('Ctrl+V pastes at the pointer inside the canvas', keyPaste && keyPaste.point, { x: 80, y: 40 });
    dispatchWindow('mousemove', ev({ clientX: 5000, clientY: 5000 }));
    posted.length = 0;
    dispatchWindow('keydown', ev({ key: 'v', ctrlKey: true, target: { tagName: 'BODY' } }));
    const offCanvas = posted.find((m) => m.type === 'menuAction' && m.id === 'paste');
    ok('Ctrl+V with the pointer off the canvas sends no point',
        offCanvas && offCanvas.point === undefined, JSON.stringify(offCanvas));


    // the Delete key
    posted.length = 0;
    const delEv = {
        key: 'Delete', shiftKey: false, ctrlKey: false, metaKey: false,
        target: { tagName: 'BODY' }, prevented: false,
        preventDefault() { delEv.prevented = true; }, stopPropagation() { },
    };
    dispatchWindow('keydown', delEv);
    const del = posted.find((m) => m.type === 'deleteWidget');
    ok('the Delete key sends deleteWidget', !!del, JSON.stringify(posted.map((m) => m.type)));
    eq('deleteWidget carries the selected paths', del && del.paths, [[0]]);

    // double-click -> request a text edit
    posted.length = 0;
    hot.dispatch('dblclick', ev());
    ok('double-click sends editText', posted.some((m) => m.type === 'editText'),
        JSON.stringify(posted.map((m) => m.type)));

    // the extension answers textEdit -> the inline editor appears
    sendToClient({ type: 'textEdit', path: [0], value: 'OK' });
    const inp = editInput();
    ok('the inline editor appears', !!inp, String(body.children.length));
    eq('the editor is prefilled with the current text', inp && inp.value, 'OK');
    eq('left aligned when no alignment is given', inp && inp.style.textAlign, 'left');
    ok('the editor font size follows the widget height',
        inp && parseInt(inp.style.fontSize, 10) > 11, inp && inp.style.fontSize);
    // the text of a button is centred, the editor must be centred too or it looks shifted
    sendToClient({
        type: 'textEdit', path: [0], value: 'OFF', prop: 'text', kind: 'string', align: 'center',
    });
    const inpC = editInput();
    eq('a centred widget gets a centred editor', inpC && inpC.style.textAlign, 'center');
    ok('the editor fills the widget height',
        inpC && parseInt(inpC.style.height, 10) >= 30, inpC && inpC.style.height);
    sendToClient({
        type: 'textEdit', path: [0], value: 'Group title', prop: 'title', align: 'left',
        anchor: { x: 34, y: 11, w: 90, h: 16, fontPx: 13, lineHeight: 16, ascent: 12, fontFamily: 'Sans' },
    });
    const caption = editInput();
    eq('a measured title uses the title band and Qt font at the current zoom',
        [parseFloat(caption.style.left), parseFloat(caption.style.top), parseFloat(caption.style.fontSize)],
        [34 * zoom, 11 * zoom, 13 * zoom]);
    cancelTextEditForTest();
    function cancelTextEditForTest() {
        const e = editInput();
        if (e) { e.dispatch('keydown', { key: 'Escape', stopPropagation() { }, preventDefault() { } }); }
    }
    posted.length = 0;
    inp.value = 'stale';
    inp.dispatch('blur');
    ok('a closed editor does not submit the old text', !posted.some((m) => m.type === 'setProp'));
    sendToClient({ type: 'textEdit', path: [0], value: 'OK' });
    const active = editInput();
    if (active) {
        active.value = 'Reset';
        active.dispatch('keydown', ev({ key: 'Enter', isComposing: true }));
        ok('confirming an IME candidate does not submit', !posted.some((m) => m.type === 'setProp') && editInput() === active);
        active.dispatch('keydown', ev({ key: 'Enter' }));
        const sp = posted.find((m) => m.type === 'setProp');
        ok('Enter submits the text', !!sp && sp.prop === 'text' && sp.value === 'Reset',
            JSON.stringify(sp));
        ok('the editor disappears after submitting', editInput() === undefined);
    }

    // Escape cancels
    sendToClient({ type: 'textEdit', path: [0], value: 'OK' });
    const inp2 = editInput();
    posted.length = 0;
    if (inp2) {
        inp2.value = 'do not write this back';
        inp2.dispatch('keydown', ev({ key: 'Escape' }));
        ok('Escape cancels without writing', !posted.some((m) => m.type === 'setProp'),
            JSON.stringify(posted.map((m) => m.type)));
    }

    sendToClient({ type: 'textEdit', path: [0], value: 'line one\nline two', multiline: true });
    const multiline = editInput();
    ok('multi-line text uses a textarea', multiline?.tagName === 'TEXTAREA');
    if (multiline) {
        posted.length = 0;
        multiline.dispatch('keydown', ev({ key: 'Enter', shiftKey: true }));
        ok('Shift+Enter does not submit multi-line text', !posted.some((m) => m.type === 'setProp'));
        multiline.value += '\nline three';
        multiline.dispatch('keydown', ev({ key: 'Enter' }));
        eq('submitting keeps the line breaks', posted.find((m) => m.type === 'setProp')?.value, 'line one\nline two\nline three');
    }

    sendToClient({ type: 'textEdit', path: [0], value: 'Light On', prop: 'text', kind: 'string', multiline: false });
    const labelInput = editInput();
    ok('a single-line label uses an input sized to the widget', labelInput?.tagName === 'INPUT'
        && labelInput.style.height === '30px');
    cancelTextEditForTest();

    for (const [type, prop, kind, value, next] of [
        ['number', 'value', 'number', '7', '8'],
        ['date', 'date', 'date', '2025-01-02', '2025-12-08'],
        ['time', 'time', 'time', '12:20:45', '08:09'],
        ['datetime-local', 'dateTime', 'datetime', '2025-01-02T12:20:45', '2025-12-08T08:09'],
    ]) {
        sendToClient({ type: 'textEdit', path: [0], prop, kind, value, editor: { type, step: '1' } });
        const field = editInput();
        ok(type + ' uses the matching input type', field?.type === type);
        if (!field) { continue; }
        posted.length = 0;
        field.value = '';
        field.dispatch('keydown', ev({ key: 'Enter' }));
        ok(type + ' does not write an empty value', !posted.some((m) => m.type === 'setProp') && editInput() === field);
        field.value = next;
        field.dispatch('keydown', ev({ key: 'Enter' }));
        const edit = posted.find((m) => m.type === 'setProp');
        eq(type + ' submits the real Qt property and value', [edit?.prop, edit?.kind, edit?.value], [prop, kind, next]);
    }

    // the property panel must be cleared once the selection is gone (after deleting)
    sendToClient({ type: 'render', payload: payload });
    sendToClient({
        type: 'select',
        payload: { path: [0], info: { name: 'btn', cls: 'QPushButton' }, props: [] },
    });
    ok('the property panel has content before deleting', ids.props.children.length > 0);
    const withoutBtn = JSON.parse(JSON.stringify(payload));
    withoutBtn.widgets = withoutBtn.widgets.filter((w) => w.path.join('.') !== '0');
    sendToClient({ type: 'render', payload: withoutBtn });
    eq('the selection is cleared once the widget is gone', ids.markers.children.length, 0);
    eq('the property panel is cleared too', ids.props.children.length, 0);
}

console.log('\nWidget tree / property search');
{
    sendToClient({ type: 'render', payload: payload });
    sendToClient({
        type: 'select',
        payload: {
            path: [0],
            info: { name: 'btn', cls: 'QPushButton', geometry: { x: 10, y: 10, w: 80, h: 30 } },
            props: [
                { name: 'objectName', type: 'QString', value: 'btn', editable: true, kind: 'string' },
                { name: 'text', type: 'QString', value: 'OK', editable: true, kind: 'string' },
                { name: 'toolTip', type: 'QString', value: '', editable: true, kind: 'string' },
            ],
        },
    });
    const treeRows = () => ids.tree.children.filter((c) => c.classList.contains('tree-row'));
    const propRows = propertyRows;
    const propNames = () => propRows().map((r) => r.children[0].textContent);

    eq('property rows without a filter', propRows().length, 3);
    const allRows = treeRows().length;

    // property search
    ids.propSearch.value = 'tip';
    ids.propSearch.dispatch('input', {});
    eq('the property search keeps only hits', propNames(), ['toolTip']);
    ids.propSearch.value = 'TEXT';
    ids.propSearch.dispatch('input', {});
    eq('the property search ignores case', propNames(), ['text']);
    ids.propSearch.value = '';
    ids.propSearch.dispatch('input', {});
    eq('clearing the search restores the properties', propRows().length, 3);

    // widget tree search
    ids.treeSearch.value = 'btn';
    ids.treeSearch.dispatch('input', {});
    ok('the tree has fewer rows after searching', treeRows().length < allRows,
        `${allRows} → ${treeRows().length}`);
    ok('the matching rows are marked as hits',
        treeRows().some((r) => r.classList.contains('hit')));
    ok('the ancestor path is kept', treeRows().length >= 2, String(treeRows().length));

    ids.treeSearch.value = 'zzz';
    ids.treeSearch.dispatch('input', {});
    ok('a hint is shown when nothing matches',
        String(ids.tree.children.map((c) => c.textContent).join('')).includes('No widget matches'),
        String(ids.tree.children.length));

    ids.treeSearch.value = 'btn';
    ids.treeSearch.dispatch('input', {});
    ids.treeSearch.dispatch('keydown', { key: 'Escape', stopPropagation() { } });
    eq('Escape clears the search box', ids.treeSearch.value, '');
    eq('Escape restores the full tree', treeRows().length, allRows);
}

console.log('\nOnly tree selections carry fromTree');
{
    sendToClient({ type: 'render', payload: payload });
    posted.length = 0;
    const row = ids.tree.querySelector('[data-key="0"]');
    row.dispatch('click', { stopPropagation() { }, preventDefault() { }, ctrlKey: false });
    const fromTree = posted.find((m) => m.type === 'select');
    ok('clicking in the tree carries fromTree', !!fromTree && fromTree.fromTree === true,
        JSON.stringify(fromTree));
    posted.length = 0;
    // via selectPath (same as a canvas click, no fromTree; hotspot clicks are blocked here
    // by suppressClick left over from the drag cases above, an artifact of the synchronous test)
    sendToClient({ type: 'selectPath', path: [1], additive: false });
    const fromCanvas = posted.find((m) => m.type === 'select');
    ok('a canvas click does not carry fromTree', !!fromCanvas && !fromCanvas.fromTree,
        JSON.stringify(fromCanvas));
}

console.log('\nWidget box drag and drop');
{
    const ev = (extra) => ({ stopPropagation() { }, preventDefault() { }, ...(extra || {}) });
    const zoom = Number(ids.stage.style.zoom) || 1;
    const controls = ids.palette.querySelectorAll('button[data-cls]');
    const btn = controls.find((c) => c.dataset.cls === 'QLabel');
    ok('the widget box has buttons', !!btn);

    ids.paletteSearch.value = 'label';
    ids.paletteSearch.dispatch('input');
    ok('filters by label', !btn.hidden && controls.filter((c) => !c.hidden).length === 1);
    ids.paletteSearch.value = 'qpushbutton';
    ids.paletteSearch.dispatch('input');
    ok('filters by Qt class name', btn.hidden && !controls[0].hidden);
    ids.paletteSearch.value = 'no such widget';
    ids.paletteSearch.dispatch('input');
    ok('a hint is shown when nothing matches', !ids.paletteEmpty.hidden);
    ids.paletteSearch.dispatch('keydown', ev({ key: 'Escape' }));
    ok('Esc clears the widget box filter', controls.every((c) => !c.hidden) && ids.paletteEmpty.hidden);
    ids.paletteToggle.dispatch('click');
    ok('the widget box can be collapsed', ids.palette.hidden);
    ids.paletteToggle.dispatch('click');
    ok('the widget box can be expanded again', !ids.palette.hidden);

    const source = { closest: (selector) => selector === 'button[data-cls]' ? btn : null };
    const types = new Map();
    const transfer = {
        setData: (type, value) => types.set(type, value),
        getData: (type) => types.get(type),
        setDragImage(image) { this.dragImage = image; },
    };
    btn.dataset.width = '120';
    btn.dataset.height = '30';
    const render = JSON.parse(JSON.stringify(payload));
    render.gridSize = 10;
    render.widgets[0].acceptsDrop = true;
    render.widgets.push(
        { path: [3], name: 'group', cls: 'QGroupBox', x: 100, y: 180, w: 150, h: 100, acceptsDrop: true },
        { path: [3, 0], name: 'child', cls: 'QLabel', x: 110, y: 190, w: 81, h: 40, acceptsDrop: false },
    );
    sendToClient({ type: 'render', payload: render });
    const at = (x, y) => ev({ clientX: x * zoom, clientY: y * zoom, dataTransfer: transfer });

    posted.length = 0;
    ids.palette.dispatch('click', ev({ target: source }));
    ids.stage.dispatch('click', at(120, 200));
    ok('clicking the widget box then the canvas does not add', !posted.some((m) => m.type === 'addWidget') && !btn.classList.contains('drag-source'));
    ids.palette.dispatch('dragstart', ev({ target: source, dataTransfer: transfer }));
    ok('starting a drag marks the widget source', btn.classList.contains('drag-source') && transfer.effectAllowed === 'copy');
    ok('the native drag image is replaced by a transparent pixel', transfer.dragImage?.tagName === 'CANVAS'
        && transfer.dragImage.width === 1 && transfer.dragImage.height === 1);
    const preview = posted.find((m) => m.type === 'palettePreview');
    ok('dragging requests a real Qt widget preview', preview?.cls === 'QLabel');
    const highlightedParent = () => ids.guides.children.find((child) => child.classList.contains('reparent-target'));
    const parentBounds = () => {
        const highlight = highlightedParent();
        return highlight ? [highlight.style.left, highlight.style.top, highlight.style.width, highlight.style.height] : [];
    };
    ids.stage.dispatch('dragover', at(300, 230));
    eq('dragging from the widget box highlights the root form', parentBounds(),
        ['0px', '0px', render.widgets[0].w + 'px', render.widgets[0].h + 'px']);
    ids.stage.dispatch('dragover', at(123, 204));
    eq('dragging over a child highlights the actual drop container', parentBounds(), ['100px', '180px', '150px', '100px']);
    sendToClient({ type: 'palettePreview', request: preview?.request, png: 'widget-image' });
    ok('the Qt image replaces the outline instead of adding another frame', ids.ghost.classList.contains('has-preview')
        && ids.ghost.children.length === 1 && ids.ghost.children[0].src.endsWith('widget-image'));
    ok('dragging over the canvas shows the drop preview', !ids.ghost.hidden && transfer.dropEffect === 'copy');
    eq('the palette drag shows coordinates relative to the target container on the grid', ids.coords.textContent, '20, 20');
    eq('the preview is drawn on the grid with the real widget size', [ids.ghost.style.left, ids.ghost.style.top, ids.ghost.style.width,
        ids.ghost.style.height], ['120px', '200px', '120px', '30px']);
    const guideX = () => ids.guides.children.find((child) => child.classList.contains('guide-v'));
    const guideY = () => ids.guides.children.find((child) => child.classList.contains('guide-h'));
    ids.stage.dispatch('dragover', { ...at(132, 207), altKey: true });
    ok('Alt bypasses widget alignment and retains the grid preview',
        !guideX() && !guideY() && ids.ghost.style.left === '130px');
    ids.stage.dispatch('dragover', at(132, 207));
    eq('new widgets show the same alignment guides as existing widgets',
        [guideX()?.style.left, guideY()?.style.top], ['191px', '210px']);
    eq('the widget preview uses the guide position in preference to the grid', ids.ghost.style.left, '131px');
    eq('the palette coordinates follow the aligned preview', ids.coords.textContent, '31, 30');
    ids.stage.dispatch('drop', at(132, 207));
    const msg = posted.find((m) => m.type === 'addWidget');
    eq('dropping on a leaf sends the actual parent and exact aligned coordinates',
        [msg?.cls, msg?.path, msg?.x, msg?.y, msg?.exactPosition], ['QLabel', [3], 31, 30, true]);
    ids.stage.dispatch('drop', at(132, 207));
    eq('a repeated drop does not add twice', posted.filter((m) => m.type === 'addWidget').length, 1);
    ok('the drag state, parent highlight, and guides are cleaned up after adding',
        ids.ghost.hidden && ids.coords.hidden && !btn.classList.contains('drag-source') && !highlightedParent() && !guideX() && !guideY());
    sendToClient({ type: 'palettePreview', request: preview?.request, png: 'late-image' });
    ok('late previews do not show up after the drop', ids.ghost.children.length === 0);

    posted.length = 0;
    ids.palette.dispatch('dragstart', ev({ target: source, dataTransfer: transfer }));
    ids.stage.dispatch('dragover', at(123, 204));
    ids.stage.dispatch('dragleave', ev());
    ok('leaving the canvas clears the drop preview and parent highlight', ids.ghost.hidden && !highlightedParent());
    ids.stage.dispatch('drop', at(-4, 20));
    ids.palette.dispatch('dragend', ev());
    ok('releasing outside the canvas cancels', !posted.some((m) => m.type === 'addWidget') && !btn.classList.contains('drag-source'));

    ids.palette.dispatch('dragstart', ev({ target: source, dataTransfer: transfer }));
    ids.stage.dispatch('dragover', at(123, 204));
    dispatchWindow('keydown', ev({ key: 'Escape', target: { tagName: 'BODY' } }));
    ok('cancelling the widget box drag clears the parent highlight', !highlightedParent());
    ids.stage.dispatch('drop', at(123, 204));
    ok('a late drop after Esc does not add either', !posted.some((m) => m.type === 'addWidget'));

    const layoutFrame = { ...render, widgets: render.widgets.map((w) =>
        w.name === 'group' ? { ...w, laysOutChildren: true, layoutClass: 'QHBoxLayout',
            layoutItems: [{ rect: { x: 110, y: 190, w: 81, h: 40 }, row: 0, column: 0, rows: 1, columns: 1 }] } : w) };
    sendToClient({ type: 'render', payload: layoutFrame });
    ids.palette.dispatch('dragstart', ev({ target: source, dataTransfer: transfer }));
    ids.stage.dispatch('dragover', at(132, 207));
    const insertion = ids.guides.children.find((child) => child.classList.contains('layout-drop-marker'));
    ok('palette drags show a layout insertion line instead of the free-position preview',
        !!highlightedParent() && !guideX() && !guideY() && ids.ghost.hidden && insertion?.style.left === '110px');
    ids.stage.dispatch('drop', at(132, 207));
    eq('the palette sends the slot indicated on the canvas',
        posted.find((m) => m.type === 'addWidget')?.layoutSlot, { count: 1, before: 0 });
    const spacerButton = new El('button');
    Object.assign(spacerButton.dataset, { cls: 'HorizontalSpacer', spacer: 'horizontal', width: '40', height: '20' });
    const dragSpacer = () => ids.palette.dispatch('dragstart', ev({
        target: { closest: () => spacerButton }, dataTransfer: transfer,
    }));
    posted.length = 0;
    dragSpacer();
    ids.stage.dispatch('dragover', at(300, 230));
    ok('a spacer over free form space shows its footprint and coordinates',
        !ids.coords.hidden && !ids.coords.classList.contains('drop-invalid') && !!ids.coords.textContent
        && !ids.ghost.hidden && ids.ghost.dataset.spacer === 'horizontal');
    ids.stage.dispatch('dragover', at(132, 207));
    ok('entering a layout replaces the prohibition icon with coordinates and an insertion line',
        !ids.coords.hidden && ids.coords.textContent === '32, 27'
        && !!highlightedParent() && !body.classList.contains('drop-invalid'));
    ids.stage.dispatch('dragover', at(300, 230));
    ids.stage.dispatch('drop', at(300, 230));
    const draft = posted.find((m) => m.type === 'addWidget');
    ok('dropping a spacer on the form background sends a free placement and dismisses the preview',
        draft?.cls === 'HorizontalSpacer' && draft.path.length === 0 && !draft.layoutSlot && ids.coords.hidden
        && !body.classList.contains('drop-invalid') && !ids.status.textContent);
    ids.palette.dispatch('dragend', ev());

    posted.length = 0;
    dragSpacer();
    dispatchWindow('dragover', at(-4, 20));
    ok('the webview outside the form shows the same icon', !ids.coords.hidden && ids.coords.classList.contains('drop-invalid') && !ids.coords.textContent);
    dispatchWindow('drop', at(-4, 20));
    ok('a release outside the form clears the icon and keeps the file unchanged',
        ids.coords.hidden && !ids.status.textContent
        && !posted.some((m) => m.type === 'addWidget'));

    dragSpacer();
    ids.stage.dispatch('dragover', at(132, 207));
    ids.stage.dispatch('drop', at(132, 207));
    eq('a spacer released inside the layout is still added',
        posted.find((m) => m.type === 'addWidget')?.cls, 'HorizontalSpacer');

    sendToClient({ type: 'render', payload: render });
    posted.length = 0;
    const moving = ids.hotspots.children.find((h) => h.dataset.key === '0');
    moving.dispatch('mousedown', ev({ button: 0, buttons: 1, clientX: 50 * zoom, clientY: 25 * zoom }));
    dispatchWindow('mousemove', ev({ buttons: 1, clientX: 155 * zoom, clientY: 215 * zoom }));
    ok('dragging an existing widget into a container outlines the new parent',
        ids.guides.children.some((child) => child.classList.contains('reparent-target')));
    dispatchWindow('mouseup', ev({ button: 0, buttons: 0, clientX: 155 * zoom, clientY: 215 * zoom }));
    const drop = posted.find((m) => m.type === 'dragCommit');
    eq('releasing over the container sends the destination widget', [drop?.destination, drop?.destinationName], [[3], 'group']);
    ok('the drop clears the destination outline', !ids.guides.children.some((child) => child.classList.contains('reparent-target')));
    sendToClient({ type: 'dragRejected', request: drop?.request });
    sendToClient({ type: 'render', payload });
}

console.log('\nEsc clears the selection');
{
    const ev = (extra) => ({ stopPropagation() { }, preventDefault() { }, ...(extra || {}) });
    sendToClient({ type: 'render', payload: payload });
    // select through selectPath (not a hotspot click: the earlier drag cases leave suppressClick
    // at true, an artifact of the synchronous test; a real browser clears it with setTimeout)
    sendToClient({ type: 'selectPath', path: [0], additive: false });
    sendToClient({
        type: 'select',
        payload: {
            path: [0],
            info: { name: 'btn', cls: 'QPushButton' },
            props: [{ name: 'text', type: 'QString', value: 'OK', editable: true, kind: 'string' }],
        },
    });
    ok('a selection box appears', ids.markers.children.length > 0,
        String(ids.markers.children.length));
    ok('the property panel has content', ids.props.children.length > 0);

    // with the menu open: Esc only closes the menu, the selection stays
    posted.length = 0;
    const zoom = Number(ids.stage.style.zoom) || 1;
    ids.stage.dispatch('contextmenu', ev({ clientX: 50 * zoom, clientY: 25 * zoom }));
    sendToClient({ type: 'menu', path: [0], items: [{ id: 'delete', label: 'Delete widget', enabled: true }] });
    ok('the menu is open', body.children.some((c) => c.classList.contains('ctx-menu')));
    dispatchWindow('keydown', ev({ key: 'Escape', target: { tagName: 'BODY' } }));
    ok('Esc closes the menu first', !body.children.some((c) => c.classList.contains('ctx-menu')));
    ok('the selection survives closing the menu', ids.markers.children.length > 0);
    ids.stage.dispatch('contextmenu', ev({ clientX: 50 * zoom, clientY: 25 * zoom }));
    const pending = posted.filter((m) => m.type === 'contextMenu').pop();
    dispatchWindow('mousedown', ev({ target: ids.stage }));
    sendToClient({ type: 'menu', path: [0], request: pending.request,
        items: [{ id: 'delete', label: 'Delete widget', enabled: true }] });
    ok('clicking elsewhere cancels a delayed menu response', !body.children.some((c) => c.classList.contains('ctx-menu')));
    ok('closing the menu does not send clearSelection',
        !posted.some((m) => m.type === 'clearSelection'));

    // press again: clear the selection
    posted.length = 0;
    dispatchWindow('keydown', ev({ key: 'Escape', target: { tagName: 'BODY' } }));
    eq('the selection box is gone after Esc', ids.markers.children.length, 0);
    eq('the property panel is empty after Esc', ids.props.children.length, 0);
    eq('the readout goes back to nothing selected', ids.selCount.textContent, 'Nothing selected');
    ok('Esc tells the extension to clear the selection',
        posted.some((m) => m.type === 'clearSelection'),
        JSON.stringify(posted.map((m) => m.type)));

    // with nothing selected Esc must not send anything
    posted.length = 0;
    dispatchWindow('keydown', ev({ key: 'Escape', target: { tagName: 'BODY' } }));
    eq('Esc sends nothing when nothing is selected', posted.length, 0);

    // Esc inside a search box is handled by the input (clears the term), not the selection
    ids.treeSearch.value = 'btn';
    ids.treeSearch.dispatch('input', {});
    sendToClient({ type: 'selectPath', path: [0], additive: false });
    posted.length = 0;
    ids.treeSearch.dispatch('keydown', ev({ key: 'Escape' }));
    eq('Esc in a search box only clears the term', ids.treeSearch.value, '');
    ok('Esc in a search box does not clear the selection', !posted.some((m) => m.type === 'clearSelection'));
}

console.log('\nInternal Qt widgets are hidden');
{
    const ids7 = buildDom();
    ids7.viewport.clientWidth = 1000;
    ids7.viewport.clientHeight = 800;
    const win7 = {};
    const sb = {
        console,
        document: {
            body: new El('body'),
            getElementById: (id) => ids7[id] || null,
            createElement: (t) => new El(t),
            createTextNode: (t) => { const n = new El('#text'); n.textContent = t; return n; },
            hasFocus: () => true,
            addEventListener() { },
        },
        window: {
            devicePixelRatio: 1,
            addEventListener: (t, fn) => { (win7[t] = win7[t] || []).push(fn); },
            removeEventListener() { },
        },
        getComputedStyle: () => ({ fontFamily: 'sans-serif', color: '#cccccc' }),
        acquireVsCodeApi: () => ({ postMessage() { } }),
        setTimeout, clearTimeout,
        Math, Set, Map, JSON, String, Number, Object, Array, Boolean,
        parseInt, parseFloat, isNaN, isFinite, RegExp, Error,
    };
    sb.self = sb;
    sb.globalThis = sb;
    vm.createContext(sb);
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'tree.js'), 'utf8'), sb, { filename: 'tree.js' });
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'client.js'), 'utf8'), sb, { filename: 'client.js' });

    const pl = JSON.parse(JSON.stringify(payload));
    pl.widgets = [
        { path: [], depth: 0, name: 'root', cls: 'QWidget', x: 0, y: 0, w: 400, h: 300, childCount: 1, nameIndex: 0 },
        { path: [0], depth: 1, name: 'tabs', cls: 'QTabWidget', x: 10, y: 10, w: 200, h: 100, childCount: 1, nameIndex: 0 },
        { path: [0, 0], depth: 2, name: 'qt_tabwidget_stackedwidget', cls: 'QStackedWidget', x: 10, y: 30, w: 200, h: 80, childCount: 1, nameIndex: 0, internal: true },
        { path: [0, 0, 0], depth: 3, name: 'page1', cls: 'QWidget', x: 12, y: 32, w: 190, h: 70, childCount: 1, nameIndex: 0 },
        { path: [0, 0, 0, 0], depth: 4, name: 'btn', cls: 'QPushButton', x: 20, y: 40, w: 80, h: 30, childCount: 0, nameIndex: 0 },
    ];
    for (const fn of win7.message || []) { fn({ data: { type: 'render', payload: pl } }); }

    const rows = () => ids7.tree.children.filter((c) => c.classList.contains('tree-row'));
    const names = () => rows().map((r) => {
        const nm = r.children.find((c) => c.classList.contains('nm'));
        return nm ? nm.textContent : '';
    });
    eq('internal widgets do not appear in the tree', names().indexOf('qt_tabwidget_stackedwidget'), -1);
    ok('their children are still there', names().indexOf('page1') >= 0, JSON.stringify(names()));
    eq('children move up one level (no extra indent from the internal node)',
        rows().find((r) => r.children.some((c) => c.textContent === 'page1')).style.paddingLeft,
        (6 + 2 * 12) + 'px');
    eq('internal widgets get no hotspot',
        ids7.hotspots.children.filter((c) => c.dataset.key === '0.0').length, 0);

    const zoom7 = Number(ids7.stage.style.zoom) || 1;
    ids7.stage.dispatch('mousemove', {
        clientX: 100 * zoom7, clientY: 60 * zoom7,
        stopPropagation() { }, preventDefault() { },
    });
    ok('hover never lands on an internal widget',
        ids7.hover.style.left !== '10px' || ids7.hover.style.top !== '30px',
        `${ids7.hover.style.left},${ids7.hover.style.top}`);
}

console.log('\nHover and click hit the same widget');
{
    const ids6 = buildDom();
    ids6.viewport.clientWidth = 1000;
    ids6.viewport.clientHeight = 800;
    const win6 = {};
    const sb = {
        console,
        document: {
            body: new El('body'),
            getElementById: (id) => ids6[id] || null,
            createElement: (t) => new El(t),
            createTextNode: (t) => { const n = new El('#text'); n.textContent = t; return n; },
            hasFocus: () => true,
            addEventListener() { },
        },
        window: {
            devicePixelRatio: 1,
            addEventListener: (t, fn) => { (win6[t] = win6[t] || []).push(fn); },
            removeEventListener() { },
        },
        getComputedStyle: () => ({ fontFamily: 'sans-serif', color: '#cccccc' }),
        acquireVsCodeApi: () => ({ postMessage() { } }),
        setTimeout, clearTimeout,
        Math, Set, Map, JSON, String, Number, Object, Array, Boolean,
        parseInt, parseFloat, isNaN, isFinite, RegExp, Error,
    };
    sb.self = sb;
    sb.globalThis = sb;
    vm.createContext(sb);
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'tree.js'), 'utf8'), sb, { filename: 'tree.js' });
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'client.js'), 'utf8'), sb, { filename: 'client.js' });

    // a and b overlap, b comes later in the payload (painted on top), the click hits b
    const overlap = JSON.parse(JSON.stringify(payload));
    overlap.widgets = [
        { path: [], depth: 0, name: 'root', cls: 'QWidget', x: 0, y: 0, w: 400, h: 300, childCount: 2, nameIndex: 0 },
        { path: [0], depth: 1, name: 'a', cls: 'QLabel', x: 10, y: 10, w: 100, h: 40, childCount: 0, nameIndex: 0 },
        { path: [1], depth: 1, name: 'b', cls: 'QLabel', x: 50, y: 10, w: 100, h: 40, childCount: 0, nameIndex: 0 },
    ];
    for (const fn of win6.message || []) { fn({ data: { type: 'render', payload: overlap } }); }
    const zoom6 = Number(ids6.stage.style.zoom) || 1;
    const move6 = (x, y) => ids6.stage.dispatch('mousemove', {
        clientX: x * zoom6, clientY: y * zoom6,
        stopPropagation() { }, preventDefault() { },
    });

    move6(60, 20);   // both cover it, b is on top
    eq('the overlap highlights the topmost one (same as the click)',
        [ids6.hover.style.left, ids6.hover.style.top], ['50px', '10px']);
    ok('the HUD shows b too', /label|b/.test(ids6.hud.textContent), ids6.hud.textContent);

    move6(20, 20);   // only a covers it
    eq('a is highlighted when only a is hit', ids6.hover.style.left, '10px');

    move6(300, 250); // empty space
    eq('empty space does not highlight the root', ids6.hover.hidden, true);

    // the hover highlight and the selection box must coincide: select b, then hover b
    const hotB = ids6.hotspots.children.find((c) => c.dataset.key === '1');
    hotB.dispatch('click', { stopPropagation() { }, preventDefault() { }, ctrlKey: false });
    move6(60, 20);
    eq('the hover box and the selection box coincide',
        [ids6.hover.style.left, ids6.hover.style.top,
            ids6.hover.style.width, ids6.hover.style.height],
        [ids6.markers.children[0].style.left, ids6.markers.children[0].style.top,
            ids6.markers.children[0].style.width, ids6.markers.children[0].style.height]);

    // widgets on a hidden page (visible: false) overlap the current page exactly: QStackedLayout
    // puts every page in the same area. They must not get a hotspot, otherwise clicking the
    // current page selects an invisible widget and the view jumps to that page.
    const withHidden = JSON.parse(JSON.stringify(overlap));
    withHidden.widgets.push({
        path: [2], depth: 1, name: 'hiddenPageBtn', cls: 'QPushButton',
        x: 10, y: 10, w: 100, h: 40, childCount: 0, nameIndex: 0, visible: false,
    });
    for (const fn of win6.message || []) { fn({ data: { type: 'render', payload: withHidden } }); }
    eq('widgets on a hidden page get no hotspot', ids6.hotspots.children.length, 3);
    move6(20, 20);
    eq('a hidden widget does not steal the hover', [ids6.hover.style.left, ids6.hover.style.top], ['10px', '10px']);
    const hotA = ids6.hotspots.children.find((c) => c.dataset.key === '0');
    hotA.dispatch('click', { stopPropagation() { }, preventDefault() { }, ctrlKey: false });
    ok('clicking the overlap selects the visible one',
        ids6.markers.children.length === 1
        && String(ids6.markers.children[0].dataset.label).includes('a'),
        ids6.markers.children.length ? String(ids6.markers.children[0].dataset.label) : 'none');
}

console.log('\nRubber band selection');
{
    const ids8 = buildDom();
    ids8.viewport.clientWidth = 1000;
    ids8.viewport.clientHeight = 800;
    const win8 = {};
    const posted8 = [];
    let nativeSelectionClears = 0;
    const sb8 = {
        console,
        document: {
            body: new El('body'),
            getElementById: (id) => ids8[id] || null,
            createElement: (t) => new El(t),
            createTextNode: (t) => { const n = new El('#text'); n.textContent = t; return n; },
            hasFocus: () => true,
            addEventListener() { },
        },
        window: {
            devicePixelRatio: 1,
            addEventListener: (t, fn) => { (win8[t] = win8[t] || []).push(fn); },
            removeEventListener() { },
            getSelection: () => ({ removeAllRanges: () => { nativeSelectionClears++; } }),
        },
        getComputedStyle: () => ({ fontFamily: 'sans-serif', color: '#cccccc' }),
        acquireVsCodeApi: () => ({ postMessage: (m) => posted8.push(m) }),
        setTimeout, clearTimeout,
        Math, Set, Map, JSON, String, Number, Object, Array, Boolean,
        parseInt, parseFloat, isNaN, isFinite, RegExp, Error,
    };
    sb8.self = sb8;
    sb8.globalThis = sb8;
    vm.createContext(sb8);
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'tree.js'), 'utf8'), sb8, { filename: 'tree.js' });
    vm.runInContext(fs.readFileSync(path.join(mediaDir, 'client.js'), 'utf8'), sb8, { filename: 'client.js' });

    const bp = JSON.parse(JSON.stringify(payload));
    bp.widgets = [
        { path: [], depth: 0, name: 'root', cls: 'QWidget', x: 0, y: 0, w: 400, h: 300, childCount: 5, nameIndex: 0 },
        { path: [0], depth: 1, name: 'a', cls: 'QLabel', x: 10, y: 10, w: 100, h: 40, childCount: 0, nameIndex: 0 },
        { path: [1], depth: 1, name: 'b', cls: 'QLabel', x: 50, y: 10, w: 100, h: 40, childCount: 0, nameIndex: 0 },
        { path: [2], depth: 1, name: 'inLayoutBtn', cls: 'QPushButton', x: 10, y: 100, w: 80, h: 30, childCount: 0, nameIndex: 0, inLayout: true },
        { path: [3], depth: 1, name: 'free', cls: 'QPushButton', x: 300, y: 200, w: 60, h: 40, childCount: 0, nameIndex: 0 },
        { path: [4], depth: 1, name: 'hiddenPage', cls: 'QLabel', x: 200, y: 120, w: 60, h: 40, childCount: 0, nameIndex: 0, visible: false },
    ];
    for (const fn of win8.message || []) { fn({ data: { type: 'render', payload: bp } }); }
    const z8 = Number(ids8.stage.style.zoom) || 1;
    const md = (x, y, mod) => ({
        button: 0, clientX: x * z8, clientY: y * z8,
        shiftKey: !!(mod && mod.shift), ctrlKey: !!(mod && mod.ctrl), metaKey: false,
        stopPropagation() { }, preventDefault() { },
    });
    const win8ev = (t, ev) => { for (const fn of win8[t] || []) { fn(ev); } };
    const move8 = (x, y) => win8ev('mousemove', {
        clientX: x * z8, clientY: y * z8, buttons: 1,
        stopPropagation() { }, preventDefault() { },
    });
    const up8 = () => win8ev('mouseup', { stopPropagation() { }, preventDefault() { } });
    const hot8 = (key) => ids8.hotspots.children.find((c) => c.dataset.key === key);
    const bandBoxes = () => ids8.markers.children.filter((c) => c.classList.contains('band'));

    const layoutFrame = { ...bp, widgets: [bp.widgets[0],
        { path: [0], name: 'box', cls: 'QWidget', x: 30, y: 50, w: 270, h: 150,
            layoutClass: 'QVBoxLayout', layoutRect: { x: 0, y: 0, w: 270, h: 150 },
            laysOutChildren: true, acceptsDrop: true },
        ...[65, 105, 165].map((y, i) => ({
            path: [0, i], name: 'button' + i, cls: 'QPushButton', x: 70, y, w: 80, h: 20,
            inLayout: true, canReparent: true, layoutItemIndex: i,
        })),
    ] };
    const showFrame = (frame) => win8ev('message', { data: { type: 'render', payload: frame } });
    const click = (key, x, y, mod) => {
        const event = md(x, y, mod);
        hot8(key).dispatch('mousedown', event);
        move8(x + 0.5, y);
        up8();
        hot8(key).dispatch('click', event);
    };
    showFrame(layoutFrame);
    posted8.length = 0;
    click('0.0', 85, 72);
    click('0.1', 85, 112, { ctrl: true });
    eq('Ctrl-click selects two canvas widgets managed by the same layout',
        posted8.findLast((m) => m.type === 'selectMany')?.paths, [[0, 0], [0, 1]]);
    const treeRow = ids8.tree.children.find((node) => node.dataset.key === '0.2');
    treeRow.dispatch('click', md(0, 0, { ctrl: true }));
    eq('Ctrl-clicking the tree adds another layout widget to the canvas selection',
        posted8.findLast((m) => m.type === 'selectMany')?.paths, [[0, 0], [0, 1], [0, 2]]);

    click('0', 50, 60);
    click('0.0', 85, 72);
    eq('a short click selects the child of a selected layout',
        posted8.findLast((m) => m.type === 'select')?.path, [0, 0]);
    click('0', 50, 60);
    posted8.length = 0;
    hot8('0').dispatch('mousedown', md(50, 60, { ctrl: true }));
    move8(160, 138);
    eq('layout rubber band previews just the intersected children',
        bandBoxes().map((node) => node.style.top), ['65px', '105px']);
    up8();
    eq('Ctrl-drag adds the enclosed children to the existing layout selection',
        posted8.findLast((m) => m.type === 'selectMany')?.paths, [[0], [0, 0], [0, 1]]);
    ok('rubber band does not move the enclosing layout', !posted8.some((m) => m.type === 'dragCommit'));
    showFrame(bp);

    // 1) press on the form background -> drag a rectangle -> select the widgets inside (no Shift)
    posted8.length = 0;
    ok('the form background hotspot was found', !!hot8(''));
    hot8('').dispatch('mousedown', md(0, 0));
    ok('no box is shown before dragging', ids8.band.hidden === true);
    move8(120, 60);
    ok('the box appears once dragging starts', ids8.band.hidden === false);
    eq('the box position and size', [ids8.band.style.left, ids8.band.style.top,
        ids8.band.style.width, ids8.band.style.height], ['0px', '0px', '120px', '60px']);
    eq('the widgets inside are outlined first', bandBoxes().length, 2);
    up8();
    const many = posted8.find((m) => m.type === 'selectMany');
    ok('releasing selects the widgets inside', !!many, JSON.stringify(posted8.map((m) => m.type)));
    eq('a and b are selected', many && many.paths, [[0], [1]]);
    ok('the box is hidden after the selection', ids8.band.hidden === true);
    eq('the outline preview is cleared', bandBoxes().length, 0);

    // 2) a plain rubber band replaces the selection, it does not add
    posted8.length = 0;
    hot8('3').dispatch('click', { stopPropagation() { }, preventDefault() { }, ctrlKey: false });
    posted8.length = 0;
    hot8('').dispatch('mousedown', md(0, 0));
    move8(120, 60);
    up8();
    const many2 = posted8.find((m) => m.type === 'selectMany');
    eq('a plain rubber band replaces the previous selection', many2 && many2.paths, [[0], [1]]);

    // 3) Shift makes the rubber band additive
    posted8.length = 0;
    hot8('').dispatch('mousedown', md(290, 190, { shift: true }));
    move8(380, 250);
    up8();
    const many3 = posted8.find((m) => m.type === 'selectMany');
    eq('Shift rubber band adds to the selection', many3 && many3.paths, [[0], [1], [3]]);

    // 4) a click is not a rubber band
    posted8.length = 0;
    hot8('').dispatch('mousedown', md(5, 5));
    up8();
    ok('a click without dragging sends no rubber band message', !posted8.some((m) => m.type === 'selectMany'),
        JSON.stringify(posted8.map((m) => m.type)));
    ok('the box stays hidden without dragging', ids8.band.hidden === true);

    // 5) pressing on a widget inside a layout starts a rubber band too (the layout owns it)
    posted8.length = 0;
    hot8('2').dispatch('mousedown', md(20, 110));
    move8(400, 300);
    up8();
    const many5 = posted8.find((m) => m.type === 'selectMany');
    ok('pressing on a widget inside a layout starts a rubber band, not a drag',
        !!many5 && !posted8.some((m) => m.type === 'dragCommit'),
        JSON.stringify(posted8.map((m) => m.type)));
    eq('the selection contains the in-layout widget and the free one', many5 && many5.paths, [[2], [3]]);

    // 6) pressing on a plain widget still drags it
    posted8.length = 0;
    hot8('3').dispatch('mousedown', md(310, 210));
    move8(360, 210);
    up8();
    ok('pressing on a plain widget still drags it', posted8.some((m) => m.type === 'dragCommit'),
        JSON.stringify(posted8.map((m) => m.type)));
    ok('dragging does not start a rubber band', !posted8.some((m) => m.type === 'selectMany'));
    const request8 = posted8.find((m) => m.type === 'dragCommit')?.request;
    win8ev('message', { data: { type: 'dragRejected', request: request8 } });

    // 7) widgets on a hidden page are never selected
    posted8.length = 0;
    hot8('').dispatch('mousedown', md(0, 95));
    move8(280, 170);
    up8();
    const m7 = posted8.find((m) => m.type === 'selectMany') || posted8.find((m) => m.type === 'select');
    eq('widgets on a hidden page are not selected', m7 && (m7.paths || [m7.path]), [[2]]);

    // 8) an empty rubber band clears the selection
    posted8.length = 0;
    hot8('').dispatch('mousedown', md(0, 250));
    move8(150, 290);
    up8();
    ok('an empty rubber band clears the selection', posted8.some((m) => m.type === 'clearSelection'),
        JSON.stringify(posted8.map((m) => m.type)));

    // 9) Esc during the rubber band cancels it, the selection stays
    posted8.length = 0;
    hot8('').dispatch('mousedown', md(0, 0));
    move8(120, 60);
    ok('the box is visible while dragging', ids8.band.hidden === false);
    win8ev('keydown', {
        key: 'Escape', target: { tagName: 'DIV' },
        preventDefault() { }, stopPropagation() { },
    });
    ok('Esc cancels the rubber band (the box hides)', ids8.band.hidden === true);
    up8();
    ok('cancelling does not select the widgets inside', !posted8.some((m) => m.type === 'selectMany'),
        JSON.stringify(posted8.map((m) => m.type)));

    bp.widgets.push({
        path: [5], name: 'qt_internal', cls: 'QWidget', x: 1, y: 1, w: 10, h: 10, internal: true,
    });
    win8ev('message', { data: { type: 'render', payload: bp } });
    posted8.length = 0;
    let prevented = false;
    const selectAllKey = (target, modifiers = { ctrlKey: true }) => win8ev('keydown', {
        key: 'a', target, ...modifiers,
        preventDefault() { prevented = true; }, stopPropagation() { },
    });
    selectAllKey({ tagName: 'INPUT' });
    ok('Ctrl+A in a search box keeps the native text selection', !prevented && posted8.length === 0 && nativeSelectionClears === 0);
    selectAllKey({ tagName: 'DIV' });
    const all = posted8.filter((m) => m.type === 'selectMany');
    ok('Ctrl+A prevents selecting the page', prevented);
    eq('selecting all widgets clears a leftover page selection', nativeSelectionClears, 1);
    eq('only canvas widgets are selected, in-layout ones included', all.map((m) => m.paths), [[[0], [1], [2], [3]]]);
    eq('a marker is drawn for every selected widget', ids8.markers.children.length, 4);
    ok('the multi-selection markers use the outline style', ids8.markers.classList.contains('multi'));
    selectAllKey({ tagName: 'DIV' }, { metaKey: true });
    eq('an unchanged selection does not re-request the properties', posted8.filter((m) => m.type === 'selectMany').length, 1);

    win8ev('keydown', { key: 'Escape', target: { tagName: 'DIV' }, preventDefault() {} });
    posted8.length = 0;
    sb8.document.activeElement = ids8.treeSearch;
    win8ev('message', { data: { type: 'selectAll' } });
    ok('the extension command protects the focused input too', !posted8.some((m) => m.type === 'selectMany'));
    sb8.document.activeElement = null;
    win8ev('message', { data: { type: 'selectAll' } });
    eq('the extension command selects the canvas widgets too', posted8.find((m) => m.type === 'selectMany')?.paths,
        [[0], [1], [2], [3]]);
}

console.log('\nCanvas selection on populated page containers');
{
    const dom = buildDom();
    dom.viewport.clientWidth = 1000;
    dom.viewport.clientHeight = 800;
    const events = {};
    const sent = [];
    const env = {
        ...sandbox,
        document: { ...sandbox.document, body: new El('body'), getElementById: (id) => dom[id] || null },
        window: { ...sandbox.window, addEventListener: (type, fn) => { (events[type] ??= []).push(fn); } },
        acquireVsCodeApi: () => ({ postMessage: (m) => sent.push(m) }),
    };
    env.self = env;
    env.globalThis = env;
    vm.createContext(env);
    for (const script of ['tree.js', 'client.js']) {
        vm.runInContext(fs.readFileSync(path.join(mediaDir, script), 'utf8'), env, { filename: script });
    }
    const dispatch = (type, event) => events[type].forEach((handler) => handler(event));
    const frame = { ...payload, widgets: payload.widgets.concat([
        { path: [2, 0], pageOwner: [2], name: 'page', cls: 'QWidget', x: 220, y: 60, w: 160, h: 100,
            inLayout: true, acceptsDrop: true },
        { path: [2, 0, 0], name: 'pageButton', cls: 'QPushButton', x: 230, y: 70, w: 40, h: 25 },
        { path: [3], name: 'fixed', cls: 'QWidget', x: 20, y: 210, w: 80, h: 44, inLayout: true },
    ]) };
    dispatch('message', { data: { type: 'render', payload: frame } });
    const hotspot = (key) => dom.hotspots.children.find((node) => node.dataset.key === key);
    ok('the freely movable widget and the bare stack page get a move cursor',
        hotspot('0').classList.contains('can-move') && hotspot('2.0').classList.contains('can-move'));
    ok('the form, fixed layout widgets and tab headers keep their ordinary cursor',
        !hotspot('').classList.contains('can-move') && !hotspot('3').classList.contains('can-move')
        && dom.hotspots.children.filter((node) => node.classList.contains('tab-hotspot'))
            .every((node) => !node.classList.contains('can-move')));
    frame.widgets.find((w) => w.name === 'fixed').canReparent = true;
    dispatch('message', { data: { type: 'render', payload: frame } });
    ok('the cursor updates when the widget becomes movable without a path change', hotspot('3').classList.contains('can-move'));
    const page = hotspot('2.0');
    const child = hotspot('2.0.0');
    const zoom = Number(dom.stage.style.zoom) || 1;
    const pointer = (x, y, buttons = 1) => ({
        clientX: x * zoom, clientY: y * zoom, button: 0, buttons, altKey: true,
        preventDefault() {}, stopPropagation() {},
    });
    const selection = () => sent.filter((m) => m.type === 'select').pop()?.path;
    page.dispatch('click', pointer(295, 112));
    eq('clicking the empty page selects the stack', selection(), [2]);
    child.dispatch('click', pointer(240, 80));
    eq('clicking a real child still selects the child', selection(), [2, 0, 0]);
    dom.stage.dispatch('contextmenu', pointer(295, 112));
    eq('right-clicking the empty page opens the container menu',
        sent.filter((m) => m.type === 'contextMenu').pop()?.path, [2]);
    const pageControls = dom.pageCtl.children.find((node) => node.dataset.key === '2');
    const controlPos = () => [pageControls.style.left, pageControls.style.top];
    eq('the page switcher starts at the top right corner', controlPos(), ['378px', '62px']);
    page.dispatch('mousedown', pointer(295, 112));
    dispatch('mousemove', pointer(307, 124));
    ok('an active move uses the four-direction cursor', env.document.body.classList.contains('dragging')
        && env.document.body.style.getPropertyValue('--qtui-drag-cursor') === 'move');
    eq('the page switcher follows the stack during the drag', controlPos(), ['390px', '74px']);
    dispatch('mouseup', pointer(307, 124, 0));
    eq('the switcher stays with the stack while the edit is being saved', controlPos(), ['390px', '74px']);
    const move = sent.find((m) => m.type === 'dragCommit');
    eq('dragging the empty page moves the whole stack',
        [move?.path, move?.name, move?.rect], [[2], 'stack', '232,72,160,100']);
    dispatch('message', { data: { type: 'dragRejected', request: move.request } });
    eq('a rejected move restores the switcher position', controlPos(), ['378px', '62px']);
    dispatch('message', { data: { type: 'nudgeSelection', dx: 3, dy: -2 } });
    eq('the page switcher also follows keyboard nudges before the next render', controlPos(), ['381px', '60px']);
}

console.log('\nDrag snapping and guide extents');
{
    const dom = buildDom();
    dom.viewport.clientWidth = 1000;
    dom.viewport.clientHeight = 800;
    const events = {};
    const sent = [];
    const env = {
        ...sandbox,
        document: { ...sandbox.document, body: new El('body'), getElementById: (id) => dom[id] || null },
        window: { ...sandbox.window, addEventListener: (type, fn) => { (events[type] ??= []).push(fn); } },
        acquireVsCodeApi: () => ({ postMessage: (m) => sent.push(m) }),
    };
    env.self = env;
    env.globalThis = env;
    vm.createContext(env);
    for (const script of ['tree.js', 'client.js']) {
        vm.runInContext(fs.readFileSync(path.join(mediaDir, script), 'utf8'), env, { filename: script });
    }
    const dispatch = (type, event) => events[type].forEach((handler) => handler(event));
    const message = (data) => dispatch('message', { data });
    const widget = (path, name, x, y, w, h, extra) =>
        ({ path, name, cls: 'QWidget', x, y, w, h, ...extra });
    const root = widget([], 'root', 0, 0, 400, 300, { acceptsDrop: true });
    const render = (...widgets) => message({ type: 'render', payload: { ...payload, widgets: [root, ...widgets] } });
    const zoom = () => Number(dom.stage.style.zoom) || 1;
    const pointer = (x, y, buttons = 1) => ({
        clientX: x * zoom(), clientY: y * zoom(), button: 0, buttons,
        preventDefault() {}, stopPropagation() {},
    });
    const hotspot = (key) => dom.hotspots.children.find((h) => h.dataset.key === key);
    const guideX = () => dom.guides.children.find((line) => line.classList.contains('guide-v'));
    const guideY = () => dom.guides.children.find((line) => line.classList.contains('guide-h'));
    const verticalAlignment = () => dom.guides.children.find((line) =>
        line.classList.contains('guide-v') && !line.classList.contains('margin-guide'));
    const select = (...paths) => paths.forEach((path, i) => message({ type: 'selectPath', path, additive: i !== 0 }));
    const press = (key, x, y) => hotspot(key).dispatch('mousedown', pointer(x, y));
    const move = (x, y) => dispatch('mousemove', pointer(x, y));
    const release = (x, y) => {
        sent.length = 0;
        dispatch('mouseup', pointer(x, y, 0));
        const commit = sent.find((m) => m.type === 'dragCommit');
        if (commit) { message({ type: 'dragRejected', request: commit.request }); }
        return commit;
    };

    render(widget([0], 'moving', 125, 116, 40, 20));
    select([0]);
    press('0', 140, 126);
    move(194, 149);
    eq('the form offers both centre lines', [guideX()?.style.left, guideY()?.style.top], ['200px', '150px']);
    dispatch('keydown', { key: 'Alt', altKey: true, preventDefault() {}, stopPropagation() {} });
    ok('pressing Alt clears guides without moving the mouse', !guideX() && !guideY());
    dispatch('keyup', { key: 'Alt', altKey: false });
    eq('releasing Alt restores the same guides', [guideX()?.style.left, guideY()?.style.top], ['200px', '150px']);
    eq('the committed coordinates match the form centre guides', release(194, 149)?.rect, '180,140,40,20');
    const eastHandle = dom.markers.children[0].children.find((node) => node.dataset.handle === 'e');
    eastHandle.dispatch('mousedown', pointer(165, 126));
    move(199, 126);
    eq('resize snaps the dragged edge to the guide', guideX()?.style.left, '200px');
    eq('resize keeps the opposite edge fixed', release(199, 126)?.rect, '125,116,75,20');
    dom.zoomIn.dispatch('click', {});
    press('0', 140, 126);
    move(195 - 6 / zoom(), 139);
    ok('a six-screen-pixel gap stays unsnapped when zoomed in', !guideX());
    release(195 - 6 / zoom(), 139);
    dom.fit.dispatch('click', {});

    render(widget([0], 'first', 20, 35, 40, 20), widget([1], 'second', 90, 80, 50, 20),
        widget([2], 'reference', 180, 195, 40, 24));
    select([0], [1]);
    press('0', 30, 45);
    move(94, 57);
    eq('a second selected widget can snap by its own centre', guideX()?.style.left, '180px');
    ok('a sibling guide spans the aligned widgets rather than the whole form',
        parseFloat(guideX()?.style.top) > 0 && parseFloat(guideX()?.style.height) < root.h);
    const liveGuide = guideX();
    move(94, 59);
    ok('the same guide element follows consecutive pointer moves', guideX() === liveGuide);
    eq('multi-selection snapping preserves spacing',
        release(94, 57)?.moves?.map((item) => item.rect), ['85,47,40,20', '155,92,50,20']);

    const led = (x, i) => widget([i + 4], 'led' + i, x, 227, 31, 31, { cls: 'QCheckBox' });
    message({ type: 'render', payload: { ...payload, width: 800, height: 600, widgets: [
        { ...root, w: 800, h: 600 },
        widget([0], 'flightLeft', 143, 311, 186, 31, { cls: 'QLabel' }),
        widget([1], 'valueLeft', 158, 341, 150, 31, { cls: 'QLineEdit' }),
        widget([2], 'flightRight', 471, 310, 186, 31, { cls: 'QLabel' }),
        widget([3], 'valueRight', 486, 340, 150, 31, { cls: 'QLineEdit' }),
        ...[116, 443].flatMap((start) => Array.from({ length: 8 }, (_, i) => start + i * 30)).map(led),
    ] } });
    for (const [label, input, x, y, target, start] of [
        [0, 1, 236, 325, 236.5, 144], [2, 3, 564, 325, 563.5, 471],
    ]) {
        select([label], [input]);
        press(String(label), x, y);
        move(Math.round(target), y + 7);
        const centerGuide = verticalAlignment();
        eq('a Flight Time pair snaps to its own LED row centre', centerGuide?.style.left, target + 'px');
        ok('the centre guide reaches from the LED row to the moving controls',
            parseFloat(centerGuide?.style.top) <= 227
            && parseFloat(centerGuide?.style.top) + parseFloat(centerGuide?.style.height) > 341);
        if (label === 2) {
            ok('the matching side margins remain visible alongside the right row centre',
                dom.guides.children.some((line) => line.classList.contains('guide-h')
                    && line.classList.contains('margin-guide') && line.style.width === '143px'));
        }
        eq('row centre snapping uses the nearest whole pixel and preserves the pair',
            release(Math.round(target), y + 7)?.moves?.map(({ rect }) => Number(rect.split(',')[0])), [start, start + 15]);
    }

    render(widget([0], 'columnSource', 150, 68, 36, 30),
        ...[20, 50, 80, 110].map((y, i) => widget([i + 1], 'columnPeer' + i, 75, y, 20, 20)));
    select([0]);
    press('0', 165, 83);
    move(168, 77);
    eq('vertical series expose their collective centre', guideY()?.style.top, '75px');
    eq('vertical series snapping adjusts the moving widget', release(168, 77)?.rect, '153,60,36,30');

    const margins = (lineClass) => dom.guides.children
        .filter((line) => line.classList.contains('margin-guide') && line.classList.contains(lineClass));

    const buttons = (reset, clear) => render(
        widget([0], 'btn_reset_', ...reset, { cls: 'QPushButton' }),
        widget([1], 'btn_clear_', ...clear, { cls: 'QPushButton' }));
    buttons([60, 36, 281, 50], [111, 125, 160, 50]);
    select([1]);
    press('1', 191, 150);
    move(200, 156);
    eq('different-width buttons offer a centre guide on a half-pixel centre',
        verticalAlignment()?.style.left, '200.5px');
    move(201, 156);
    eq('the same centre guide stays visible on either side of that half-pixel',
        verticalAlignment()?.style.left, '200.5px');
    eq('clear saves the whole-pixel position nearest the reset button centre',
        release(201, 156)?.rect, '121,131,160,50');

    buttons([90, 36, 160, 50], [86, 125, 160, 50]);
    select([1]);
    press('1', 166, 150);
    move(169, 156);
    eq('coincident centre and edge snaps show the button centre', verticalAlignment()?.style.left, '170px');
    eq('matching button centres keep their horizontal coordinates aligned',
        release(169, 156)?.rect, '90,131,160,50');

    render(widget([0], 'leftOutside', 36, 100, 21, 20), widget([1], 'leftInside', 60, 100, 21, 20),
        widget([2], 'rightOne', 250, 100, 21, 20), widget([3], 'rightTwo', 281, 100, 21, 20),
        widget([4], 'otherRow', 4, 22, 21, 20));
    select([2], [3]);
    press('2', 260, 110);
    move(320, 110);
    eq('mirrored horizontal margins use the outermost peer in the same lane and the group edge',
        margins('guide-h').map((line) => [line.style.left, line.style.width, line.dataset.distance]),
        [['0px', '36px', '36'], ['364px', '36px', '36']]);
    dispatch('keydown', { key: 'Alt', altKey: true });
    eq('Alt removes both margin guides', margins('guide-h').length, 0);
    dispatch('keyup', { key: 'Alt', altKey: false });
    eq('horizontal margin snapping commits the whole group with unchanged spacing',
        release(320, 110)?.moves?.map((item) => item.rect), ['312,100,21,20', '343,100,21,20']);

    render(widget([0], 'movingLeft', 100, 100, 24, 20),
        widget([1], 'rightInside', 316, 100, 20, 20), widget([2], 'rightOutside', 340, 100, 24, 20));
    select([0]);
    press('0', 110, 110);
    move(48, 110);
    eq('dragging toward the left mirrors the rightmost peer margin',
        release(48, 110)?.rect, '36,100,24,20');

    render(widget([0], 'top', 230, 26, 20, 14),
        widget([1], 'bottomOne', 230, 190, 20, 14), widget([2], 'bottomTwo', 230, 215, 20, 14));
    select([1], [2]);
    press('1', 240, 196);
    move(240, 239);
    eq('the same snapping rule mirrors the top and bottom margins',
        margins('guide-v').map((line) => [line.style.top, line.style.height]), [['0px', '26px'], ['274px', '26px']]);
    eq('vertical margin snapping commits a common translation',
        release(240, 239)?.moves?.map((item) => item.rect), ['230,235,20,14', '230,260,20,14']);

    render(widget([0], 'oddWidth', 125, 116, 41, 20));
    select([0]);
    press('0', 140, 126);
    move(194, 133);
    eq('a form centre guide also works with an odd-width widget', verticalAlignment()?.style.left, '200px');
    eq('centre snapping keeps integral coordinates and the widget width', release(194, 133)?.rect, '179,123,41,20');

    const largeForm = {
        ...payload, width: 1280, height: 800,
        widgets: [{ ...root, w: 1280, h: 800 }, widget([0], 'moveButton', 100, 100, 80, 30, { cls: 'QPushButton' })],
    };
    dom.viewport.clientWidth = 1248;
    dom.viewport.clientHeight = 736;
    message({ type: 'render', payload: largeForm });
    const initialFit = zoom();
    select([0]);
    press('0', 120, 115);
    move(150, 125);
    dom.viewport.clientHeight -= 28;
    eq('the large form keeps its zoom while a button is moving', zoom(), initialFit);
    sent.length = 0;
    dispatch('mouseup', pointer(150, 125, 0));
    const largeCommit = sent.find((m) => m.type === 'dragCommit');
    eq('the 1280×800 form still commits the logical button coordinates', largeCommit?.rect, '130,110,80,30');
    message({ type: 'render', payload: { ...largeForm, dirty: true, elapsedMs: 12,
        dragSeq: largeCommit?.request, widgets: [largeForm.widgets[0], { ...largeForm.widgets[1], x: 130, y: 110 }] } });
    eq('the committed frame of the same 1280×800 form keeps its previous zoom', zoom(), initialFit);
    dispatch('resize', {});
    ok('an actual editor resize still recalculates the fit', zoom() < initialFit);
    const resizedFit = zoom();
    message({ type: 'render', payload: { ...largeForm, height: 760, widgets: [
        { ...largeForm.widgets[0], h: 760 }, largeForm.widgets[1],
    ] } });
    ok('a change to the form dimensions still recalculates the fit', zoom() > resizedFit);
    dom.viewport.clientWidth = 1000;
    dom.viewport.clientHeight = 800;

    const group = widget([1], 'group', 200, 90, 170, 110, { acceptsDrop: true });
    const reference = widget([1, 0], 'reference', 250, 120, 30, 20);
    const moving = widget([0], 'moving', 45, 90, 40, 20);
    render(moving, group, reference);
    select([0]);
    press('0', 65, 100);
    move(228, 150);
    eq('crossing containers snaps against the new siblings', guideX()?.style.left, '250px');
    const cross = release(228, 150);
    eq('reparenting commits the aligned position in the highlighted group',
        [cross?.destination, cross?.rect], [[1], '210,140,40,20']);

    render(moving, group, widget([1, 0], 'localPeer', 218, 120, 25, 20));
    select([0]);
    press('0', 65, 100);
    move(330, 130);
    eq('mirror guides use the active container instead of the form bounds',
        margins('guide-h').map((line) => [line.style.left, line.style.width]), [['200px', '18px'], ['352px', '18px']]);
    const nested = release(330, 130);
    eq('a reparented widget keeps its snapped margin', [nested?.destination, nested?.rect], [[1], '312,120,40,20']);

    const managed = (path, name, x, y, index) =>
        widget(path, name, x, y, 30, 20, { inLayout: true, canReparent: true, layoutItemIndex: index });
    const item = (rect, row = 0, column = 0) => ({ rect, row, column, rows: 1, columns: 1 });
    const local = managed([1, 0], 'reference', 250, 120, 0);
    const second = managed([1, 1], 'second', 300, 120, 1);
    const box = { ...group, laysOutChildren: true, layoutClass: 'QHBoxLayout', layoutItems: [item(local), item(second)] };
    const marker = () => dom.guides.children.find((node) => node.classList.contains('layout-drop-marker'));
    render(moving, box, local, second);
    select([0]);
    press('0', 65, 100);
    move(228, 150);
    ok('box layouts show an insertion line and destination outline', !guideX() && !guideY()
        && dom.guides.children.some((node) => node.classList.contains('reparent-target'))
        && marker()?.dataset.kind === 'vertical' && marker().style.left === '250px');
    const intoBox = release(228, 150);
    eq('dropping into a layout commits the indicated slot', [intoBox?.destination, intoBox?.layoutSlot],
        [[1], { count: 2, before: 0 }]);
    select([1, 0]);
    press('1.0', 260, 130);
    move(347, 125);
    eq('a box item can move past its sibling in the same layout', marker()?.style.left, '330px');
    eq('same-layout drag submits an append slot', release(347, 125)?.layoutSlot, { count: 2, before: null });
    ok('releasing clears the insertion line', !marker());
    render(moving, { ...box, layoutClass: 'QGridLayout', layoutItems: [item(local), item(second, 0, 1)],
        layoutTracks: { rows: [[110, 40]], columns: [[200, 90], [290, 80]] } }, local, second);
    select([1]);
    const grid = dom.markers.children.find((node) => node.dataset.key === '1')
        .children.find((node) => node.classList.contains('grid-layout-overlay'));
    ok('a selected grid shows one-based row and column guides from the Qt tracks',
        grid?.children.some((node) => node.style.left === '90px' && node.children[0]?.textContent === 'C2')
        && grid.children.some((node) => node.style.top === '20px' && node.children[0]?.textContent === 'R1'));
    select([1, 0]);
    press('1.0', 260, 130);
    move(325, 130);
    eq('grid layout drag highlights the exact destination cell',
        [marker()?.dataset.kind, marker()?.style.left, marker()?.style.width], ['cell', '290px', '80px']);
    eq('the drop submits the cell under the pointer',
        release(325, 130)?.layoutSlot, { count: 2, row: 0, column: 1 });
    select([0]);
    press('0', 65, 100);
    move(290, 130);
    eq('dragging onto a grid separator shows a column insertion line',
        [marker()?.dataset.kind, marker()?.style.left], ['vertical', '290px']);
    eq('dropping on the line requests a new column instead of the occupied cell',
        release(290, 130)?.layoutSlot, { count: 2, row: 0, column: 1, insert: { axis: 'column', index: 1 } });
    const spacer = { ...local, spacer: 'horizontal', cls: 'QSpacerItem' };
    render(moving, box, spacer, second);
    select(spacer.path);
    press('1.0', 260, 130);
    move(70, 165);
    ok('moving a spacer out of a layout follows the pointer into free space',
        !dom.coords.hidden && !dom.coords.classList.contains('drop-invalid') && !!dom.coords.textContent
        && dom.layoutDecorations.children.find((node) => node.classList.contains('layout-spacer'))?.style.left !== '250px');
    const freeDrop = release(70, 165);
    ok('releasing a layout spacer over free space requests a drop on the form',
        freeDrop?.destination?.length === 0 && !freeDrop.layoutSlot && dom.coords.hidden);
    press('1.0', 260, 130);
    move(70, 165);
    dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
    ok('cancelling a spacer move dismisses the hint without reporting a drop', dom.coords.hidden && !dom.status.textContent);
    select(moving.path);
    press('0', 60, 100);
    move(405, 100);
    ok('a normal widget dragged beyond the visible form shows only the prohibition icon',
        !dom.coords.hidden && dom.coords.classList.contains('drop-invalid') && !dom.coords.textContent);
    ok('normal widgets also keep their position on an invalid release', !release(405, 100));

    const filled = widget([1], 'filledLayout', 45, 110, 130, 100, {
        acceptsDrop: true, laysOutChildren: true, layoutClass: 'QVBoxLayout',
        layoutRect: { x: 0, y: 0, w: 130, h: 100 },
    });
    const child = { ...managed([1, 0], 'flushChild', 45, 110, 0), w: 130, h: 100 };
    render(filled, child);
    select(filled.path);
    const selectionMarker = dom.markers.children.find((node) => node.dataset.key === '1');
    ok('the selected layout title is a visual label', selectionMarker?.dataset.label === 'QVBoxLayout · filledLayout'
        && !selectionMarker.children.some((node) => node.tagName === 'BUTTON'));
    dom.stage.dispatch('contextmenu', pointer(46, 139));
    eq('a child at the outer edge remains the context menu target',
        sent.findLast((msg) => msg.type === 'contextMenu')?.path, child.path);

    select(filled.path);
    press('1.0', 85, 140);
    move(117, 175);
    const interiorMove = release(117, 175);
    eq('dragging from a child moves the layout that was already selected',
        [interiorMove?.path, interiorMove?.name], [[1], 'filledLayout']);

    render(filled, { ...child, h: 28, tabs: [{ i: 0, text: 'Page', x: 55, y: 113, w: 75, h: 24 }] });
    select(filled.path);
    press('1', 90, 190);
    move(138, 202);
    eq('dragging from the selected layout’s blank interior moves the layout',
        release(138, 202)?.path, [1]);
    const tab = dom.hotspots.children.find((node) => node.dataset.tabOwner === '1.0');
    tab?.dispatch('mousedown', pointer(88, 124));
    move(120, 155);
    eq('dragging from a tab inside the selected layout moves the layout', release(120, 155)?.path, [1]);
}

console.log('\nLayout frames and spacer overlays');
{
    const frame = { ...payload, widgets: [...payload.widgets, {
        path: [3], name: 'host', cls: 'QWidget', x: 20, y: 180, w: 240, h: 95,
        layoutClass: 'QHBoxLayout', layoutRect: { x: 4, y: 5, w: 232, h: 85 },
    }, {
        path: [3, 0], name: 'horizontalSpacer', cls: 'QSpacerItem', x: 80, y: 190, w: 140, h: 75,
        spacer: 'horizontal', inLayout: true,
    }] };
    sendToClient({ type: 'render', payload: frame });
    const outline = ids.layoutDecorations.children.find((el) => el.classList.contains('layout-frame'));
    eq('the design frame uses the real Qt layout rectangle',
        [outline.style.left, outline.style.top, outline.style.width, outline.style.height],
        ['24px', '185px', '232px', '85px']);
    const spacer = ids.layoutDecorations.children.find((el) => el.classList.contains('layout-spacer'));
    eq('the spacer overlay shows its Qt allocation and orientation',
        [spacer.style.left, spacer.style.width, spacer.dataset.spacer], ['80px', '140px', 'horizontal']);
    sendToClient({ type: 'selectPath', path: [3], additive: false });
    const marker = ids.markers.children.find((el) => el.dataset.key === '3');
    ok('a selected layout uses layout styling and its specific type',
        marker.classList.contains('layout-selection') && marker.dataset.label === 'QHBoxLayout · host');
}

console.log('\nNative scrollbar hover');
{
    const scroll = {
        path: [3], name: 'scroll', cls: 'QScrollBar', x: 280, y: 20, w: 16, h: 140,
        hoverFrames: [
            { x: 0, y: 0, w: 16, h: 16, png: 'ARROW' },
            { x: 0, y: 16, w: 16, h: 38, png: 'THUMB' },
            { x: 0, y: 0, w: 16, h: 140, png: 'TRACK' },
        ],
    };
    sendToClient({ type: 'render', payload: { ...payload, widgets: [...payload.widgets, scroll] } });
    const zoom = Number(ids.stage.style.zoom) || 1;
    const hover = (x, y) => ids.stage.dispatch('mousemove', { clientX: x * zoom, clientY: y * zoom });
    hover(284, 24);
    eq('hovering the arrow selects the native arrow frame', ids.nativeHover.src, 'data:image/png;base64,ARROW');
    hover(284, 46);
    eq('hovering the thumb selects its native frame', ids.nativeHover.src, 'data:image/png;base64,THUMB');
    hover(284, 100);
    eq('hovering the track selects its native frame', ids.nativeHover.src, 'data:image/png;base64,TRACK');
    ids.stage.dispatch('mouseleave');
    ok('leaving the canvas restores the normal frame', ids.nativeHover.hidden);
}

console.log('\nLayout spacing measurements');
{
    const host = {
        path: [3], name: 'vBoxLayout', cls: 'QWidget', x: 20, y: 20, w: 120, h: 154,
        layoutClass: 'QVBoxLayout', layoutSpacing: 0,
        layoutContentsRect: { x: 10, y: 0, w: 90, h: 154 },
        layoutItems: [{ rect: { x: 30, y: 52, w: 90, h: 29 } }, { rect: { x: 30, y: 113, w: 90, h: 29 } }],
    };
    const render = () => sendToClient({ type: 'render', payload: { ...payload, widgets: [...payload.widgets, host] } });
    render();
    sendToClient({ type: 'selectPath', path: [3], additive: false });
    const box = ids.markers.children.find((el) => el.dataset.key === '3');
    eq('the inner outline follows the native laid-out contents rectangle',
        box.children.find((el) => el.classList.contains('layout-contents-frame'))?.style.inset, '0px 20px 0px 10px');
    sendToClient({ type: 'select', payload: {
        path: [3], info: { name: host.name, cls: host.cls },
        props: [{ name: 'layout.spacing', prop: 'spacing', kind: 'number', editable: true,
            declaringClass: 'Layout properties (QVBoxLayout)', layoutName: 'layout', value: '0' }],
    } });
    const group = ids.props.children.find((el) => el.classList.contains('prop-group'));
    const note = group.children.find((el) => el.classList.contains('layout-spacing-note'));
    eq('configured spacing and Qt extra space are shown together',
        [group.children[1].children[1].value, note.hidden, note.textContent],
        ['0', false, 'Rendered gap between items: 32 px\nFree space inside vertical margins (top / bottom): 32 / 32 px']);
    host.h = 58;
    host.layoutContentsRect.h = 58;
    host.layoutItems[0].rect.y = 20;
    host.layoutItems[1].rect.y = 49;
    render();
    ok('the extra-space note refreshes after resizing without rebuilding the property panel', note.hidden);
}

console.log('\nWebview script errors are reported to the extension');
{
    posted.length = 0;
    dispatchWindow('error', {
        message: 'boom', filename: 'client.js', lineno: 12,
        error: { stack: 'at x' },
    });
    const err = posted.find((m) => m.type === 'webviewError');
    ok('a script error reports webviewError', !!err && err.message === 'boom', JSON.stringify(err));
    ok('the report carries the location', !!err && /client\.js:12/.test(String(err.where)), err && err.where);
    ok('the error is shown in the status line too', /Script error/.test(ids.status.textContent), ids.status.textContent);
}

console.log('\nPaste selection of the frame that carries the copies');
{
    // The extension reports the widgets a paste created; the frame that contains them selects
    // them (Qt selects the pasted top-level widgets). The epoch guard keeps a later click safe.
    const pasted = { path: [2], depth: 1, name: 'btn_2', cls: 'QPushButton', x: 90, y: 40, w: 80, h: 30,
        childCount: 0, nameIndex: 0 };
    sendToClient({ type: 'render', payload: { ...payload, widgets: [...payload.widgets, pasted],
        pasteSelection: { paths: [[2]] } } });
    posted.length = 0;
    dispatchWindow('keydown', { key: 'Delete', shiftKey: false, ctrlKey: false, metaKey: false,
        target: { tagName: 'BODY' }, preventDefault() { }, stopPropagation() { } });
    const pastedDelete = posted.find((m) => m.type === 'deleteWidget');
    eq('the pasted widgets are the selection of the new frame', pastedDelete && pastedDelete.paths, [[2]]);
}

console.log(`\n${failures === 0 ? 'All passed' : failures + ' failed'}`);
process.exit(failures === 0 ? 0 : 1);
