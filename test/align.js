#!/usr/bin/env node
/** Unit tests for the align / distribute / same-size geometry. Usage: node test/align.js */
'use strict';

const { alignRects, minSelection, needsContainer, rectToString } = require('../out/align.js');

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
    if (cond) {
        console.log(`  ✓ ${name}`);
    } else {
        failures++;
        console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
    }
}

// three widgets: x = 10 / 100 / 200, width 40 / 60 / 30, y = 0 / 20 / 50, height 20 / 30 / 10
const rects = () => ([
    { x: 10, y: 0, w: 40, h: 20 },
    { x: 100, y: 20, w: 60, h: 30 },
    { x: 200, y: 50, w: 30, h: 10 },
]);

console.log('Align');
eq('left -> all x are 10', alignRects(rects(), 'left').map((r) => r.x), [10, 10, 10]);
eq('right -> all right edges are 230', alignRects(rects(), 'right').map((r) => r.x + r.w), [230, 230, 230]);
eq('centre -> all centres are 120', alignRects(rects(), 'hcenter').map((r) => r.x + r.w / 2), [120, 120, 120]);
eq('top -> all y are 0', alignRects(rects(), 'top').map((r) => r.y), [0, 0, 0]);
eq('bottom -> all bottom edges are 60', alignRects(rects(), 'bottom').map((r) => r.y + r.h), [60, 60, 60]);
eq('vertical centre -> all centres are 30', alignRects(rects(), 'vcenter').map((r) => r.y + r.h / 2), [30, 30, 30]);

console.log('\nSame size');
eq('same width -> all widths are 60', alignRects(rects(), 'sameWidth').map((r) => r.w), [60, 60, 60]);
eq('same height -> all heights are 30', alignRects(rects(), 'sameHeight').map((r) => r.h), [30, 30, 30]);
eq('same size -> 60x30', alignRects(rects(), 'sameSize').map((r) => `${r.w}x${r.h}`),
    ['60x30', '60x30', '60x30']);
eq('same width does not move anything', alignRects(rects(), 'sameWidth').map((r) => r.x), [10, 100, 200]);

console.log('\nEqual spacing (inside the selection)');
{
    const out = alignRects(rects(), 'hdistribute');
    eq('horizontal distribute -> x', out.map((r) => r.x), [10, 95, 200]);
    eq('horizontal distribute -> first and last stay', [out[0].x, out[2].x + out[2].w], [10, 230]);
    const gaps = [out[1].x - (out[0].x + out[0].w), out[2].x - (out[1].x + out[1].w)];
    ok('gaps are equal', gaps[0] === gaps[1], JSON.stringify(gaps));
}
{
    const out = alignRects(rects(), 'vdistribute');
    eq('vertical distribute -> y', out.map((r) => r.y), [0, 20, 50]);
}
{
    const shuffled = [
        { x: 200, y: 0, w: 30, h: 10 },
        { x: 10, y: 0, w: 40, h: 20 },
        { x: 100, y: 0, w: 60, h: 30 },
    ];
    eq('shuffled input is sorted by coordinate', alignRects(shuffled, 'hdistribute').map((r) => r.x), [200, 10, 95]);
}

console.log('\nDistribute inside the parent');
{
    const boxes = [
        { x: 0, y: 0, w: 40, h: 20 },
        { x: 100, y: 0, w: 40, h: 20 },
        { x: 150, y: 0, w: 40, h: 20 },
    ];
    const out = alignRects(boxes, 'hspaceEven', { w: 200, h: 200 });
    eq('spacing including the edges -> x', out.map((r) => r.x), [20, 80, 140]);
    const gaps = [
        out[0].x,
        out[1].x - (out[0].x + out[0].w),
        out[2].x - (out[1].x + out[1].w),
        200 - (out[2].x + out[2].w),
    ];
    ok('all four gaps are equal', new Set(gaps).size === 1, JSON.stringify(gaps));
    ok('missing parent size reports an error', 'error' in alignRects(boxes, 'hspaceEven'));
    ok('wider than the parent reports an error', 'error' in alignRects(
        [{ x: 0, y: 0, w: 120, h: 10 }, { x: 0, y: 0, w: 120, h: 10 }],
        'hspaceEven', { w: 200, h: 200 }));
    ok('needsContainer', needsContainer('hspaceEven') && !needsContainer('left'));
    const vout = alignRects(
        [{ x: 0, y: 0, w: 10, h: 40 }, { x: 0, y: 100, w: 10, h: 40 }],
        'vspaceEven', { w: 200, h: 200 });
    eq('vertical spacing including the edges -> y', vout.map((r) => r.y), [40, 120]);
}

console.log('\nError handling');
ok('two widgets cannot be distributed', 'error' in alignRects([rects()[0], rects()[1]], 'hdistribute'));
ok('one widget cannot be aligned', 'error' in alignRects([rects()[0]], 'left'));
ok('unknown mode reports an error', 'error' in alignRects(rects(), 'nope'));
{
    const touching = [
        { x: 0, y: 0, w: 100, h: 10 },
        { x: 100, y: 0, w: 100, h: 10 },
        { x: 200, y: 0, w: 100, h: 10 },
    ];
    const out = alignRects(touching, 'hdistribute');
    ok('already touching: distributing is a no-op',
        !('error' in out) && out.every((r, i) => r.x === touching[i].x));
    const overlapping = [
        { x: 0, y: 0, w: 200, h: 10 },
        { x: 100, y: 0, w: 200, h: 10 },
        { x: 200, y: 0, w: 200, h: 10 },
    ];
    ok('overlapping widgets report an error', 'error' in alignRects(overlapping, 'hdistribute'));
}

console.log('\nHelpers');
eq('minSelection: distribute=3', [minSelection('hdistribute'), minSelection('left')], [3, 2]);
eq('rectToString', rectToString({ x: 1, y: 2, w: 3, h: 4 }), '1,2,3,4');

console.log(`\n${failures === 0 ? 'All passed' : failures + ' failed'}`);
process.exit(failures === 0 ? 0 : 1);
