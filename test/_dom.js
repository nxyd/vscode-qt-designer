#!/usr/bin/env node
/**
 * Minimal DOM stub shared by test/client.js and test/e2e.js.
 * Only the DOM API that media/client.js really uses is implemented.
 */
'use strict';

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
        this._classes = new Set();
        this._text = '';
        this._listeners = {};
        this.hidden = false;
        this.disabled = false;
        this.title = '';
        this.width = 0;
        this.height = 0;
        this.value = '';
        this.checked = false;
        this.tabIndex = 0;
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
    setAttribute() { }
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

/** Element ids client.js needs from media/preview.html */
function buildDom() {
    const ids = {};
    const need = [
        'bar', 'title', 'meta', 'alignBar', 'selCount', 'viewport', 'stage', 'shot',
        'dragLayer', 'nudgeLayer', 'hotspots', 'guides', 'markers', 'band', 'tree', 'props', 'propFor', 'hud',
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
    for (const cls of ['QPushButton', 'QLabel', 'QTabWidget']) {
        const b = new El('button');
        b.dataset.cls = cls;
        ids.palette.appendChild(b);
    }
    ids.gridInput = new El('input');
    ids.gridInput.value = '10';
    ids.treeSearch = new El('input');
    ids.treeSearch.value = '';
    ids.propSearch = new El('input');
    ids.propSearch.value = '';
    ids.grid = new El('div');
    ids.sideTabs = new El('div');
    for (const name of ['tree', 'props']) {
        const b = new El('button');
        b.dataset.pane = name;
        if (name === 'tree') { b.classList.add('active'); }
        ids.sideTabs.appendChild(b);
    }
    ids.paneTree = new El('div');
    ids.paneProps = new El('div');
    ids.paneProps.hidden = true;
    ids.hover = new El('div');
    ids.ghost = new El('div');
    ids.ghost.hidden = true;
    ids.hover.hidden = true;
    return ids;
}

module.exports = { El, buildDom, makeCtx2d };
