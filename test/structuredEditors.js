#!/usr/bin/env node
/**
 * Structured inspector editors: QBrush / QColor, QPointF / QSizeF / QRectF, QChar, QStringList, QUrl.
 *
 * Usage: node test/structuredEditors.js
 */
'use strict';

const assert = require('node:assert/strict');
const uiXml = require('../out/uiXml.js');
const editors = require('../out/structuredEditors.js');

let failures = 0;
function ok(name, condition, detail) {
    if (condition) {
        console.log('  ✓ ' + name);
    } else {
        failures++;
        console.log('  ✗ ' + name + (detail !== undefined ? ' — ' + detail : ''));
    }
}
function eq(name, actual, expected) {
    ok(name, JSON.stringify(actual) === JSON.stringify(expected),
        'expected ' + JSON.stringify(expected) + ' actual ' + JSON.stringify(actual));
}

function form(props) {
    return '<?xml version="1.0" encoding="UTF-8"?>\n<ui version="4.0">\n <class>Form</class>\n'
        + ' <widget class="QWidget" name="Form">\n'
        + '  <property name="geometry">\n   <rect>\n    <x>0</x>\n    <y>0</y>\n'
        + '    <width>200</width>\n    <height>100</height>\n   </rect>\n  </property>\n'
        + props + '\n </widget>\n <resources/>\n <connections/>\n</ui>\n';
}

function parse(text) {
    const root = uiXml.parseXml(text);
    const index = uiXml.indexUi(root, text);
    return { root, index, widget: index.widgets.get('Form')[0] };
}

function row(kind, name, value) {
    return { name, type: 'QBrush', value: value ?? '', editable: true, kind, modified: true, resettable: true };
}

function rows(text, name, kind, native) {
    const { widget } = parse(text);
    return editors.structuredEditorRows(row(kind, name, widget.props.get(name)?.value), widget.props.get(name), native);
}

function edit(text, name, kind, field, value, native) {
    const { widget } = parse(text);
    return editors.applyStructuredFieldEdit(text, widget, name, kind, field, value, native);
}

function valueEdit(text, name, kind, value) {
    const { widget } = parse(text);
    return editors.applyStructuredValueEdit(text, widget, name, kind, value);
}

/** The children of the value element of `name` after an edit. */
function children(text, name) {
    const { widget } = parse(text);
    const node = widget.props.get(name).node.children[0];
    return node.children.map((child) => child.tag);
}

function childText(text, name, tag) {
    const { widget } = parse(text);
    const node = widget.props.get(name).node.children[0];
    const child = node.children.find((candidate) => candidate.tag === tag);
    return child ? child.text : undefined;
}

// --------------------------------------------------------------------------------- brush

const solid = form('  <property name="brush">\n   <brush brushstyle="SolidPattern">\n'
    + '    <color alpha="128">\n     <red>10</red>\n     <green>20</green>\n     <blue>30</blue>\n'
    + '    </color>\n   </brush>\n  </property>');

const solidRows = rows(solid, 'brush', 'brush');
eq('brush: summary row first', solidRows[0].name, 'brush');
eq('brush: summary is read only', [solidRows[0].editable, solidRows[0].multiline, solidRows[0].expandable], [false, false, true]);
eq('brush: no raw XML in the panel', solidRows[0].declared, undefined);
eq('brush: summary value', solidRows[0].value, 'SolidPattern #800a141e');
eq('brush: child fields', solidRows.slice(1).map((child) => child.field), ['style', 'red', 'green', 'blue', 'alpha']);
eq('brush: children write the parent property', solidRows.slice(1).map((child) => child.prop), ['brush', 'brush', 'brush', 'brush', 'brush']);
eq('brush: children are indented and not resettable',
    solidRows.slice(1).every((child) => child.indent === 1 && child.resettable === false && child.parent === 'brush'), true);
eq('brush: style options', solidRows[1].options.includes('SolidPattern') && solidRows[1].options.includes('DiagCrossPattern'), true);
eq('brush: rgba values', solidRows.slice(2).map((child) => child.value), ['10', '20', '30', '128']);
eq('brush: rgba bounds', solidRows.slice(2).map((child) => [child.min, child.max]), [[0, 255], [0, 255], [0, 255], [0, 255]]);

const gradient = form('  <property name="brush">\n   <brush brushstyle="LinearGradientPattern">\n'
    + '    <gradient>\n     <gradientstops>\n      <gradientstop position="0">\n'
    + '       <color alpha="255">\n        <red>255</red>\n        <green>0</green>\n        <blue>0</blue>\n'
    + '       </color>\n      </gradientstop>\n     </gradientstops>\n    </gradient>\n   </brush>\n  </property>');

const gradientRows = rows(gradient, 'brush', 'brush');
eq('gradient brush: summary', gradientRows[0].value, 'LinearGradientPattern');
eq('gradient brush: gradient row is read only',
    gradientRows.filter((child) => child.field === 'gradient').map((child) => [child.label, child.editable]),
    [['Gradient', false]]);

const gradientXml = /<gradient>[\s\S]*<\/gradient>/.exec(gradient)[0];
const recolored = edit(gradient, 'brush', 'brush', 'red', '12');
ok('gradient brush: red edit adds a color and keeps the gradient',
    recolored.text.includes(gradientXml) && /<color alpha="255"><red>12<\/red>/.test(recolored.text), recolored.text);
eq('gradient brush: children after the edit', children(recolored.text, 'brush'), ['gradient', 'color']);

const restyled = edit(gradient, 'brush', 'brush', 'style', 'SolidPattern');
ok('gradient brush: switching to a pattern keeps the gradient payload',
    restyled.text.includes(gradientXml) && restyled.text.includes('brushstyle="SolidPattern"'), restyled.text);
eq('gradient brush: a color is added for the pattern style', children(restyled.text, 'brush'), ['gradient', 'color']);

eq('brush: only the 15 Designer pattern styles are offered', editors.BRUSH_STYLES.length, 15);
eq('brush: no advanced style is offered',
    editors.BRUSH_STYLES.filter((style) => /Gradient|Texture/.test(style)), []);
eq('brush: an existing advanced style is still shown',
    [gradientRows[1].value, gradientRows[1].options.includes('LinearGradientPattern')],
    ['LinearGradientPattern', false]);
ok('brush: keeping the current advanced style is a no-op',
    edit(gradient, 'brush', 'brush', 'style', 'LinearGradientPattern').text === gradient);

ok('brush: a gradient style needs its data',
    !!edit(solid, 'brush', 'brush', 'style', 'RadialGradientPattern').error);
ok('brush: a texture style needs its texture',
    !!edit(solid, 'brush', 'brush', 'style', 'TexturePattern').error);
ok('brush: unknown style rejected', !!edit(solid, 'brush', 'brush', 'style', 'WavyPattern').error);
ok('brush: out of range channel rejected', !!edit(solid, 'brush', 'brush', 'red', '256').error);
ok('brush: fractional channel rejected', !!edit(solid, 'brush', 'brush', 'red', '1.5').error);

const alphaEdit = edit(solid, 'brush', 'brush', 'alpha', '7');
ok('brush: alpha is an attribute', alphaEdit.text.includes('<color alpha="7">'), alphaEdit.text);
eq('brush: only the alpha attribute changed', alphaEdit.text.length - solid.length, -2);
ok('brush: green keeps its siblings', alphaEdit.text.includes('<green>20</green>'), alphaEdit.text);
ok('brush: repeated write does not drift', edit(alphaEdit.text, 'brush', 'brush', 'alpha', '7').text === alphaEdit.text);

// --------------------------------------------------------------------------------- color

const color = form('  <property name="fill">\n   <color alpha="255">\n    <red>255</red>\n'
    + '    <green>16</green>\n    <blue>32</blue>\n   </color>\n  </property>');
const colorRows = rows(color, 'fill', 'color');
eq('color: summary', colorRows[0].value, '#ff1020');
eq('color: fields', colorRows.slice(1).map((child) => child.field), ['hex', 'red', 'green', 'blue', 'alpha']);
eq('color: hex child', colorRows[1].value, '#ff1020');

const hexed = edit(color, 'fill', 'color', 'hex', '#800000ff');
ok('color: hex edit writes rgba', /<color alpha="128">\s*<red>0<\/red>\s*<green>0<\/green>\s*<blue>255<\/blue>/.test(hexed.text), hexed.text);
eq('color: alpha survives as an attribute', rows(hexed.text, 'fill', 'color')[0].value, '#800000ff');
ok('color: bad hex rejected', !!edit(color, 'fill', 'color', 'hex', 'red').error);
ok('color: 3 digit hex accepted', edit(color, 'fill', 'color', 'hex', '#0f0').text.includes('<green>255</green>'));
const colorAlpha = edit(color, 'fill', 'color', 'alpha', '0');
ok('color: alpha zero is kept', colorAlpha.text.includes('alpha="0"'), colorAlpha.text);
eq('color: transparent summary', rows(colorAlpha.text, 'fill', 'color')[0].value, '#00ff1020');

// ------------------------------------------------------------ pointf / sizef / rectf

const rectf = form('  <property name="frameRect">\n   <rectf>\n    <x>1.5</x>\n    <y>-2</y>\n'
    + '    <width>30</width>\n    <height>4</height>\n   </rectf>\n  </property>');
const rectfRows = rows(rectf, 'frameRect', 'rectf');
eq('rectf: fields', rectfRows.slice(1).map((child) => child.field), ['x', 'y', 'width', 'height']);
eq('rectf: values', rectfRows.slice(1).map((child) => child.value), ['1.5', '-2', '30', '4']);
eq('rectf: summary', rectfRows[0].value, '1.5, -2 30×4');
eq('rectf: no raw XML in the panel', rectfRows[0].declared, undefined);

const third = edit(rectf, 'frameRect', 'rectf', 'x', String(1 / 3));
eq('rectf: double roundtrip', childText(third.text, 'frameRect', 'x'), '0.3333333333333333');
eq('rectf: double roundtrip is exact', Number(childText(third.text, 'frameRect', 'x')), 1 / 3);
eq('rectf: exponent written as decimal', childText(edit(rectf, 'frameRect', 'rectf', 'y', '1e-7').text, 'frameRect', 'y'), '0.0000001');
eq('rectf: negative zero', childText(edit(rectf, 'frameRect', 'rectf', 'y', '-0').text, 'frameRect', 'y'), '0');
eq('rectf: huge exponent', childText(edit(rectf, 'frameRect', 'rectf', 'x', '1e21').text, 'frameRect', 'x'),
    '1000000000000000000000');
ok('rectf: text rejected', !!edit(rectf, 'frameRect', 'rectf', 'x', 'wide').error);
ok('rectf: unknown field rejected', !!edit(rectf, 'frameRect', 'rectf', 'depth', '1').error);
ok('rectf: repeated write does not drift', edit(third.text, 'frameRect', 'rectf', 'x', '0.3333333333333333').text === third.text);

const pointf = form('  <property name="anchor">\n   <pointf>\n    <x>0.25</x>\n    <y>0.75</y>\n   </pointf>\n  </property>');
eq('pointf: fields', rows(pointf, 'anchor', 'pointf').slice(1).map((child) => child.field), ['x', 'y']);
eq('pointf: summary', rows(pointf, 'anchor', 'pointf')[0].value, '0.25, 0.75');
const sizef = form('  <property name="sizeHint">\n   <sizef>\n    <width>10.5</width>\n    <height>4</height>\n   </sizef>\n  </property>');
eq('sizef: summary', rows(sizef, 'sizeHint', 'sizef')[0].value, '10.5×4');
eq('sizef: edit', childText(edit(sizef, 'sizeHint', 'sizef', 'width', '12').text, 'sizeHint', 'width'), '12');

// ---------------------------------------------------------------------------------- char

const nul = form('  <property name="separator">\n   <char>\n    <unicode>0</unicode>\n   </char>\n  </property>');
const nulRows = rows(nul, 'separator', 'char');
eq('char: zero is preserved in the summary', nulRows[0].value, 'U+0000');
eq('char: zero fields', nulRows.slice(1).map((child) => child.value), ['0', '']);
eq('char: unicode edit', childText(edit(nul, 'separator', 'char', 'unicode', '65').text, 'separator', 'unicode'), '65');
eq('char: glyph edit', childText(edit(nul, 'separator', 'char', 'char', 'B').text, 'separator', 'unicode'), '66');
eq('char: empty glyph is NUL', childText(edit(nul, 'separator', 'char', 'char', '').text, 'separator', 'unicode'), '0');
eq('char: summary shows the glyph', rows(edit(nul, 'separator', 'char', 'unicode', '65').text, 'separator', 'char')[0].value,
    "U+0041 'A'");
ok('char: two characters rejected', !!edit(nul, 'separator', 'char', 'char', 'AB').error);
ok('char: surrogate pair rejected', !!edit(nul, 'separator', 'char', 'char', '\u{1F600}').error);
ok('char: out of range rejected', !!edit(nul, 'separator', 'char', 'unicode', '65536').error);

// ---------------------------------------------------------------------------- stringlist

const list = form('  <property name="items">\n   <stringlist>\n    <string>One</string>\n'
    + '    <string notr="true">Two</string>\n   </stringlist>\n  </property>');
const listRows = rows(list, 'items', 'stringlist');
eq('stringlist: the row itself is the editor', [listRows[0].editable, listRows[0].multiline], [true, true]);
eq('stringlist: one entry per line', listRows[0].value, 'One\nTwo');
eq('stringlist: entry rows', listRows.slice(1).map((child) => [child.field, child.value]),
    [['entry:0', 'One'], ['entry:1', 'Two']]);
eq('stringlist: entry labels', listRows.slice(1).map((child) => child.label), ['Entry 1', 'Entry 2']);

const notrKept = edit(list, 'items', 'stringlist', 'entry:1', 'Zwei');
eq('stringlist: entry edit keeps notr', /<string notr="true">Zwei<\/string>/.test(notrKept.text), true);
eq('stringlist: entry edit keeps the other entries', childText(notrKept.text, 'items', 'string'), 'One');
ok('stringlist: stale entry rejected', !!edit(list, 'items', 'stringlist', 'entry:9', 'x').error);

const reordered = valueEdit(list, 'items', 'stringlist', 'Two\nOne\nThree');
const reorderedRows = rows(reordered.text, 'items', 'stringlist');
eq('stringlist: add and reorder entries', reorderedRows[0].value, 'Two\nOne\nThree');
eq('stringlist: notr follows its text', /<string notr="true">Two<\/string>/.test(reordered.text), true);
eq('stringlist: new entry has no attributes', /<string>Three<\/string>/.test(reordered.text), true);
eq('stringlist: remove an entry', rows(valueEdit(list, 'items', 'stringlist', 'One').text, 'items', 'stringlist')[0].value, 'One');

eq('stringlist: codec keeps line breaks', editors.decodeStringList(editors.encodeStringList(['a\nb', 'c\\d', ''])),
    ['a\nb', 'c\\d', '']);
eq('stringlist: empty text is the empty list', editors.decodeStringList(''), []);
eq('stringlist: one empty entry round trips', editors.decodeStringList(editors.encodeStringList([''])), ['']);
eq('stringlist: empty list row', rows(valueEdit(list, 'items', 'stringlist', '').text, 'items', 'stringlist')[0].value, '');

// ------------------------------------------------------------------------------------ url

const url = form('  <property name="url">\n   <url>\n    <string>https://example.com/a?b=1&amp;c=2</string>\n   </url>\n  </property>');
const urlRows = rows(url, 'url', 'url');
eq('url: plain value', urlRows[0].value, 'https://example.com/a?b=1&c=2');
eq('url: no children', urlRows.length, 1);
eq('url: the row is the editor', [urlRows[0].editable, urlRows[0].multiline, urlRows[0].declared], [true, false, undefined]);
const urlEdit = valueEdit(url, 'url', 'url', 'https://qt.io/x<y');
eq('url: escaped', /<string>https:\/\/qt\.io\/x&lt;y<\/string>/.test(urlEdit.text), true);
eq('url: roundtrip', rows(urlEdit.text, 'url', 'url')[0].value, 'https://qt.io/x<y');
const textUrl = form('  <property name="url">\n   <url>ftp://host/file</url>\n  </property>');
eq('url: legacy text form is read', rows(textUrl, 'url', 'url')[0].value, 'ftp://host/file');
eq('url: legacy text form is written in place',
    valueEdit(textUrl, 'url', 'url', 'ftp://host/other').text.includes('<url>ftp://host/other</url>'), true);

// ------------------------------------------------------------------ missing / native

const empty = form('  <property name="title"><string>x</string></property>');
const nativeRows = rows(empty, 'brush', 'brush', { style: 'SolidPattern', red: 1, green: 2, blue: 3, alpha: 4 });
eq('native: summary from parts', nativeRows[0].value, 'SolidPattern #04010203');
eq('native: fields from parts', nativeRows.slice(2).map((child) => child.value), ['1', '2', '3', '4']);
const created = edit(empty, 'brush', 'brush', 'green', '9', { style: 'Dense3Pattern', red: 1, green: 2, blue: 3, alpha: 255 });
ok('native: a missing property is created',
    /<property name="brush">\s*<brush brushstyle="Dense3Pattern">/.test(created.text)
    && created.text.includes('<green>9</green>'), created.text);
eq('native: created property is readable', rows(created.text, 'brush', 'brush')[0].value, 'Dense3Pattern #010903');

const createdUrl = valueEdit(empty, 'url', 'url', 'https://qt.io');
ok('url: a missing property is created', /<property name="url">\s*<url><string>https:\/\/qt.io<\/string><\/url>/.test(createdUrl.text), createdUrl.text);
const createdList = valueEdit(empty, 'items', 'stringlist', 'a\nb');
ok('stringlist: a missing property is created',
    /<property name="items">\s*<stringlist><string>a<\/string><string>b<\/string><\/stringlist>/.test(createdList.text), createdList.text);
const createdChar = edit(empty, 'separator', 'char', 'unicode', '66');
ok('char: a missing property is created', createdChar.text.includes('<char><unicode>66</unicode></char>'), createdChar.text);
const createdPoint = edit(empty, 'anchor', 'pointf', 'y', '2.5');
ok('pointf: a missing property is created',
    createdPoint.text.includes('<pointf><x>0</x><y>2.5</y></pointf>'), createdPoint.text);

const nativeList = rows(empty, 'items', 'stringlist',
    { count: 2, entries: JSON.stringify(['One', 'Two']) });
eq('native: list entries from parts', [nativeList[0].value, nativeList.length],
    ['One\nTwo', 3]);
eq('native: broken list parts are ignored',
    rows(empty, 'items', 'stringlist', { count: 1, entries: 'not json' }).length, 1);

// ---------------------------------------------------------------- unsupported kinds

eq('unsupported kind: row untouched', editors.structuredEditorRows(row('string', 'text', 'hi')).length, 1);
ok('unsupported kind: edit rejected', !!editors.applyStructuredFieldEdit('', { node: { children: [] }, props: new Map() },
    'text', 'string', 'x', '1').error);
eq('kind registry', editors.STRUCTURED_EDITOR_KINDS,
    ['brush', 'color', 'pointf', 'sizef', 'rectf', 'char', 'stringlist', 'url']);
eq('kind predicate', ['brush', 'color', 'char', 'string', 'iconset'].map(editors.isStructuredEditorKind),
    [true, true, true, false, false]);
ok('l10n keys are unique', new Set(editors.STRUCTURED_EDITOR_L10N_KEYS).size === editors.STRUCTURED_EDITOR_L10N_KEYS.length);

// The whole document must stay parseable and unchanged outside the edited value.
const { widget: untouched } = parse(alphaEdit.text);
eq('document still parses', !!untouched, true);
ok('document keeps the geometry', alphaEdit.text.includes('<width>200</width>'));

console.log(failures === 0
    ? 'Structured editors: brush, color, pointf/sizef/rectf, char, stringlist, url, native fallback passed.'
    : failures + ' structured editor checks failed.');
process.exit(failures === 0 ? 0 : 1);
