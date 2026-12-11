#!/usr/bin/env node
/** Unit tests for the widget tree logic (collapse / visible rows / expand ancestors). Usage: node test/tree.js */
'use strict';

const tree = require('../media/tree.js');

let failures = 0;
function eq(name, actual, expected) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e) {
        console.log(`  ✓ ${name}`);
    } else {
        failures++;
        console.log(`  x ${name}\n      expected ${e}\n      actual   ${a}`);
    }
}
function ok(name, cond, detail) {
    if (cond) { console.log(`  ✓ ${name}`); } else { failures++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

// DFS pre-order list as produced by the renderer flatten step
const widgets = [
    { path: [], depth: 0, name: 'root' },
    { path: [0], depth: 1, name: 'a' },
    { path: [0, 0], depth: 2, name: 'a0' },
    { path: [0, 1], depth: 2, name: 'a1' },
    { path: [1], depth: 1, name: 'b' },
];

console.log('Build');
const model = tree.buildModel(widgets);
eq('number of roots', model.roots.length, 1);
eq('root key', model.roots[0].key, '');
eq('children of the root', model.roots[0].children.map((n) => n.key), ['0', '1']);
eq('children of a', model.byKey.get('0').children.map((n) => n.key), ['0.0', '0.1']);
eq('b has no children', model.byKey.get('1').children.length, 0);
eq('byKey covers everything', model.byKey.size, widgets.length);
ok('parent pointers are right', model.byKey.get('0.1').parent.key === '0');

console.log('\nVisible rows (all collapsed by default)');
{
    const rows = tree.visibleRows(model, new Set());
    eq('only the root is visible', rows.map((r) => r.node.key), ['']);
    eq('root depth is 0', rows[0].depth, 0);
}
console.log('\nExpand one level');
{
    const rows = tree.visibleRows(model, new Set(['']));
    eq('root + direct children', rows.map((r) => r.node.key), ['', '0', '1']);
    eq('child depth', rows.map((r) => r.depth), [0, 1, 1]);
}
console.log('\nExpand two levels');
{
    const rows = tree.visibleRows(model, new Set(['', '0']));
    eq('expanding a shows a0/a1', rows.map((r) => r.node.key), ['', '0', '0.0', '0.1', '1']);
    eq('a0 depth', rows.map((r) => r.depth), [0, 1, 2, 2, 1]);
}
console.log('\nOnly the child is expanded, the root is not');
{
    const rows = tree.visibleRows(model, new Set(['0']));
    eq('children stay hidden while the root is collapsed', rows.map((r) => r.node.key), ['']);
}

console.log('\nAncestors');
eq('an empty path has no ancestors', tree.ancestorsOf([]), []);
eq('the first level has only the root', tree.ancestorsOf([2]), ['']);
eq('second level ancestors', tree.ancestorsOf([0, 1]), ['', '0']);
eq('third level ancestors', tree.ancestorsOf([0, 1, 2]), ['', '0', '0.1']);
{
    // simulate "select a deep widget -> expand its ancestors"
    const expanded = new Set();
    for (const a of tree.ancestorsOf([0, 1])) { expanded.add(a); }
    const rows = tree.visibleRows(model, expanded);
    ok('a1 is in the visible rows after selecting it', rows.some((r) => r.node.key === '0.1'));
    ok('a0 is visible too (sibling)', rows.some((r) => r.node.key === '0.0'));
}

console.log('\nMisc');
eq('allKeys', tree.allKeys(model).sort(), ['', '0', '0.0', '0.1', '1']);
eq('keyOf', [tree.keyOf([]), tree.keyOf([3, 4])], ['', '3.4']);
{
    // real case: many siblings under one parent, all visible once it is expanded
    const many = [{ path: [], depth: 0 }];
    for (let i = 0; i < 20; i++) { many.push({ path: [i], depth: 1 }); }
    const m2 = tree.buildModel(many);
    eq('20 children', tree.visibleRows(m2, new Set([''])).length, 21);
}

console.log('\nSearch');
{
    const keys = (q) => tree.searchRows(model, q).map((r) => r.node.key);
    const hits = (q) => tree.searchRows(model, q).map((r) => !!r.hit);

    eq('leaf hit: ancestor path is kept', keys('a0'), ['', '0', '0.0']);
    eq('ancestors do not count as hits', hits('a0'), [false, false, true]);
    eq('a parent hit brings its matching children', keys('a'), ['', '0', '0.0', '0.1']);
    eq('unrelated siblings are hidden', keys('a').indexOf('1'), -1);
    eq('search is case insensitive', keys('A0'), keys('a0'));
    eq('search matches the class name', tree.searchRows(
        tree.buildModel([
            { path: [], depth: 0, name: 'root', cls: 'QWidget' },
            { path: [0], depth: 1, name: 'x', cls: 'QPushButton' },
        ]), 'pushbutton').map((r) => r.node.key), ['', '0']);
    eq('no hits', keys('zzz'), []);
    eq('an empty query returns nothing (caller uses normal expansion)', keys(''), []);
    eq('depths are right while searching', tree.searchRows(model, 'a0').map((r) => r.depth), [0, 1, 2]);
}

console.log(`\n${failures === 0 ? 'All passed' : failures + ' failed'}`);
process.exit(failures === 0 ? 0 : 1);
