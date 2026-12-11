'use strict';
// QFont weight / family / stale-alias writeback, QString translation metadata and
// the Qt 5.15 QKeySequence tables, including the two webview row editors on the DOM stub.
const assert = require('node:assert/strict');
const { El } = require('./_dom');
const editors = require('../out/textFontEditors');
const uiXml = require('../out/uiXml');
const ks = require('../media/textFontEditors');

// ----------------------------------------------------------------- font validation

assert.equal(editors.validateFontField('weight', '87'), undefined);
assert.equal(editors.validateFontField('weight', '0'), undefined);
assert.match(editors.validateFontField('weight', '100'), /between 0 and 99/);
assert.match(editors.validateFontField('weight', 'bold'), /between 0 and 99/);
assert.equal(editors.validateFontField('pointsize', '9.75'), undefined); // QUiLoader honors it
assert.match(editors.validateFontField('pointsize', '0'), /positive/);
assert.match(editors.validateFontField('pointsize', 'abc'), /positive/);
assert.equal(editors.validateFontField('family', ' Segoe UI '), undefined);
assert.match(editors.validateFontField('family', '  '), /must not be empty/);
assert.equal(editors.validateFontField('stylestrategy', 'NoSubpixelAntialias'), undefined);
assert.match(editors.validateFontField('stylestrategy', 'Bogus'), /StyleStrategy/);
assert.equal(editors.validateFontField('kerning', 'false'), undefined);
assert.match(editors.validateFontField('kerning', 'yes'), /true or false/);
assert.match(editors.fontFieldWarning('pointsize', '9.75'), /uic drops/);
assert.equal(editors.fontFieldWarning('pointsize', '10'), undefined);
assert.deepEqual(editors.fontStaleTags('weight'), ['bold']);
assert.deepEqual(editors.fontStaleTags('bold'), ['weight']);
assert.deepEqual(editors.fontStaleTags('stylestrategy'), ['antialiasing']);
// uic turns any unknown stylestrategy text into QFont::<name> -> compile error.
for (const name of ['PreferDefault', 'PreferBitmap', 'PreferDevice', 'PreferOutline', 'ForceOutline',
    'PreferMatch', 'PreferQuality', 'PreferAntialias', 'NoAntialias', 'NoSubpixelAntialias',
    'PreferNoShaping']) assert.equal(editors.validateFontField('stylestrategy', name), undefined);

// ------------------------------------------------------------------ family options

assert.deepEqual(editors.fontFamilyOptions(['Zebra', 'Arial'], 'Arial'), ['Arial', 'Zebra']);
assert.deepEqual(editors.fontFamilyOptions(['Arial'], 'Ghost'), ['Arial', 'Ghost']);
assert.deepEqual(editors.fontFamilyOptions(undefined, ''), []);
assert.equal(editors.stringNeedsMultiline('string', 'a\nb'), true);
assert.equal(editors.stringNeedsMultiline('string', 'ab'), false);
assert.equal(editors.stringNeedsMultiline('stringlist', 'a\nb'), false);

// ------------------------------------------------------------------- font writeback

const FORM = (inner) => '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<ui>\n <widget class="QLabel" name="label">\n' + inner + ' </widget>\n</ui>\n';
const parseWidget = (source) => uiXml.indexUi(uiXml.parseXml(source)).widgets.get('label')[0];

// weight overrides and removes the stale <bold>, and uic would apply both.
let source = FORM('  <property name="font">\n   <font>\n    <family>Arial</family>\n'
    + '    <bold>true</bold>\n   </font>\n  </property>\n');
let res = editors.applyFontField(source, parseWidget(source), 'font', 'weight', '75', {});
assert.equal(res.error, undefined);
assert.match(res.text, /<weight>75<\/weight>/);
assert.doesNotMatch(res.text, /<bold>/);
assert.match(res.warning, /overrides bold/);
assert.equal(editors.validateFontField('weight', res.text.match(/<weight>(\d+)</)[1]), undefined);

// Writing bold removes a stale <weight> (uiXml alone leaves both, uic lets weight win).
source = FORM('  <property name="font">\n   <font>\n    <weight>57</weight>\n'
    + '    <italic>true</italic>\n   </font>\n  </property>\n');
res = editors.applyFontField(source, parseWidget(source), 'font', 'bold', 'true', { italic: 'true' });
assert.equal(res.error, undefined);
assert.match(res.text, /<bold>true<\/bold>/);
assert.doesNotMatch(res.text, /<weight>/);
assert.match(res.text, /<italic>true<\/italic>/);

// A modern stylestrategy removes the legacy <antialiasing> (verified uic precedence).
source = FORM('  <property name="font">\n   <font>\n    <antialiasing>false</antialiasing>\n'
    + '   </font>\n  </property>\n');
res = editors.applyFontField(source, parseWidget(source), 'font', 'stylestrategy',
    'NoSubpixelAntialias', {});
assert.equal(res.error, undefined);
assert.match(res.text, /<stylestrategy>NoSubpixelAntialias<\/stylestrategy>/);
assert.doesNotMatch(res.text, /<antialiasing>/);

// weight into an existing font without touching the other children
source = FORM('  <property name="font">\n   <font>\n    <family>Arial</family>\n'
    + '    <pointsize>9</pointsize>\n   </font>\n  </property>\n');
res = editors.applyFontField(source, parseWidget(source), 'font', 'weight', '87', {});
assert.match(res.text, /<pointsize>9<\/pointsize>/);
assert.match(res.text, /<family>Arial<\/family>/);
assert.match(res.text, /<weight>87<\/weight>/);

// weight on a widget without any font property creates the whole element
source = FORM('  <property name="text">\n   <string>hi</string>\n  </property>\n');
res = editors.applyFontField(source, parseWidget(source), 'font', 'weight', '63', {});
assert.equal(res.error, undefined);
assert.match(res.text, /<property name="font">\n\s*<font>\n\s*<weight>63<\/weight>\n\s*<\/font>\n\s*<\/property>/);
// the result parses back and the font survives intact
assert.ok(uiXml.parseXml(res.text, true));
let again = uiXml.indexUi(uiXml.parseXml(res.text)).widgets.get('label')[0].props.get('font');
assert.equal(again.node.children[0].children[0].tag, 'weight');
// a widget with no properties at all still gets the font
res = editors.applyFontField('<ui>\n <widget class="QLabel" name="label">\n </widget>\n</ui>\n',
    uiXml.indexUi(uiXml.parseXml('<ui>\n <widget class="QLabel" name="label">\n </widget>\n</ui>\n'))
        .widgets.get('label')[0], 'font', 'weight', '57', {});
assert.match(res.text, /<weight>57<\/weight>/);
// invalid values never touch the file
res = editors.applyFontField(source, parseWidget(source), 'font', 'weight', '900', {});
assert.equal(res.text, undefined);
assert.match(res.error, /between 0 and 99/);

// reset: weight also forgets the coupled bold, last tag removes the whole property
source = FORM('  <property name="font">\n   <font>\n    <weight>87</weight>\n'
    + '    <bold>true</bold>\n    <italic>true</italic>\n   </font>\n  </property>\n');
res = editors.resetFontField(source, parseWidget(source), 'font', 'weight');
assert.doesNotMatch(res.text, /<weight>|<bold>/);
assert.match(res.text, /<italic>true<\/italic>/);
source = FORM('  <property name="font">\n   <font>\n    <weight>87</weight>\n   </font>\n  </property>\n');
res = editors.resetFontField(source, parseWidget(source), 'font', 'weight');
assert.doesNotMatch(res.text, /<property name="font">|<weight>/);
assert.ok(uiXml.parseXml(res.text, true));

// ------------------------------------------------------------ QString translation

const textSource = '<?xml version="1.0" encoding="UTF-8"?>\n<ui>\n <widget class="QLabel" name="label">\n'
    + '  <property name="text">\n   <string notr="true" comment="hint" id="lbl">hello</string>\n  </property>\n'
    + '  <property name="shortcut">\n   <string>Ctrl+S</string>\n  </property>\n </widget>\n</ui>\n';
const index = uiXml.indexUi(uiXml.parseXml(textSource));
const label = index.widgets.get('label')[0];
const textProp = label.props.get('text');
const shortcutProp = label.props.get('shortcut');
assert.deepEqual(editors.readStringMeta(textProp), { notr: true, comment: 'hint', id: 'lbl' });
assert.deepEqual(editors.readStringMeta(shortcutProp), { notr: false, comment: '', id: '' });
assert.match(editors.shortcutNeedsNotr('shortcut', editors.readStringMeta(shortcutProp)), /notr/);
assert.equal(editors.shortcutNeedsNotr('shortcut', editors.readStringMeta(textProp)), undefined);
assert.equal(editors.shortcutNeedsNotr('text', editors.readStringMeta(shortcutProp)), undefined);

res = editors.applyStringMeta(textSource, shortcutProp, { notr: true });
assert.match(res.text, /name="shortcut">\s*<string notr="true">Ctrl\+S<\/string>/);
// removing notr and adding a comment in one splice keeps offsets valid
const withNotr = res.text;
const res2index = uiXml.indexUi(uiXml.parseXml(withNotr)).widgets.get('label')[0].props.get('shortcut');
res = editors.applyStringMeta(withNotr, res2index, { notr: false, comment: 'keep verbatim' });
assert.match(res.text, /<string comment="keep verbatim">Ctrl\+S<\/string>/);
res = editors.applyStringMeta(textSource, textProp, { comment: '', id: '' });
assert.match(res.text, /<string notr="true">hello<\/string>/);
assert.deepEqual({}, editors.applyStringMeta(textSource, textProp, {}));
assert.match(editors.applyStringMeta(textSource, { ...textProp, kind: 'number' }, {}).error ?? '',
    /no string value/);

// ------------------------------------------------------------------ QKeySequence

assert.equal(ks.MAX_CHORDS, 4); // qkeysequence_p.h MaxKeyCount, also used by QKeySequenceEdit
assert.deepEqual(ks.MOD_ORDER, ['Meta', 'Ctrl', 'Alt', 'Shift', 'Num']);
// Qt 5.15.14 probe: toString(PortableText) normalizes exactly like this
assert.equal(ks.normalizeKeySequence('shift+ctrl+alt+meta+a').text, 'Meta+Ctrl+Alt+Shift+A');
assert.equal(ks.normalizeKeySequence('Control+C').text, 'Ctrl+C'); // Control does not parse in Qt
assert.equal(ks.normalizeKeySequence('Escape').text, 'Esc');
assert.equal(ks.normalizeKeySequence('Insert').text, 'Ins');
assert.equal(ks.normalizeKeySequence('Delete').text, 'Del');
assert.equal(ks.normalizeKeySequence('BackSpace').text, 'Backspace');
assert.equal(ks.normalizeKeySequence('Keypad+5').text, 'Num+5'); // "Keypad+5" never parses
assert.equal(ks.normalizeKeySequence('a').text, 'A');
assert.equal(ks.normalizeKeySequence(' ').text, 'Space');
assert.equal(ks.normalizeKeySequence('Ctrl+,' ).text, 'Ctrl+,');
assert.equal(ks.normalizeKeySequence('Ctrl++').text, 'Ctrl++');
assert.equal(ks.normalizeKeySequence('f10').text, 'F10');
assert.match(ks.normalizeKeySequence('F36').error, /Not a Qt shortcut/);
assert.equal(ks.normalizeKeySequence('PageUp').text, 'PgUp'); // alias for the only spelling Qt parses
assert.match(ks.normalizeKeySequence('Ctrl+X;Ctrl+Y').error, /Not a Qt shortcut/); // ';' is poison
assert.equal(ks.normalizeKeySequence('Ctrl+X, Ctrl+Y').text, 'Ctrl+X, Ctrl+Y'); // ", " splits
assert.equal(ks.normalizeKeySequence('PrintScreen').error !== undefined, true); // verified empty
assert.match(ks.normalizeKeySequence('PgDn').warning, /Qt 5\.15 cannot parse/);
assert.match(ks.normalizeKeySequence('Ctrl+X, Ctrl+Y, Ctrl+Z, Ctrl+Q, Ctrl+W').error, /at most 4/);
assert.equal(ks.normalizeKeySequence('').text, ''); // clear
assert.equal(ks.normalizeKeySequence('Ctrl').error !== undefined, true); // modifier alone
assert.equal(ks.normalizeKeySequence('Meta+Ctrl+Alt+Shift+A').text, 'Meta+Ctrl+Alt+Shift+A');
assert.equal(editors.normalizeKeySequenceText('control+s').text, 'Ctrl+S');

// KeyboardEvent -> chord (QKeySequenceEdit behavior)
assert.deepEqual(ks.keyEventToChord({ key: 's', code: 'KeyS', ctrlKey: true }),
    { mods: ['Ctrl'], key: 'S' });
assert.deepEqual(ks.keyEventToChord({ key: 'A', code: 'KeyA', ctrlKey: true, shiftKey: true }),
    { mods: ['Ctrl', 'Shift'], key: 'A' });
assert.deepEqual(ks.keyEventToChord({ key: '%', code: 'Digit5', shiftKey: true }),
    { mods: [], key: '%' }); // shift folded into the symbol, like Qt
assert.deepEqual(ks.keyEventToChord({ key: '5', code: 'Numpad5' }),
    { mods: ['Num'], key: '5' });
assert.deepEqual(ks.keyEventToChord({ key: 'PageDown', code: 'PageDown' }),
    { mods: [], key: 'PgDn' });
assert.deepEqual(ks.keyEventToChord({ key: 'F5', code: 'F5', metaKey: true, ctrlKey: true,
    altKey: true, shiftKey: true }), { mods: ['Meta', 'Ctrl', 'Alt', 'Shift'], key: 'F5' });
assert.equal(ks.keyEventToChord({ key: 'Control', code: 'ControlLeft' }), null);
assert.equal(ks.keyEventToChord({ key: 'Dead', code: 'Dead' }), null);

// ---------------------------------------------------------------- webview editors

class Element extends El {
    constructor(tag) { super(tag); this.attrs = {}; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    click() { this.dispatch('click'); }
}
global.document = { body: new Element('body'), createElement: (tag) => new Element(tag) };
const messages = [];
const post = (m) => messages.push(m);
const keyRow = { path: '/f/a.ui', prop: 'shortcut', kind: 'string', value: 'Ctrl+S' };
const keys = ks.createKeySequenceEditor({ doc: global.document, row: keyRow, post });
assert.equal(keys.el.tagName, 'INPUT');
assert.equal(keys.el.children.length, 0);
assert.equal(keys.el.value, 'Ctrl+S');
let stopped = 0;
let prevented = 0;
const press = (init) => keys.el.dispatch('keydown', Object.assign({
    preventDefault() { prevented++; }, stopPropagation() { stopped++; } }, init));
press({ key: 'Control', code: 'ControlLeft', ctrlKey: true });
assert.equal(messages.length, 0); // modifiers-only presses keep waiting, like QKeySequenceEdit
assert.equal(keys.el.value, 'Ctrl+S');
assert.equal(stopped, 1); // recorded keys are swallowed so no canvas shortcut can fire
press({ key: 's', code: 'KeyS', ctrlKey: true });
press({ key: 'w', code: 'KeyW', ctrlKey: true });
press({ key: 'w', code: 'KeyW', ctrlKey: true, repeat: true });
assert.equal(keys.el.value, 'Ctrl+S, Ctrl+W'); // one capture, 2 sequential chords
assert.equal(messages.length, 0); // nothing is written before the pause or Enter
press({ key: 'Enter', code: 'Enter' });
assert.deepEqual(messages.at(-1), { type: 'setProp', path: '/f/a.ui', prop: 'shortcut',
    kind: 'string', value: 'Ctrl+S, Ctrl+W' }); // replaces 'Ctrl+S', is not appended to it
messages.length = 0;
press({ key: 'x', code: 'KeyX', ctrlKey: true });
assert.equal(keys.el.value, 'Ctrl+X');
press({ key: 'Escape', code: 'Escape' });
assert.equal(messages.length, 0);
assert.equal(keys.el.value, 'Ctrl+S, Ctrl+W');
for (const ch of ['a', 'b', 'c', 'd']) {
    press({ key: ch, code: `Key${ch.toUpperCase()}`, ctrlKey: true });
}
assert.equal(messages.length, 1);
assert.equal(messages.at(-1).value, 'Ctrl+A, Ctrl+B, Ctrl+C, Ctrl+D');
press({ key: 'Backspace', code: 'Backspace' });
assert.equal(messages.at(-1).value, '');
assert.equal(keys.el.value, '');
messages.length = 0;
press({ key: 'Delete', code: 'Delete', ctrlKey: true });
const beforeTab = prevented;
press({ key: 'Tab', code: 'Tab' });
assert.equal(prevented, beforeTab);
keys.el.dispatch('blur');
assert.equal(messages.at(-1).value, 'Ctrl+Del');
keys.setValue('Platform-specific shortcut');
assert.equal(keys.el.value, 'Platform-specific shortcut');
press({ key: 'Delete', code: 'Delete' });
assert.equal(messages.at(-1).value, '');

const timedPosts = [];
const timed = ks.createKeySequenceEditor({ doc: global.document, row: keyRow,
    post: message => timedPosts.push(message), timeoutMs: 0 });
timed.el.dispatch('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, preventDefault() {}, stopPropagation() {} });
setTimeout(() => {
    assert.equal(timedPosts.length, 0);
    timed.el.dispatch('keyup', { key: 'k', code: 'KeyK' });
    setTimeout(() => assert.equal(timedPosts.at(-1)?.value, 'Ctrl+K'), 0);
}, 0);

const familyRow = { path: '/f/a.ui', prop: 'font', kind: 'font', field: 'family', value: 'Ghost' };
const family = ks.createFontFamilyEditor({ doc: global.document, row: familyRow, post,
    fonts: ['Arial', 'Zebra'] });
const famAt = (id) => family.el.querySelector(`[data-family="${id}"]`);
assert.equal(famAt('hint').hidden, false); // unknown family only hints, never blocks
assert.equal(famAt('input').getAttribute('list'), 'qtui-font-families');
assert.equal(family.el.children[1].children.length, 2); // <datalist><option> per catalog font
messages.length = 0;
famAt('input').value = 'Zebra';
famAt('input').dispatch('change');
assert.deepEqual(messages.at(-1), { type: 'setProp', path: '/f/a.ui', prop: 'font',
    kind: 'font', field: 'family', value: 'Zebra' });
assert.equal(famAt('hint').hidden, true);

console.log('textFontEditors: weight/alias writeback, reset, family options, string meta and Qt 5.15 key sequences passed.');
