'use strict';
// Exercise the actual webview dialog, including picker and write acknowledgments.
const assert = require('node:assert/strict');
const { El } = require('./_dom');
const editor = require('../media/styleSheetEditor');
class Element extends El {
    constructor(tag) { super(tag); this.attrs = {}; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    focus() { document.activeElement = this; }
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
    click() { this.dispatch('click'); }
}
global.document = { body: new Element('body'), createElement: (tag) => new Element(tag) };
const original = new Element('button'); original.focus();
const messages = [];
const get = (id) => document.body.querySelector(`[data-qss="${id}"]`);
const click = (id) => { assert.ok(get(id), id); get(id).click(); };
const open = (value) => editor.open({ token: 't', value, name: 'btn' }, { post: (m) => messages.push(m) });
const src = () => get('source');
const { checkStyleSheet, fontClauses, gradientClause } = editor.util;
assert.deepEqual(checkStyleSheet('QLabel { /* note */ background-image: url(:/a.png); qproperty-iconSize: 12px; }'), []);
assert.ok(checkStyleSheet('QLabel { color:red;').some((m) => m.severity === 'error'));
assert.match(gradientClause({kind:'qlineargradient', x1:0.1, y1:0.2, x2:0.9, y2:0.8}).value, /x1:0.1, y1:0.2, x2:0.9, y2:0.8/);
const font = fontClauses({family:'Arial', size:12, unit:'pt', bold:true, underline:true});
assert.equal(font.find(c => c.property === 'text-decoration').value, 'underline');
assert.doesNotMatch(font.find(c => c.property === 'font').value, /underline/);
assert.ok(open('QPushButton { color:red; }'));
assert.equal(src().getAttribute('aria-label'), 'Style sheet');
const root = () => get('card').parentNode;
const key = (node, k) => node.dispatch('keydown', { key: k, stopPropagation() { }, preventDefault() { } });
const press = (node) => root().dispatch('mousedown', { target: node, stopPropagation() { }, preventDefault() { } });
const confirm = () => {
    assert.equal(get('chooser-ok').textContent, 'OK');
    get('chooser').dispatch('submit', { preventDefault() {} });
};
// The split arrow is a real toggle now and the list is a menu of the dialog: a native <select>
// popup is painted by the platform and ignored the theme, so it showed up white on the dark card.
const openMenu = (tool) => { get(tool + '-properties').click(); const menu = get('property-menu'); assert.ok(menu, tool + ' menu'); return menu; };
const menuProps = (tool) => { const props = openMenu(tool).children.map((i) => i.dataset.prop); get(tool + '-properties').click(); return props; };
const choose = (tool, prop) => { openMenu(tool); const item = document.body.querySelector(`[data-prop="${prop}"]`); assert.ok(item, prop); item.click(); };
const colors = ['color','background-color','alternate-background-color','border-color','border-top-color','border-right-color','border-bottom-color','border-left-color','gridline-color','selection-color','selection-background-color'];
const tags = (node) => [node.tagName, ...node.children.map(tags)].join(' ');
assert.equal(get('color-properties').tagName, 'BUTTON');
assert.equal(get('color-properties').getAttribute('aria-haspopup'), 'menu');
assert.doesNotMatch(tags(root()), /SELECT/);
for (const tool of ['gradient','color']) assert.deepEqual(menuProps(tool), colors);
assert.deepEqual(menuProps('resource'), ['background-image','border-image','image']);
// keyboard: arrows and End walk the list, Enter chooses, Escape closes back onto the arrow
openMenu('color');
key(get('property-menu'), 'ArrowDown');
assert.equal(document.activeElement.dataset.prop, colors[1]);
key(get('property-menu'), 'End');
assert.equal(document.activeElement.dataset.prop, colors[colors.length - 1]);
key(get('property-menu'), 'Enter');
assert.equal(get('property-menu'), null);
assert.ok(get('pick'));
assert.equal(get('pick').type, 'text');
assert.equal(get('card').inert, true);
key(root(), 'Escape');
assert.equal(get('pick'), null);
assert.equal(get('card').inert, false);
openMenu('gradient');
key(get('property-menu'), 'Escape');
assert.equal(get('property-menu'), null);
assert.equal(document.activeElement, get('gradient-properties'));
// mouse: the arrow toggles, a press next to the menu closes it, one inside does not
openMenu('color');
press(get('card'));
assert.equal(get('property-menu'), null);
openMenu('color');
press(document.body.querySelector('[data-prop="color"]'));
assert.ok(get('property-menu'));
get('color-properties').click();
assert.equal(get('property-menu'), null);
assert.equal(get('role'),null);
src().value = ''; src().setSelectionRange(0,0);
for (const prop of colors) {
    choose('color', prop);
    confirm();
    assert.equal(get('chooser'), null);
}
assert.equal(src().value, colors.map(p=>p+': rgb(255, 255, 255);').join('\n'));
src().value = 'border-color: old;'; src().setSelectionRange(14,17);
click('color'); get('pick').value = 'invalid';
confirm();
assert.ok(get('chooser'));
assert.equal(src().value, 'border-color: old;');
get('pick').value = '#102030'; get('alpha').value = '128'; confirm();
assert.equal(src().value, 'border-color: rgba(16, 32, 48, 128);');
src().value = 'QPushButton { color:red; }'; src().setSelectionRange(24,24);
choose('gradient','border-color'); confirm();
assert.match(src().value,/border-color: qlineargradient/);
assert.match(src().value, /qlineargradient\([\s\S]*\);\s*}\s*$/);
const beforeFont = src().value;
click('font'); get('family').value = 'Arial'; click('chooser-cancel');
assert.equal(src().value, beforeFont);
assert.equal(get('chooser'), null);
click('font'); get('family').value = 'Arial'; confirm();
assert.match(src().value, /font: bold 9pt "Arial";/);
assert.equal(document.activeElement, src());
assert.equal(messages.length, 0);
click('resource');
assert.deepEqual(messages.at(-1), { type:'styleSheetResource', token:'t' });
assert.equal(editor.resource({token:'stale', path:':/wrong'}), false);
assert.equal(editor.resource({token:'t', path:':/ui/my icon.png'}), true);
assert.ok(src().value.includes('url(":/ui/my icon.png")'));
const value = '\n  QLabel { color: red; }\n'; src().value = value; src().dispatch('input');
click('apply'); assert.deepEqual(messages.at(-1), {type:'saveStyleSheet',token:'t',value,close:false});
assert.equal(editor.saved({token:'stale',ok:true}), false);
assert.ok(editor.saved({token:'t',ok:true})); assert.ok(editor.isOpen());
click('ok'); assert.ok(editor.isOpen()); assert.equal(messages.at(-1).close, true);
assert.ok(editor.saved({token:'t',ok:false})); assert.ok(editor.isOpen());
click('ok'); editor.saved({token:'t',ok:true}); assert.equal(editor.isOpen(),false);
assert.equal(document.activeElement, original);
const count = messages.filter(m=>m.type==='saveStyleSheet').length;
open(''); src().value = 'color:blue;'; src().dispatch('input'); click('cancel');
if(editor.isOpen()) click('cancel');
assert.equal(editor.isOpen(),false); assert.equal(messages.at(-1).type,'closeStyleSheet');
assert.equal(messages.filter(m=>m.type==='saveStyleSheet').length,count);
console.log('Style sheet editor: syntax hints, gradient, font, resources, whitespace, apply, cancel, focus and stale acknowledgments passed.');

// ------------------------------------------------------------ Qt colour picker
// The data-qss contract of the colour dialog: pick and alpha plus hue (0-359), saturation,
// value, R/G/B (0-255), color-plane, 48 basic colours, 16 custom slots and add-custom-color.
// Hex, R/G/B and HSV mirror one another, an alpha change leaves the colour alone, the first
// custom slot comes back after a reopen, and an invalid field never reaches the style sheet.
const numOf = (name) => { const node = get(name); return node === null ? NaN : Number(String(node.value).trim()); };
const hexOf = () => { const node = get('pick'); return node === null ? '' : String(node.value).trim().replace(/^#/i, '').toLowerCase(); };
// one user edit of a field: a browser fires input while typing and change once it is left
const edit = (name, v) => { const node = get(name); assert.ok(node, 'hook ' + name); node.value = String(v); node.dispatch('input'); node.dispatch('change'); };
const openPicker = () => { assert.equal(get('chooser'), null, 'no chooser is open before the tool runs'); choose('color', 'color'); assert.ok(get('chooser'), 'the colour chooser opened'); };
const blankBuffer = () => { src().value = ''; src().setSelectionRange(0, 0); };
const tryOK = () => { get('chooser').dispatch('submit', { preventDefault() { } }); return !get('chooser'); };
// Cancel arms on the first press while the buffer is dirty, so a reopen presses through it
const closeDialog = () => { if (get('chooser')) { click('chooser-cancel'); } for (let i = 0; i < 3 && editor.isOpen(); i += 1) { click('cancel'); } assert.equal(editor.isOpen(), false, 'the dialog closed for the reopen check'); };

open('');
openPicker();

// the two colour sets of QColorDialog, and what an untouched picker shows
for (let i = 0; i < 48; i += 1) assert.ok(get('basic-color-' + i), 'basic colour ' + i);
assert.equal(get('basic-color-48'), null, 'the basic set holds 48 colours and no more');
for (let i = 0; i < 16; i += 1) assert.ok(get('custom-color-' + i), 'custom colour ' + i);
assert.equal(get('custom-color-16'), null, 'the custom set holds 16 slots and no more');
assert.equal(hexOf(), 'ffffff', 'the picker starts at #ffffff');
assert.equal(numOf('alpha'), 255, 'the picker starts fully opaque');

// one hex edit: the exact triple survives the way through HSV; the alpha is not part of it
edit('pick', '#ff0100');
assert.equal(hexOf(), 'ff0100', 'the hex field keeps #ff0100');
assert.deepEqual([numOf('red'), numOf('green'), numOf('blue')], [255, 1, 0], 'R/G/B keep the single step');
assert.equal(numOf('hue'), 0, 'red sits at hue 0');
assert.equal(numOf('saturation'), 255, 'pure red is fully saturated');
assert.equal(numOf('value'), 255, 'pure red sits at full value');
edit('alpha', '128');
assert.equal(hexOf(), 'ff0100', 'the alpha change leaves the hex alone');
assert.deepEqual([numOf('red'), numOf('green'), numOf('blue')], [255, 1, 0], 'and leaves R/G/B alone');

// add-custom-color stores colour and alpha and writes nothing itself; OK inserts the QSS
get('add-custom-color').click();
assert.ok(get('chooser'), 'add-custom-color leaves the chooser open');
assert.equal(src().value, '', 'add-custom-color writes nothing to the style sheet');
assert.ok(tryOK(), 'OK commits a colour with a channel of 1');
assert.equal(src().value, 'color: rgba(255, 1, 0, 128);', 'the QSS is the exact colour and alpha');

// the custom palette lives for the session of the dialog: slot 0 comes back after a reopen
closeDialog();
open('');
openPicker();
get('custom-color-0').click();
assert.equal(hexOf(), 'ff0100', 'custom slot 0 kept its colour across a reopen');
assert.equal(numOf('alpha'), 128, 'and its alpha');

// Cancel closes the chooser and writes nothing
blankBuffer();
edit('pick', '#ff0000');
click('chooser-cancel');
assert.equal(get('chooser'), null, 'Cancel closes the chooser');
assert.equal(src().value, '', 'Cancel in the chooser writes nothing');

// HSV is a way in and not only a readout: one primary walked from the three number fields
openPicker();
edit('hue', 240); edit('saturation', 255); edit('value', 255);
assert.equal(hexOf(), '0000ff', 'HSV writes the primary back into the hex field');
assert.deepEqual([numOf('red'), numOf('green'), numOf('blue')], [0, 0, 255], 'and into R/G/B');
edit('value', 0);
assert.equal(hexOf(), '000000', 'value 0 is black whatever the hue and saturation');

// the spectrum: hue on x, saturation on y with 255 on top, and it answers the keyboard
edit('hue', 240); edit('saturation', 255); edit('value', 255);
const plane = get('color-plane');
assert.ok(plane, 'hook color-plane');
assert.equal(plane.getAttribute('aria-valuemin'), '0', 'the plane slider starts at hue 0');
assert.equal(plane.getAttribute('aria-valuemax'), '359', 'and ends at hue 359');
assert.equal(plane.style.getPropertyValue('--qss-x'), '66.67%', 'hue 240 sits two thirds across');
assert.equal(plane.style.getPropertyValue('--qss-y'), '0.00%', 'a full saturation sits at the top');
edit('alpha', '96');
blankBuffer();
key(plane, 'ArrowRight');
assert.equal(numOf('hue'), 241, 'ArrowRight steps the hue');
key(plane, 'ArrowDown');
assert.equal(numOf('saturation'), 254, 'ArrowDown steps the saturation down from the top');
assert.equal(numOf('alpha'), 96, 'the keyboard keeps the alpha');
assert.equal(src().value, '', 'a key alone never writes to the style sheet');
assert.ok(tryOK(), 'the colour the keyboard moved to commits like any other');
assert.match(src().value, /^color: rgba\(\d+, \d+, 255, 96\);$/, 'with the alpha that was set');

// a field that is not a valid colour or number is never committed
openPicker();
const refused = (name, bad) => {
    blankBuffer();
    edit(name, bad);
    assert.equal(tryOK(), false, 'OK must refuse ' + name + ' = ' + JSON.stringify(bad));
    assert.ok(get('chooser'), 'the chooser stays open for ' + name + ' = ' + JSON.stringify(bad));
    assert.equal(src().value, '', 'nothing is inserted for ' + name + ' = ' + JSON.stringify(bad));
};
for (const bad of ['', 'notacolor', '#12345']) { refused('pick', bad); }
for (const bad of ['', 'abc', '256']) { refused('alpha', bad); }
edit('pick', '#00ff00'); edit('alpha', '255');
blankBuffer();
assert.ok(tryOK(), 'a valid colour commits again after the refusals');
assert.equal(src().value, 'color: rgb(0, 255, 0);', 'at full alpha that is the plain rgb form');
closeDialog();
console.log('Qt colour picker: 48 and 16 colour slots, hex precision through HSV, the alpha, add-custom-color across a reopen, Cancel, the spectrum keyboard and refused input passed.');
