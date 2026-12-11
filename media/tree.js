// Pure logic of the widget tree (build / visible rows / expand ancestors).
// Kept separate so it can be unit-tested in Node: used by the webview and requireable.
(function (root, factory) {
    if (typeof module === 'object' && module.exports) {
        module.exports = factory();
    } else {
        root.QtUiTree = factory();
    }
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    function keyOf(pathArr) {
        return pathArr.join('.');
    }

    /**
     * Rebuild the tree from the DFS pre-order flat list produced by the renderer.
     * widgets: [{ path, ... }]; a parent always comes before its children.
     */
    function buildModel(widgets) {
        const byKey = new Map();
        const roots = [];
        for (const w of widgets) {
            const key = keyOf(w.path);
            const searchText = `${w.name || ''} ${w.declaredClass || ''} ${w.cls || ''}`.toLowerCase();
            const node = { key, w, searchText, children: [], parent: null };
            byKey.set(key, node);
            const directParent = w.path.length ? byKey.get(keyOf(w.path.slice(0, -1))) : null;
            const parent = directParent?.w.internal ? directParent.parent : directParent;
            node.parent = parent || null;
            if (w.internal) { continue; }
            if (parent) {
                parent.children.push(node);
            } else {
                roots.push(node);
            }
        }
        return { roots, byKey };
    }

    /** Ancestor keys that must be expanded for the pathArr row to be visible */
    function ancestorsOf(pathArr) {
        const out = [];
        for (let i = 0; i < pathArr.length; i++) {
            out.push(keyOf(pathArr.slice(0, i)));
        }
        return out;
    }

    /** DFS that only returns visible rows (descend only into expanded nodes) */
    function visibleRows(model, expanded) {
        const rows = [];
        const walk = (node, depth) => {
            rows.push({ node, depth });
            if (!expanded.has(node.key)) { return; }
            for (const child of node.children) { walk(child, depth + 1); }
        };
        for (const r of model.roots) { walk(r, 0); }
        return rows;
    }

    /**
     * Search rows: keep nodes that match themselves or have a matching descendant,
     * so the ancestor path of a hit is still there. Expansion state is ignored.
     */
    function searchRows(model, query) {
        const q = String(query || '').trim().toLowerCase();
        const rows = [];
        if (!q) { return rows; }
        const visit = (node, depth) => {
            const start = rows.length;
            const hit = node.searchText.includes(q);
            rows.push({ node, depth, hit });
            for (const child of node.children) { visit(child, depth + 1); }
            if (!hit && rows.length === start + 1) { rows.pop(); }
        };
        for (const root of model.roots) { visit(root, 0); }
        return rows;
    }

    function allKeys(model) {
        return [...model.byKey.keys()];
    }

    return { keyOf, buildModel, ancestorsOf, visibleRows, searchRows, allKeys };
}));
