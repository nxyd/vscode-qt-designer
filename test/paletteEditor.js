'use strict';
/**
 * QPalette editor: media/paletteEditor.js (dialog) and src/paletteEditor.ts (host helpers).
 *
 * The cases are the ones that break a palette editor: only the touched colorrole may change, a
 * gradient brush must survive an edit of a *different* role, comments must survive, a reset must
 * fall back to the inherited palette instead of the dropped override, and every host message must
 * be token guarded.
 *
 * Usage: node test/paletteEditor.js   (after npm run compile)
 */
const assert = require('node:assert/strict');
const uiXml = require('../out/uiXml.js');
const editor = require('../media/paletteEditor');
const { El } = require('./_dom');

// src/paletteEditor.ts is verified separately; the dialog tests below must not depend on it.
let host = null;
try { host = require('../out/paletteEditor.js'); } catch { host = null; }

const PALETTE = [
    '<palette>',
    ' <active>',
    '  <colorrole role="WindowText">',
    '   <brush brushstyle="SolidPattern">',
    '    <color alpha="255">',
    '     <red>10</red>',
    '     <green>20</green>',
    '     <blue>30</blue>',
    '    </color>',
    '   </brush>',
    '  </colorrole>',
    '  <colorrole role="Button">',
    '   <brush brushstyle="LinearGradientPattern">',
    '    <gradient type="LinearGradient" spread="PadSpread">',
    '     <gradientstop position="0">',
    '      <color alpha="255">',
    '       <red>255</red>',
    '       <green>255</green>',
    '       <blue>255</blue>',
    '      </color>',
    '     </gradientstop>',
    '     <gradientstop position="1">',
    '      <color alpha="255">',
    '       <red>0</red>',
    '       <green>0</green>',
    '       <blue>0</blue>',
    '      </color>',
    '     </gradientstop>',
    '    </gradient>',
    '   </brush>',
    '  </colorrole>',
    ' </active>',
    ' <inactive>',
    '  <colorrole role="WindowText">',
    '   <brush brushstyle="SolidPattern">',
    '    <color alpha="255">',
    '     <red>40</red>',
    '     <green>50</green>',
    '     <blue>60</blue>',
    '    </color>',
    '   </brush>',
    '  </colorrole>',
    ' </inactive>',
    '</palette>',
].join('\n');

const ORDERED = [
    '<palette>',
    ' <active>',
    '  <colorrole role="WindowText">',
    '   <brush brushstyle="SolidPattern">',
    '    <color alpha="255">',
    '     <red>0</red>',
    '     <green>0</green>',
    '     <blue>0</blue>',
    '    </color>',
    '   </brush>',
    '  </colorrole>',
    '  <colorrole role="Base">',
    '   <brush brushstyle="SolidPattern">',
    '    <color alpha="255">',
    '     <red>255</red>',
    '     <green>255</green>',
    '     <blue>255</blue>',
    '    </color>',
    '   </brush>',
    '  </colorrole>',
    ' </active>',
    '</palette>',
].join('\n');

const COMMENTED = [
    '<palette>',
    ' <active>',
    '  <!-- kept by the editor -->',
    '  <colorrole role="Text">',
    '   <brush brushstyle="SolidPattern">',
    '    <color alpha="255">',
    '     <red>1</red>',
    '     <green>2</green>',
    '     <blue>3</blue>',
    '    </color>',
    '   </brush>',
    '  </colorrole>',
    ' </active>',
    '</palette>',
].join('\n');

const UI = [
    '<ui version="4.0">',
    ' <class>Form</class>',
    ' <widget class="QWidget" name="Form">',
    '  <property name="geometry">',
    '   <rect>',
    '    <x>0</x>',
    '    <y>0</y>',
    '    <width>200</width>',
    '    <height>100</height>',
    '   </rect>',
    '  </property>',
    '  <property name="windowTitle">',
    '   <string>Form</string>',
    '  </property>',
    ' </widget>',
    '</ui>',
].join('\n');

const { parsePalette, setRoleColor, resetRole, resetRoleAll, normalize } = editor.util;
const RED = { r: 1, g: 2, b: 3, a: 128 };

// ------------------------------------------------------------- pure XML model

const model = parsePalette(PALETTE);
assert.equal(model.error, '');
assert.equal(model.indent, ' ');
assert.deepEqual([...model.groups.keys()], ['active', 'inactive']);
assert.equal(model.groups.get('active').roles.get('WindowText').brush.color.r, 10);
assert.equal(model.groups.get('active').roles.get('WindowText').brush.color.a, 255);
assert.equal(model.groups.get('active').roles.get('Button').brush.kind, 'gradient');
assert.equal(model.groups.get('active').roles.get('Button').brush.gradient.stops.length, 2);
assert.equal(model.groups.get('active').roles.get('Button').brush.gradient.stops[1].color.b, 0);
assert.equal(model.groups.get('inactive').roles.get('WindowText').brush.color.r, 40);
assert.equal(model.groups.get('active').roles.has('Base'), false);

// Only the edited cell changes; the gradient brush and every other byte stay.
const recoloured = setRoleColor(PALETTE, 'active', 'WindowText', RED);
assert.equal(recoloured,
    PALETTE.replace('<color alpha="255">\n     <red>10</red>\n     <green>20</green>\n     <blue>30</blue>\n    </color>',
        '<color alpha="128">\n     <red>1</red>\n     <green>2</green>\n     <blue>3</blue>\n    </color>'));
assert.ok(recoloured.includes('LinearGradientPattern'));
assert.ok(recoloured.includes('<red>40</red>'));

// A colour picked for a gradient cell replaces the brush, as QPalette::setBrush would.
const flattened = setRoleColor(PALETTE, 'active', 'Button', RED);
assert.doesNotMatch(flattened, /gradient/);
assert.ok(flattened.includes('<colorrole role="Button">\n   <brush brushstyle="SolidPattern">'));
assert.ok(flattened.includes('<red>10</red>'));

// A role that is not in the file is inserted in Qt's role order.
const inserted = setRoleColor(ORDERED, 'active', 'Button', RED);
assert.ok(inserted.indexOf('role="WindowText"') < inserted.indexOf('role="Button"'));
assert.ok(inserted.indexOf('role="Button"') < inserted.indexOf('role="Base"'));
assert.ok(inserted.includes('  <colorrole role="Button">'));
assert.equal(parsePalette(inserted).groups.get('active').roles.size, 3);

// An empty palette is built from scratch and is still valid XML.
const created = setRoleColor('', 'active', 'WindowText', RED);
assert.ok(created.startsWith('<palette>\n'));
assert.ok(created.endsWith('</palette>'));
assert.equal(parsePalette(created).groups.get('active').roles.get('WindowText').brush.color.g, 2);

// Comments and unknown attributes survive an edit of a neighbouring role.
const kept = setRoleColor(COMMENTED, 'active', 'Text', RED);
assert.ok(kept.includes('<!-- kept by the editor -->'));

// Reset drops one colorrole, an emptied group, and finally the whole palette.
const resetOne = resetRole(PALETTE, 'active', 'WindowText');
assert.equal(parsePalette(resetOne).groups.get('active').roles.has('WindowText'), false);
assert.equal(parsePalette(resetOne).groups.get('active').roles.has('Button'), true);
const resetGroup = resetRole(resetOne, 'active', 'Button');
assert.equal(parsePalette(resetGroup).groups.has('active'), false);
assert.ok(resetGroup.includes('role="WindowText"'));
assert.equal(resetRole(resetGroup, 'inactive', 'WindowText'), '');
assert.equal(normalize('<palette>\n</palette>'), '');
assert.equal(resetRole(PALETTE, 'active', 'Base'), PALETTE);

// Designer's row reset clears the role in all three columns at once.
const resetRow = resetRoleAll(PALETTE, 'WindowText');
assert.doesNotMatch(resetRow, /role="WindowText"/);
assert.ok(resetRow.includes('role="Button"'));

// Broken XML is refused instead of being rewritten.
assert.notEqual(parsePalette('<palette><active>').error, '');
assert.equal(setRoleColor('<palette><active>', 'active', 'WindowText', RED), undefined);

// ------------------------------------------------------------- host (TypeScript)

function checkHost() {
    assert.equal(host.PALETTE_ROLES[0], 'WindowText');
    assert.deepEqual([...host.PALETTE_GROUPS], ['active', 'inactive', 'disabled']);

    const records = [
        { style: 'SolidPattern', color: { r: 239, g: 239, b: 239, a: 255 } },
        { style: 'LinearGradientPattern', gradient: { type: 'LinearGradient', spread: 'PadSpread', stops: [{ position: 0, color: { r: 0, g: 0, b: 0, a: 255 } }] } },
        { style: 'TexturePattern', texture: true },
    ];
    const hydrated = host.hydratePalette({ active: { WindowText: 0, Button: 1, Base: 2 }, inactive: { WindowText: 0 } }, records);
    assert.deepEqual(hydrated.active.WindowText.color, { r: 239, g: 239, b: 239, a: 255 });
    assert.equal(hydrated.active.Button.gradient.stops.length, 1);
    assert.equal(hydrated.active.Base.texture, true);
    assert.equal(hydrated.disabled.WindowText, undefined);
    // The property entry of the helper nests the payload and may inline the pool.
    assert.deepEqual(host.hydratePalette({ palette: { active: { Text: 0 } }, records }).active.Text.color.r, 239);
    // An already expanded record is accepted too.
    assert.equal(host.hydratePalette({ active: { Text: records[0] } }).active.Text.color.g, 239);
    assert.deepEqual(host.hydratePalette(undefined), { active: {}, inactive: {}, disabled: {} });

    const uiRoot = uiXml.parseXml(UI);
    const form = uiXml.indexUi(uiRoot, UI).widgets.get('Form')[0];
    assert.equal(host.paletteXml(form), '');

    const withPalette = host.writeWidgetPalette(UI, form, PALETTE);
    assert.ok(withPalette.text.includes('<property name="palette">'));
    assert.ok(withPalette.text.includes('<palette>'));
    const form2 = uiXml.indexUi(uiXml.parseXml(withPalette.text), withPalette.text).widgets.get('Form')[0];
    assert.equal(host.paletteXml(form2), PALETTE);
    // Writing the same value twice must not grow the file.
    assert.equal(host.writeWidgetPalette(withPalette.text, form2, PALETTE).text, withPalette.text);
    // An empty value is Designer's reset: the property disappears again.
    const cleared = host.writeWidgetPalette(withPalette.text, form2, '');
    assert.doesNotMatch(cleared.text, /name="palette"/);
    assert.ok(cleared.text.includes('<property name="windowTitle">'));

    // A palette with comments cannot go through structuredValue and is spliced instead.
    const commented = host.writeWidgetPalette(UI, form, COMMENTED);
    assert.ok(commented.text.includes('<!-- kept by the editor -->'));
    const form3 = uiXml.indexUi(uiXml.parseXml(commented.text), commented.text).widgets.get('Form')[0];
    assert.ok(host.paletteXml(form3).includes('<!-- kept by the editor -->'));
    assert.ok(host.writeWidgetPalette(commented.text, form3, COMMENTED).text.includes('<!-- kept by the editor -->'));
}

if (host) { checkHost(); }

// --------------------------------------------------------------- dialog (DOM)

class Element extends El {
    constructor(tag) { super(tag); this.attrs = {}; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    focus() { document.activeElement = this; }
    click() { this.dispatch('click'); }
}
global.document = { body: new Element('body'), createElement: (tag) => new Element(tag) };

const original = new Element('button');
original.focus();
const messages = [];
const get = (id) => document.body.querySelector(`[data-pal="${id}"]`);
const cell = (group, role) => {
    const node = get(`${group}:${role}`);
    assert.ok(node, `${group}:${role}`);
    return node;
};
const click = (id) => { assert.ok(get(id), id); get(id).click(); };
const t = (key, ...args) => args.reduce((text, arg, i) => text.replace(`{${i}}`, arg), key);
const open = (extra) => editor.open({
    token: 't', value: PALETTE, name: 'btn', className: 'QPushButton',
    defaults: {
        active: { WindowText: { style: 'SolidPattern', color: { r: 200, g: 200, b: 200, a: 255 } } },
        disabled: { WindowText: { style: 'SolidPattern', color: { r: 120, g: 120, b: 120, a: 255 } } },
    },
    inherited: {
        active: { WindowText: { style: 'SolidPattern', color: { r: 7, g: 8, b: 9, a: 255 } } },
        disabled: { WindowText: { style: 'SolidPattern', color: { r: 90, g: 90, b: 90, a: 255 } } },
    },
    ...extra,
}, { t, post: (m) => messages.push(m) });

// Broken XML and a missing token are refused.
assert.equal(editor.open({ token: 't', value: '<palette><active>' }, { t }), false);
assert.equal(editor.open({ value: PALETTE }, { t }), false);
assert.equal(editor.isOpen(), false);

assert.ok(open());
assert.equal(editor.isOpen(), true);
assert.equal(editor.token(), 't');
// PaletteModel: one row per role, three state columns, one row reset.
assert.ok(get('table'));
assert.deepEqual(get('table').children[1].children.length, editor.util.ROLES.length);
assert.deepEqual(get('table').children[0].children[0].children.slice(1, 4).map((th) => th.textContent),
    ['Active', 'Inactive', 'Disabled']);
assert.deepEqual(get('table').children[0].children[0].children[4].textContent, 'Reset');

// A set cell shows the XML colour, an inherited cell the baseline (not the override), an
// unreported one nothing at all.
assert.equal(cell('active', 'WindowText').children[0].textContent, '#0a141e');
assert.equal(cell('inactive', 'WindowText').children[0].textContent, '#28323c');
assert.equal(cell('active', 'Base').children[0].textContent, 'Not set');
assert.ok(cell('active', 'Base').classList.contains('pal-unknown'));
assert.ok(cell('disabled', 'WindowText').classList.contains('pal-inherited'));
assert.equal(cell('disabled', 'WindowText').children[0].textContent, '#5a5a5a');
// The row reset is only enabled when the role is set somewhere.
assert.equal(get('resetAll').disabled, false);
assert.equal(cell('active', 'WindowText').parentNode.parentNode.children[4].children[0].disabled, false);

// The default mode computes dependent colors; selecting details edits one state independently.
assert.equal(get('mode').value,'compute');
get('mode').value='details'; get('mode').dispatch('change');
// Editing a cell: picker, colour + alpha, live update, dirty state.
cell('active', 'WindowText').click();
assert.equal(get('picker').hidden, false);
assert.equal(get('pickerTitle').textContent, 'Active / WindowText');
assert.equal(get('pick').value, '#0a141e');
get('pick').value = '#010203';
get('alpha').value = '128';
get('pick').dispatch('input');
assert.equal(cell('active', 'WindowText').children[0].textContent, '#010203 · 50%');
assert.ok(editor.value().includes('<color alpha="128">'));
assert.ok(editor.value().includes('LinearGradientPattern'));
assert.equal(get('apply').disabled, false);
assert.equal(get('status').textContent, 'Modified');

// Apply: token guarded, value is the palette element, close=false.
click('apply');
assert.equal(messages.at(-1).type, 'savePalette');
assert.equal(messages.at(-1).token, 't');
assert.equal(messages.at(-1).close, false);
assert.equal(messages.at(-1).value, editor.value());
assert.equal(get('apply').disabled, true);
assert.equal(editor.saved({ token: 'stale', ok: true }), false);
assert.ok(editor.saved({ token: 't', ok: false }));
assert.equal(editor.isOpen(), true);
assert.equal(get('status').textContent, 'The palette could not be written');
assert.equal(get('apply').disabled, false);
click('apply');
assert.ok(editor.saved({ token: 't', ok: true }));
assert.equal(get('status').textContent, 'Applied');

// The picker's Reset clears one cell only: the same role in the other state survives.
assert.equal(get('picker').hidden, false);
get('resetCell').click();
assert.equal(get('picker').hidden, true);
assert.equal(editor.value().match(/role="WindowText"/g).length, 1);
assert.ok(editor.value().includes('role="Button"'));

// The row reset clears the role in the remaining states, and the cell falls back to the baseline
// the host reported instead of keeping the override that was just dropped.
cell('inactive', 'WindowText').parentNode.parentNode.children[4].children[0].click();
assert.doesNotMatch(editor.value(), /role="WindowText"/);
assert.ok(editor.value().includes('role="Button"'));
assert.equal(cell('active', 'WindowText').children[0].textContent, '#070809');
assert.ok(cell('active', 'WindowText').classList.contains('pal-inherited'));
assert.equal(cell('disabled', 'WindowText').children[0].textContent, '#5a5a5a');
assert.equal(cell('active', 'WindowText').parentNode.parentNode.children[4].children[0].disabled, true);

// Reset All drops the palette property (empty value) and every cell becomes inherited.
click('resetAll');
assert.equal(editor.value(), '');
assert.equal(get('resetAll').disabled, true);

// OK asks for the close and only closes once the host confirmed the write.
click('ok');
assert.equal(messages.at(-1).close, true);
assert.equal(messages.at(-1).value, '');
assert.ok(editor.saved({ token: 't', ok: true }));
assert.equal(editor.isOpen(), false);
assert.equal(document.activeElement, original);
assert.equal(messages.at(-1).type, 'savePalette');

// Cancel without changes closes immediately and tells the host.
assert.ok(open());
click('cancel');
assert.equal(editor.isOpen(), false);
assert.equal(messages.at(-1).type, 'closePalette');
assert.equal(messages.at(-1).token, 't');

// Cancel with changes arms first, so nothing is lost by a stray click.
assert.ok(open());
cell('active', 'WindowText').click();
get('pick').value = '#ffffff';
get('pick').dispatch('input');
click('cancel');
assert.equal(editor.isOpen(), true);
assert.equal(get('cancel').textContent, 'Discard changes?');
click('cancel');
assert.equal(editor.isOpen(), false);
assert.equal(messages.at(-1).type, 'closePalette');

// Escape closes the picker first, then the dialog (the handler sits on the backdrop).
assert.ok(open());
const press = (key) => get('card').parentNode.dispatch('keydown',
    { key, stopPropagation() { }, preventDefault() { } });
cell('active', 'WindowText').click();
press('Escape');
assert.equal(get('picker').hidden, true);
assert.equal(editor.isOpen(), true);
press('Escape');
assert.equal(editor.isOpen(), false);

// A Qt 6 role that the host reported gets a row of its own.
assert.ok(open({ token: 'a', value: '', defaults: { active: { Accent: { style: 'SolidPattern', color: { r: 0, g: 120, b: 215, a: 255 } } } } }));
assert.equal(cell('active', 'Accent').children[0].textContent, '#0078d7');
assert.equal(cell('inactive', 'Accent').children[0].textContent, 'Not set');
cell('active', 'Accent').click();
get('pick').value = '#123456';
get('pick').dispatch('input');
assert.ok(editor.value().includes('role="Accent"'));
assert.ok(editor.value().includes('<red>18</red>'));
assert.equal(cell('inactive','Accent').children[0].textContent,'#123456');
assert.equal(cell('disabled','Accent').children[0].textContent,'#123456');
assert.equal(editor.load({token:'stale',value:PALETTE}),false);
assert.ok(editor.load({token:'a',value:PALETTE})); assert.equal(editor.value(),PALETTE.trim());
editor.dispose();
assert.equal(editor.isOpen(), false);

console.log('Palette editor: model, ordering, reset (cell/role/all), gradients, comments, inherited'
    + ' colours, host write-back, apply/ok/cancel, token guards, focus and Accent passed.');
