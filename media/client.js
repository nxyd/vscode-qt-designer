// Qt Designer - webview client
// Shows the PNG, hotspot hit-testing, single/multi/rubber-band selection, drag move
// and resize (with snapping guides), the widget tree, the property table and the toolbars.
(function () {
    'use strict';

    const vscode = acquireVsCodeApi();
    const savedInspector = vscode.getState?.()?.inspector;

    const el = {
        bar: document.getElementById('bar'),
        title: document.getElementById('title'),
        meta: document.getElementById('meta'),
        alignBar: document.getElementById('alignBar'),
        layoutTools: document.getElementById('layoutTools'),
        selCount: document.getElementById('selCount'),
        viewport: document.getElementById('viewport'),
        stage: document.getElementById('stage'),
        shot: document.getElementById('shot'),
        nativeHover: document.getElementById('nativeHover'),
        dragLayer: document.getElementById('dragLayer'),
        nudgeLayer: document.getElementById('nudgeLayer'),
        hotspots: document.getElementById('hotspots'),
        layoutDecorations: document.getElementById('layoutDecorations'),
        guides: document.getElementById('guides'),
        markers: document.getElementById('markers'),
        band: document.getElementById('band'),
        tree: document.getElementById('tree'),
        palette: document.getElementById('palette'),
        paletteToggle: document.getElementById('paletteToggle'),
        paletteSearch: document.getElementById('paletteSearch'),
        treeSearch: document.getElementById('treeSearch'),
        propSearch: document.getElementById('propSearch'),
        main: document.getElementById('designerMain'),
        side: document.getElementById('side'),
        sideTabs: document.getElementById('sideTabs'),
        sidePin: document.getElementById('sidePin'),
        sideContent: document.getElementById('sideContent'),
        paneTree: document.getElementById('paneTree'),
        paneProps: document.getElementById('paneProps'),
        props: document.getElementById('props'),
        propFor: document.getElementById('propFor'),
        hud: document.getElementById('hud'),
        error: document.getElementById('error'),
        sheetWarnings: document.getElementById('sheetWarnings'),
        sheetWarningsToggle: document.getElementById('sheetWarningsToggle'),
        sheetWarningsTitle: document.getElementById('sheetWarningsTitle'),
        sheetWarningsBody: document.getElementById('sheetWarningsBody'),
        status: document.getElementById('status'),
        rulerH: document.getElementById('rulerH'),
        rulerV: document.getElementById('rulerV'),
        coords: document.getElementById('coords'),
        grid: document.getElementById('grid'),
        ghost: document.getElementById('ghost'),
        gridInput: document.getElementById('gridInput'),
        gridToggle: document.getElementById('gridToggle'),
        previewStyle: document.getElementById('previewStyle'),
        hover: document.getElementById('hover'),
        pageCtl: document.getElementById('pageCtl'),
        textAlign: document.getElementById('textAlign'),
        zoomLabel: document.getElementById('zoomLabel'),
    };

    // The webview body is not focusable by default: only after a click do key events reach the
    // iframe, otherwise VS Code eats the arrow keys and nudge/undo never see them.
    try { document.body.tabIndex = -1; } catch (e) { /* ignore */ }

    function ensureFocus() {
        const b = document.body;
        if (!b || typeof b.focus !== 'function') { return; }
        if (typeof document.hasFocus === 'function' && !document.hasFocus()) {
            try { b.focus(); } catch (e) { /* ignore */ }
        }
    }

    const state = {
        payload: null,
        zoom: 1,
        autoFit: true,
        layoutSpacingNote: null,
        /** Selected widget paths (key = path.join(".")) */
        selected: new Set(),
        /** The one that was clicked last */
        primary: null,
        byPath: new Map(),
        hitAreas: new Map(),
        /** Expanded node keys of the widget tree. Empty by default = everything collapsed */
        expanded: new Set(),
        /** Widget tree model (result of buildModel) */
        treeModel: null,
        /**
         * Shifts already applied locally but not yet confirmed by the extension.
         * While an arrow key is held the render frames lag behind, so an old frame must not move it back.
         */
        pendingNudges: [],
        /** Nudge sequence number the client has sent so far */
        nudgeSeq: 0,
        /** Nudge sequence number carried by the render frame that was accepted */
        renderedNudgeSeq: 0,
        /** Render result deferred while dragging (applied afterwards, otherwise the DOM is rebuilt) */
        deferredPayload: null,
        /** Selection key that was already scrolled into view, avoids scrolling every frame */
        revealedKey: null,
        /** Structural signature of the property panel: same structure -> only values are patched */
        propsSig: null,
        propGroupScope: null,
        closedPropGroups: new Set(),
        openCompoundProps: new Set(),
        /** Value nodes of the property panel, updated in place */
        propNodes: new Map(),
        /** Text node of the "position" row, updated locally while nudging */
        posNode: null,
        /** Selection key used for the last property request, avoids one request per frame */
        requestedSelKey: null,
        selectionEpoch: 0,
        /** Structural signature of the widget tree, no rebuild when it did not change */
        treeSig: null,
        pageCtlSig: null,
        /** Whether the user expanded/collapsed by hand (expanded by default) */
        treeTouched: false,
        /** Search terms of the widget tree / property table (lower case) */
        treeFilter: '',
        propFilter: '',
        /** Last property response, reused when the search term changes */
        lastProps: null,
        lastMany: null,
        /** Which page the right sidebar shows: "tree" | "props" */
        sidePane: savedInspector?.pane === 'props' ? 'props' : 'tree',
        sidePinned: savedInspector?.pinned === true,
        sidePeek: false,
        /** Where the context menu opened and for which widget */
        menuAt: null,
        /** Form point of the pointer while it is inside the canvas (Qt: Ctrl+V pastes at the mouse) */
        canvasPointer: null,
        /** Last applied pasteSelection, so a replayed render frame cannot take the selection back */
        appliedPasteKey: null,
        /** Rect of the clicked tab, used to place the inline editor */
        /** Widget the mouse is over (key), decides whether the page switcher shows up */
        hoverPath: null,
        /** Class name armed in the widget box (single click enters "place mode") */
        paletteDrag: null,
        /** Grid dot spacing in pixels; also the arrow-key / toolbar nudge step */
        gridSize: 10,
        /** Whether the grid dots are shown */
        showGrid: true,
        availableStyles: [],
        styleOptionsKey: null,
        /** Widget keys that would be selected by the running rubber band (preview outline) */
        bandHover: [],
        /** Signature of that set, no repaint when it did not change */
        bandHoverSig: null,
        /** Text of the style sheet warning strip; empty means the strip is hidden */
        sheetWarningsKey: '',
        /** Whether the user expanded the style sheet warning details */
        sheetWarningsOpen: false,
        /** Whether the restored state has been applied to the first frame */
    };
    const MIN_SEL = { hdistribute: 3, vdistribute: 3 };


    // ---------------------------------------------------------------- utils

    /**
     * Strings of the webview. The English key is the source; the extension translates it
     * with vscode.l10n and injects the result into window.__qtuiL10n (see html() in panel.ts).
     */
    const L10N = (typeof window !== 'undefined' && window.__qtuiL10n) || {};
    const l10n = (key, ...args) => {
        let out = L10N[key] !== undefined ? L10N[key] : key;
        for (let i = 0; i < args.length; i++) {
            out = out.split('{' + i + '}').join(String(args[i]));
        }
        return out;
    };

    const pathKey = (p) => p.join('.');
    const samePath = (a, b) => !!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]);

    function elNew(tag, cls, text) {
        const n = document.createElement(tag);
        if (cls) { n.className = cls; }
        if (text !== undefined) { n.textContent = text; }
        return n;
    }

    function setZoom(z) {
        state.zoom = Math.max(0.1, Math.min(4, z));
        el.stage.style.zoom = String(state.zoom);
        el.guides.style.setProperty('--guide-width', (1 / state.zoom) + 'px');
        el.zoomLabel.textContent = Math.round(state.zoom * 100) + '%';
        drawRulers();
        positionTextEditor();
    }

    function fitZoom() {
        const p = state.payload;
        if (!p || !p.width || !p.height) { return; }
        const pad = 32;
        const zx = (el.viewport.clientWidth - pad) / p.width;
        const zy = (el.viewport.clientHeight - pad) / p.height;
        setZoom(Math.min(1, zx, zy));
    }
    // ---------------------------------------------------------------- rulers

    /** Pick a tick spacing so the smallest tick stays at least 8px after zooming */
    function pickStep(z) {
        const cands = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];
        for (const c of cands) { if (c * z >= 8) { return c; } }
        return 1000;
    }

    function drawTicks(ctx, len, th, z, horizontal, font) {
        const step = pickStep(z);
        const major = step * 5;
        ctx.lineWidth = 1;
        ctx.font = '9px ' + font;
        for (let v = 0; v <= len / z; v += step) {
            const pos = Math.round(v * z) + 0.5;
            const isMajor = v % major === 0;
            const size = isMajor ? th : Math.round(th * 0.45);
            ctx.globalAlpha = isMajor ? 0.7 : 0.32;
            ctx.beginPath();
            if (horizontal) {
                ctx.moveTo(pos, th);
                ctx.lineTo(pos, th - size);
            } else {
                ctx.moveTo(th, pos);
                ctx.lineTo(th - size, pos);
            }
            ctx.stroke();
            if (!isMajor) { continue; }
            ctx.globalAlpha = 0.75;
            const label = String(v);
            if (horizontal) {
                ctx.textAlign = 'left';
                ctx.textBaseline = 'top';
                ctx.fillText(label, pos + 2, 1);
            } else {
                ctx.save();
                ctx.translate(th - 3, pos);
                ctx.rotate(-Math.PI / 2);
                ctx.textAlign = 'left';
                ctx.textBaseline = 'alphabetic';
                ctx.fillText(label, 3, 0);
                ctx.restore();
            }
        }
        ctx.globalAlpha = 1;
    }

    let rulerKey;

    function drawRulers() {
        const p = state.payload;
        const th = 16;
        if (!p || !p.width || !p.height) {
            rulerKey = undefined;
            el.rulerH.style.display = 'none';
            el.rulerV.style.display = 'none';
            return;
        }
        const z = state.zoom;
        const W = Math.max(1, Math.round(p.width * z));
        const H = Math.max(1, Math.round(p.height * z));
        const dpr = window.devicePixelRatio || 1;
        const theme = getComputedStyle(document.body);
        const color = theme.color || '#cccccc';
        const font = theme.fontFamily || 'sans-serif';
        const w = state.primary ? state.byPath.get(pathKey(state.primary)) : null;
        const key = [z, W, H, dpr, color, font, w?.x, w?.y, w?.w, w?.h].join('|');
        if (key === rulerKey) { return; }
        rulerKey = key;

        const ch = el.rulerH;
        ch.style.display = 'block';
        ch.style.width = W + 'px';
        ch.style.height = th + 'px';
        ch.width = Math.round(W * dpr);
        ch.height = Math.round(th * dpr);
        const cx = ch.getContext('2d');
        cx.setTransform(dpr, 0, 0, dpr, 0, 0);
        cx.clearRect(0, 0, W, th);
        cx.strokeStyle = color;
        cx.fillStyle = color;
        drawTicks(cx, W, th, z, true, font);

        const cv = el.rulerV;
        cv.style.display = 'block';
        cv.style.width = th + 'px';
        cv.style.height = H + 'px';
        cv.width = Math.round(th * dpr);
        cv.height = Math.round(H * dpr);
        const cy = cv.getContext('2d');
        cy.setTransform(dpr, 0, 0, dpr, 0, 0);
        cy.clearRect(0, 0, th, H);
        cy.strokeStyle = color;
        cy.fillStyle = color;
        drawTicks(cy, H, th, z, false, font);

        // highlight the selected widget on the ruler
        if (w) {
            cx.globalAlpha = 0.5;
            cx.fillStyle = '#ff9d3a';
            cx.fillRect(Math.round(w.x * z), th - 3, Math.max(2, Math.round(w.w * z)), 3);
            cy.globalAlpha = 0.5;
            cy.fillStyle = '#ff9d3a';
            cy.fillRect(th - 3, Math.round(w.y * z), 3, Math.max(2, Math.round(w.h * z)));
            cx.globalAlpha = 1;
            cy.globalAlpha = 1;
        }
    }

    const rectStr = (r) => `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)},${Math.round(r.h)}`;

    // --------------------------------------------------------- render result

    let displayedPng;

    function showPreview(png) {
        if (displayedPng === png) { return; }
        displayedPng = png;
        if (png) { el.shot.src = 'data:image/png;base64,' + png; }
        else { el.shot.removeAttribute('src'); }
    }

    function updateRenderMeta(payload) {
        const bits = [];
        if (payload.width) { bits.push(payload.width + '×' + payload.height); }
        if (payload.className) { bits.push(payload.className); }
        if (payload.rootClass && payload.rootClass !== payload.declaredRootClass) {
            bits.push(payload.rootClass);
        }
        if (payload.style) { bits.push(payload.style); }
        if (payload.elapsedMs) { bits.push(payload.elapsedMs + 'ms'); }
        if (payload.dirty) { bits.push(l10n('Unsaved')); }
        el.meta.textContent = bits.join(' · ');
    }

    function onRender(payload) {
        // Do not rebuild the DOM while dragging: rebuilding hotspots and selection boxes would
        // invalidate the drag origin and the widget would jump back. Apply the last frame after.
        if (drag || (awaitingDrag && !payload.error && payload.dragSeq !== awaitingDrag.request)) {
            state.deferredPayload = payload;
            return;
        }

        const seq = Number(payload.nudgeSeq || 0);
        if (payload.nudgeSeq !== undefined || !payload.error) {
            if (seq < state.renderedNudgeSeq) { return; }
            state.renderedNudgeSeq = seq;
        }
        // Shifts the extension already wrote to the file need no local compensation
        state.pendingNudges = state.pendingNudges.filter((p) => p.seq > seq);

        const settled = awaitingDrag;
        const previous = state.payload;
        awaitingDrag = null;
        state.deferredPayload = null;
        state.payload = payload;
        state.missingImageResources = new Set(payload.missingImageResources || []);
        for (const controls of state.propNodes.values()) {
            if (controls.resourcePath || controls.resourceHint) { updateResourceHint(controls); }
        }
        // Note: do not clear the property panel or the widget tree here.
        // Holding an arrow key renders every frame, clearing and rebuilding visibly flickers.
        paintGuides([]);

        el.title.textContent = payload.fileName || 'Qt Designer';
        updateRenderMeta(payload);
        // Before the error branch: a failed frame carries no warnings and must clear the strip
        // instead of leaving the message of an older, working frame behind.
        syncStyleSheetWarnings(payload);

        if (payload.error) {
            el.stage.hidden = true;
            clearHover();
            setPaletteDrag(null);
            closeItemDialog();
            state.byPath.clear();
            state.hitAreas.clear();
            cancelTextEdit();
            state.hotspotSig = null;
            state.treeModel = null;
            state.requestedSelKey = null;
            state.revealedKey = null;
            state.pendingNudges = [];
            el.pageCtl.textContent = '';
            state.pageCtlSig = null;
            el.error.hidden = false;
            el.error.textContent = payload.error;
            showPreview();
            clearDragLayer();
            clearNudgeLayer();
            el.hotspots.textContent = '';
            syncLayoutDecorations();
            el.markers.textContent = '';
            el.status.textContent = '';
            // On error clear the property panel / tree, a later successful render rebuilds them
            el.props.textContent = '';
            el.propFor.textContent = '';
            el.tree.textContent = '';
            state.propsSig = null;
            state.treeSig = null;
            state.propNodes = new Map();
            state.posNode = null;
            state.selected.clear();
            state.primary = null;
            updateAlignBar();
            return;
        }
        el.error.hidden = true;
        el.stage.hidden = false;

        showPreview(payload.png);
        if (settled) { finishDragVisuals(settled); }
        el.shot.width = payload.width;
        el.shot.height = payload.height;
        el.stage.style.width = payload.width + 'px';
        el.stage.style.height = payload.height + 'px';

        showGrid(payload.showGrid !== false);
        syncStylePicker(payload.configuredStyle, payload.availableStyles);
        applyGridSize(payload.gridSize);
        // Only a payload that says something about the colour may change it: an older frame
        // keeps the colour the HTML started with.
        if (payload.canvasColor !== undefined) { applyCanvasColor(payload.canvasColor); }

        const oldWidgets = state.byPath;
        paintNativeHover();
        buildHotspots(payload.widgets || []);
        for (const pending of state.pendingNudges) {
            translateWidgets(movableRoots(pending.paths), pending.dx, pending.dy);
        }
        if (state.pendingNudges.length) { paintNudgeVisuals(); }
        else { finishNudgeVisuals(); }
        syncHotspots();
        syncLayoutDecorations();
        buildTree(payload.widgets || []);
        buildPageControls(payload.widgets || []);
        positionPageControls();

        const previousPrimary = state.primary ? pathKey(state.primary) : null;
        let primary = null;
        const selected = new Set();
        for (const key of state.selected) {
            const previous = oldWidgets.get(key);
            const current = state.byPath.get(key);
            let match = current && !current.internal && (!previous || current.name === previous.name) ? current : null;
            if (!match && previous?.name) {
                const candidates = [...state.byPath.values()].filter((w) => !w.internal && w.name === previous.name);
                if (candidates.length === 1) { match = candidates[0]; }
            }
            if (!match) { continue; }
            selected.add(pathKey(match.path));
            if (key === previousPrimary) { primary = match.path; }
        }
        state.selected = selected;
        state.primary = primary ?? (selected.size ? keyToPath([...selected].pop()) : null);
        if (state.selected.size === 0 && el.props.children.length > 0) {
            el.props.textContent = '';
            el.propFor.textContent = '';
            state.propsSig = null;
            state.propNodes = new Map();
            state.posNode = null;
            state.requestedSelKey = null;
        }

        // Qt: a paste reports back the widgets it created and selected; adopt them (before the
        // repaint and the property request below) so canvas, tree and panel show the copies.
        applyPasteSelection(payload.pasteSelection);

        // Only transient hints belong here (nudge blocked by a layout, script errors, ...).
        // The degrade note of custom widgets goes to the output panel only.
        el.status.textContent = '';

        const formResized = !previous || previous.error
            || previous.width !== payload.width || previous.height !== payload.height;
        if (state.autoFit && formResized) {
            fitZoom();
        } else {
            drawRulers();
            positionTextEditor();
        }

        paintSelection();
        updateAlignBar();
        const selKey = selectionKey();
        if (state.selected.size > 0 && selKey !== state.revealedKey) {
            state.revealedKey = selKey;
            revealInTree([...state.selected].map(keyToPath));
        }
        // Do not ask for the properties again when the selection did not change
        const primaryKey = state.primary && pathKey(state.primary);
        const layoutChanged = state.selected.size === 1 && primaryKey !== null
            && oldWidgets.get(primaryKey)?.layoutClass !== state.byPath.get(primaryKey)?.layoutClass;
        if ((layoutChanged || selKey !== state.requestedSelKey) && (state.selected.size || state.selectionEpoch)) {
            if (state.selected.size) { requestSelection(); }
            else { resetSelection(); }
        }
        patchPosRow();
    }

    /** Ask the extension to send the properties of the current selection */
    function selectionKey() {
        return JSON.stringify([...state.selected].sort());
    }

    function requestSelection(fromTree) {
        const key = selectionKey();
        if (state.requestedSelKey !== key) {
            state.propGroupScope = null;
            state.closedPropGroups.clear();
            state.openCompoundProps.clear();
        }
        state.requestedSelKey = key;
        const selectionEpoch = ++state.selectionEpoch;
        if (state.selected.size > 1) {
            vscode.postMessage({
                type: 'selectMany',
                selectionEpoch,
                paths: [...state.selected].map(keyToPath),
            });
        } else if (state.primary) {
            vscode.postMessage({
                type: 'select', path: state.primary, fromTree: !!fromTree, selectionEpoch,
            });
        } else {
            vscode.postMessage({ type: 'clearSelection', selectionEpoch });
        }
    }

    const canvasChildren = new Map();
    let internalScrollBars = [];
    let nativeHoverFrame;

    function buildHotspots(widgets) {
        paletteSnapContexts.clear();
        state.byPath = new Map(widgets.map((w) => [pathKey(w.path), { ...w }]));
        internalScrollBars = [...state.byPath.values()].filter((w) => w.internal && w.hoverFrames?.length).reverse();
        canvasChildren.clear();
        for (const [key, widget] of state.byPath) {
            if (!widget.path.length) { continue; }
            const parent = key.slice(0, Math.max(0, key.lastIndexOf('.')));
            const children = canvasChildren.get(parent) ?? [];
            children.push(key);
            canvasChildren.set(parent, children);
        }
        layoutDecorationKeys = widgets.filter((w) => w.path.length && !w.internal && w.visible !== false
            && (w.layoutClass || w.spacer)).map((w) => pathKey(w.path));
        gridDecorationKeys = layoutDecorationKeys.filter((key) => state.byPath.get(key)?.layoutClass === 'QGridLayout');
        const visible = widgets.filter((w) => !w.internal && w.visible !== false);
        const controls = visible.filter((w) => w.w > 0 && w.h > 0)
            .map((w) => ({ key: pathKey(w.path), movable: canMoveOnCanvas(canvasSelectionTarget(w)) }));
        const tabs = visible.filter((w) => w.tabs?.length);
        const signature = JSON.stringify([
            controls,
            tabs.map((w) => [pathKey(w.path), w.tabs.map((tab) => [tab.i, tab.text])]),
        ]);
        if (signature === state.hotspotSig) { return; }
        state.hotspotSig = signature;
        el.hotspots.textContent = '';
        for (const { key, movable } of controls) {
            const h = elNew('div', movable ? 'hotspot can-move' : 'hotspot');
            h.dataset.key = key;
            h.addEventListener('click', (e) => {
                e.stopPropagation();
                if (suppressClick) { return; }
                const target = canvasSelectionTarget(state.byPath.get(key));
                if (target) { pick(target.path, e.shiftKey || e.ctrlKey || e.metaKey); }
            });
            h.addEventListener('dblclick', (e) => {
                e.stopPropagation();
                const target = canvasSelectionTarget(state.byPath.get(key));
                if (!state.paletteDrag && target) { vscode.postMessage({ type: 'editText', path: target.path }); }
            });
            h.addEventListener('mousedown', (e) => {
                const target = canvasSelectionTarget(state.byPath.get(key));
                const layout = selectedLayoutForDrag(target);
                if (target) { beginPointerDrag(e, layout ?? target, !!layout); }
            });
            el.hotspots.appendChild(h);
        }

        // Tab hotspots are added last so they sit above the widget hotspots: click to switch
        for (const w of tabs) {
            for (const t of w.tabs) {
                const h = elNew('div', 'hotspot tab-hotspot');
                h.dataset.tabOwner = pathKey(w.path);
                h.dataset.tabIndex = String(t.i);
                h.title = l10n('{0} (click to switch)', t.text);
                h.addEventListener('mousedown', (e) => {
                    e.stopPropagation();
                    const owner = state.byPath.get(pathKey(w.path));
                    const layout = selectedLayoutForDrag(owner);
                    if (layout && e.button === 0 && !state.paletteDrag && !awaitingDrag
                        && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
                        beginPendingDrag(e, layout);
                    }
                });
                h.addEventListener('dblclick', (e) => {
                    e.stopPropagation();
                    if (!state.paletteDrag) {
                        vscode.postMessage({ type: 'editText', path: w.path, tab: t.i });
                    }
                });
                h.addEventListener('contextmenu', (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    if (state.paletteDrag) { setPaletteDrag(null); return; }
                    if (!state.selected.has(pathKey(w.path))) { pick(w.path, false); }
                    requestMenu(e.clientX, e.clientY, w.path, t.i, [w.path], pointInForm(e));
                });
                h.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (suppressClick) { return; }
                    vscode.postMessage({ type: 'setCurrentIndex', path: w.path, index: t.i });
                });
                el.hotspots.appendChild(h);
            }
        }
    }

    /**
     * The deepest widget under the mouse.
     *
     * Hotspots are nested siblings (the root hotspot covers the whole canvas), so CSS :hover
     * would flicker the whole canvas on every mouse move. This computes the hit once and
     * highlights only the deepest widget.
     */
    function widgetAt(x, y, exclude = []) {
        // Hotspots are siblings created in payload order, later ones paint on top and win the
        // click. So take "the last widget containing the point" here as well, and hover matches
        // what a click would select.
        // (It used to pick "deepest path / smallest area", which disagreed with clicks on overlap.)
        let best = null;
        for (const [key, area] of state.hitAreas) {
            if (!key || x < area.x || y < area.y || x >= area.x + area.w || y >= area.y + area.h) {
                continue;
            }
            if (exclude.some((root) => key === root || key.startsWith(root + '.'))) { continue; }
            best = state.byPath.get(key);
        }
        return best;
    }

    // Keep hit testing on the page for drops, but use the container for canvas selection.
    function canvasSelectionTarget(widget) {
        return widget?.pageOwner ? state.byPath.get(pathKey(widget.pageOwner)) ?? widget : widget;
    }

    function isFreeLayout(widget) {
        return !!widget?.layoutClass && !widget.inLayout && canMoveOnCanvas(widget);
    }

    function selectedLayoutForDrag(widget) {
        if (!state.selected.size) { return undefined; }
        for (let current = widget; current?.path.length;
            current = state.byPath.get(pathKey(current.path.slice(0, -1)))) {
            if (state.selected.has(pathKey(current.path))) {
                return isFreeLayout(current) ? current : undefined;
            }
        }
        return undefined;
    }

    function clearHover() {
        paintNativeHover();
        el.stage.classList.remove('layout-move-hover');
        if (el.hover) { el.hover.hidden = true; }
        state.hoverPath = null;
        refreshPageControls();
        hideHud();
    }

    function paintNativeHover(widget, point) {
        const image = el.nativeHover;
        if (!image) { return; }
        const localX = widget && point.x - widget.x;
        const localY = widget && point.y - widget.y;
        const frame = widget?.hoverFrames?.find((part) => localX >= part.x && localY >= part.y
            && localX < part.x + part.w && localY < part.y + part.h);
        image.hidden = !frame;
        if (!frame) {
            nativeHoverFrame = undefined;
            return;
        }
        if (frame === nativeHoverFrame) { return; }
        nativeHoverFrame = frame;
        const visible = clippedRect(widget);
        image.style.left = widget.x + 'px';
        image.style.top = widget.y + 'px';
        image.style.width = widget.w + 'px';
        image.style.height = widget.h + 'px';
        image.style.clipPath = 'inset(' + [
            visible.y - widget.y, widget.x + widget.w - visible.x - visible.w,
            widget.y + widget.h - visible.y - visible.h, visible.x - widget.x,
        ].map((n) => Math.max(0, n) + 'px').join(' ') + ')';
        image.src = 'data:image/png;base64,' + frame.png;
    }

    function hoverAt(e) {
        if (drag || band) { return; }
        // Resize handles stick out of the widget, do not throw the highlight elsewhere on them
        const t = e.target;
        if (t?.closest?.('.page-ctl') || t?.classList?.contains('handle')) {
            paintNativeHover();
            return;
        }
        const point = stagePoint(e);
        const hit = widgetAt(point.x, point.y);
        const w = canvasSelectionTarget(hit);
        el.stage.classList.toggle('layout-move-hover', !!selectedLayoutForDrag(w));
        if (!w || !el.hover) {
            clearHover();
            if (state.byPath.get('')?.pages) {
                state.hoverPath = '';
                refreshPageControls();
            }
            return;
        }
        const hoveredBar = hit.hoverFrames?.length ? hit : internalScrollBars.find((bar) => {
            if (bar.visible === false || !hit.path.every((part, i) => bar.path[i] === part)) { return false; }
            const area = clippedRect(bar);
            return point.x >= area.x && point.x < area.x + area.w
                && point.y >= area.y && point.y < area.y + area.h;
        });
        paintNativeHover(hoveredBar, point);
        state.hoverPath = pathKey(w.path);
        refreshPageControls();
        el.hover.hidden = false;
        el.hover.style.left = w.x + 'px';
        el.hover.style.top = w.y + 'px';
        el.hover.style.width = w.w + 'px';
        el.hover.style.height = w.h + 'px';
        showHud(e, w);
    }

    function showHud(e, w) {
        if (drag) { return; }
        const parts = [w.declaredClass || w.cls];
        if (w.name) { parts.push(w.name); }
        if (w.line) { parts.push(l10n('Line {0}', w.line)); }
        const text = parts.join(' · ');
        // Do not rewrite the DOM when the text did not change: mousemove calls this every frame
        if (el.hud.textContent !== text) { el.hud.textContent = text; }
        if (el.hud.hidden) { el.hud.hidden = false; }
        positionHud(e);
    }

    function positionHud(e) {
        const pad = 14;
        el.hud.style.left = (e.clientX + pad) + 'px';
        el.hud.style.top = (e.clientY + pad) + 'px';
    }

    function hideHud() {
        el.hud.hidden = true;
    }

    // ------------------------------------------------------------ widget tree

    function buildTree(widgets) {
        // Fires every frame while a key is held, so skip the rebuild when the structure is the same
        const sig = widgets.map((w) => w.path.join('.') + '|' + w.name + '|'
            + w.declaredClass + '|' + w.cls + '|' + (w.line || 0) + '|' + Number(!!w.internal)
            + '|' + (w.layoutClass || '')).join(';');
        if (sig === state.treeSig && state.treeModel) { return; }
        if (state.treeSig !== null) { hideMenu(); }
        state.treeSig = sig;
        state.treeModel = QtUiTree.buildModel(widgets);
        // Expanded by default so the whole structure is visible right away.
        // Manual collapse/expand is preserved afterwards.
        if (!state.treeTouched) {
            state.expanded = new Set(QtUiTree.allKeys(state.treeModel));
        }
        renderTree();
    }

    function paintInspector() {
        const visible = state.sidePinned || state.sidePeek;
        el.main?.classList.toggle('inspector-auto-hide', !state.sidePinned);
        if (el.sideContent) { el.sideContent.hidden = !visible; }
        if (el.sidePin) {
            el.sidePin.hidden = !visible;
            el.sidePin.setAttribute('aria-pressed', String(state.sidePinned));
            el.sidePin.title = l10n(state.sidePinned ? 'Auto-hide inspector' : 'Pin inspector');
        }
        if (el.paneTree) { el.paneTree.hidden = !visible || state.sidePane !== 'tree'; }
        if (el.paneProps) { el.paneProps.hidden = !visible || state.sidePane !== 'props'; }
        if (el.sideTabs) {
            for (const b of el.sideTabs.children) {
                if (!b.dataset?.pane) { continue; }
                const expanded = visible && b.dataset.pane === state.sidePane;
                b.classList.toggle('active', expanded);
                b.setAttribute('aria-expanded', String(expanded));
            }
        }
    }

    function saveInspector() {
        vscode.setState?.({ ...vscode.getState?.(), inspector: { pane: state.sidePane, pinned: state.sidePinned } });
    }

    function setSidePane(name) {
        state.sidePane = name === 'props' ? 'props' : 'tree';
        state.sidePeek = !state.sidePinned;
        paintInspector();
        saveInspector();
    }

    function focusInspectorTab() {
        Array.from(el.sideTabs.children).find(b => b.dataset.pane === state.sidePane)?.focus();
    }

    function collapseInspector(restoreFocus) {
        if (!state.sidePeek) { return; }
        state.sidePeek = false;
        paintInspector();
        if (restoreFocus) { focusInspectorTab(); }
    }

    if (el.sideTabs) {
        el.sideTabs.addEventListener('click', (e) => {
            const pane = e.target.closest?.('button[data-pane]')?.dataset.pane;
            if (!pane) { return; }
            if (state.sidePeek && state.sidePane === pane) { collapseInspector(false); }
            else { setSidePane(pane); }
        });
    }
    el.sidePin?.addEventListener('click', () => {
        state.sidePinned = !state.sidePinned;
        state.sidePeek = false;
        paintInspector();
        if (!state.sidePinned) { focusInspectorTab(); }
        saveInspector();
        if (state.autoFit) { fitZoom(); }
    });
    el.side?.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || !state.sidePeek) { return; }
        e.preventDefault();
        e.stopPropagation();
        collapseInspector(true);
    });
    window.addEventListener('pointerdown', (e) => {
        if (state.sidePeek && !el.side?.contains(e.target) && !e.target?.closest?.('[role="dialog"], .ctx-menu')) {
            collapseInspector(false);
        }
    }, true);
    paintInspector();

    function buildPageControls(widgets) {
        const containers = widgets.filter((w) => w.pages && !w.internal && w.visible !== false);
        const sig = JSON.stringify(containers.map((w) => [w.path, w.cls, w.pages]));
        if (sig === state.pageCtlSig) { return; }
        state.pageCtlSig = sig;
        el.pageCtl.textContent = '';
        for (const w of containers) {
            const ctl = elNew('div', 'page-ctl');
            ctl.dataset.key = pathKey(w.path);
            if (w.pages.previousArrow && w.pages.nextArrow) { ctl.classList.add('page-ctl-native'); }
            // Hidden by default: always visible is noisy, show it on hover/selection of the container
            ctl.hidden = true;

            const arrow = (frame, label) => {
                const button = elNew('button', 'page-btn');
                button.setAttribute('aria-label', label);
                button.title = label;
                if (frame?.png) {
                    const image = elNew('img');
                    image.alt = '';
                    image.src = 'data:image/png;base64,' + frame.png;
                    image.width = frame.w;
                    image.height = frame.h;
                    button.classList.add('qt-page-arrow');
                    button.appendChild(image);
                } else {
                    button.textContent = label;
                }
                return button;
            };
            const prev = arrow(w.pages.previousArrow, l10n('Previous page'));
            const next = arrow(w.pages.nextArrow, l10n('Next page'));
            prev.disabled = w.pages.index <= 0;
            next.disabled = w.pages.index >= w.pages.count - 1;

            const go = (idx) => {
                if (idx < 0 || idx >= w.pages.count) { return; }
                vscode.postMessage({ type: 'setCurrentIndex', path: w.path, index: idx });
            };
            for (const b of [prev, next]) {
                b.addEventListener('mousedown', (e) => e.stopPropagation());
            }
            prev.addEventListener('click', (e) => { e.stopPropagation(); go(w.pages.index - 1); });
            next.addEventListener('click', (e) => { e.stopPropagation(); go(w.pages.index + 1); });

            if (w.cls !== 'QTabWidget' && w.pages.count > 0) {
                const label = elNew('button', 'page-btn page-label', `${w.pages.index + 1}/${w.pages.count}`);
                label.title = l10n('Select page container');
                label.setAttribute('aria-label', label.title);
                label.addEventListener('mousedown', (e) => e.stopPropagation());
                label.addEventListener('click', (e) => {
                    e.stopPropagation();
                    pick(w.path, false);
                });
                if (w.pages.count > 1) { ctl.appendChild(prev); }
                ctl.appendChild(label);
                if (w.pages.count > 1) { ctl.appendChild(next); }
            }

            const menu = elNew('button', 'page-btn page-menu-btn', '⋯');
            menu.title = l10n('Manage pages');
            menu.setAttribute('aria-label', menu.title);
            menu.setAttribute('aria-haspopup', 'menu');
            menu.addEventListener('mousedown', (e) => e.stopPropagation());
            menu.addEventListener('click', (e) => {
                e.stopPropagation();
                const rect = menu.getBoundingClientRect();
                const tab = w.pages.index >= 0 ? w.pages.index : undefined;
                requestMenu(rect.left, rect.bottom, w.path, tab, [w.path]);
            });
            ctl.appendChild(menu);
            el.pageCtl.appendChild(ctl);
        }
    }

    function positionPageControls(activeDrag) {
        for (const ctl of el.pageCtl.children) {
            const widget = state.byPath.get(ctl.dataset.key);
            if (!widget) { continue; }
            const rect = activeDrag ? dragRectFor(activeDrag, ctl.dataset.key, widget) : widget;
            const left = (rect.x + rect.w - 2) + 'px';
            const top = (rect.y + 2) + 'px';
            if (ctl.style.left !== left) { ctl.style.left = left; }
            if (ctl.style.top !== top) { ctl.style.top = top; }
        }
    }

    /** Page switcher shows only when the hovered or selected widget is inside the container */
    function refreshPageControls() {
        const under = (k, key) => key === '' || k === key || k.indexOf(key + '.') === 0;
        const hovered = state.hoverPath;
        const selKey = state.primary ? pathKey(state.primary) : null;
        for (const ctl of el.pageCtl.children) {
            const key = ctl.dataset ? ctl.dataset.key : undefined;
            if (key === undefined) { continue; }
            const show = (hovered !== null && under(hovered, key))
                || (selKey !== null && under(selKey, key));
            ctl.hidden = !show;
        }
    }

    function disclosureIcon() {
        const icon = elNew('span', 'disclosure-icon');
        icon.setAttribute('aria-hidden', 'true');
        return icon;
    }

    function renderTree(focusKey) {
        el.tree.textContent = '';
        if (!state.treeModel) { return; }
        const filtering = state.treeFilter.length > 0;
        // While searching, expand the ancestor path of every hit
        const rows = filtering
            ? QtUiTree.searchRows(state.treeModel, state.treeFilter)
            : QtUiTree.visibleRows(state.treeModel, state.expanded);
        for (const item of rows) {
            const node = item.node;
            const w = node.w;
            const row = elNew('div', 'tree-row');
            row.style.paddingLeft = (6 + item.depth * 12) + 'px';
            row.dataset.key = node.key;
            if (state.selected.has(node.key)) { row.classList.add('selected'); }
            if (item.hit) { row.classList.add('hit'); }

            const hasKids = node.children.length > 0;
            const opened = filtering || state.expanded.has(node.key);
            const twisty = elNew(hasKids ? 'button' : 'span', hasKids ? 'twisty' : 'twisty empty');
            if (hasKids) {
                twisty.type = 'button';
                twisty.disabled = filtering;
                twisty.setAttribute('aria-expanded', String(opened));
                twisty.title = opened ? l10n('Collapse {0}', w.name || w.cls) : l10n('Expand {0}', w.name || w.cls);
                twisty.setAttribute('aria-label', twisty.title);
                twisty.appendChild(disclosureIcon());
                twisty.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (filtering) { return; }
                    state.treeTouched = true;
                    if (opened) { state.expanded.delete(node.key); }
                    else { state.expanded.add(node.key); }
                    renderTree(document.activeElement === twisty ? node.key : undefined);
                });
            } else {
                twisty.setAttribute('aria-hidden', 'true');
            }
            row.appendChild(twisty);

            row.appendChild(elNew('span', 'cls', w.declaredClass || w.cls));
            if (w.name) { row.appendChild(elNew('span', 'nm', w.name)); }
            if (w.layoutClass) {
                const layout = elNew('span', 'tree-layout', w.layoutClass);
                layout.title = w.layoutClass;
                row.appendChild(layout);
            }
            if (w.line) { row.appendChild(elNew('span', 'ln', String(w.line))); }

            // Clicked in the widget tree: switching to its tab page is allowed
            row.addEventListener('click', (e) => pick(w.path, e.shiftKey || e.ctrlKey || e.metaKey, true));
            row.addEventListener('dblclick', () => vscode.postMessage({ type: 'reveal', path: w.path }));
            // Right click: select it first when needed, then open the menu (delete / edit / source)
            row.addEventListener('contextmenu', (e) => {
                if (e.preventDefault) { e.preventDefault(); }
                if (e.stopPropagation) { e.stopPropagation(); }
                const k = pathKey(w.path);
                if (!state.selected.has(k)) { pick(w.path, false); }
                requestMenu(e.clientX, e.clientY, w.path);
            });
            el.tree.appendChild(row);
            if (hasKids && node.key === focusKey) { twisty.focus({ preventScroll: true }); }
        }

        if (filtering && rows.length === 0) {
            el.tree.appendChild(elNew('div', 'tree-hint',
                l10n('No widget matches "{0}"', state.treeFilter)));
        } else if (!filtering && !state.expanded.has('')) {
            el.tree.appendChild(elNew('div', 'tree-hint',
                l10n('Click the arrow beside a widget, or use the Expand button at the top right')));
        }
    }

    function markTreeRows() {
        for (const row of el.tree.children) {
            row.classList.toggle('selected', state.selected.has(row.dataset.key));
        }
    }

    /** Expand the ancestors of the selection and scroll the primary row into view */
    function revealInTree(paths) {
        let changed = false;
        for (const p of paths) {
            for (const a of QtUiTree.ancestorsOf(p)) {
                if (!state.expanded.has(a)) { state.expanded.add(a); changed = true; }
            }
        }
        if (changed) { renderTree(); } else { markTreeRows(); }
        if (state.primary) {
            const row = el.tree.querySelector('[data-key="' + pathKey(state.primary) + '"]');
            if (row) { row.scrollIntoView({ block: 'nearest' }); }
        }
    }

    // --------------------------------------------------------------- selection

    function pick(pathArr, additive, fromTree) {
        ensureFocus();
        const key = pathKey(pathArr);
        if (!state.byPath.has(key)) { return; }
        if (additive) {
            if (state.selected.has(key)) {
                state.selected.delete(key);
                if (state.primary && pathKey(state.primary) === key) {
                    state.primary = state.selected.size
                        ? keyToPath([...state.selected][state.selected.size - 1])
                        : null;
                }
            } else {
                state.selected.add(key);
                state.primary = pathArr;
            }
        } else {
            state.selected.clear();
            state.selected.add(key);
            state.primary = pathArr;
        }
        paintSelection();
        updateAlignBar();
        revealInTree([...state.selected].map(keyToPath));
        if (state.selected.size === 0) { resetSelection(); }
        else { requestSelection(fromTree); }
    }

    function selectAllWidgets() {
        if (itemDlg || isTextEntry(document.activeElement)) { return; }
        ensureFocus();
        if (band) { endBand(false); }
        if (drag || pendingDrag) { endDrag(false); }
        hideMenu();
        clearHover();
        window.getSelection?.()?.removeAllRanges();

        const keys = [...state.hitAreas.keys()].filter((key) => key !== '');
        if (!keys.length) { clearSelection(); return; }
        if (keys.length === state.selected.size && keys.every((key) => state.selected.has(key))) { return; }

        state.selected = new Set(keys);
        if (!state.primary || !state.selected.has(pathKey(state.primary))) {
            state.primary = keyToPath(keys[0]);
        }
        paintSelection();
        updateAlignBar();
        requestSelection();
    }

    function resetSelection() {
        state.selected.clear();
        state.primary = null;
        state.lastProps = null;
        state.lastMany = null;
        state.propsSig = null;
        state.propNodes = new Map();
        state.posNode = null;
        el.props.textContent = '';
        el.propFor.textContent = '';
        paintSelection();
        updateAlignBar();
        updateTextAlignBar();
        requestSelection();
    }

    function clearSelection() {
        if (state.selected.size === 0 && !state.primary) { return false; }
        resetSelection();
        return true;
    }

    function keyToPath(key) {
        return key === '' ? [] : key.split('.').map(Number);
    }

    /**
     * Adopt the selection the extension reported for a paste (Qt: the copies become selected).
     *
     * The paths come from the render frame built for that paste, so they are only current while
     * the user has not selected something else since — that is what `selectionEpoch` guards. The
     * key of the last applied one keeps a replayed frame from taking the selection back.
     */
    function applyPasteSelection(pasted) {
        if (!pasted || !Array.isArray(pasted.paths)) { return false; }
        if (pasted.selectionEpoch !== undefined && pasted.selectionEpoch !== state.selectionEpoch) {
            return false;
        }
        const key = JSON.stringify([pasted.paths, pasted.selectionEpoch]);
        if (key === state.appliedPasteKey) { return false; }
        const selected = new Set();
        let primary = null;
        for (const path of pasted.paths) {
            if (!Array.isArray(path) || !state.byPath.has(pathKey(path))) { continue; }
            selected.add(pathKey(path));
            // The last path is the primary, the way clicking the copies would leave it.
            primary = path;
        }
        if (!selected.size && pasted.paths.length) { return false; }
        state.appliedPasteKey = key;
        state.selected = selected;
        state.primary = primary;
        return true;
    }

    const HANDLES = [
        ['nw', -0.5, -0.5], ['n', 0, -0.5], ['ne', 0.5, -0.5],
        ['w', -0.5, 0], ['e', 0.5, 0],
        ['sw', -0.5, 0.5], ['s', 0, 0.5], ['se', 0.5, 0.5],
    ];

    function paintSelection() {
        el.markers.classList.toggle('multi', state.selected.size > 1);
        el.markers.textContent = '';
        for (const key of state.selected) {
            const w = state.byPath.get(key);
            if (!w || w.visible === false) { continue; }
            const box = elNew('div', w.layoutClass && w.path.length ? 'sel-box layout-selection' : 'sel-box');
            box.dataset.key = key;
            box.style.left = w.x + 'px';
            box.style.top = w.y + 'px';
            box.style.width = Math.max(1, w.w) + 'px';
            box.style.height = Math.max(1, w.h) + 'px';
            const isPrimary = state.primary && pathKey(state.primary) === key;
            if (isPrimary && state.selected.size === 1 && w.layoutClass && w.layoutContentsRect) {
                const { x, y, w: width, h: height } = w.layoutContentsRect;
                const insets = [y, w.w - x - width, w.h - y - height, x];
                if (width > 0 && height > 0 && insets.some((inset) => inset > 0)) {
                    const content = elNew('div', 'layout-contents-frame');
                    content.style.inset = insets.map((inset) => Math.max(0, inset) + 'px').join(' ');
                    box.appendChild(content);
                }
            }
            if (isPrimary) {
                if (state.selected.size === 1) {
                    if (w.layoutClass === 'QGridLayout') {
                        const grid = gridOverlay(w, w);
                        if (grid) { box.appendChild(grid); }
                    } else if (w.layoutItemIndex !== undefined) {
                        const parent = state.byPath.get(pathKey(w.path.slice(0, -1)));
                        const grid = parent?.layoutClass === 'QGridLayout' ? gridOverlay(parent) : null;
                        if (grid) { el.markers.appendChild(grid); }
                    }
                }
                box.classList.add('primary');
                const cls = w.cls === 'QWidget' && w.layoutClass ? w.layoutClass : w.declaredClass || w.cls;
                box.dataset.label = cls + (w.name ? ' · ' + w.name : '');
                if (w.path.length > 0 && !w.inLayout && w.visible !== false) {
                    for (const [name] of HANDLES) {
                        const h = elNew('div', 'handle handle-' + name);
                        h.dataset.handle = name;
                        h.addEventListener('mousedown', (e) => {
                            if (e.shiftKey || e.button !== 0) { return; }
                            startDrag(e, state.primary, 'resize', name);
                        });
                        box.appendChild(h);
                    }
                }
            }
            el.markers.appendChild(box);
        }
        // Rubber band running: outline the widgets that would be selected
        for (const key of state.bandHover) {
            if (state.selected.has(key)) { continue; }
            const w = state.byPath.get(key);
            if (!w) { continue; }
            const box = elNew('div', 'sel-box band');
            box.style.left = w.x + 'px';
            box.style.top = w.y + 'px';
            box.style.width = Math.max(1, w.w) + 'px';
            box.style.height = Math.max(1, w.h) + 'px';
            el.markers.appendChild(box);
        }
        markTreeRows();
        drawRulers();
        refreshPageControls();
    }

    /**
     * Instant local feedback for the arrow-key nudge.
     * The extension needs tens of ms to write the file and re-render, so without a local shift
     * the picture would not move while the key is held ("the key does nothing").
     * The next render overwrites these temporary coordinates.
     */
    function movableRoots(paths, allowReparent = false) {
        const allowed = new Set();
        for (const path of paths) {
            const w = state.byPath.get(pathKey(path));
            if (w && path.length && !w.internal && (!w.inLayout || (allowReparent && w.canReparent))) {
                allowed.add(pathKey(path));
            }
        }
        return paths.filter((path) => allowed.has(pathKey(path))
            && !QtUiTree.ancestorsOf(path).some((key) => allowed.has(key)));
    }

    function translateWidgets(paths, dx, dy) {
        if (!paths.length) { return; }
        paletteSnapContexts.clear();
        const pending = paths.map(pathKey);
        const translate = (rect) => ({ ...rect, x: rect.x + dx, y: rect.y + dy });
        while (pending.length) {
            const key = pending.pop();
            const w = state.byPath.get(key);
            if (!w) { continue; }
            w.x += dx;
            w.y += dy;
            if (w.tabs) { w.tabs = w.tabs.map(translate); }
            if (w.layoutItems) {
                w.layoutItems = w.layoutItems.map((item) => item.rect ? { ...item, rect: translate(item.rect) } : item);
            }
            if (w.layoutTracks) {
                w.layoutTracks = {
                    rows: w.layoutTracks.rows.map(([start, size]) => [start + dy, size]),
                    columns: w.layoutTracks.columns.map(([start, size]) => [start + dx, size]),
                };
            }
            for (const child of canvasChildren.get(key) ?? []) { pending.push(child); }
        }
    }

    function nudgeLocal(paths, roots, dx, dy) {
        const moved = roots.length;
        const blocked = paths.some((p) => state.byPath.get(pathKey(p))?.inLayout);
        translateWidgets(roots, dx, dy);
        if (moved) {
            syncHotspots();
            syncLayoutDecorations();
            positionPageControls();
            paintSelection();
            el.status.textContent = '';
        } else if (blocked) {
            el.status.textContent = l10n('The selected widgets are positioned by a layout and cannot be nudged');
        }
        return moved;
    }

    /**
     * Readout at the left of the toolbar: name + current geometry for a single selection.
     * The readout tells whether the arrow keys did anything (1px is invisible on screen).
     */
    // ------------------------------------------------------ text align buttons
    //
    // QLabel / QLineEdit / QPushButton and friends have alignment (Qt::Alignment) and the
    // usual choices are left / centre / right, so the top bar is faster than the property
    // table. Only the horizontal axis changes, the vertical one is kept (as in Designer).

    function alignmentRow() {
        if (state.selected.size > 1) {
            const selection = state.lastMany?.payload;
            if (selection?.paths?.length !== state.selected.size
                || !selection.paths.every((path) => state.selected.has(pathKey(path)))) { return null; }
            return selection.props?.find((row) => row.name === 'alignment.horizontal' && row.editable) || null;
        }
        if (state.selected.size !== 1 || !samePath(state.primary, state.lastProps?.path)) { return null; }
        return state.lastProps.props?.find((row) => row.name === 'alignment') || null;
    }

    function currentTextAlign(value) {
        if (/AlignHCenter/.test(value)) { return 'hcenter'; }
        if (/AlignRight|AlignTrailing/.test(value)) { return 'right'; }
        if (/AlignJustify/.test(value)) { return null; }
        return 'left';
    }

    function updateTextAlignBar() {
        if (!el.textAlign) { return; }
        const row = alignmentRow();
        el.textAlign.hidden = !row;
        if (!row) { return; }
        const cur = row.mixed ? null : currentTextAlign(String(row.value || ''));
        for (const b of el.textAlign.children) {
            if (!b.dataset || b.dataset.ta === undefined) { continue; }
            const active = b.dataset.ta === cur;
            b.classList.toggle('active', active);
            b.setAttribute('aria-pressed', String(active));
        }
    }

    function setTextAlign(which) {
        const row = alignmentRow();
        if (!row || !state.primary) { return; }
        const h = which === 'hcenter' ? 'Qt::AlignHCenter'
            : (which === 'right' ? 'Qt::AlignRight' : 'Qt::AlignLeft');
        if (state.selected.size > 1) {
            vscode.postMessage({
                type: 'setPropMany', paths: [...state.selected].map(keyToPath),
                prop: 'alignment', kind: 'set', axis: 'h', value: h,
            });
            return;
        }
        const v = String(row.value || '');
        const vert = (v.match(/Qt::AlignTop|Qt::AlignVCenter|Qt::AlignBottom|Qt::AlignBaseline/)
            || ['Qt::AlignVCenter'])[0];
        vscode.postMessage({
            type: 'setProp', path: state.primary, prop: 'alignment', kind: 'set',
            value: `${h}|${vert}`,
        });
    }

    if (el.textAlign) {
        for (const b of el.textAlign.children) {
            if (!b.dataset || b.dataset.ta === undefined) { continue; }
            b.addEventListener('click', (e) => {
                e.stopPropagation();
                setTextAlign(b.dataset.ta);
            });
        }
    }

    function selectionLabel() {
        const n = state.selected.size;
        if (n === 0) { return l10n('Nothing selected'); }
        if (n > 1) { return l10n('{0} selected', n); }
        const w = state.byPath.get([...state.selected][0]);
        if (!w) { return l10n('{0} selected', n); }
        return `${w.name || w.declaredClass || w.cls}  ${w.x},${w.y}  ${w.w}×${w.h}`;
    }

    function updateAlignBar() {
        el.selCount.textContent = selectionLabel();
        updateTextAlignBar();

        const paths = [...state.selected].map(keyToPath);
        const sameParent = new Set(paths.map((p) => pathKey(p.slice(0, -1)))).size === 1;
        const count = sameParent ? paths.filter((p) => {
            const widget = state.byPath.get(pathKey(p));
            return p.length && widget && !widget.internal && !widget.inLayout && widget.alignable !== false;
        }).length : 0;
        for (const button of el.alignBar.querySelectorAll('button[data-align]')) {
            const enabled = count >= (MIN_SEL[button.dataset.align] || 2);
            button.hidden = !enabled;
            button.disabled = !enabled;
        }
        if (el.layoutTools) {
            el.layoutTools.hidden = count < 2;
            for (const group of el.layoutTools.children) {
                group.hidden = ![...group.children].some((button) => !button.hidden);
            }
        }
    }

    /** Step of the arrow keys / toolbar buttons: the grid by default, Shift for 1px */
    function stepFor(e) {
        if (e && e.shiftKey) { return 1; }
        const g = Number(state.gridSize);
        return Number.isFinite(g) && g >= 1 ? Math.round(g) : 10;
    }

    function doNudge(dx, dy) {
        if (!dx && !dy) { return; }
        const paths = [...state.selected].map(keyToPath);
        if (paths.length === 0) { return; }
        const roots = movableRoots(paths);
        state.nudgeSeq += 1;
        if (roots.length) {
            state.pendingNudges.push({ seq: state.nudgeSeq, dx, dy, paths: roots });
        }
        nudgeLocal(paths, roots, dx, dy);
        if (roots.length) { paintNudgeVisuals(); }
        updateAlignBar();
        vscode.postMessage({ type: 'nudge', dx, dy, paths, seq: state.nudgeSeq });
    }

    /** Copy the coordinates from state.byPath onto the hotspots (after a local shift) */
    const HOTSPOT_DIMENSIONS = [['left', 'x'], ['top', 'y'], ['width', 'w'], ['height', 'h']];

    function clippedRect(w) {
        let left = w.x;
        let top = w.y;
        let right = w.x + w.w;
        let bottom = w.y + w.h;
        for (const key of QtUiTree.ancestorsOf(w.path)) {
            const parent = state.byPath.get(key);
            if (!parent) { continue; }
            left = Math.max(left, parent.x);
            top = Math.max(top, parent.y);
            right = Math.min(right, parent.x + parent.w);
            bottom = Math.min(bottom, parent.y + parent.h);
        }
        return { x: left, y: top, w: Math.max(0, right - left), h: Math.max(0, bottom - top) };
    }

    function syncHotspots() {
        state.hitAreas.clear();
        for (const h of el.hotspots.children) {
            const key = h.dataset?.key;
            const w = state.byPath.get(key ?? h.dataset?.tabOwner);
            if (!w) { continue; }
            const tab = key === undefined ? w.tabs?.find((tab) => String(tab.i) === h.dataset.tabIndex) : undefined;
            const area = clippedRect(tab ? { ...tab, path: w.path } : w);
            if (key !== undefined && area.w > 0 && area.h > 0) { state.hitAreas.set(key, area); }
            for (const [side, coordinate] of HOTSPOT_DIMENSIONS) {
                const value = area[coordinate] + 'px';
                if (h.style[side] !== value) { h.style[side] = value; }
            }
        }
    }

    const layoutDecorations = new Map();
    let layoutDecorationKeys = [];
    let gridDecorationKeys = [];

    function syncLayoutDecorations(activeDrag) {
        if (!el.layoutDecorations) { return; }
        const visible = new Set();
        for (const key of layoutDecorationKeys) {
            const widget = state.byPath.get(key);
            if (!widget) { continue; }
            visible.add(key);
            let node = layoutDecorations.get(key);
            if (!node) {
                node = elNew('div');
                layoutDecorations.set(key, node);
                el.layoutDecorations.appendChild(node);
            }
            const className = widget.spacer ? 'layout-spacer' + (widget.draftSpacer ? ' draft' : '')
                : 'layout-frame' + (widget.emptyLayout ? ' empty' : '');
            if (node.className !== className) { node.className = className; }
            if (widget.spacer) { node.dataset.spacer = widget.spacer; }
            else if (node.dataset.spacer) { delete node.dataset.spacer; }
            const position = activeDrag ? dragRectFor(activeDrag, key, widget) : widget;
            const layout = widget.layoutRect;
            const rect = widget.spacer || !layout || layout.w <= 0 || layout.h <= 0 ? position : {
                x: position.x + layout.x, y: position.y + layout.y,
                w: Math.max(1, layout.w + position.w - widget.w),
                h: Math.max(1, layout.h + position.h - widget.h),
            };
            const area = clippedRect({ ...rect, path: widget.path });
            // The source parent can be at its old location during a reparenting gesture.
            const shown = activeDrag && position !== widget ? rect : area;
            for (const [side, coordinate] of HOTSPOT_DIMENSIONS) {
                const value = shown[coordinate] + 'px';
                if (node.style[side] !== value) { node.style[side] = value; }
            }
        }
        for (const [key, node] of layoutDecorations) {
            if (!visible.has(key)) {
                el.layoutDecorations.removeChild(node);
                layoutDecorations.delete(key);
            }
        }
    }

    // ------------------------------------------------------------------- drag

    let drag = null;
    let pendingDrag = null;
    let suppressClick = false;
    let dragRequest = 0;
    let awaitingDrag = null;
    let visualDrag = null;
    let visualNudge = null;

    function canMoveOnCanvas(widget) {
        return !!widget?.path.length && !widget.internal && widget.visible !== false
            && (!widget.inLayout || !!widget.canReparent);
    }

    /** A pending press becomes a drag only after crossing the movement threshold. */
    function beginPendingDrag(e, w) {
        ensureFocus();
        if (e.shiftKey || e.button !== 0 || w.path.length === 0) { return; }
        pendingDrag = { w, x: e.clientX, y: e.clientY };
    }

    /**
     * Left button on a widget: decide whether this is "drag the widget" or "rubber band":
     *  - form background and fixed structural children -> rubber band.
     *  - layout items can be dragged across containers; their layout owns in-place positioning.
     *  - Shift / Ctrl held -> always rubber band, and additive.
     *  - any other widget -> drag it.
     * A press without movement is still a click, handled by the hotspot click.
     */
    function beginPointerDrag(e, w, movingLayout) {
        if (e.button !== 0 || state.paletteDrag || awaitingDrag) { return; }
        ensureFocus();
        const additive = e.shiftKey || e.ctrlKey || e.metaKey;
        const area = !movingLayout && w.layoutClass && !w.emptyLayout ? layoutBounds(w) : undefined;
        const point = area ? stagePoint(e) : undefined;
        const edge = 5 / state.zoom;
        const layoutInterior = area && point.x > area.x + edge && point.x < area.x + area.w - edge
            && point.y > area.y + edge && point.y < area.y + area.h - edge;
        // The unselected layout's interior starts a band. A selected layout can move from anywhere inside.
        if (additive || layoutInterior || !canMoveOnCanvas(w)) {
            beginBand(e, additive);
            // Do not let the stage entry point open a second one
            if (e.stopPropagation) { e.stopPropagation(); }
            return;
        }
        beginPendingDrag(e, w);
    }

    function startDrag(e, pathArr, mode, handle) {
        if (!pathArr || pathArr.length === 0 || awaitingDrag) { return; }
        const flat = state.byPath.get(pathKey(pathArr));
        if (!canMoveOnCanvas(flat) || (mode === 'resize' && flat.inLayout)) { return; }
        e.preventDefault();
        e.stopPropagation();
        clearHover();
        clearDragLayer();

        const parentPath = pathArr.slice(0, -1);
        const parent = parentPath.length ? state.byPath.get(pathKey(parentPath)) : null;
        drag = {
            request: ++dragRequest,
            path: pathArr,
            name: flat.name,
            members: mode === 'move'
                ? movableRoots([...state.selected].map(keyToPath)
                    .filter((p) => state.byPath.get(pathKey(p))?.visible !== false), true)
                    .map((p) => state.byPath.get(pathKey(p)))
                : [],
            mode,
            handle,
            startClientX: e.clientX,
            startClientY: e.clientY,
            rect0: { x: flat.x, y: flat.y, w: flat.w, h: flat.h },
            rect: { x: flat.x, y: flat.y, w: flat.w, h: flat.h },
            parent: parent
                ? { x: parent.x, y: parent.y, w: parent.w, h: parent.h }
                : { x: 0, y: 0, w: state.payload.width, h: state.payload.height },
            moved: false,
        };
        drag.snapContexts = new Map();
        drag.movingKeys = drag.members.map((widget) => pathKey(widget.path));
        drag.movingKeySet = new Set(drag.movingKeys);
        drag.needsDestination = drag.members.some((widget) => widget.inLayout);
        if (drag.members.length) {
            drag.bounds = {
                left: Math.min(...drag.members.map((w) => w.x)),
                top: Math.min(...drag.members.map((w) => w.y)),
                right: Math.max(...drag.members.map((w) => w.x + w.w)),
                bottom: Math.max(...drag.members.map((w) => w.y + w.h)),
            };
        }
        const cursor = mode === 'move' ? 'move' : getComputedStyle(e.currentTarget ?? e.target).cursor;
        document.body.style.setProperty('--qtui-drag-cursor', cursor || 'default');
        document.body.classList.add('dragging');
    }

    function resizeBy(r, handle, dx, dy) {
        if (handle.includes('w')) {
            const delta = Math.min(dx, r.w - 4);
            r.x += delta;
            r.w -= delta;
        } else if (handle.includes('e')) {
            r.w = Math.max(4, r.w + dx);
        }
        if (handle.includes('n')) {
            const delta = Math.min(dy, r.h - 4);
            r.y += delta;
            r.h -= delta;
        } else if (handle.includes('s')) {
            r.h = Math.max(4, r.h + dy);
        }
    }

    const SNAP_AXES = [
        { key: 'x', size: 'w', cross: 'y', extent: 'h', start: 'w', end: 'e' },
        { key: 'y', size: 'h', cross: 'x', extent: 'w', start: 'n', end: 's' },
    ];

    function seriesCenters(references, { key, size, cross, extent }) {
        const lanes = new Map();
        for (const { widget, visible } of references) {
            if (widget.spacer || widget[key] !== visible[key] || widget[size] !== visible[size]
                || widget[cross] !== visible[cross] || widget[extent] !== visible[extent]) { continue; }
            const lane = JSON.stringify([widget.cls, widget[cross], widget[extent], widget[size]]);
            if (!lanes.has(lane)) { lanes.set(lane, []); }
            lanes.get(lane).push(widget);
        }

        const centers = [];
        for (const siblings of lanes.values()) {
            siblings.sort((a, b) => a[key] - b[key]);
            for (let first = 0; first + 2 < siblings.length;) {
                const start = siblings[first];
                const pitch = siblings[first + 1][key] - start[key];
                if (pitch <= 0 || pitch > start[size] * 2) {
                    first++;
                    continue;
                }
                let last = first + 1;
                while (last + 1 < siblings.length && siblings[last + 1][key] - siblings[last][key] === pitch) {
                    last++;
                }
                if (last - first >= 2) {
                    centers.push({ series: true, edge: 0.5, pos: (start[key] + siblings[last][key] + start[size]) / 2,
                        start: start[cross], end: start[cross] + start[extent] });
                }
                first = last;
            }
        }
        return centers;
    }

    /** Cache visible reference geometry per destination until the drag ends. */
    function snapContexts(d) {
        const cacheKey = d.destination ? pathKey(d.destination.path) : null;
        const cached = d.snapContexts.get(cacheKey);
        if (cached) { return cached; }

        const groups = new Map();
        const add = (parent, widget) => {
            const key = pathKey(parent);
            if (!groups.has(key)) { groups.set(key, { parent, widgets: [] }); }
            groups.get(key).widgets.push(widget);
        };
        if (d.mode === 'resize') {
            add(d.path.slice(0, -1), d.rect0);
        } else {
            for (const widget of d.members) {
                add(d.destination?.path ?? widget.path.slice(0, -1), widget);
            }
        }

        const contexts = [];
        for (const [parentKey, { parent, widgets }] of groups) {
            const owner = state.byPath.get(parentKey);
            if (!owner) { continue; }
            const scope = clippedRect(owner);
            if (!scope.w || !scope.h) { continue; }

            const sources = widgets.slice();
            let bounds = widgets[0];
            if (widgets.length > 1) {
                const x = Math.min(...widgets.map((w) => w.x));
                const y = Math.min(...widgets.map((w) => w.y));
                bounds = { x, y, w: Math.max(...widgets.map((w) => w.x + w.w)) - x,
                    h: Math.max(...widgets.map((w) => w.y + w.h)) - y };
                sources.push(bounds);
            }
            const references = [{ widget: owner, visible: scope }];
            for (const [key, area] of state.hitAreas) {
                const w = state.byPath.get(key);
                if (!w || samePath(w.path, d.path) || d.movingKeySet?.has(key)
                    || w.path.length !== parent.length + 1 || !samePath(w.path.slice(0, -1), parent)) { continue; }
                references.push({ widget: w, visible: area });
            }
            const siblings = references.slice(1);
            const targets = SNAP_AXES.map((axis) => {
                const { key, size, cross, extent } = axis;
                const positions = references.flatMap(({ widget, visible }) => [0, 0.5, 1].map((edge) => ({
                    edge, owner: widget === owner, pos: widget[key] + edge * widget[size], start: visible[cross],
                    end: visible[cross] + visible[extent],
                })).filter(({ pos }) => pos >= visible[key] && pos <= visible[key] + visible[size]));
                if (d.mode === 'move') { positions.push(...seriesCenters(siblings, axis)); }
                return positions.sort((a, b) => a.pos - b.pos);
            });
            const marginReferences = d.mode === 'move' && !owner.laysOutChildren
                ? SNAP_AXES.map(({ key, size }) => {
                    const areas = siblings.filter(({ widget, visible }) =>
                        !widget.spacer && visible.w > 0 && visible.h > 0).map(({ visible }) => visible);
                    return [
                        areas.slice().sort((a, b) => a[key] - b[key]),
                        areas.sort((a, b) => (b[key] + b[size]) - (a[key] + a[size])),
                    ];
                }) : undefined;
            contexts.push({ sources, targets, scope, bounds, marginReferences });
        }
        d.snapContexts.set(cacheKey, contexts);
        return contexts;
    }

    function firstSnapAtOrAfter(targets, pos) {
        let low = 0;
        let high = targets.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (targets[mid].pos < pos) { low = mid + 1; }
            else { high = mid; }
        }
        return low;
    }

    function snapAxis(contexts, axisIndex, edges, offset, crossOffset, limits, threshold) {
        const axis = SNAP_AXES[axisIndex];
        let best;
        for (const { sources, targets, scope } of contexts) {
            const candidates = targets[axisIndex];
            for (const source of sources) {
                const from = source[axis.cross] + crossOffset;
                const to = from + source[axis.extent];
                for (const edge of edges) {
                    const origin = source[axis.key] + edge * source[axis.size];
                    const position = origin + offset;
                    const radius = (best?.distance ?? threshold) + 0.5;
                    for (let i = firstSnapAtOrAfter(candidates, position - radius);
                        i < candidates.length && candidates[i].pos <= position + radius; i++) {
                        const target = candidates[i];
                        const center = edge === 0.5 && target.edge === 0.5;
                        if (target.series && !center) { continue; }
                        const exactDelta = target.pos - origin;
                        // An odd/even size difference can leave the two nearest .ui positions
                        // equally close to the centre. Choose the one closer to the pointer.
                        const delta = center && !Number.isInteger(exactDelta)
                            ? (offset < exactDelta ? Math.floor(exactDelta) : Math.ceil(exactDelta)) : exactDelta;
                        if (!Number.isInteger(delta) || delta < limits[0] || delta > limits[1]) { continue; }
                        const distance = Math.abs(delta - offset);
                        if (distance > threshold) { continue; }
                        const rank = center && !target.owner ? Number(!target.series) : edge === target.edge ? 2 : 3;
                        const gap = Math.max(0, from - target.end, target.start - to);
                        if (best && (distance > best.distance || (distance === best.distance
                            && (rank > best.rank || (rank === best.rank && gap >= best.gap))))) { continue; }
                        best = { delta, distance, rank, gap, center, source, target, scope };
                    }
                }
            }
        }
        return best;
    }

    function snapMargin(contexts, axisIndex, offset, crossOffset, limits, threshold) {
        const { key, size, cross, extent } = SNAP_AXES[axisIndex];
        let best;
        for (const { scope, bounds, marginReferences } of contexts) {
            if (!marginReferences) { continue; }
            const low = scope[key];
            const high = low + scope[size];
            const crossFrom = bounds[cross] + crossOffset;
            const crossTo = crossFrom + bounds[extent];
            for (const [side, siblings] of marginReferences[axisIndex].entries()) {
                const reference = siblings.find((sibling) => {
                    if (sibling[cross] >= crossTo || sibling[cross] + sibling[extent] <= crossFrom) { return false; }
                    const first = sibling[key];
                    const last = first + sibling[size];
                    return side === 0 ? last <= high - (first - low) - bounds[size]
                        : low + (high - last) + bounds[size] <= first;
                });
                if (!reference) { continue; }
                const first = reference[key];
                const last = first + reference[size];
                const gap = side === 0 ? first - low : high - last;
                const start = side === 0 ? high - gap - bounds[size] : low + gap;
                const delta = start - bounds[key];
                const distance = Math.abs(delta - offset);
                if (gap <= 0 || !Number.isInteger(delta) || delta < limits[0] || delta > limits[1]
                    || distance > threshold || (best && distance >= best.distance)) { continue; }
                best = { delta, distance, margin: { low, high, gap, reference, bounds } };
            }
        }
        return best;
    }

    function snappedDrag(d, dx, dy, bypass, gridStep) {
        const offsets = [dx, dy];
        const lowerBound = gridStep === undefined ? -Infinity : 0;
        const min = [lowerBound, lowerBound];
        const max = [Infinity, Infinity];
        if (d.destination && d.bounds && !d.layoutDrop) {
            const { left, top, right, bottom } = d.bounds;
            const { x, y, w, h } = d.destination;
            if (right - left <= w) { min[0] = x - left; max[0] = x + w - right; }
            if (bottom - top <= h) { min[1] = y - top; max[1] = y + h - bottom; }
        } else if (d.mode === 'resize') {
            for (const [i, axis] of SNAP_AXES.entries()) {
                if (d.handle.includes(axis.start)) { max[i] = d.rect0[axis.size] - 4; }
                if (d.handle.includes(axis.end)) { min[i] = 4 - d.rect0[axis.size]; }
            }
        }
        const contexts = bypass || d.destination?.laysOutChildren ? [] : snapContexts(d);
        const requested = offsets.map((offset, i) => Math.max(min[i], Math.min(offset, max[i])));
        const extraGuides = [];
        const snaps = SNAP_AXES.map((axis, i) => {
            const edges = d.mode === 'move' ? [0, 0.5, 1]
                : d.handle.includes(axis.start) ? [0] : d.handle.includes(axis.end) ? [1] : [];
            const limits = [min[i], max[i]];
            const threshold = 5 / state.zoom;
            const crossOffset = d.mode === 'move' ? requested[1 - i] : 0;
            const alignment = snapAxis(contexts, i, edges, requested[i], crossOffset, limits, threshold);
            const margin = d.mode === 'move' ? snapMargin(contexts, i, requested[i], crossOffset, limits,
                alignment?.distance ?? threshold) : undefined;
            if (alignment?.center && margin) {
                if (alignment.delta === margin.delta) {
                    extraGuides.push([i, margin]);
                    return alignment;
                }
                if (alignment.distance === margin.distance) { return alignment; }
            }
            return margin ?? alignment;
        });
        const step = gridStep ?? 1;
        const applied = requested.map((offset, i) => snaps[i]?.delta ?? Math.round(offset / step) * step);
        const rect = { ...d.rect0 };
        if (d.mode === 'move') {
            rect.x += applied[0];
            rect.y += applied[1];
        } else {
            resizeBy(rect, d.handle, applied[0], applied[1]);
        }

        const guides = [];
        for (const [i, snap] of [...snaps.entries(), ...extraGuides]) {
            if (!snap) { continue; }
            const { key, cross, extent } = SNAP_AXES[i];
            if (snap.margin) {
                const { low, high, gap, bounds, reference } = snap.margin;
                const movingStart = bounds[cross] + applied[1 - i];
                const overlapStart = Math.max(movingStart, reference[cross]);
                const overlapEnd = Math.min(movingStart + bounds[extent], reference[cross] + reference[extent]);
                const middle = (overlapStart + overlapEnd) / 2;
                for (const [end, from, to] of [['start', low, low + gap], ['end', high - gap, high]]) {
                    guides.push({ id: `margin-${key}-${end}`, axis: key, pos: middle, from, to, margin: gap });
                }
                continue;
            }
            const source = d.mode === 'move' ? snap.source : rect;
            const origin = source[cross] + (d.mode === 'move' ? applied[1 - i] : 0);
            const padding = 6 / state.zoom;
            const from = Math.max(snap.scope[cross], Math.min(origin, snap.target.start) - padding);
            const to = Math.min(snap.scope[cross] + snap.scope[extent],
                Math.max(origin + source[extent], snap.target.end) + padding);
            guides.push({ axis: key, pos: snap.target.pos, from, to });
        }
        return { rect, guides };
    }

    const guideNodes = new Map();
    let dropOutline = null;
    let layoutMarker = null;
    let dropGrid = null;
    let dropGridTarget = null;

    function paintGuides(guides, destination, marker) {
        for (const [key, node] of guideNodes) {
            if (!guides.some((guide) => (guide.id ?? guide.axis) === key)) {
                el.guides.removeChild(node);
                guideNodes.delete(key);
            }
        }
        for (const g of guides) {
            const key = g.id ?? g.axis;
            const vertical = g.margin ? g.axis === 'y' : g.axis === 'x';
            let line = guideNodes.get(key);
            if (!line) {
                line = elNew('div', 'guide ' + (vertical ? 'guide-v' : 'guide-h')
                    + (g.margin ? ' margin-guide' : ''));
                guideNodes.set(key, line);
                el.guides.appendChild(line);
            }
            if (g.margin) { line.dataset.distance = g.margin * state.zoom >= 28 ? String(g.margin) : ''; }
            line.style.left = (vertical ? g.pos : g.from) + 'px';
            line.style.top = (vertical ? g.from : g.pos) + 'px';
            line.style[vertical ? 'height' : 'width'] = (g.to - g.from) + 'px';
        }
        if (destination) {
            if (!dropOutline) {
                dropOutline = elNew('div', 'reparent-target');
                el.guides.appendChild(dropOutline);
            }
            const rect = layoutBounds(destination);
            for (const [side, coordinate] of HOTSPOT_DIMENSIONS) {
                const value = rect[coordinate] + 'px';
                if (dropOutline.style[side] !== value) { dropOutline.style[side] = value; }
            }
        } else if (dropOutline) {
            el.guides.removeChild(dropOutline);
            dropOutline = null;
        }
        const gridTarget = destination?.layoutClass === 'QGridLayout' ? destination : null;
        if (gridTarget !== dropGridTarget) {
            if (dropGrid) { el.guides.removeChild(dropGrid); }
            dropGridTarget = gridTarget;
            dropGrid = gridTarget ? gridDropOverlay(gridTarget) : null;
            if (dropGrid) { el.guides.appendChild(dropGrid); }
        }
        if (marker) {
            if (!layoutMarker) {
                layoutMarker = elNew('div', 'layout-drop-marker');
                el.guides.appendChild(layoutMarker);
            }
            layoutMarker.dataset.kind = marker.kind;
            for (const [side, coordinate] of HOTSPOT_DIMENSIONS) {
                const value = marker[coordinate] + 'px';
                if (layoutMarker.style[side] !== value) { layoutMarker.style[side] = value; }
            }
        } else if (layoutMarker) {
            el.guides.removeChild(layoutMarker);
            layoutMarker = null;
        }
    }

    /** Show the parent-relative coordinates while dragging - the value that lands in the .ui */
    function showCoords(e) {
        if (!drag) { return; }
        const r = drag.rect;
        const parent = drag.destination ?? drag.parent;
        const lx = Math.round(r.x - parent.x);
        const ly = Math.round(r.y - parent.y);
        const text = drag.layoutDrop ? gridDropLabel(drag.destination, drag.layoutDrop.slot)
            || l10n('Place in {0}', drag.destination.layoutClass)
            : drag.destination ? l10n('Move into {0}', drag.destination.name) : `${lx}, ${ly}   ${Math.round(r.w)} × ${Math.round(r.h)}`;
        showDragLabel(e, text);
    }

    function showDragLabel(event, text, invalid = false) {
        const width = window.innerWidth || Infinity;
        const height = window.innerHeight || Infinity;
        const labelWidth = invalid ? 24 : text.length * 10 + 16;
        const flip = event.clientX + labelWidth + 14 > width && event.clientX > labelWidth + 14;
        document.body.classList.toggle('drop-invalid', invalid);
        el.coords.classList.toggle('drop-invalid', invalid);
        if (el.coords.textContent !== text) { el.coords.textContent = text; }
        el.coords.style.left = Math.max(8, event.clientX + (flip ? -14 : 14)) + 'px';
        el.coords.style.top = Math.max(8, Math.min(event.clientY + 14, height - 32)) + 'px';
        el.coords.style.transform = flip ? 'translateX(-100%)' : '';
        el.coords.hidden = false;
    }

    function hideDragLabel() {
        el.coords.hidden = true;
        document.body.classList.remove('drop-invalid');
    }

    function dragUpdates(d) {
        if (d.mode === 'resize' || (d.members.length === 1 && samePath(d.path, d.members[0].path))) {
            return { path: d.path, name: d.name, rect: rectStr(d.rect) };
        }
        const dx = d.rect.x - d.rect0.x;
        const dy = d.rect.y - d.rect0.y;
        return {
            moves: d.members.map((w) => ({
                path: w.path,
                name: w.name,
                rect: rectStr({ x: w.x + dx, y: w.y + dy, w: w.w, h: w.h }),
            })),
        };
    }

    function dragRectFor(d, key, widget) {
        if (d.mode === 'resize' && samePath(widget.path, d.path)) { return d.rect; }
        const moved = d.movingKeySet.has(key)
            || QtUiTree.ancestorsOf(widget.path).some((parent) => d.movingKeySet.has(parent));
        return moved
            ? { x: widget.x + d.rect.x - d.rect0.x, y: widget.y + d.rect.y - d.rect0.y, w: widget.w, h: widget.h }
            : widget;
    }

    function moveDragDecorations(d) {
        for (const box of el.markers.children) {
            const w = state.byPath.get(box.dataset.key);
            if (!w) { continue; }
            const rect = dragRectFor(d, box.dataset.key, w);
            box.style.left = rect.x + 'px';
            box.style.top = rect.y + 'px';
            box.style.width = rect.w + 'px';
            box.style.height = rect.h + 'px';
        }
        positionPageControls(d);
        syncLayoutDecorations(d);
    }

    function clearDragLayer() {
        visualDrag = null;
        el.dragLayer.textContent = '';
    }

    function finishDragVisuals(d) {
        // Keep the moving image visible until the final Qt frame is decoded.
        const clear = () => { if (visualDrag === d) { clearDragLayer(); } };
        if (el.shot.decode) { void el.shot.decode().then(clear, clear); }
        else { clear(); }
    }

    function previewSprites(container, widgets, png) {
        const source = png ? 'data:image/png;base64,' + png : el.shot.src;
        return widgets.map((widget) => {
            const layer = elNew('div', 'drag-sprite');
            layer.dataset.key = pathKey(widget.path);
            const crop = elNew('img');
            crop.alt = '';
            crop.src = source;
            crop.style.width = state.payload.width + 'px';
            crop.style.height = state.payload.height + 'px';
            crop.style.clipPath = `inset(${widget.y}px ${state.payload.width - widget.x - widget.w}px `
                + `${state.payload.height - widget.y - widget.h}px ${widget.x}px)`;
            layer.appendChild(crop);
            container.appendChild(layer);
            return { widget, layer, image: crop, cropped: true };
        });
    }

    function positionSprite(sprite, rect, crossParent = false) {
        const { widget, layer, image, cropped } = sprite;
        layer.style.width = rect.w + 'px';
        layer.style.height = rect.h + 'px';
        layer.style.transform = 'translate3d(' + rect.x + 'px, ' + rect.y + 'px, 0)';
        const clip = crossParent ? rect : clippedRect({ ...rect, path: widget.path });
        layer.style.clipPath = 'inset(' + (clip.y - rect.y) + 'px '
            + Math.max(0, rect.x + rect.w - clip.x - clip.w) + 'px '
            + Math.max(0, rect.y + rect.h - clip.y - clip.h) + 'px ' + (clip.x - rect.x) + 'px)';
        image.style.transform = cropped ? `translate(${-widget.x}px, ${-widget.y}px)` : '';
    }

    function requestResizeFrame(d) {
        if (drag !== d || !d.sprites.length || d.capturePending || d.resizeTimer
            || (d.captureRect && rectStr(d.captureRect) === rectStr(d.rect))) { return; }
        const request = () => {
            d.resizeTimer = undefined;
            if (drag !== d || (d.captureRect && rectStr(d.captureRect) === rectStr(d.rect))) { return; }
            d.captureRect = d.rect;
            d.capturePending = true;
            vscode.postMessage({ type: 'dragCapture', request: d.request, ...dragUpdates(d),
                resize: true, spriteOnly: !!d.backdrop });
        };
        if (!d.captureRect) { request(); }
        else { d.resizeTimer = setTimeout(request, 60); }
    }

    function createDragVisuals(d) {
        visualDrag = d;
        d.container = el.dragLayer;
        const widgets = d.mode === 'resize' ? [state.byPath.get(pathKey(d.path))] : d.members;
        // Spacers follow the pointer in the layout decoration layer.
        const paths = new Set(widgets.filter((w) => !w.spacer).map((w) => pathKey(w.path)));
        d.sprites = previewSprites(d.container, [...state.byPath.values()].filter((w) => paths.has(pathKey(w.path))));
        if (d.mode === 'resize') {
            for (const sprite of d.sprites) { positionSprite(sprite, d.rect0); }
        }
        if (d.mode === 'move' && !widgets.some((widget) => widget.spacer)) {
            vscode.postMessage({ type: 'dragCapture', request: d.request, ...dragUpdates(d) });
        }
    }

    function paintDragVisuals(d) {
        if (!d.sprites) { createDragVisuals(d); }
        if (d.mode === 'resize') {
            // The outline follows the pointer. Keep each bitmap at the geometry Qt painted.
            requestResizeFrame(d);
            return;
        }
        for (const sprite of d.sprites) {
            const widget = sprite.widget;
            positionSprite(sprite, {
                x: widget.x + d.rect.x - d.rect0.x,
                y: widget.y + d.rect.y - d.rect0.y,
                w: widget.w, h: widget.h,
            }, true);
        }
    }

    function clearNudgeLayer() {
        visualNudge = null;
        el.nudgeLayer.textContent = '';
    }

    function finishNudgeVisuals() {
        const visual = visualNudge;
        if (!visual) { return; }
        const clear = () => {
            if (visualNudge === visual && !state.pendingNudges.length) { clearNudgeLayer(); }
        };
        if (el.shot.decode) { void el.shot.decode().then(clear, clear); }
        else { clear(); }
    }

    function paintNudgeVisuals() {
        const paths = new Set(state.pendingNudges.flatMap((pending) => pending.paths.map(pathKey)));
        const widgets = (state.payload.widgets || []).filter((w) =>
            paths.has(pathKey(w.path)) && !w.internal && w.visible !== false && w.w > 0 && w.h > 0);
        if (!widgets.length) { clearNudgeLayer(); return; }
        const key = JSON.stringify(widgets.map((w) => [pathKey(w.path), w.name, w.w, w.h]));
        if (visualNudge?.key !== key) {
            clearNudgeLayer();
            visualNudge = {
                key, request: ++dragRequest, container: el.nudgeLayer,
                sprites: previewSprites(el.nudgeLayer, widgets, state.payload.png),
            };
            vscode.postMessage({
                type: 'dragCapture', request: visualNudge.request,
                moves: widgets.map((w) => ({ path: w.path, name: w.name, rect: rectStr(w) })),
            });
        }
        for (const sprite of visualNudge.sprites) {
            const widget = state.byPath.get(pathKey(sprite.widget.path));
            if (widget) { positionSprite(sprite, widget); }
        }
    }

    async function applyDragCapture(msg) {
        const visual = [visualDrag, visualNudge].find((item) => item?.request === msg.request);
        if (!visual?.sprites?.length || (visual.mode === 'resize' && drag !== visual)) { return; }
        try {
            if ((!msg.png && !visual.backdrop) || !msg.dragImages) { return; }
            const backdrop = msg.png ? elNew('img', 'drag-backdrop') : undefined;
            if (backdrop) {
                backdrop.alt = '';
                backdrop.src = 'data:image/png;base64,' + msg.png;
            }
            const images = visual.sprites.map(({ widget }) => {
                const png = msg.dragImages[widget.name];
                if (!png) { return null; }
                const img = elNew('img', 'drag-widget-image');
                img.alt = '';
                img.src = 'data:image/png;base64,' + png;
                return img;
            });
            if (images.some((img) => !img)) { return; }
            await Promise.all((backdrop ? [backdrop, ...images] : images).map((img) => img.decode?.()));
            if ((visualDrag !== visual && visualNudge !== visual)
                || (visual.mode === 'resize' && drag !== visual)) { return; }
            if (backdrop) {
                if (visual.backdrop) { visual.container.removeChild(visual.backdrop); }
                visual.container.insertBefore(backdrop, visual.container.firstChild);
                visual.backdrop = backdrop;
            }
            visual.sprites.forEach((sprite, i) => {
                const size = msg.dragImageSizes?.[sprite.widget.name];
                const width = size?.w ?? (visual.mode === 'resize' ? visual.captureRect.w : sprite.widget.w);
                const height = size?.h ?? (visual.mode === 'resize' ? visual.captureRect.h : sprite.widget.h);
                images[i].width = width;
                images[i].height = height;
                sprite.layer.removeChild(sprite.image);
                sprite.layer.appendChild(images[i]);
                sprite.image = images[i];
                sprite.cropped = false;
                if (visual.mode === 'resize') {
                    const { x, y } = visual.captureRect;
                    positionSprite(sprite, { x, y, w: width, h: height });
                }
            });
        } catch {
            // Keep the previous frame if Chromium could not decode a preview image.
        } finally {
            if (visual.mode === 'resize') {
                visual.capturePending = false;
                requestResizeFrame(visual);
            }
        }
    }

    window.addEventListener('mousemove', (e) => {
        // The button is already released (outside the webview) -> finish this drag first
        if (e.buttons === 0 && (drag || pendingDrag)) {
            if (drag && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) { updateDrag(e); }
            endDrag(true);
        }
        // Rubber band running: only update the rect and the preview, never the drag
        if (band) {
            if (e.buttons === 0) { endBand(true); } else { updateBand(e); }
            return;
        }
        if (pendingDrag && !drag) {
            // below the threshold: still a click
            if (Math.abs(e.clientX - pendingDrag.x) <= 3 && Math.abs(e.clientY - pendingDrag.y) <= 3) {
                return;
            }
            const pd = pendingDrag;
            pendingDrag = null;
            if (state.selected.has(pathKey(pd.w.path))) {
                state.primary = pd.w.path;
                paintSelection();
            } else {
                pick(pd.w.path, false);
            }
            startDrag({ clientX: pd.x, clientY: pd.y, preventDefault() { }, stopPropagation() { } },
                pd.w.path, 'move', null);
            // no return: this move must count too, otherwise the first one is lost
        }
        if (drag) { updateDrag(e); }
    });

    for (const [type, bypass] of [['keydown', true], ['keyup', false]]) {
        window.addEventListener(type, (e) => {
            if (e.key === 'Alt' && !e.repeat && drag?.pointer) {
                updateDrag({ ...drag.pointer, altKey: bypass });
            }
        });
    }

    function updateDrag(e) {
        drag.pointer = { clientX: e.clientX, clientY: e.clientY };
        const dx = (e.clientX - drag.startClientX) / state.zoom;
        const dy = (e.clientY - drag.startClientY) / state.zoom;
        if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) { drag.moved = true; }

        const isMove = drag.mode === 'move' && drag.moved && !!drag.bounds;
        const point = isMove ? pointInForm(e) : null;
        const includesDraft = drag.members.some((w) => w.draftSpacer);
        const includesLayoutSpacer = drag.members.some((w) => w.spacer && w.inLayout);
        let target = point ? containerAt(point, drag.movingKeys) : null;
        if (target?.acceptsDrop && !target.layoutItems && target.path.length) {
            const parent = state.byPath.get(pathKey(target.path.slice(0, -1)));
            if (parent?.layoutItems && drag.members.some((w) => w.layoutItemIndex !== undefined
                && samePath(w.path.slice(0, -1), parent.path))) { target = parent; }
        }
        drag.layoutDrop = target?.layoutItems && (!includesDraft || drag.members.length === 1)
            ? layoutDropAt(target, point, drag.members) : null;
        const changedParent = target && drag.members.some((w) => !samePath(w.path.slice(0, -1), target.path));
        const freeDrop = target?.acceptsDrop && !target.laysOutChildren && changedParent
            && (!(includesDraft || includesLayoutSpacer) || drag.members.every((w) => w.spacer));
        drag.destination = drag.layoutDrop || freeDrop ? target : null;
        drag.invalidDrop = isMove && !drag.destination
            && (!point || drag.needsDestination || target?.laysOutChildren || (includesDraft && changedParent));
        if (drag.invalidDrop) {
            drag.rect = drag.rect0;
            paintGuides([], target?.layoutClass === 'QGridLayout' ? target : undefined);
            moveDragDecorations(drag);
            if (drag.sprites) { clearDragLayer(); drag.sprites = null; }
            showDragLabel(e, '', true);
            return;
        }
        const snapped = snappedDrag(drag, dx, dy, e.altKey);
        drag.rect = snapped.rect;
        paintGuides(snapped.guides, drag.destination, drag.layoutDrop?.marker);
        moveDragDecorations(drag);
        if (drag.moved) { paintDragVisuals(drag); }
        showCoords(e);
    }

    /** End a drag: commit=true writes it, false drops it */
    function endDrag(commit) {
        pendingDrag = null;
        if (!drag) { return false; }
        const d = drag;
        drag = null;
        clearTimeout(d.resizeTimer);
        document.body.classList.remove('dragging');
        hideDragLabel();
        paintGuides([]);
        if (commit && d.moved) {
            suppressClick = true;
            setTimeout(() => { suppressClick = false; }, 0);
        }
        if (commit && d.moved && (d.destination || rectStr(d.rect) !== rectStr(d.rect0))) {
            awaitingDrag = d;
            vscode.postMessage({
                type: 'dragCommit', request: d.request, ...dragUpdates(d),
                ...(d.destination ? { destination: d.destination.path, destinationName: d.destination.name } : {}),
                ...(d.layoutDrop ? { layoutSlot: d.layoutDrop.slot } : {}),
            });
        } else {
            restoreDragPreview();
        }
        return true;
    }

    function restoreDragPreview() {
        awaitingDrag = null;
        clearDragLayer();
        const deferred = state.deferredPayload;
        state.deferredPayload = null;
        if (deferred) { onRender(deferred); }
        else {
            paintSelection();
            positionPageControls();
            syncLayoutDecorations();
        }
    }

    window.addEventListener('mouseup', (e) => {
        if (Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
            if (band) { updateBand(e); }
            if (drag) { updateDrag(e); }
        }
        endBand(true);
        endDrag(true);
    });

    window.addEventListener('mousedown', (e) => {
        if (!menuEl?.contains(e.target) && !submenuEl?.contains(e.target)) { hideMenu(); }
        if (itemDlg && !itemDlg.card.contains(e.target)) { closeItemDialog(); }
    }, true);
    window.addEventListener('blur', () => {
        hideMenu();
        closeItemDialog();
    });

    // Right click: select the deepest widget on the canvas, then open the menu
    // The whole webview suppresses the native cut/copy/paste menu
    document.addEventListener('contextmenu', (e) => {
        if (e.preventDefault) { e.preventDefault(); }
    }, true);

    el.stage.addEventListener('contextmenu', (e) => {
        if (e.preventDefault) { e.preventDefault(); }
        if (e.stopPropagation) { e.stopPropagation(); }
        if (state.paletteDrag) { setPaletteDrag(null); return; }
        const point = stagePoint(e);
        const root = state.byPath.get('');
        const hit = widgetAt(point.x, point.y);
        const w = canvasSelectionTarget(hit) ?? (root?.pages || root?.acceptsDrop ? root : undefined);
        if (!w) { hideMenu(); return; }
        const k = pathKey(w.path);
        if (!state.selected.has(k)) {
            pick(w.path, false);
        } else if (state.primary && pathKey(state.primary) !== k) {
            // already part of the multi-selection: keep the whole group for "delete N"
            state.primary = w.path;
            paintSelection();
        }
        requestMenu(e.clientX, e.clientY, w.path, undefined, undefined, pointInForm(e));
    });

    // Hover highlight / HUD: computed once for the whole canvas to avoid :hover flicker
    el.stage.addEventListener('mousemove', hoverAt);
    el.stage.addEventListener('mouseleave', clearHover);

    // Qt pastes a clipboard widget at the mouse, so keep the form point of the pointer. Off the
    // canvas (tree, property panel, outside the form) pointInForm() yields null: a stale point is
    // never used, the host then decides where the copy goes.
    window.addEventListener('mousemove', (e) => { state.canvasPointer = pointInForm(e); });
    document.addEventListener('mouseleave', () => { state.canvasPointer = null; });

    // Fallback: releasing outside the webview (for example over the terminal panel) means the
    // iframe never sees mouseup and the drag sticks, swallowing every arrow key. These fix that.
    window.addEventListener('blur', () => { endBand(false); endDrag(false); });
    document.addEventListener('mouseleave', () => { endBand(true); endDrag(true); });

    // ----------------------------------------------------------- rubber band
    //
    // Press the left button on empty canvas and drag a rectangle -> select the widgets it
    // touches (like Designer: touching counts). Shift / Ctrl adds to the selection.
    //
    // Two entry points: mousedown on a widget hotspot (see beginPointerDrag, used by the form
    // background and by widgets inside a layout) and the canvas itself (where no hotspot covers).

    let band = null;

    /** Client coordinates -> canvas coordinates (zoom already divided out) */
    function stagePoint(e) {
        const rect = el.stage.getBoundingClientRect();
        const z = state.zoom || 1;
        return { x: (e.clientX - rect.left) / z, y: (e.clientY - rect.top) / z };
    }

    /** Widgets in the rect that are "visible and selectable" (no root / internals / hidden pages) */
    function bandHits(left, top, w, h) {
        const out = [];
        for (const [key, item] of state.hitAreas) {
            if (key && item.x < left + w && item.x + item.w > left
                && item.y < top + h && item.y + item.h > top) {
                out.push({ key, path: state.byPath.get(key).path });
            }
        }
        if (!out.some(({ key }) => state.byPath.get(key)?.layoutClass)) { return out; }
        const ancestors = new Set(out.flatMap(({ path }) => QtUiTree.ancestorsOf(path)));
        // The container's rectangle covers its children. Counting it as a hit would make actions
        // operate on the whole layout even when the box was drawn just around a few children.
        return out.filter(({ key }) => !ancestors.has(key) || !state.byPath.get(key)?.layoutClass);
    }

    /** Rubber band preview: outline the widgets that would be selected, commit on release */
    function paintBandHover(hits) {
        const sig = hits.map((h) => h.key).join('|');
        if (sig === state.bandHoverSig) { return; }
        state.bandHoverSig = sig;
        state.bandHover = hits.map((h) => h.key);
        if (el.status) {
            el.status.textContent = hits.length ? l10n('Rubber band: {0} widgets', hits.length) : '';
        }
        paintSelection();
    }

    function beginBand(e, additive) {
        const p = stagePoint(e);
        band = { x0: p.x, y0: p.y, x: p.x, y: p.y, additive: !!additive, moved: false };
        // Do not show it before the drag starts, otherwise a click flashes a box
        el.band.hidden = true;
        el.band.style.left = p.x + 'px';
        el.band.style.top = p.y + 'px';
        el.band.style.width = '0px';
        el.band.style.height = '0px';
        clearHover();
        document.body.classList.add('banding');
    }

    function updateBand(e) {
        if (!band) { return; }
        const p = stagePoint(e);
        band.x = p.x;
        band.y = p.y;
        if (!band.moved && Math.abs(p.x - band.x0) * state.zoom <= 3 && Math.abs(p.y - band.y0) * state.zoom <= 3) {
            return;
        }
        band.moved = true;
        const left = Math.min(band.x0, band.x);
        const top = Math.min(band.y0, band.y);
        const w = Math.abs(band.x - band.x0);
        const h = Math.abs(band.y - band.y0);
        el.band.hidden = false;
        el.band.style.left = left + 'px';
        el.band.style.top = top + 'px';
        el.band.style.width = w + 'px';
        el.band.style.height = h + 'px';
        paintBandHover(bandHits(left, top, w, h));
    }

    /** End the rubber band: commit=true applies it, false drops it */
    function endBand(commit) {
        if (!band) { return false; }
        const b = band;
        band = null;
        el.band.hidden = true;
        document.body.classList.remove('banding');
        if (el.status) { el.status.textContent = ''; }
        if (state.bandHover.length || state.bandHoverSig !== null) {
            state.bandHover = [];
            state.bandHoverSig = null;
            paintSelection();
        }
        if (!commit || !b.moved) { return false; }

        const left = Math.min(b.x0, b.x);
        const top = Math.min(b.y0, b.y);
        const w = Math.abs(b.x - b.x0);
        const h = Math.abs(b.y - b.y0);
        const hits = bandHits(left, top, w, h);
        if (!b.additive) { state.selected.clear(); }
        let primary = null;
        for (const hit of hits) {
            state.selected.add(hit.key);
            primary = hit.path;
        }
        if (primary) { state.primary = primary; }
        if (state.selected.size === 0) {
            resetSelection();
        } else {
            paintSelection();
            updateAlignBar();
            revealInTree([...state.selected].map(keyToPath));
            requestSelection();
        }
        // The browser sends one more click after mouseup, do not let it change the selection
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 0);
        return true;
    }

    // The canvas itself (where no hotspot covers) can start a rubber band too
    el.stage.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || state.paletteDrag || band) { return; }
        const t = e.target;
        if (t && t.classList
            && (t.classList.contains('hotspot') || t.classList.contains('handle'))) {
            return;
        }
        e.preventDefault();
        beginBand(e, e.shiftKey || e.ctrlKey || e.metaKey);
    });

    // ------------------------------------------------------------- properties

    function fmtGeom(g) {
        return `${g.x}, ${g.y}  ${g.w}×${g.h}`;
    }

    /** Update the "position" row in place (it changes every frame while nudging) */
    function patchPosRow() {
        if (state.selected.size !== 1) { return; }
        const w = state.byPath.get([...state.selected][0]);
        if (!w) { return; }
        if (state.posNode) {
            const text = fmtGeom({ x: w.x, y: w.y, w: w.w, h: w.h });
            if (state.posNode.textContent !== text) { state.posNode.textContent = text; }
        }
        patchLayoutSpacing(w);
    }

    function patchLayoutSpacing(widget) {
        const note = state.layoutSpacingNote;
        if (!note) { return; }
        const horizontal = widget.layoutClass === 'QHBoxLayout';
        const axis = horizontal ? 'x' : 'y';
        const size = horizontal ? 'w' : 'h';
        const contents = widget.layoutContentsRect;
        const spacing = widget.layoutSpacing;
        const lines = [];
        if (contents && spacing >= 0 && (horizontal || widget.layoutClass === 'QVBoxLayout')) {
            const items = (widget.layoutItems ?? []).map((item) => item.rect)
                .filter((rect) => rect?.[size] > 0).sort((a, b) => a[axis] - b[axis]);
            if (items.length) {
                const origin = widget[axis] + contents[axis];
                const before = Math.max(0, items[0][axis] - origin);
                let end = items[0][axis] + items[0][size];
                let minGap = Infinity;
                let maxGap = 0;
                for (const item of items.slice(1)) {
                    const gap = Math.max(0, item[axis] - end);
                    minGap = Math.min(minGap, gap);
                    maxGap = Math.max(maxGap, gap);
                    end = Math.max(end, item[axis] + item[size]);
                }
                if (items.length > 1 && (minGap !== spacing || maxGap !== spacing)) {
                    lines.push(l10n('Rendered gap between items: {0} px',
                        minGap === maxGap ? String(minGap) : minGap + '–' + maxGap));
                }
                const after = Math.max(0, origin + contents[size] - end);
                if (before || after) {
                    lines.push(l10n(horizontal ? 'Free space inside horizontal margins (left / right): {0} / {1} px'
                        : 'Free space inside vertical margins (top / bottom): {0} / {1} px', before, after));
                }
            }
        }
        const text = lines.join('\n');
        if (note.textContent !== text) { note.textContent = text; }
        note.hidden = !text;
    }

    /** Structural signature of a property row: same name/type/editable/options/group -> no rebuild */
    function propSigOf(scope, rows, items) {
        return JSON.stringify([scope, rows.map((r) => [
            r.name, r.kind, r.editable, r.disabled, r.options, r.declaringClass, r.declared !== undefined,
            r.parent, r.expandable, r.min, r.max, r.layoutName, r.gridItem, r.multiline,
            r.editor, r.editorDialog, r.propSig,
        ]), items?.map((i) => i.text)]);
    }

    function usePropGroupScope(scope) {
        if (state.propGroupScope === scope) { return; }
        state.propGroupScope = scope;
        state.closedPropGroups.clear();
        state.openCompoundProps.clear();
    }

    function resourcePathForRow(row) {
        if (row.mixed) { return; }
        if (row.resourcePath) { return row.resourcePath; }
        if ((row.kind === 'iconset' && !row.expandable && row.field !== 'theme') || row.kind === 'pixmap'
            || (row.kind === 'string' && /sprite/i.test(row.name))) { return row.value; }
    }

    function updateResourceHint(controls) {
        const path = controls.resourcePath?.trim();
        const missing = state.missingImageResources?.has(path)
            && (controls.node.value === undefined || controls.node.value === controls.editorValue);
        if (missing && !controls.resourceHint) {
            controls.resourceHint = elNew('div', 'prop-resource-hint');
            controls.wrap.appendChild(controls.resourceHint);
        }
        if (controls.resourceHint) {
            controls.resourceHint.hidden = !missing;
            if (missing) {
                controls.resourceHint.textContent = l10n('Resource not found in the preview: {0}. Check the path or include its resource bundle.', path);
            }
        }
    }

    /** Structure unchanged: only write the values back into the existing inputs/selects */
    function patchPropValues(rows) {
        for (const row of rows) {
            const controls = state.propNodes.get(row.name);
            if (!controls) { continue; }
            const { node, reset, wrap, nameEl } = controls;
            wrap.classList.toggle('prop-modified', !!row.modified);
            if (nameEl) { nameEl.title = propTitle(row); }
            reset.hidden = !row.resettable;
            const mixed = !!row.mixed;
            if (node.updateEditorValue) {
                if (controls.editorValue !== row.value && !node.contains?.(document.activeElement)) { node.updateEditorValue(row.value); }
            } else if (node.type === 'checkbox') {
                node.checked = !mixed && String(row.value).toLowerCase() === 'true';
                node.indeterminate = mixed;
            } else if (node.tagName === 'SELECT') {
                node.value = mixed ? '' : String(row.value);
            } else if (node.tagName === 'INPUT' || node.tagName === 'TEXTAREA') {
                const active = document.activeElement;
                if (active !== node) { node.value = mixed ? '' : propInputValue(row); }
                node.placeholder = mixed ? l10n('(multiple values)') : '';
            } else {
                node.textContent = mixed ? l10n('(multiple values)') : (row.value === '' ? '—' : row.value);
                node.title = row.value;
            }
            controls.resourcePath = resourcePathForRow(row);
            controls.editorValue = row.value;
            if (controls.resourcePath || controls.resourceHint) { updateResourceHint(controls); }
        }
    }

    /** Search term changed: redraw the property table from the last response */
    function refreshProps() {
        state.propsSig = null;
        if (state.lastMany) { onSelectMany(state.lastMany); }
        else if (state.lastProps) { onSelect(state.lastProps); }
    }

    function onSelect(msg) {
        state.lastProps = msg;
        state.lastMany = null;
        syncItemDialog(msg);
        // The top-bar align buttons follow the value (with an unchanged structure the panel
        // only patches values and never reaches renderProps, so refresh them here)
        updateTextAlignBar();
        const rows = msg.props || [];
        const scope = JSON.stringify([msg.path, msg.info?.name, msg.info?.cls]);
        usePropGroupScope(scope);
        const sig = propSigOf(scope, rows, msg.items);
        if (sig === state.propsSig && el.props.children.length > 0) {
            patchPropValues(rows);
            patchPosRow();
            return;
        }
        state.propsSig = sig;
        el.props.textContent = '';
        renderProps(msg);
    }

    function infoBlock(rows) {
        const block = elNew('div', 'info-block');
        for (const [label, value] of rows) {
            const d = elNew('div');
            d.appendChild(elNew('span', 'k', label + '：'));
            d.appendChild(document.createTextNode(String(value)));
            block.appendChild(d);
        }
        return block;
    }

    function renderProps(msg) {
        const info = msg.info || {};
        state.propNodes = new Map();
        state.posNode = null;
        const block = elNew('div', 'info-block');
        const addInfo = (label, value) => {
            const d = elNew('div');
            d.appendChild(elNew('span', 'k', label + '：'));
            const t = document.createTextNode(String(value));
            d.appendChild(t);
            block.appendChild(d);
            return t;
        };
        addInfo(l10n('Class'), info.declaredClass
            ? info.declaredClass + l10n('(rendered as {0})', info.cls) : info.cls);
        if (info.name) { addInfo(l10n('Object name'), info.name); }
        if (info.geometry) { state.posNode = addInfo(l10n('Position'), fmtGeom(info.geometry)); }
        if (info.sizeHint) { addInfo('sizeHint', `${info.sizeHint.w}×${info.sizeHint.h}`); }
        el.props.appendChild(block);

        if (info.line) {
            const d = elNew('div');
            d.appendChild(elNew('span', 'k', l10n('Source: ')));
            const a = elNew('a', null, l10n('Line {0} ↗', info.line));
            a.addEventListener('click', () => vscode.postMessage({ type: 'reveal', path: msg.path }));
            d.appendChild(a);
            el.props.lastChild.appendChild(d);
        }

        el.propFor.textContent = info.name || info.cls || '';

        appendPropRows(msg.props || [], msg.path, null);
        patchPosRow();
    }

    /**
     * Item editing for list widgets (QComboBox / QListWidget).
     *
     * The entry point is "Edit items..." in the context menu; the dialog is drawn inside the
     * webview (VS Code gives extensions no system dialog API). In the .ui the items are `<item>`
     * children of the widget, so only "actions" are sent (text/add/remove/reorder) and the
     * extension writes them back with a minimal diff - icons and other item properties survive.
     */
    /** One item row: text input + up / down / delete */
    function itemRow(pathArr, it, i, count) {
        const row = elNew('div', 'item-row');
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'item-text';
        inp.value = it.text;
        inp.placeholder = l10n('(empty)');
        inp.title = l10n('Item #{0}', i + 1);
        let last = it.text;
        const commit = () => {
            if (inp.value === last) { return; }
            last = inp.value;
            vscode.postMessage({
                type: 'itemOp', path: pathArr, op: 'text', index: i, text: inp.value,
            });
        };
        // change also fires on blur, `last` blocks the duplicate submit
        inp.addEventListener('change', commit);
        inp.addEventListener('blur', commit);
        inp.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') { commit(); inp.blur(); }
            if (e.key === 'Escape') { inp.value = last; inp.blur(); }
        });
        row.appendChild(inp);

        const btn = (text, title, act, extra, disabled) => {
            const b = elNew('button', 'item-btn', text);
            b.title = title;
            b.disabled = !!disabled;
            b.addEventListener('click', (e) => {
                e.stopPropagation();
                vscode.postMessage({ type: 'itemOp', path: pathArr, op: act, ...extra });
            });
            row.appendChild(b);
        };
        btn('↑', l10n('Move up'), 'move', { index: i, to: i - 1 }, i === 0);
        btn('↓', l10n('Move down'), 'move', { index: i, to: i + 1 }, i === count - 1);
        btn('×', l10n('Delete this item'), 'remove', { index: i });
        return row;
    }

    function itemList(pathArr, items) {
        const list = elNew('div', 'item-list');
        items.forEach((it, i) => list.appendChild(itemRow(pathArr, it, i, items.length)));
        return list;
    }

    function itemAddButton(pathArr) {
        const add = elNew('button', 'item-add', l10n('+ Add item'));
        add.title = l10n('Append an item');
        add.addEventListener('click', (e) => {
            e.stopPropagation();
            vscode.postMessage({ type: 'itemOp', path: pathArr, op: 'add', text: '' });
        });
        return add;
    }

    // --------------------------------------------------------- items dialog
    //
    // The sidebar is too narrow for many items, so the editor opens in a modal layer that the
    // webview draws itself. Edits apply immediately: every action sends itemOp, the extension
    // writes and pushes the list back; the dialog rebuilds when the structure changed.

    let itemDlg = null;

    function itemSig(items) {
        return items.map((i) => i.text).join('\u0001');
    }

    function closeItemDialog() {
        if (!itemDlg) { return false; }
        const root = itemDlg.root;
        if (root.parentNode && root.parentNode.removeChild) {
            root.parentNode.removeChild(root);
        }
        itemDlg = null;
        return true;
    }

    function renderItemDialog(focusLast) {
        if (!itemDlg) { return; }
        const body = itemDlg.body;
        body.textContent = '';
        if (itemDlg.matrix) {
            renderItemMatrix(body, itemDlg.path, itemDlg.matrix);
            return;
        }
        body.appendChild(itemList(itemDlg.path, itemDlg.items));
        body.appendChild(itemAddButton(itemDlg.path));
        if (focusLast) {
            const list = body.children[0];
            const lastRow = list && list.children[list.children.length - 1];
            const inp = lastRow && lastRow.children[0];
            if (inp && inp.focus) { inp.focus(); }
        }
    }

    function renderItemMatrix(body, path, matrix) {
        const widgetName = state.byPath.get(pathKey(path))?.name;
        const send = (action, itemPath, column, text = '') =>
            vscode.postMessage({ type: 'itemOp', op: 'matrix', path, widgetName, action, itemPath, column, text });
        const field = (value, label, action, itemPath, column) => {
            const input = elNew('input', 'item-text');
            input.type = 'text';
            input.value = value;
            input.setAttribute('aria-label', label);
            let previous = value;
            input.addEventListener('change', () => {
                if (input.value === previous) { return; }
                previous = input.value;
                send(action, itemPath, column, input.value);
            });
            input.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === 'Escape') {
                    event.stopPropagation();
                    if (event.key === 'Escape') { input.value = previous; }
                    input.blur();
                }
            });
            return input;
        };
        const action = (label, id, itemPath = [], disabled = false) => {
            const button = elNew('button', 'item-btn', l10n(label));
            button.disabled = disabled;
            button.addEventListener('click', () => send(id, itemPath));
            return button;
        };
        const toolbar = elNew('div', 'item-matrix-toolbar');
        toolbar.appendChild(action(matrix.tree ? 'Add node' : 'Add row', matrix.tree ? 'addNode' : 'addRow', [], matrix.cropped));
        toolbar.appendChild(action('Add column', 'addColumn', [], matrix.cropped));
        if (!matrix.tree) {
            toolbar.appendChild(action('Remove last row', 'removeRow', [], !matrix.height || matrix.cropped));
            toolbar.appendChild(action('Remove last column', 'removeColumn', [], !matrix.width || matrix.cropped));
        }
        body.appendChild(toolbar);
        if (matrix.cropped) {
            body.appendChild(elNew('p', 'modal-hint', l10n('Showing the first 64 rows and columns')));
        }
        const table = elNew('table', 'item-matrix');
        const header = elNew('tr');
        header.appendChild(elNew('th', '', l10n(matrix.tree ? 'Node' : 'Row')));
        matrix.columns.forEach((name, i) => {
            const column = elNew('th');
            column.appendChild(field(name, l10n('Column {0}', i + 1), 'columnTitle', [], i));
            header.appendChild(column);
        });
        table.appendChild(header);
        matrix.rows.forEach(({ path: rowPath, cells }, row) => {
            const tr = elNew('tr');
            const controls = elNew('th');
            if (matrix.tree) {
                controls.style.paddingInlineStart = Math.min(24, (rowPath.length - 1) * 8) + 'px';
                controls.appendChild(action('Add child', 'addNode', rowPath, matrix.cropped));
                controls.appendChild(action('Delete node', 'removeNode', rowPath));
            } else {
                controls.appendChild(field(matrix.headers[row] ?? '', l10n('Row {0}', row + 1), 'rowTitle', rowPath));
            }
            tr.appendChild(controls);
            cells.forEach((value, column) => {
                const td = elNew('td');
                td.appendChild(field(value, l10n('Row {0}, column {1}', row + 1, column + 1), 'cell', rowPath, column));
                tr.appendChild(td);
            });
            table.appendChild(tr);
        });
        body.appendChild(table);
    }

    function openItemDialog(pathArr, items, matrix) {
        closeItemDialog();
        const root = elNew('div', 'modal-backdrop');
        hideMenu();
        root.addEventListener('mousedown', (e) => {
            if (e.target === root) { closeItemDialog(); }
        });
        const card = elNew('div', 'modal-card');
        const head = elNew('div', 'modal-head');
        head.appendChild(elNew('span', 'modal-title', l10n('Edit Items')));
        const x = elNew('button', 'modal-x', '×');
        x.title = l10n('Close (Esc)');
        x.addEventListener('click', () => closeItemDialog());
        head.appendChild(x);
        card.appendChild(head);

        const body = elNew('div', 'modal-body');
        card.appendChild(body);

        const foot = elNew('div', 'modal-foot');
        foot.appendChild(elNew('span', 'modal-hint',
            l10n('Changes are written to the .ui immediately; Ctrl+Z undoes them')));
        const ok = elNew('button', 'modal-ok', l10n('Close'));
        ok.addEventListener('click', () => closeItemDialog());
        foot.appendChild(ok);
        card.appendChild(foot);

        root.appendChild(card);
        document.body.appendChild(root);

        itemDlg = { path: pathArr, items, matrix, root, card, body, sig: matrix ? JSON.stringify(matrix) : itemSig(items) };
        renderItemDialog();
    }

    /** "Edit items..." from the context menu: open the dialog (refresh it when already open) */
    function onItemsDialog(msg) {
        if (!Array.isArray(msg.items)) { return; }
        if (itemDlg && pathKey(itemDlg.path) === pathKey(msg.path || [])) {
            syncItemDialog(msg);
            return;
        }
        openItemDialog(msg.path || [], msg.items, msg.itemMatrix);
    }

    /** Sync the dialog when the extension pushes a new item list */
    function syncItemDialog(msg) {
        if (!itemDlg) { return; }
        // The selection moved to another widget: close the dialog so it cannot edit those items
        if (pathKey(itemDlg.path) !== pathKey(msg.path || [])) {
            closeItemDialog();
            return;
        }
        if (msg.itemMatrix) {
            const sig = JSON.stringify(msg.itemMatrix);
            if (itemDlg.sig !== sig) {
                itemDlg.matrix = msg.itemMatrix;
                itemDlg.sig = sig;
                renderItemDialog();
            }
            return;
        }
        if (!Array.isArray(msg.items)) { return; }
        const sig = itemSig(msg.items);
        if (sig === itemDlg.sig) { return; }
        const grew = msg.items.length > itemDlg.items.length;
        itemDlg.items = msg.items;
        itemDlg.sig = sig;
        renderItemDialog(grew);
    }

    function appendPropRows(rows, pathArr, manyPaths) {
        state.layoutSpacingNote = null;
        const filter = state.propFilter;
        const groups = new Map();
        const children = new Map();
        const matches = (value) => value?.toLowerCase().includes(filter);
        for (const row of rows) {
            if (!row.parent) { continue; }
            if (!children.has(row.parent)) { children.set(row.parent, []); }
            children.get(row.parent).push(row);
        }
        for (const row of rows) {
            if (row.parent) { continue; }
            const group = row.declaringClass || (manyPaths ? l10n('Common properties') : l10n('Dynamic properties'));
            let parts = children.get(row.name) ?? [];
            if (filter && ![group, row.name, row.label].some(matches)) {
                parts = parts.filter((part) => [part.name, part.label].some(matches));
                if (!parts.length) { continue; }
            }
            if (!groups.has(group)) { groups.set(group, []); }
            groups.get(group).push({ row, parts });
        }

        const layoutGroups = rows.filter((row) => row.layoutName !== undefined || row.gridItem).map((row) => row.declaringClass);
        const labels = new Set([...layoutGroups, 'QObject', 'QWidget', ...groups.keys()]);
        for (const label of labels) {
            const entries = groups.get(label);
            if (!entries) { continue; }
            const details = elNew('details', 'prop-group');
            details.open = !!filter || !state.closedPropGroups.has(label);
            const header = elNew('summary', 'prop-group-header');
            header.appendChild(disclosureIcon());
            header.appendChild(elNew('span', 'prop-group-label', label));
            bindPropertyToggle(header, details, (open) => {
                if (open) { state.closedPropGroups.delete(label); }
                else { state.closedPropGroups.add(label); }
            });
            details.appendChild(header);
            for (const { row, parts } of entries) {
                if (!parts.length) {
                    details.appendChild(propRow(pathArr, row, manyPaths));
                    if (row.name === 'layout.spacing') {
                        const note = elNew('div', 'layout-spacing-note');
                        note.hidden = true;
                        details.appendChild(note);
                        state.layoutSpacingNote = note;
                    }
                    continue;
                }
                const compound = elNew('details', 'prop-compound');
                compound.open = !!filter || state.openCompoundProps.has(row.name);
                const title = elNew('summary', 'prop-compound-header');
                title.appendChild(disclosureIcon());
                title.appendChild(propRow(pathArr, row, manyPaths));
                bindPropertyToggle(title, compound, (open) => {
                    if (open) { state.openCompoundProps.add(row.name); }
                    else { state.openCompoundProps.delete(row.name); }
                });
                compound.appendChild(title);
                for (const part of parts) { compound.appendChild(propRow(pathArr, part, manyPaths)); }
                details.appendChild(compound);
            }
            el.props.appendChild(details);
        }
        if (filter && !groups.size) {
            el.props.appendChild(elNew('div', 'tree-hint', l10n('No property matches')));
        }
    }

    function bindPropertyToggle(header, details, remember) {
        header.addEventListener('click', (event) => {
            if (event.target?.closest?.('input, textarea, select, button')) { return; }
            event.preventDefault();
            details.open = !details.open;
            if (!state.propFilter) { remember(details.open); }
        });
    }

    function onSelectMany(msg) {
        state.lastMany = msg;
        state.lastProps = null;
        const payload = msg.payload || {};
        updateTextAlignBar();
        const scope = JSON.stringify(payload.paths || []);
        usePropGroupScope(scope);
        const sig = propSigOf(scope, payload.props || []);
        if (sig === state.propsSig && el.props.children.length > 0) {
            patchPropValues(payload.props || []);
            return;
        }
        state.propsSig = sig;
        state.propNodes.clear();
        state.posNode = null;
        el.props.textContent = '';
        el.propFor.textContent = l10n('({0} selected)', payload.count || 0);
        el.props.appendChild(infoBlock([
            [l10n('Multi-selection'), l10n('{0} widgets', payload.count || 0)],
            [l10n('Note'), l10n('Only properties shared by all selected widgets are listed; edits apply to all of them')],
        ]));
        appendPropRows(payload.props || [], null, payload.paths);
    }

    /** Tooltip of the property name; the "explicitly set" hint follows the modified flag */
    function propTitle(row) {
        return row.name + ' : ' + row.type
            + (row.declaringClass ? l10n('   declared in {0}', row.declaringClass) : '')
            + (row.modified ? '   ' + l10n('set explicitly in the .ui file') : '');
    }

    function propInputValue(row) {
        const value = String(row.value ?? '');
        return row.editor === 'richTip' ? value.replace(/\\/g, '\\\\').replace(/\r\n?|\n/g, '\\n') : value;
    }

    function propRow(pathArr, row, manyPaths) {
        const wrap = elNew('div', 'prop-row' + (row.indent ? ' prop-sub' : ''));
        wrap.classList.toggle('prop-modified', !!row.modified);
        // Sub-rows (horizontal / vertical expanded from alignment) show the short name
        const nameEl = elNew('span', 'prop-name' + (row.editable ? '' : ' ro'),
            row.label ? l10n(row.label) : row.name);
        nameEl.title = propTitle(row);
        wrap.appendChild(nameEl);

        // A flag sub-row only changes its own axis and joins the other one into a full H|V
        const propName = row.prop || row.name;
        const withSibling = (value) => {
            if (!row.parts || !row.axis) { return value; }
            return row.axis === 'h' ? `${value}|${row.parts.v}` : `${row.parts.h}|${value}`;
        };

        const sendImage = (value) => vscode.postMessage({
            type: 'chooseImage', prop: propName, kind: row.kind, field: row.field, value,
            path: pathArr, paths: manyPaths, widgetName: pathArr ? state.byPath.get(pathKey(pathArr))?.name : undefined,
        });
        const post = (raw) => {
            if (row.kind === 'iconset') { sendImage(raw); return; }
            const value = withSibling(raw);
            if (manyPaths) {
                vscode.postMessage({
                    type: 'setPropMany', paths: manyPaths,
                    prop: propName, kind: row.kind, value: row.axis ? raw : value, field: row.field, axis: row.axis,
                });
            } else {
                vscode.postMessage({
                    type: 'setProp', path: pathArr,
                    prop: propName, kind: row.kind, value, field: row.field, layoutName: row.layoutName, gridItem: row.gridItem,
                    widgetName: state.byPath.get(pathKey(pathArr))?.name,
                });
            }
        };

        const placeholder = row.mixed ? l10n('(multiple values)') : '';
        let node;

        if (row.editor === 'keySequence' && row.editable && window.qtDesignerTextFontEditors) {
            const keys = window.qtDesignerTextFontEditors.createKeySequenceEditor({doc:document, row:{...row,prop:propName,path:pathArr},
                t:L10N,post:(message) => post(message.value)});
            node = keys.el; node.updateEditorValue = keys.setValue; wrap.appendChild(node);
        } else if (row.editorDialog && !row.disabled && !manyPaths && row.kind === 'palette') {
            const holder = elNew('div', 'prop-image-editor');
            // The summary is a label the host already localized: a property value must never be
            // run through the string table, where a user value or a Qt token could collide.
            node = elNew('span', 'prop-val', row.value || l10n('System default'));
            const button = elNew('button', 'prop-image-choose', '…'); button.type = 'button';
            button.title = l10n('Edit Palette'); button.setAttribute('aria-label', button.title);
            button.addEventListener('click', event => { event.stopPropagation(); vscode.postMessage({type:'openPalette',
                path:pathArr, prop:propName, widgetName:state.byPath.get(pathKey(pathArr))?.name}); });
            holder.appendChild(node); holder.appendChild(button); wrap.appendChild(holder);
        } else if ((row.editable || row.disabled) && row.kind === 'bool') {
            const cb = document.createElement('input');
            cb.type = 'checkbox';
            cb.disabled = !!row.disabled;
            cb.checked = !row.mixed && String(row.value).toLowerCase() === 'true';
            cb.indeterminate = !!row.mixed;
            cb.addEventListener('change', () => post(cb.checked ? 'true' : 'false'));
            node = cb;
            wrap.appendChild(cb);
        } else if (row.editable && Array.isArray(row.options) && row.options.length > 0) {
            // Any row with options becomes a select: enums (kind=enum) and flags (kind=set) alike
            const sel = document.createElement('select');
            if (row.mixed) {
                const op0 = document.createElement('option');
                op0.value = '';
                op0.textContent = l10n('(multiple values)');
                op0.selected = true;
                sel.appendChild(op0);
            }
            const opts = row.options.slice();
            if (!row.mixed && opts.indexOf(row.value) < 0) { opts.unshift(row.value); }
            for (const o of opts) {
                const op = document.createElement('option');
                op.value = o;
                op.textContent = row.optionLabels?.[o] ? l10n(row.optionLabels[o]) : o;
                if (!row.mixed && o === row.value) { op.selected = true; }
                sel.appendChild(op);
            }
            sel.addEventListener('change', () => { if (sel.value || (!row.mixed && row.options.includes(''))) { post(sel.value); } });
            node = sel;
            wrap.appendChild(sel);
        } else if (row.editable) {
            const inp = document.createElement(row.multiline ? 'textarea' : 'input');
            if (row.multiline) { inp.rows = 2; }
            else { inp.type = row.kind === 'datetime' ? 'datetime-local'
                : row.kind === 'date' || row.kind === 'time' ? row.kind
                    : ['number','uint','double','float'].includes(row.kind) ? 'number' : 'text'; }
            if (inp.type === 'time' || inp.type === 'datetime-local') { inp.step = '1'; }
            if (row.kind === 'double' || row.kind === 'float' || (row.field && ['QRectF','QPointF','QSizeF'].includes(row.type))) { inp.step = 'any'; }
            if (row.min !== undefined) { inp.min = String(row.min); }
            if (row.max !== undefined) { inp.max = String(row.max); }
            inp.value = row.mixed ? '' : propInputValue(row);
            inp.placeholder = placeholder;
            let submitted;
            const submit = () => {
                if (submitted === inp.value) { return; }
                submitted = inp.value;
                post(row.editor === 'richTip' ? inp.value.replace(/\\([\\n])/g, (_, ch) => ch === 'n' ? '\n' : '\\') : inp.value);
            };
            inp.addEventListener('focus', () => { submitted = inp.value; });
            inp.addEventListener('change', submit);
            inp.addEventListener('keydown', (e) => {
                if (e.isComposing || e.keyCode === 229) { return; }
                if (e.key === 'Enter' && (!row.multiline || e.ctrlKey || e.metaKey)) { submit(); }
                if (e.key === 'Escape') {
                    if (submitted !== undefined) { inp.value = submitted; }
                    inp.blur();
                }
            });
            node = inp;
            const sheetEditor = row.name === 'styleSheet' && !manyPaths;
            const richTip = row.editor === 'richTip';
            if ((row.kind === 'iconset' && row.expandable) || sheetEditor) {
                inp.readOnly = true;
            }
            if (sheetEditor || richTip || (row.kind === 'iconset' && row.field !== 'theme') || row.kind === 'pixmap') {
                const imageEditor = elNew('div', 'prop-image-editor');
                const choose = elNew('button', 'prop-image-choose', '…');
                choose.type = 'button';
                choose.title = sheetEditor ? l10n('Edit Style Sheet…') : richTip ? l10n('Edit rich text…') : l10n('Choose image for {0}', row.label || row.name);
                choose.setAttribute('aria-label', choose.title);
                choose.addEventListener('click', (event) => {
                    event.stopPropagation();
                    if (sheetEditor) { vscode.postMessage({ type: 'openStyleSheet', path: pathArr }); }
                    else if (richTip) { vscode.postMessage({type:'openRichTip', path:pathArr, paths:manyPaths, prop:propName,
                        widgetName:pathArr ? state.byPath.get(pathKey(pathArr))?.name : undefined}); }
                    else { sendImage(); }
                });
                imageEditor.appendChild(inp);
                imageEditor.appendChild(choose);
                wrap.appendChild(imageEditor);
            } else {
                wrap.appendChild(inp);
            }
            if (inp.type === 'number' && inp.step !== 'any') {
                wrap.classList.add('prop-with-stepper');
                const controls = elNew('div', 'prop-stepper');
                for (const [direction, label] of [[1, l10n('Increase value')], [-1, l10n('Decrease value')]]) {
                    const button = elNew('button', 'prop-step');
                    button.type = 'button';
                    button.dataset.direction = direction > 0 ? 'up' : 'down';
                    button.setAttribute('aria-label', label);
                    button.title = label;
                    button.tabIndex = -1; // The spinbutton itself handles the arrow keys.
                    button.addEventListener('mousedown', (event) => event.preventDefault());
                    button.addEventListener('click', () => {
                        if (direction > 0) { inp.stepUp(); } else { inp.stepDown(); }
                        submit();
                    });
                    controls.appendChild(button);
                }
                wrap.appendChild(controls);
            }
        } else {
            const v = elNew('span', 'prop-val',
                row.mixed ? l10n('(multiple values)') : (row.value === '' ? '—' : row.value));
            v.title = row.value;
            node = v;
            wrap.appendChild(v);
        }

        const reset = elNew('button', 'prop-reset', '↶');
        reset.type = 'button';
        reset.title = l10n('Reset {0}', row.label || row.name);
        reset.setAttribute('aria-label', reset.title);
        reset.hidden = !row.resettable;
        reset.addEventListener('click', (event) => {
            event.stopPropagation();
            if (reset.hidden) { return; }
            if (row.kind === 'iconset' && row.field) { sendImage(''); return; }
            vscode.postMessage({
                type: 'resetProp', name: row.name, path: pathArr, paths: manyPaths,
                widgetName: pathArr ? state.byPath.get(pathKey(pathArr))?.name : undefined,
            });
        });
        wrap.appendChild(reset);
        const controls = { node, reset, wrap, nameEl, resourcePath: resourcePathForRow(row), editorValue: row.value };
        state.propNodes.set(row.name, controls);
        if (controls.resourcePath !== undefined) {
            updateResourceHint(controls);
            node.addEventListener('input', () => updateResourceHint(controls));
        }

        if (row.declared !== undefined) {
            wrap.appendChild(elNew('div', 'prop-declared', 'XML: ' + row.declared));
        }
        return wrap;
    }

    // ---------------------------------------------------------------- toolbar

    // ------------------------------------------------------- widget box drop

    const WIDGET_DRAG_TYPE = 'application/x-qtui-widget';
    let palettePreviewRequest = 0;
    const paletteSnapContexts = new Map();

    function hidePaletteDropPreview() {
        el.ghost.hidden = true;
        paintGuides([]);
        hideDragLabel();
    }

    function setPaletteDrag(button) {
        paletteSnapContexts.clear();
        if (state.paletteDrag) {
            state.paletteDrag.classList.remove('drag-source');
            hidePaletteDropPreview();
        }
        state.paletteDrag = button;
        if (button) { button.classList.add('drag-source'); }
        if (el.ghost) {
            el.ghost.hidden = true;
            el.ghost.textContent = '';
            el.ghost.classList.remove('has-preview');
            if (button?.dataset.spacer) { el.ghost.dataset.spacer = button.dataset.spacer; }
            else { delete el.ghost.dataset.spacer; }
        }
        document.body.classList.toggle('placing', !!button);
    }

    function pointInForm(event) {
        const { x, y } = stagePoint(event);
        const view = el.viewport.getBoundingClientRect();
        if (view.width && view.height && (event.clientX < view.left || event.clientX > view.right
            || event.clientY < view.top || event.clientY > view.bottom)) { return null; }
        const preview = state.payload;
        if (!preview || preview.error || !Number.isFinite(x) || !Number.isFinite(y)
            || x < 0 || y < 0 || x >= preview.width || y >= preview.height) {
            return null;
        }
        return { x, y };
    }

    /**
     * Where a keyboard paste belongs: Qt pastes at the current mouse position. The tracked point
     * is null as soon as the pointer leaves the canvas or the form, and the host then falls back
     * to its own origin rule instead of a coordinate the user has long moved away from.
     */
    function canvasPastePoint() {
        const p = state.canvasPointer;
        const form = state.payload;
        if (!p || !form || form.error) { return null; }
        if (p.x < 0 || p.y < 0 || p.x >= form.width || p.y >= form.height) { return null; }
        return { x: p.x, y: p.y };
    }

    function gridRailTarget(point, exclude = []) {
        const onRail = (widget, tolerance) => {
            if (widget?.layoutClass !== 'QGridLayout' || !widget.acceptsDrop || widget.internal
                || widget.visible === false) { return false; }
            const key = pathKey(widget.path);
            if (exclude.some((path) => key === path || key.startsWith(path + '.'))) { return false; }
            const area = gridArea(widget);
            const columnEnd = widget.layoutReverse ? area.x : area.x + area.w;
            return (Math.abs(point.x - columnEnd) <= tolerance && point.y >= area.y && point.y <= area.y + area.h)
                || (Math.abs(point.y - area.y - area.h) <= tolerance && point.x >= area.x && point.x <= area.x + area.w);
        };
        // Keep a visible insertion line active when the pointer is just outside the host.
        const previous = dropGridTarget && state.byPath.get(pathKey(dropGridTarget.path));
        if (onRail(previous, 8 / state.zoom)) { return previous; }
        // The exact right/bottom boundary is outside a normal widget hit rectangle.
        for (let i = gridDecorationKeys.length - 1; i >= 0; i--) {
            const candidate = state.byPath.get(gridDecorationKeys[i]);
            if (onRail(candidate, 0.5 / state.zoom)) { return candidate; }
        }
        return null;
    }

    function containerAt(point, exclude) {
        const rail = gridRailTarget(point, exclude);
        if (rail) { return rail; }
        let widget = widgetAt(point.x, point.y, exclude) ?? state.byPath.get('');
        while (widget && (!widget.acceptsDrop || widget.internal)) {
            if (!widget.internal && widget.laysOutChildren) { return widget; }
            if (!widget.path.length) { return null; }
            widget = state.byPath.get(pathKey(widget.path.slice(0, -1)));
        }
        if (widget?.layoutItemIndex !== undefined && !widget.laysOutChildren) {
            const parent = state.byPath.get(pathKey(widget.path.slice(0, -1)));
            if (parent?.layoutClass === 'QGridLayout') { return parent; }
        }
        return widget;
    }

    function layoutBounds(widget) {
        const area = widget.layoutRect;
        return clippedRect(area?.w > 0 && area.h > 0
            ? { ...widget, x: widget.x + area.x, y: widget.y + area.y, w: area.w, h: area.h } : widget);
    }

    function gridTracks(widget, area) {
        let rows = widget.gridDimensions?.rows ?? 1;
        let columns = widget.gridDimensions?.columns ?? 1;
        for (const item of widget.layoutItems ?? []) {
            rows = Math.max(rows, item.row + item.rows);
            columns = Math.max(columns, item.column + item.columns);
        }
        const tracks = (native, count, origin, extent, reverse = false) => {
            if (native?.length === count && native.every(([, size]) => size > 0) && !reverse) { return native; }
            const step = extent / count;
            return Array.from({ length: count }, (_, i) => [origin + (reverse ? count - i - 1 : i) * step, step]);
        };
        return {
            rows, columns,
            y: tracks(widget.layoutTracks?.rows, Math.max(1, rows), area.y, area.h),
            x: tracks(widget.layoutTracks?.columns, columns, area.x, area.w, widget.layoutReverse),
        };
    }

    function gridArea(widget) {
        const rect = widget.layoutContentsRect;
        return rect?.w > 0 && rect.h > 0
            ? clippedRect({ ...rect, x: widget.x + rect.x, y: widget.y + rect.y, path: widget.path })
            : layoutBounds(widget);
    }

    function gridOverlay(widget, origin = { x: 0, y: 0 }) {
        const area = gridArea(widget);
        if (area.w <= 0 || area.h <= 0) { return null; }
        const grid = elNew('div', 'grid-layout-overlay');
        grid.style.left = (area.x - origin.x) + 'px';
        grid.style.top = (area.y - origin.y) + 'px';
        grid.style.width = area.w + 'px';
        grid.style.height = area.h + 'px';
        const guides = gridTracks(widget, area);
        for (const [axis, offset, extent, entries] of [['row', area.y, area.h, guides.y], ['column', area.x, area.w, guides.x]]) {
            let last = -Infinity;
            const ascending = entries.map(([start], i) => ({ start, i })).sort((a, b) => a.start - b.start);
            for (const { start, i } of ascending) {
                const pos = Math.max(0, start - offset);
                if (pos >= extent || pos - last < 5) { continue; }
                const line = elNew('div', 'grid-layout-track ' + axis);
                line.style[axis === 'row' ? 'top' : 'left'] = pos + 'px';
                const label = elNew('span', 'grid-layout-label', (axis === 'row' ? 'R' : 'C') + (i + 1));
                if (pos + 22 < extent || i === 0) { line.appendChild(label); }
                grid.appendChild(line);
                last = pos;
            }
        }
        return grid;
    }

    function gridDropLabel(widget, slot) {
        if (widget.layoutClass !== 'QGridLayout' || !slot) { return ''; }
        if (slot.insert) {
            return l10n(slot.insert.axis === 'row' ? 'Insert row {0}' : 'Insert column {0}', slot.insert.index + 1);
        }
        return l10n('Row {0}, column {1}', slot.row + 1, slot.column + 1);
    }

    function gridTrackEdges(tracks, start, extent, axis, reverse = false) {
        const edge = (index, pos, width, outward = 0) => ({
            axis, index, pos, limit: Math.min(10 / state.zoom, Math.max(0, width / 4)), outward,
        });
        const edges = [edge(0, reverse ? start + extent : start, tracks[0][1], reverse ? 1 : -1)];
        for (let i = 1; i < tracks.length; i++) {
            const [a, aSize] = tracks[i - 1];
            const [b, bSize] = tracks[i];
            edges.push(edge(i, reverse ? (b + bSize + a) / 2 : (a + aSize + b) / 2, Math.min(aSize, bSize)));
        }
        edges.push(edge(tracks.length, reverse ? start : start + extent, tracks[tracks.length - 1][1], reverse ? -1 : 1));
        return edges;
    }

    function gridDropOverlay(widget) {
        const content = gridArea(widget);
        if (content.w <= 0 || content.h <= 0) { return null; }
        const overlay = elNew('div', 'grid-drop-overlay');
        if (state.selected.size !== 1 || !samePath(state.primary, widget.path)) {
            const grid = gridOverlay(widget);
            if (grid) { overlay.appendChild(grid); }
        }
        const { x, y } = gridTracks(widget, content);
        const drawRails = (tracks, axis, start, extent, reverse) => {
            for (const edge of gridTrackEdges(tracks, start, extent, axis, reverse).slice(1)) {
                const rail = elNew('div', 'grid-insert-rail');
                rail.dataset.axis = axis;
                if (axis === 'row') {
                    rail.style.left = content.x + 'px';
                    rail.style.top = edge.pos + 'px';
                    rail.style.width = content.w + 'px';
                } else {
                    rail.style.left = edge.pos + 'px';
                    rail.style.top = content.y + 'px';
                    rail.style.height = content.h + 'px';
                }
                overlay.appendChild(rail);
            }
        };
        drawRails(y, 'row', content.y, content.h);
        drawRails(x, 'column', content.x, content.w, widget.layoutReverse);
        return overlay;
    }

    function gridDropAt(widget, point, open, moving, slot) {
        const area = gridArea(widget);
        if (area.w <= 0 || area.h <= 0) { return null; }
        const { rows, columns, x, y } = gridTracks(widget, area);
        const closest = (tracks, coordinate) => {
            let best = 0;
            let distance = Infinity;
            for (const [i, [start, size]] of tracks.entries()) {
                const score = Math.max(start - coordinate, coordinate - start - size, 0);
                if (score < distance) { best = i; distance = score; }
            }
            return best;
        };
        const rowSpan = moving?.rows ?? 1;
        const colSpan = moving?.columns ?? 1;
        const row = Math.min(rows - rowSpan, closest(y, point.y));
        const column = Math.min(columns - colSpan, closest(x, point.x));
        const overlaps = (item, r, c) => r < item.row + item.rows && item.row < r + rowSpan
            && c < item.column + item.columns && item.column < c + colSpan;
        const nearBoundary = (tracks, coordinate, start, extent, axis, reverse) =>
            gridTrackEdges(tracks, start, extent, axis, reverse).flatMap((edge) => {
                const delta = coordinate - edge.pos;
                const distance = Math.abs(delta);
                // The padding outside a content edge belongs to the insertion rail. Inside a small
                // cell reserve its center for normal drops, even when zoomed far out.
                return distance <= edge.limit || edge.outward * delta > 0
                    ? [{ ...edge, distance }] : [];
            });
        const candidates = [
            ...nearBoundary(y, point.y, area.y, area.h, 'row'),
            ...nearBoundary(x, point.x, area.x, area.w, 'column', widget.layoutReverse),
        ].sort((a, b) => a.distance - b.distance);
        for (const { axis, pos, index } of candidates) {
            const extent = axis === 'row' ? 'rows' : 'columns';
            const r = axis === 'row' ? index : row;
            const c = axis === 'column' ? index : column;
            if (r + rowSpan > rows + Number(axis === 'row')
                || c + colSpan > columns + Number(axis === 'column')) { continue; }
            const occupied = open.some((item) => {
                const shifted = item[axis] >= index ? { ...item, [axis]: item[axis] + 1 }
                    : item[axis] + item[extent] > index ? { ...item, [extent]: item[extent] + 1 } : item;
                return overlaps(shifted, r, c);
            });
            if (!occupied) {
                const marker = axis === 'row'
                    ? { kind: 'horizontal', x: area.x, y: pos, w: area.w, h: 0 }
                    : { kind: 'vertical', x: pos, y: area.y, w: 0, h: area.h };
                return { slot: { ...slot, row: r, column: c, insert: { axis, index } }, marker };
            }
        }
        const collisions = open.filter((item) => overlaps(item, row, column));
        const first = collisions[0];
        const swap = moving && collisions.length === 1 && first.row === row && first.column === column
            && first.rows === rowSpan && first.columns === colSpan;
        if (first && !swap) { return null; }

        const bounds = (tracks, start, count, min, max) => {
            const picked = tracks.slice(start, start + count);
            const left = Math.max(min, Math.min(...picked.map(([pos]) => pos)));
            const right = Math.min(max, Math.max(...picked.map(([pos, size]) => pos + size)));
            return [left, Math.max(0, right - left)];
        };
        const [left, width] = bounds(x, column, colSpan, area.x, area.x + area.w);
        const [top, height] = bounds(y, row, rowSpan, area.y, area.y + area.h);
        return { slot: { ...slot, row, column }, marker: { kind: 'cell', x: left, y: top, w: width, h: height } };
    }

    function layoutDropAt(widget, point, members = []) {
        const items = widget.layoutItems;
        const area = layoutBounds(widget);
        if (area.w <= 0 || area.h <= 0) { return null; }
        const selected = new Set(members.filter((w) => w.layoutItemIndex !== undefined
            && samePath(w.path.slice(0, -1), widget.path)).map((w) => w.layoutItemIndex));
        if (selected.size && selected.size !== members.length) { return null; }
        const open = items.map((item, index) => ({ ...item, index })).filter((item) => !selected.has(item.index));
        const slot = { count: items.length };
        const limit = (value, min, max) => Math.max(min, Math.min(max, value));
        const horizontal = widget.layoutClass === 'QHBoxLayout';
        if (horizontal || widget.layoutClass === 'QVBoxLayout') {
            const axis = horizontal ? 'x' : 'y';
            const size = horizontal ? 'w' : 'h';
            const trailing = widget.layoutTrailingIndex;
            const visible = open.filter((item) => item.index !== trailing && item.rect?.[size] > 0);
            const position = (item) => item.rect[axis];
            const reverse = visible.length > 1
                ? position(visible[0]) > position(visible[visible.length - 1]) : horizontal && !!widget.layoutReverse;
            const direction = reverse ? -1 : 1;
            const before = visible.findIndex((item) => direction * (point[axis] - position(item) - item.rect[size] / 2) < 0);
            const next = visible[before];
            const previous = before < 0 ? visible[visible.length - 1] : visible[before - 1];
            const edge = (item, trailing) => position(item) + (trailing !== reverse ? item.rect[size] : 0);
            const line = next && previous ? (edge(previous, true) + edge(next, false)) / 2
                : next ? edge(next, false) : previous ? edge(previous, true) : area[axis] + area[size] / 2;
            const offset = limit(line, area[axis], area[axis] + area[size]);
            return { slot: { ...slot, before: next?.index ?? trailing ?? null }, marker: horizontal
                ? { kind: 'vertical', x: offset, y: area.y, w: 0, h: area.h }
                : { kind: 'horizontal', x: area.x, y: offset, w: area.w, h: 0 } };
        }
        if (members.length > 1) { return null; }
        const moving = items[[...selected][0]];
        if (widget.layoutClass === 'QGridLayout') { return gridDropAt(widget, point, open, moving, slot); }
        const rows = items.reduce((end, item) => Math.max(end, item.row + item.rows), 0);
        const columns = 2;
        const rowSpan = moving?.rows ?? 1;
        const colSpan = moving?.columns ?? 1;
        const byRow = items.filter((item) => item.rect?.h > 0 && item.rows === 1);
        const byColumn = items.filter((item) => item.rect?.w > 0 && item.columns === 1);
        const closest = (list, axis, size) => list.reduce((best, item) => {
            const distance = (entry) => Math.max(entry.rect[axis] - point[axis],
                point[axis] - entry.rect[axis] - entry.rect[size], 0);
            return best && distance(best) <= distance(item) ? best : item;
        }, undefined);
        const hovered = items.find((item) => item.rect?.w > 0 && item.rect.h > 0
            && point.x >= item.rect.x && point.x < item.rect.x + item.rect.w
            && point.y >= item.rect.y && point.y < item.rect.y + item.rect.h);
        // Use the real layout item edges. Empty tracks have no Qt widget rectangle to hit.
        const pickTrack = (index, axis, size, count, reverse) => {
            const fraction = limit((point[axis] - area[axis]) / area[size], 0, 0.999999);
            return index ?? Math.floor((reverse ? Math.min(0.999999, 1 - fraction) : fraction) * count);
        };
        const tracks = widget.layoutTracks;
        const trackAt = (items, coordinate) => {
            const i = items?.findIndex(([start, size]) => size > 0 && coordinate >= start && coordinate < start + size);
            return i >= 0 ? i : undefined;
        };
        const rightToLeft = widget.layoutReverse;
        const nativeColumn = tracks?.columns.length >= 2 ? trackAt(tracks.columns, point.x) : undefined;
        const nativeRow = trackAt(tracks?.rows, point.y);
        const estimatedColumn = pickTrack(undefined, 'x', 'w', columns, rightToLeft);
        const horizontalTrack = byColumn.find((item) => item.column === estimatedColumn);
        const nearColumn = horizontalTrack ? closest(byColumn, 'x', 'w') : null;
        const directColumn = hovered?.columns === 1 ? hovered.column : undefined;
        const column = limit(nativeColumn ?? (tracks?.columns.length === 1 ? estimatedColumn
            : directColumn ?? nearColumn?.column ?? estimatedColumn), 0, columns - colSpan);
        const lastBottom = (tracks?.rows ?? []).reduce((end, [start, height]) => Math.max(end, start + height),
            byRow.reduce((end, item) => Math.max(end, item.rect.y + item.rect.h), area.y));
        const nearRow = closest(byRow, 'y', 'h');
        let row = !rows || point.y > lastBottom + 4 ? rows : nativeRow ?? hovered?.row ?? nearRow?.row ?? rows;
        const collisions = open.filter((item) => row < item.row + item.rows && item.row < row + rowSpan
            && column < item.column + item.columns && item.column < column + colSpan);
        const first = collisions[0];
        const swap = moving && collisions.length === 1 && first.row === row && first.column === column
            && first.rows === rowSpan && first.columns === colSpan;
        if (first && !swap) { row = rows; }
        const columnRect = byColumn.find((item) => item.column === column)?.rect;
        const rowRect = byRow.find((item) => item.row === row)?.rect;
        const unit = area.w / columns;
        const tracksSpan = (values, start, span) => {
            const range = values?.slice(start, start + span).filter(([, size]) => size > 0);
            if (!range?.length || range.length !== span) { return null; }
            const low = Math.min(...range.map(([edge]) => edge));
            return [low, Math.max(...range.map(([edge, size]) => edge + size)) - low];
        };
        const actualColumn = tracks?.columns.length >= 2 ? tracksSpan(tracks.columns, column, colSpan) : null;
        const actualRow = tracksSpan(tracks?.rows, row, rowSpan);
        const start = area.x + (rightToLeft ? columns - column - colSpan : column) * unit;
        const [left, width] = actualColumn ?? (colSpan === 1 && !tracks && columnRect
            ? [columnRect.x, columnRect.w] : [start, unit * colSpan]);
        const [top, height] = actualRow ?? (rowRect ? [rowRect.y, rowRect.h] : [lastBottom + 4, 10]);
        const x = limit(left, area.x, area.x + area.w - 1);
        const y = limit(top, area.y, area.y + area.h - Math.min(height, 10));
        const w = Math.min(area.x + area.w - x, width);
        const h = Math.min(area.y + area.h - y, height);
        return { slot: { ...slot, row, column }, marker: { kind: 'cell', x, y, w, h } };
    }

    function paletteDropTarget(event, button) {
        const point = pointInForm(event);
        const widget = point ? containerAt(point) : null;
        if (!widget?.acceptsDrop || !point) {
            return null;
        }
        const { x, y } = point;
        const size = { w: Number(button.dataset.width), h: Number(button.dataset.height) };
        if (widget.layoutItems) {
            const layoutDrop = layoutDropAt(widget, point);
            if (!layoutDrop) { return { widget, blocked: true }; }
            return {
                widget, layoutDrop, guides: [],
                rect: { x, y, ...size },
            };
        }
        const rect0 = {
            x: widget.x, y: widget.y, ...size,
        };
        const draft = { mode: 'move', destination: widget, rect0, members: [rect0], snapContexts: paletteSnapContexts };
        const grid = Math.max(1, Math.round(Number(state.gridSize) || 10));
        const { rect, guides } = snappedDrag(draft, x - widget.x, y - widget.y, event.altKey, grid);
        return { widget, rect, guides };
    }

    function applyPalettePreview({ request, png, width, height }) {
        const button = state.paletteDrag;
        if (!button || request !== palettePreviewRequest || !png) { return; }
        const image = elNew('img');
        image.alt = '';
        image.src = 'data:image/png;base64,' + png;
        const show = () => {
            if (state.paletteDrag !== button || request !== palettePreviewRequest) { return; }
            if (width > 0 && height > 0) {
                image.width = width;
                image.height = height;
                button.dataset.width = String(width);
                button.dataset.height = String(height);
                el.ghost.style.width = width + 'px';
                el.ghost.style.height = height + 'px';
            }
            el.ghost.textContent = '';
            el.ghost.appendChild(image);
            el.ghost.classList.add('has-preview');
        };
        if (image.decode) { void image.decode().then(show, () => undefined); }
        else { show(); }
    }

    function relativeDropPosition({ widget, rect }) {
        return { x: Math.round(rect.x - widget.x), y: Math.round(rect.y - widget.y) };
    }

    function showDropPreview({ widget, rect, guides, layoutDrop }) {
        paintGuides(guides, widget, layoutDrop?.marker);
        el.ghost.hidden = !!layoutDrop;
        for (const [side, coordinate] of HOTSPOT_DIMENSIONS) {
            const value = rect[coordinate] + 'px';
            if (el.ghost.style[side] !== value) { el.ghost.style[side] = value; }
        }
    }

    if (el.paletteToggle) {
        el.paletteToggle.addEventListener('click', () => {
            el.palette.hidden = !el.palette.hidden;
            el.paletteToggle.setAttribute('aria-expanded', String(!el.palette.hidden));
            if (el.palette.hidden) { setPaletteDrag(null); }
            if (state.autoFit) { fitZoom(); }
        });
    }

    if (el.paletteSearch) {
        const filterPalette = () => {
            const query = el.paletteSearch.value.trim().toLowerCase();
            let any = false;
            for (const group of el.palette.querySelectorAll('[data-palette-group]')) {
                let count = 0;
                for (const button of group.querySelectorAll('button[data-cls]')) {
                    button.hidden = !`${button.textContent} ${button.dataset.cls}`.toLowerCase().includes(query);
                    if (!button.hidden) { count++; }
                }
                group.hidden = count === 0;
                any ||= count > 0;
            }
            document.getElementById('paletteEmpty').hidden = any;
        };
        el.paletteSearch.addEventListener('input', filterPalette);
        el.paletteSearch.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || !el.paletteSearch.value) { return; }
            e.stopPropagation();
            el.paletteSearch.value = '';
            filterPalette();
        });
    }

    if (el.palette) {
        el.palette.addEventListener('dragstart', (e) => {
            const button = e.target.closest?.('button[data-cls]');
            if (!button || !e.dataTransfer || !state.payload || state.payload.error) { return; }
            // The drag payload carries the palette variant (vertical slider, line frame) too.
            const payload = { cls: button.dataset.cls };
            if (button.dataset.defaults) {
                try { payload.defaults = JSON.parse(button.dataset.defaults); } catch { /* class only */ }
            }
            if (button.dataset.name) { payload.name = button.dataset.name; }
            e.dataTransfer.setData(WIDGET_DRAG_TYPE, JSON.stringify(payload));
            e.dataTransfer.effectAllowed = 'copy';
            // The canvas already supplies drag feedback, so hide Chromium's copy of the source row.
            const transparent = document.createElement('canvas');
            transparent.width = transparent.height = 1;
            e.dataTransfer.setDragImage?.(transparent, 0, 0);
            clearHover();
            setPaletteDrag(button);
            if (!button.dataset.layout && !button.dataset.spacer) {
                vscode.postMessage({
                    type: 'palettePreview', cls: button.dataset.cls,
                    ...(payload.defaults ? { defaults: payload.defaults } : {}),
                    request: ++palettePreviewRequest,
                });
            }
        });
        el.palette.addEventListener('dragend', () => setPaletteDrag(null));
    }

    function overPaletteDrop(e) {
        const button = state.paletteDrag;
        if (!button) { return; }
        e.preventDefault();
        e.stopPropagation();
        // Keep receiving internal drops while the webview displays a rejection.
        if (e.dataTransfer) { e.dataTransfer.dropEffect = 'copy'; }
        const target = paletteDropTarget(e, button);
        if (!target || target.blocked) {
            el.ghost.hidden = true;
            paintGuides([], target?.widget);
            showDragLabel(e, '', true);
        } else {
            showDropPreview(target);
            const { x, y } = relativeDropPosition(target);
            const label = gridDropLabel(target.widget, target.layoutDrop?.slot);
            showDragLabel(e, (label ? label + ' · ' : '') + x + ', ' + y);
        }
    }

    el.stage.addEventListener('dragover', overPaletteDrop);
    window.addEventListener('dragover', overPaletteDrop);
    el.stage.addEventListener('dragleave', (e) => {
        if (state.paletteDrag && (!e.relatedTarget || !el.stage.contains(e.relatedTarget))) {
            hidePaletteDropPreview();
        }
    });
    window.addEventListener('dragleave', (e) => {
        if (state.paletteDrag && !e.relatedTarget) { hidePaletteDropPreview(); }
    });

    function finishPaletteDrop(e) {
        const button = state.paletteDrag;
        if (!button) { return; }
        e.preventDefault();
        e.stopPropagation();
        const target = paletteDropTarget(e, button);
        const raw = e.dataTransfer?.getData(WIDGET_DRAG_TYPE);
        setPaletteDrag(null);
        let cls = button.dataset.cls;
        let defaults;
        let name;
        try {
            const parsed = JSON.parse(raw || '');
            if (parsed && typeof parsed.cls === 'string') {
                cls = parsed.cls;
                defaults = parsed.defaults;
                name = typeof parsed.name === 'string' ? parsed.name : undefined;
            }
        } catch { /* older payloads carry the bare class name */ }
        if (!target || target.blocked || cls !== button.dataset.cls) { return; }
        const { widget, layoutDrop } = target;
        vscode.postMessage({
            type: 'addWidget', cls, path: widget.path, exactPosition: true,
            ...(defaults ? { defaults } : {}),
            ...(name ? { name } : {}),
            ...relativeDropPosition(target),
            ...(layoutDrop ? { layoutSlot: layoutDrop.slot } : {}),
        });
    }

    el.stage.addEventListener('drop', finishPaletteDrop);
    window.addEventListener('drop', finishPaletteDrop);

    // Widget tree / property table search
    if (el.treeSearch) {
        el.treeSearch.addEventListener('input', () => {
            state.treeFilter = String(el.treeSearch.value || '').trim().toLowerCase();
            renderTree();
        });
        el.treeSearch.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Escape') {
                el.treeSearch.value = '';
                state.treeFilter = '';
                renderTree();
            }
        });
    }
    if (el.propSearch) {
        el.propSearch.addEventListener('input', () => {
            state.propFilter = String(el.propSearch.value || '').trim().toLowerCase();
            refreshProps();
        });
        el.propSearch.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Escape') {
                el.propSearch.value = '';
                state.propFilter = '';
                refreshProps();
            }
        });
    }

    function applyGridSize(value) {
        const g = Number(value);
        state.gridSize = Number.isFinite(g) && g >= 1 ? Math.round(g) : 10;
        paletteSnapContexts.clear();
        if (el.gridInput && document.activeElement !== el.gridInput) {
            el.gridInput.value = String(state.gridSize);
        }
        if (el.grid && state.payload) {
            el.grid.style.setProperty('--qtui-grid', state.gridSize + 'px');
            // Center a grid dot on each Qt coordinate, including the origin.
            const half = state.gridSize / 2;
            el.grid.style.backgroundPosition = (-half) + 'px ' + (-half) + 'px';
            el.grid.style.width = state.payload.width + 'px';
            el.grid.style.height = state.payload.height + 'px';
        }
    }

    function showGrid(visible) {
        state.showGrid = visible;
        if (el.grid) { el.grid.hidden = !visible; }
        if (el.gridToggle) { el.gridToggle.setAttribute('aria-pressed', String(visible)); }
    }

    /**
     * Canvas background from `qtDesigner.canvasColor`: the one custom property the panel HTML
     * starts with. Empty removes it, so the canvas follows the editor theme again. A saved
     * setting arrives here while the preview stays as it is - no Qt frame for a colour.
     */
    function applyCanvasColor(value) {
        // An empty custom property is dropped by the CSSOM, so `var(--qtui-canvas, ...)` in
        // preview.css falls back to the editor theme again.
        const style = document.body?.style;
        if (!style) { return; }
        style.setProperty('--qtui-canvas', typeof value === 'string' ? value.trim() : '');
    }

    /**
     * Problems of the global style sheet setting (missing file, pasted C++ wrapper, broken
     * structure, a message Qt printed). They never block the preview: the strip stays collapsed
     * and only lists plain text. A frame without warnings clears it, so nothing stale survives
     * after the setting is fixed.
     */
    function syncStyleSheetWarnings(payload) {
        if (!el.sheetWarnings) { return; }
        const list = Array.isArray(payload && payload.styleSheetWarnings)
            ? payload.styleSheetWarnings.filter((w) => typeof w === 'string' && w.trim() !== '')
            : [];
        if (!list.length) {
            if (state.sheetWarningsKey || state.sheetWarningsOpen) {
                state.sheetWarningsKey = '';
                if (el.sheetWarningsTitle) { el.sheetWarningsTitle.textContent = ''; }
                if (el.sheetWarningsBody) { el.sheetWarningsBody.textContent = ''; }
                setSheetWarningsOpen(false);
            }
            el.sheetWarnings.hidden = true;
            return;
        }
        const key = list.join('\n');
        if (key !== state.sheetWarningsKey) {
            state.sheetWarningsKey = key;
            if (el.sheetWarningsTitle) {
                el.sheetWarningsTitle.textContent = l10n('Qt Designer setting problems ({0})', list.length);
            }
            if (el.sheetWarningsBody) { el.sheetWarningsBody.textContent = list.join('\n'); }
        }
        el.sheetWarnings.hidden = false;
    }

    function setSheetWarningsOpen(open) {
        state.sheetWarningsOpen = !!open;
        if (el.sheetWarningsToggle) {
            el.sheetWarningsToggle.setAttribute('aria-expanded', String(state.sheetWarningsOpen));
        }
        if (el.sheetWarningsBody) { el.sheetWarningsBody.hidden = !state.sheetWarningsOpen; }
        if (el.sheetWarnings && el.sheetWarnings.classList) {
            el.sheetWarnings.classList.toggle('open', state.sheetWarningsOpen);
        }
    }

    function syncStylePicker(configured = '', available) {
        if (!el.previewStyle) { return; }
        if (Array.isArray(available)) {
            state.availableStyles = available.slice().sort((a, b) => a.localeCompare(b));
        }
        const matched = state.availableStyles.find((style) => style.toLowerCase() === configured.toLowerCase());
        const unlisted = matched ? '' : configured;
        const key = JSON.stringify([state.availableStyles, unlisted]);
        if (state.styleOptionsKey !== key) {
            state.styleOptionsKey = key;
            el.previewStyle.textContent = '';
            for (const style of ['', ...state.availableStyles, ...(unlisted ? [unlisted] : [])]) {
                const option = elNew('option', null, style || l10n('System default'));
                option.value = style;
                if (style && style === unlisted) {
                    option.textContent = style + l10n('(unavailable)');
                    option.disabled = true;
                }
                el.previewStyle.appendChild(option);
            }
        }
        el.previewStyle.value = matched || configured;
        el.previewStyle.disabled = !state.availableStyles.length;
    }

    if (el.gridToggle) {
        el.gridToggle.addEventListener('click', () => {
            showGrid(!state.showGrid);
            vscode.postMessage({ type: 'setGridVisibility', visible: state.showGrid });
        });
    }
    if (el.sheetWarningsToggle) {
        el.sheetWarningsToggle.addEventListener('click', () => {
            setSheetWarningsOpen(!state.sheetWarningsOpen);
        });
    }
    document.getElementById('openResources')?.addEventListener('click', () => {
        vscode.postMessage({ type: 'openResources' });
    });
    if (el.previewStyle) {
        el.previewStyle.addEventListener('change', () => {
            vscode.postMessage({ type: 'setPreviewStyle', style: el.previewStyle.value });
        });
    }

    // Grid size of the top bar: written straight into the VS Code settings
    if (el.gridInput) {
        const commitGrid = () => {
            const v = Math.round(Number(el.gridInput.value));
            if (!Number.isFinite(v) || v < 1 || v > 200) {
                el.gridInput.value = String(state.gridSize);
                return;
            }
            if (v === state.gridSize) { return; }
            vscode.postMessage({ type: 'setGridSize', size: v });
        };
        el.gridInput.addEventListener('change', commitGrid);
        el.gridInput.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') { commitGrid(); el.gridInput.blur(); }
            if (e.key === 'Escape') { el.gridInput.value = String(state.gridSize); el.gridInput.blur(); }
        });
    }

    document.getElementById('zoomIn').addEventListener('click', () => {
        state.autoFit = false;
        setZoom(state.zoom * 1.25);
    });
    document.getElementById('zoomOut').addEventListener('click', () => {
        state.autoFit = false;
        setZoom(state.zoom / 1.25);
    });
    document.getElementById('fit').addEventListener('click', () => {
        state.autoFit = true;
        fitZoom();
    });
    document.getElementById('refresh').addEventListener('click', () => {
        vscode.postMessage({ type: 'refresh' });
    });
    document.getElementById('undo').addEventListener('click', () => {
        vscode.postMessage({ type: 'undo' });
    });
    document.getElementById('redo').addEventListener('click', () => {
        vscode.postMessage({ type: 'redo' });
    });
    document.getElementById('treeExpand').addEventListener('click', () => {
        if (!state.treeModel) { return; }
        state.treeTouched = true;
        state.expanded = new Set(QtUiTree.allKeys(state.treeModel));
        renderTree();
    });
    document.getElementById('treeCollapse').addEventListener('click', () => {
        state.treeTouched = true;
        state.expanded = new Set();
        renderTree();
    });


    el.alignBar.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-align]');
        if (!btn || btn.disabled) { return; }
        vscode.postMessage({
            type: 'align',
            mode: btn.dataset.align,
            paths: [...state.selected].map(keyToPath),
        });
    });

    el.viewport.addEventListener('wheel', (e) => {
        if (!e.ctrlKey) { return; }
        e.preventDefault();
        state.autoFit = false;
        setZoom(state.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
    }, { passive: false });

    window.addEventListener('resize', () => {
        if (menuEl || state.menuAt) { hideMenu(); }
        if (state.autoFit) { fitZoom(); }
    });

    window.addEventListener('message', (e) => {
        const msg = e.data;
        if (!msg || !msg.type) { return; }
        if (msg.type === 'render') { onRender(msg.payload); }
        else if (msg.type === 'dirty') {
            if (state.deferredPayload) { state.deferredPayload.dirty = msg.dirty; }
            if (state.payload) {
                state.payload.dirty = msg.dirty;
                updateRenderMeta(state.payload);
            }
        }
        else if (msg.type === 'gridVisibility') {
            // Keep the last frame in sync like gridSize / canvasColor: a render that was deferred
            // during a drag replays its own showGrid, and an old value would switch the dots back
            // on (or off) after the drag.
            const visible = msg.showGrid !== false;
            if (state.payload) { state.payload.showGrid = visible; }
            if (state.deferredPayload) { state.deferredPayload.showGrid = visible; }
            showGrid(visible);
        }
        else if (msg.type === 'gridSize') {
            if (state.payload) { state.payload.gridSize = msg.gridSize; }
            if (state.deferredPayload) { state.deferredPayload.gridSize = msg.gridSize; }
            applyGridSize(msg.gridSize);
        }
        else if (msg.type === 'canvasColor') {
            if (state.payload) { state.payload.canvasColor = msg.canvasColor; }
            if (state.deferredPayload) { state.deferredPayload.canvasColor = msg.canvasColor; }
            applyCanvasColor(msg.canvasColor);
        }
        else if (msg.type === 'select' || msg.type === 'selectMany') {
            if (msg.selectionEpoch !== undefined && msg.selectionEpoch !== state.selectionEpoch) { return; }
            if (msg.type === 'select') { onSelect(msg.payload); } else { onSelectMany(msg); }
        }
        else if (msg.type === 'renameWidget') {
            const widget = state.byPath.get(pathKey(msg.path));
            if (widget?.name === msg.previous) { widget.name = msg.name; }
        }
        else if (msg.type === 'paletteDialog') { window.qtDesignerPalette.open(msg, { t:l10n, post:(m) => vscode.postMessage(m) }); }
        else if (msg.type === 'paletteSaved') { window.qtDesignerPalette.saved(msg); }
        else if (msg.type === 'paletteLoaded') { window.qtDesignerPalette.load(msg); }
        else if (msg.type === 'richTipDialog') { window.qtDesignerRichTip?.open(msg, {t:l10n, post:(message) => vscode.postMessage(message)}); }
        else if (msg.type === 'richTipSaved') { window.qtDesignerRichTip?.saved(msg); }
        else if (msg.type === 'styleSheetDialog') {
            window.qtDesignerStyleSheetEditor.open(msg, { t: l10n, post: (message) => vscode.postMessage(message) });
        }
        else if (msg.type === 'styleSheetResourceResult') { window.qtDesignerStyleSheetEditor.resource(msg); }
        else if (msg.type === 'styleSheetSaved') { window.qtDesignerStyleSheetEditor.saved(msg); }
        else if (msg.type === 'itemsDialog') { onItemsDialog(msg); }
        else if (msg.type === 'selectPath') { pick(msg.path, !!msg.additive); }
        else if (msg.type === 'selectAll') { selectAllWidgets(); }
        else if (msg.type === 'nudgeSelection' && !itemDlg && !isTextEntry(document.activeElement)) {
            if (drag) { endDrag(true); }
            if (band) { endBand(false); }
            doNudge(msg.dx, msg.dy);
        }
        else if (msg.type === 'menu') {
            const at = state.menuAt;
            if (!at || (msg.request !== undefined && msg.request !== at.request)) { return; }
            showMenu(at.x, at.y, msg.items || [], msg.path, at.paths, msg.tab, at.point);
        }
        else if (msg.type === 'textEdit') {
            beginTextEdit(msg);
        }
        else if (msg.type === 'dragCapture') {
            void applyDragCapture(msg);
        }
        else if (msg.type === 'palettePreview') {
            applyPalettePreview(msg);
        }
        else if (msg.type === 'dragRejected' && awaitingDrag?.request === msg.request) {
            restoreDragPreview();
        }
    });

    // ----------------------------------------------------------- context menu

    let menuEl = null;
    let submenuEl = null;
    let submenuTrigger = null;
    let submenuCloseTimer;
    let menuRequest = 0;

    function hideSubmenu() {
        clearTimeout(submenuCloseTimer);
        submenuTrigger?.setAttribute('aria-expanded', 'false');
        if (submenuEl?.parentNode) { submenuEl.parentNode.removeChild(submenuEl); }
        submenuEl = null;
        submenuTrigger = null;
    }

    function hideMenu() {
        state.menuAt = null;
        hideSubmenu();
        if (!menuEl) { return; }
        if (menuEl.parentNode && menuEl.parentNode.removeChild) {
            menuEl.parentNode.removeChild(menuEl);
        }
        menuEl = null;
    }

    function positionMenu(menu, x, y, trigger) {
        const margin = 4;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        let bounds = menu.getBoundingClientRect();
        if (trigger) {
            const parent = menuEl.getBoundingClientRect();
            const right = vw - parent.left - parent.width - margin;
            const left = parent.left - margin;
            const openRight = right >= bounds.width || (left < bounds.width && right >= left);
            const room = openRight ? right : left;
            if (room < bounds.width && room >= 80) {
                menu.style.minWidth = '0';
                menu.style.maxWidth = room + 'px';
                bounds = menu.getBoundingClientRect();
            }
            x = openRight ? parent.left + parent.width - 1 : parent.left - bounds.width + 1;
            y = trigger.getBoundingClientRect().top - margin;
        }
        menu.style.left = Math.max(margin, Math.min(x, vw - bounds.width - margin)) + 'px';
        menu.style.top = Math.max(margin, Math.min(y, vh - bounds.height - margin)) + 'px';
    }

    /** @param point form point the menu was opened at, used by Qt-style "Paste" */
    function showMenu(x, y, items, path, paths, tab, point) {
        hideMenu();
        if (!items.some((it) => !it.sep && it.enabled)) { return; }
        function activate(it) {
            const openedAt = point;
            hideMenu();
            if (it.id === 'selectAll') { selectAllWidgets(); return; }
            if (it.id === 'selectAncestorPath') { pick(it.path, false); return; }
            if (it.id === 'props') { setSidePane('props'); return; }
            const message = { type: 'menuAction', id: it.id, path, paths, tab };
            if (it.id === 'paste') {
                // Qt: the pasted widgets land where the menu was opened, not where the row was
                // clicked. The epoch drops a paste the user selected past while it was running.
                if (openedAt) { message.point = openedAt; }
                message.selectionEpoch = state.selectionEpoch;
            }
            vscode.postMessage(message);
        }
        function openSubmenu(it, button, focus) {
            clearTimeout(submenuCloseTimer);
            if (submenuTrigger !== button) {
                hideSubmenu();
                if (!it.enabled || !it.items?.length) { return; }
                submenuTrigger = button;
                button.setAttribute('aria-expanded', 'true');
                submenuEl = buildMenu(it.items, button);
                document.body.appendChild(submenuEl);
                positionMenu(submenuEl, x, y, button);
            }
            if (focus) {
                Array.from(submenuEl.children).find(node => node.tagName === 'BUTTON' && !node.disabled)?.focus();
            }
        }
        function buildMenu(entries, trigger) {
            const menu = elNew('div', trigger ? 'ctx-menu ctx-menu-child' : 'ctx-menu');
            menu.setAttribute('role', 'menu');
            if (trigger) { menu.setAttribute('aria-label', trigger.textContent); }
            menu.addEventListener('mousedown', (e) => e.stopPropagation());
            const buttons = [];
            for (const it of entries) {
                if (it.sep) {
                    const sep = elNew('div', 'ctx-sep');
                    sep.setAttribute('role', 'separator');
                    menu.appendChild(sep);
                    continue;
                }
                const b = elNew('button', 'ctx-item', it.label);
                b.setAttribute('role', 'menuitem');
                b.tabIndex = -1;
                b.disabled = !it.enabled;
                if (it.items) {
                    b.classList.add('ctx-submenu');
                    b.setAttribute('aria-haspopup', 'menu');
                    b.setAttribute('aria-expanded', 'false');
                }
                b.addEventListener('click', () => {
                    if (it.items) { openSubmenu(it, b, true); } else { activate(it); }
                });
                b.addEventListener('pointerenter', () => {
                    clearTimeout(submenuCloseTimer);
                    if (trigger || b === submenuTrigger) { return; }
                    if (it.enabled && it.items?.length) {
                        openSubmenu(it, b, false);
                    } else if (submenuEl) {
                        // Give the pointer time to cross a plain row on its way to the open submenu.
                        submenuCloseTimer = setTimeout(hideSubmenu, 130);
                    }
                });
                menu.appendChild(b);
                if (it.enabled) { buttons.push(b); }
            }
            menu.addEventListener('pointerenter', () => { if (trigger) { clearTimeout(submenuCloseTimer); } });
            if (!trigger) { menu.addEventListener('scroll', hideSubmenu); }
            menu.addEventListener('keydown', (e) => {
                const i = buttons.indexOf(e.target);
                e.stopPropagation();
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    if (!trigger) { hideSubmenu(); }
                    const next = i < 0 ? 0 : (i + buttons.length + (e.key === 'ArrowDown' ? 1 : -1)) % buttons.length;
                    buttons[next]?.focus();
                } else if (e.key === 'ArrowRight' && e.target?.classList.contains('ctx-submenu')) {
                    e.preventDefault();
                    e.target.click();
                } else if (e.key === 'Escape' || (trigger && e.key === 'ArrowLeft')) {
                    e.preventDefault();
                    if (trigger) { hideSubmenu(); trigger.focus(); }
                    else { hideMenu(); ensureFocus(); }
                } else if (e.key === 'Tab') {
                    hideMenu();
                }
            });
            return menu;
        }
        menuEl = buildMenu(items);
        document.body.appendChild(menuEl);
        positionMenu(menuEl, x, y);
        Array.from(menuEl.children).find(node => node.tagName === 'BUTTON' && !node.disabled)?.focus({ preventScroll: true });
    }

    /**
     * Ask the extension for the menu items (it knows what the widget supports).
     *
     * @param point form point the menu was opened at (null outside the canvas) — Qt pastes there
     */
    function requestMenu(x, y, pathArr, tab, paths = [...state.selected].map(keyToPath), point = null) {
        hideMenu();
        state.menuAt = {
            x, y, path: pathArr, point,
            paths, request: ++menuRequest,
        };
        vscode.postMessage({
            type: 'contextMenu', path: pathArr, paths, tab, request: menuRequest,
        });
    }

    // ------------------------------------------------------- inline text edit

    let activeTextEdit = null;

    function cancelTextEdit() {
        activeTextEdit?.finish(false);
    }

    function positionTextEditor() {
        activeTextEdit?.position();
    }

    el.viewport.addEventListener('scroll', positionTextEditor);

    /** Double-click: edit the text right on the widget (also page titles as <attribute>) */
    function beginTextEdit({ path, value, prop, kind, isAttribute, align, multiline, anchor, widgetName, editor }) {
        cancelTextEdit();
        hideMenu();
        const w = state.byPath.get(pathKey(path));
        const box = anchor || w;
        if (!box || (w?.visible === false && !anchor)) { return; }
        const old = value === undefined ? '' : String(value);
        const isMultiline = !!multiline || old.includes('\n');

        const inp = document.createElement(isMultiline ? 'textarea' : 'input');
        if (!isMultiline) { inp.type = editor?.type ?? 'text'; }
        if (editor) {
            inp.required = true;
            if (editor.step) { inp.step = editor.step; }
            if (editor.min) { inp.min = editor.min; }
            if (editor.max) { inp.max = editor.max; }
        }
        inp.setAttribute('aria-label', editor?.label ?? l10n('Edit widget text'));
        inp.title = isMultiline
            ? l10n('Enter to save · Shift+Enter for a new line · Esc to cancel')
            : l10n('Enter to save · Esc to cancel');
        inp.className = 'inline-edit';
        const styled = Number.isFinite(anchor?.fontPx) && anchor.fontPx > 0;
        if (styled) {
            inp.classList.add('positioned-edit');
            inp.style.fontFamily = JSON.stringify(anchor.fontFamily) + ', sans-serif';
            inp.style.fontWeight = anchor.bold ? '700' : '400';
            inp.style.fontStyle = anchor.italic ? 'italic' : 'normal';
            inp.dir = anchor.rtl ? 'rtl' : 'ltr';
            if (anchor.rotation) { inp.style.transform = 'rotate(' + anchor.rotation + 'deg)'; }
        }
        inp.value = old;
        const initial = inp.value;
        const valid = () => !editor || (!!inp.value && inp.validity?.valid !== false);
        const metrics = styled ? document.createElement('canvas').getContext?.('2d') : null;
        const position = () => {
            const rect = el.stage.getBoundingClientRect();
            const z = state.zoom || 1;
            const lineHeight = styled ? Math.max(1, anchor.lineHeight * z) : 0;
            const calendar = editor && editor.type !== 'number';
            const minWidth = calendar ? (editor.type === 'datetime-local' ? 176 : 122) : 48;
            const vw = window.innerWidth || Infinity;
            const vh = window.innerHeight || Infinity;
            const width = Math.min(anchor?.rotation ? vh : vw, Math.max(minWidth, box.w * z));
            const height = styled
                ? (isMultiline ? Math.max(2 * lineHeight, box.h * z) : Math.max(calendar ? 16 : 0, lineHeight))
                : (isMultiline ? Math.min(180, Math.max(54, box.h * z)) : Math.min(32, Math.max(18, box.h * z)));
            const extraWidth = width - box.w * z;
            const centered = align === 'center' || anchor?.rotation;
            const x = rect.left + box.x * z - (centered ? extraWidth / 2 : align === 'right' ? extraWidth : 0);
            const fontSize = styled ? Math.max(1, anchor.fontPx * z)
                : Math.max(11, Math.min(22, Math.round(Math.min(height, box.h * z) * 0.55)));
            let y = rect.top + box.y * z + (isMultiline ? 0 : (box.h * z - height) / 2);
            if (metrics?.measureText && Number.isFinite(anchor?.ascent) && !calendar && !anchor.rotation) {
                metrics.font = [inp.style.fontStyle, inp.style.fontWeight, fontSize + 'px', inp.style.fontFamily].join(' ');
                const { fontBoundingBoxAscent: ascent, fontBoundingBoxDescent: descent } = metrics.measureText('Mg');
                if (Number.isFinite(ascent) && Number.isFinite(descent)) {
                    const qtBaseline = rect.top + (box.y + anchor.ascent) * z;
                    y = qtBaseline - (lineHeight - ascent - descent) / 2 - ascent;
                }
            }
            inp.style.left = (anchor?.rotation ? x : Math.max(0, Math.min(x, vw - width))) + 'px';
            inp.style.top = (anchor?.rotation ? y : Math.max(0, Math.min(y, vh - Math.min(height, lineHeight || height)))) + 'px';
            inp.style.width = width + 'px';
            inp.style.height = Math.min(height, vh) + 'px';
            inp.style.fontSize = fontSize + 'px';
            if (styled) { inp.style.lineHeight = lineHeight + 'px'; }
        };
        inp.style.textAlign = align === 'center' || align === 'right' ? align : 'left';

        let done = false;
        const finish = (save) => {
            if (done) { return; }
            done = true;
            const v = inp.value;
            activeTextEdit = null;
            if (inp.parentNode) { inp.parentNode.removeChild(inp); }
            if (save && valid() && v !== initial) {
                vscode.postMessage({
                    type: 'setProp', path, prop: prop || 'text', kind: kind || 'string',
                    value: v, isAttribute: !!isAttribute, widgetName,
                });
            }
        };
        inp.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.isComposing || e.keyCode === 229) { return; }
            if (e.key === 'Enter' && !(isMultiline && e.shiftKey)) {
                e.preventDefault();
                if (valid()) { finish(true); } else { inp.reportValidity?.(); }
            } else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
        });
        inp.addEventListener('blur', () => finish(true));
        document.body.appendChild(inp);
        activeTextEdit = { finish, position };
        position();
        inp.focus();
        if (!editor && inp.select) { inp.select(); }
    }

    // ---------------------------------------------------------------- keyboard

    function isTextEntry(target) {
        return target?.isContentEditable
            || ['INPUT', 'SELECT', 'TEXTAREA'].includes(String(target?.tagName ?? '').toUpperCase());
    }

    window.addEventListener('keydown', (e) => {
        if (e.isComposing || isTextEntry(e.target)) { return; }
        // With the items dialog open only Esc is handled, the canvas selection stays untouched
        if (itemDlg) {
            if (e.key === 'Escape') {
                e.preventDefault();
                closeItemDialog();
            }
            return;
        }
        const ctrl = e.ctrlKey || e.metaKey;
        const key = String(e.key || '').toLowerCase();

        if (ctrl && !e.altKey && !e.shiftKey && ['x', 'c', 'v'].includes(key)
            && !e.target?.closest?.('[role="dialog"]') && !drag && !band && !state.paletteDrag) {
            if (key !== 'v' && ![...state.selected].some(Boolean)) { return; }
            e.preventDefault();
            e.stopPropagation();
            hideMenu();
            const message = {
                type: 'menuAction', id: { x: 'cut', c: 'copy', v: 'paste' }[key],
                path: state.primary ?? [], paths: [...state.selected].map(keyToPath),
            };
            if (key === 'v') {
                // Qt: Ctrl+V pastes at the current mouse position. No point (the pointer left the
                // canvas) means the host keeps its own origin rule. The epoch lets the render that
                // follows drop a paste the user has selected past in the meantime.
                const point = canvasPastePoint();
                if (point) { message.point = point; }
                message.selectionEpoch = state.selectionEpoch;
            }
            vscode.postMessage(message);
            return;
        }

        if (ctrl && key === 'a' && !e.altKey && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            selectAllWidgets();
            return;
        }

        if (key === 'f2' && state.selected.size === 1 && state.primary && !drag && !band) {
            e.preventDefault();
            vscode.postMessage({ type: 'editText', path: state.primary });
            return;
        }

        if (ctrl && !e.shiftKey && key === 'z') {
            e.preventDefault();
            vscode.postMessage({ type: 'undo' });
            return;
        }
        if (ctrl && (key === 'y' || (e.shiftKey && key === 'z'))) {
            e.preventDefault();
            vscode.postMessage({ type: 'redo' });
            return;
        }
        if (e.key === 'Escape') {
            if (band) {
                e.preventDefault();
                endBand(false);
                return;
            }
            if (drag || pendingDrag) {
                e.preventDefault();
                endDrag(false);
                return;
            }
            if (state.paletteDrag) {
                e.preventDefault();
                setPaletteDrag(null);
                return;
            }
            if (menuEl || state.menuAt) {
                e.preventDefault();
                hideMenu();
                return;
            }
            if (clearSelection()) {
                e.preventDefault();
                return;
            }
        }
        if (e.key === 'Delete' || e.key === 'Backspace') {
            if (state.selected.size === 0) { return; }
            e.preventDefault();
            hideMenu();
            vscode.postMessage({
                type: 'deleteWidget', paths: [...state.selected].map(keyToPath),
            });
            return;
        }
        if (state.selected.size === 0) { return; }
        const step = stepFor(e);
        let dx = 0;
        let dy = 0;
        if (e.key === 'ArrowLeft') { dx = -step; }
        else if (e.key === 'ArrowRight') { dx = step; }
        else if (e.key === 'ArrowUp') { dy = -step; }
        else if (e.key === 'ArrowDown') { dy = step; }
        else { return; }

        e.preventDefault();
        if (drag) { endDrag(true); }
        if (band) { endBand(false); }
        doNudge(dx, dy);
    });

    // Script errors are always reported to the extension: an exception in the webview otherwise
    // only shows up in DevTools and looks like "clicking does nothing", which is hard to debug.
    window.addEventListener('error', (e) => {
        const msg = String((e && e.message) || 'unknown');
        vscode.postMessage({
            type: 'webviewError',
            message: msg,
            where: String((e && e.filename) || '') + ':' + String((e && e.lineno) || 0),
            stack: String((e && e.error && e.error.stack) || ''),
        });
        if (el.status) { el.status.textContent = l10n('Script error: {0}', msg); }
    });
    window.addEventListener('unhandledrejection', (e) => {
        const r = e && e.reason;
        const msg = String((r && r.message) || r || 'unhandled rejection');
        vscode.postMessage({
            type: 'webviewError', message: 'Promise: ' + msg,
            stack: String((r && r.stack) || ''),
        });
        if (el.status) { el.status.textContent = l10n('Script error: {0}', msg); }
    });

    updateAlignBar();
    vscode.postMessage({ type: 'ready' });
}());
