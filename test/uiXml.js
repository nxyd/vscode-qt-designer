#!/usr/bin/env node
/**
 * .ui write-back tests: minimal diff, indentation that never drifts, repeated writes that do not grow the file.
 *
 * The bugs here are nasty: when `setWidgetProperty` replaces an existing property, `before` already
 * contains the line indent, so adding it again doubles the indent on every write and the file grows
 * exponentially (30 nudges once turned 2.3 KB into 452 MB), after which every offset is wrong and
 * "moving a few times stops working".
 *
 * Usage: node test/uiXml.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const uiXml = require('../out/uiXml.js');

const sampleUi = path.join(__dirname, 'fixtures', 'SearchListWindow.ui');

let failures = 0;
function ok(name, cond, detail) {
    if (cond) {
        console.log(`  ✓ ${name}`);
    } else {
        failures++;
        console.log(`  ✗ ${name}${detail !== undefined ? ' — ' + detail : ''}`);
    }
}
function eq(name, actual, expected) {
    ok(name, JSON.stringify(actual) === JSON.stringify(expected),
        `expected ${JSON.stringify(expected)} actual ${JSON.stringify(actual)}`);
}

function index(text) {
    return uiXml.indexUi(uiXml.parseXml(text));
}
function geomOf(text, name) {
    const w = index(text).widgets.get(name);
    return w && w[0] && w[0].props.get('geometry')
        ? w[0].props.get('geometry').value
        : undefined;
}
/** Raw text of the geometry property block of a widget */
function geomBlock(text, name) {
    const w = index(text).widgets.get(name);
    const node = w && w[0] && w[0].props.get('geometry');
    return node ? text.slice(node.node.start, node.node.end) : undefined;
}

const synthetic = `<?xml version="1.0" encoding="UTF-8"?>
<ui version="4.0">
 <class>Form</class>
 <widget class="QWidget" name="Form">
  <property name="geometry">
   <rect>
    <x>0</x>
    <y>0</y>
    <width>400</width>
    <height>300</height>
   </rect>
  </property>
  <widget class="QPushButton" name="btn">
   <property name="geometry">
    <rect>
     <x>10</x>
     <y>20</y>
     <width>80</width>
     <height>30</height>
    </rect>
   </property>
  </widget>
 </widget>
</ui>
`;

console.log('Image picker resource and state write-back');
{
    eq('resource alias and prefix resolve to the Qt URL', uiXml.qrcEntries(
        '<RCC><qresource prefix="/app"><file alias="a&amp;b.svg">images/logo.svg</file></qresource></RCC>'),
        [{ file: 'images/logo.svg', resource: ':/app/a&b.svg' }]);
    eq('a parent-directory source stays inside its Qt prefix', uiXml.qrcEntries(
        '<RCC><qresource prefix="/app"><file>../assets/logo.svg</file></qresource></RCC>'),
        [{ file: '../assets/logo.svg', resource: ':/app/assets/logo.svg' }]);
    const src = '<property name="icon"><iconset theme="edit-copy">old.png</iconset></property>';
    eq('choosing a disabled image preserves the old normal image and theme',
        uiXml.imagePropertyValue(src, { node: uiXml.parseXml(src) }, 'iconset', ':/app/a&b.svg', 'disabledoff'),
        '<iconset theme="edit-copy"><normaloff>old.png</normaloff><disabledoff>:/app/a&amp;b.svg</disabledoff></iconset>');
    for (const resources of ['', '<resources/>', '<resources><include location="old.qrc"/></resources>']) {
        const form = synthetic.replace('</ui>', resources + '</ui>');
        const result = uiXml.includeUiResource(form, uiXml.parseXml(form), 'a&b.qrc');
        eq('resource include survives reloading: ' + resources, index(result).qrcIncludes,
            resources.includes('old.qrc') ? ['old.qrc', 'a&b.qrc'] : ['a&b.qrc']);
    }
    const linked = '<ui><resources><!-- keep --><include location="drop.qrc"/><include location="keep.qrc"/></resources></ui>';
    const unlinked = uiXml.removeUiResources(linked, uiXml.parseXml(linked), (file) => file === 'drop.qrc');
    eq('unlink removes only the matching include and preserves its comment', unlinked,
        linked.replace('<include location="drop.qrc"/>', ''));
}

console.log('Repeated writes to the same place must not change the file length');
{
    let text = synthetic;
    const origLen = text.length;
    const origBlock = geomBlock(text, 'btn');
    for (let i = 0; i < 20; i++) {
        const w = index(text).widgets.get('btn')[0];
        const g = w.props.get('geometry').value.split(',').map(Number);
        const r = uiXml.applyGeometryEdits(text, [
            { widget: w, rect: `${g[0]},${g[1] + 1},${g[2]},${g[3]}` },
        ]);
        if (r.error) { ok('write failed: ' + r.error, false); break; }
        text = r.text;
    }
    eq('length unchanged after 20 writes', text.length, origLen);
    eq('indent unchanged after 20 writes', geomBlock(text, 'btn'), origBlock.replace('<y>20</y>', '<y>40</y>'));
    eq('y is correct after 20 writes', geomOf(text, 'btn'), '10,40,80,30');
    eq('widget count unchanged', index(text).ordered.length, index(synthetic).ordered.length);
}

console.log('\nChanging one number leaves the other bytes alone');
{
    const w = index(synthetic).widgets.get('btn')[0];
    const r = uiXml.applyGeometryEdits(synthetic, [{ widget: w, rect: '11,20,80,30' }]);
    ok('no error', !r.error, r.error);
    eq('only x changed', r.text.replace('<x>11</x>', '<x>10</x>'), synthetic);
}

console.log('\nInserting a new property does not double the indent');
{
    const w = index(synthetic).widgets.get('btn')[0];
    const r = uiXml.setWidgetProperty(synthetic, w, 'toolTip', 'string', 'hint');
    ok('inserted', !r.error, r.error);
    const line = r.text.split('\n').find((l) => l.includes('name="toolTip"'));
    eq('toolTip line indent is right', line, '   <property name="toolTip">');
    const w2 = index(r.text).widgets.get('btn')[0];
    eq('the value can be read back', w2.props.get('toolTip').value, 'hint');
    const r2 = uiXml.setWidgetProperty(r.text, w2, 'toolTip', 'string', 'hint2');
    ok('editing the new property again works', !r2.error, r2.error);
    eq('the new property keeps its indent',
        r2.text.split('\n').find((l) => l.includes('name="toolTip"')),
        '   <property name="toolTip">');
}

console.log('\nReal file: 30 consecutive nudges');
{
    const orig = fs.readFileSync(sampleUi, 'utf8');
    let text = orig;
    for (let i = 0; i < 30; i++) {
        const w = index(text).widgets.get('btn_ok_')[0];
        const g = w.props.get('geometry').value.split(',').map(Number);
        const r = uiXml.applyGeometryEdits(text, [
            { widget: w, rect: `${g[0]},${g[1] + 1},${g[2]},${g[3]}` },
        ]);
        if (r.error) { ok('write failed: ' + r.error, false); break; }
        text = r.text;
    }
    eq('file length unchanged', text.length, orig.length);
    const before = index(orig).widgets.get('btn_ok_')[0].props.get('geometry').value
        .split(',').map(Number);
    const after = geomOf(text, 'btn_ok_').split(',').map(Number);
    eq('y grew by exactly 30', after[1] - before[1], 30);
    eq('x / width / height unchanged', [after[0], after[2], after[3]],
        [before[0], before[2], before[3]]);
    eq('widget count unchanged', index(text).ordered.length, index(orig).ordered.length);
    eq('other widgets untouched', geomOf(text, 'btn_cancel_'), geomOf(orig, 'btn_cancel_'));
}

console.log('\nMulti-selection align: batch writes do not grow either');
{
    const orig = fs.readFileSync(sampleUi, 'utf8');
    const idx = index(orig);
    const names = ['btn_ok_', 'btn_cancel_'];
    let text = orig;
    for (let i = 0; i < 10; i++) {
        const cur = index(text);
        const edits = names.map((n) => {
            const w = cur.widgets.get(n)[0];
            const g = w.props.get('geometry').value.split(',').map(Number);
            return { widget: w, rect: `${g[0] + 1},${g[1]},${g[2]},${g[3]}` };
        });
        const r = uiXml.applyGeometryEdits(text, edits);
        if (r.error) { ok('write failed: ' + r.error, false); break; }
        text = r.text;
    }
    eq('length unchanged after 10 batch writes', text.length, orig.length);
    eq('both widgets moved right by 10', names.map((n) => Number(geomOf(text, n).split(',')[0])
        - Number(idx.widgets.get(n)[0].props.get('geometry').value.split(',')[0])), [10, 10]);
}

console.log('\nAdding widgets');
{
    const orig = fs.readFileSync(sampleUi, 'utf8');
    const idx = index(orig);
    const root = idx.ordered[0];
    const r = uiXml.insertWidget(orig, root, 'QPushButton', 'pushButton', '10,10,120,30');
    ok('inserted', !r.error, r.error);
    const idx2 = index(r.text);
    eq('widget count +1', idx2.ordered.length, idx.ordered.length + 1);
    const nb = idx2.widgets.get('pushButton');
    ok('the new widget can be parsed', !!nb, 'missing');
    eq('class name is right', nb && nb[0].cls, 'QPushButton');
    eq('geometry is right', nb && nb[0].props.get('geometry').value, '10,10,120,30');
    eq('indent matches its siblings',
        r.text.split('\n').find((l) => l.includes('name="pushButton"')),
        '  <widget class="QPushButton" name="pushButton">');
    eq('only the widget block was added', r.text.length - orig.length > 100, true);

    // container inside a layout: must be wrapped in <item>
    const layoutUi = `<ui version="4.0">
 <class>F</class>
 <widget class="QWidget" name="F">
  <layout class="QHBoxLayout" name="hl">
   <item>
    <widget class="QPushButton" name="a"/>
   </item>
  </layout>
 </widget>
</ui>
`;
    const lRoot = index(layoutUi).ordered[0];
    const lr = uiXml.insertWidget(layoutUi, lRoot, 'QLabel', 'label', '0,0,80,20');
    ok('inserting into a layout works', !lr.error, lr.error);
    eq('an <item> is inserted into the layout', (lr.text.match(/<item>/g) || []).length, 2);
    ok('the new widget is inside the layout', !!index(lr.text).widgets.get('label'));
    ok('the new widget is marked as in-layout', index(lr.text).widgets.get('label')[0].inLayout === true);
}

console.log('\nPage titles (<attribute>)');
{
    const ui = `<ui version="4.0">
 <class>F</class>
 <widget class="QTabWidget" name="tabs">
  <widget class="QWidget" name="page1">
   <attribute name="title">
    <string>Page one</string>
   </attribute>
  </widget>
 </widget>
</ui>
`;
    const idx = index(ui);
    const page = idx.widgets.get('page1')[0];
    eq('the attribute is indexed', page.attrs.get('title').value, 'Page one');
    eq('attributes do not leak into properties', page.props.has('title'), false);

    const r = uiXml.setWidgetAttribute(ui, page, 'title', 'string', 'Page two');
    ok('written back', !r.error, r.error);
    eq('the new title is in effect',
        index(r.text).widgets.get('page1')[0].attrs.get('title').value, 'Page two');
    eq('only the value changed, length is the same', r.text.length, ui.length);

    const r2 = uiXml.setWidgetAttribute(ui, page, 'comment', 'string', 'hi');
    ok('adding an attribute works', !r2.error, r2.error);
    eq('the new attribute keeps its indent',
        r2.text.split('\n').find((l) => l.includes('name="comment"')),
        '   <attribute name="comment">');
}

console.log('\nDeleting widgets');
{
    const orig = fs.readFileSync(sampleUi, 'utf8');
    const idx = index(orig);
    const w = idx.widgets.get('btn_ok_')[0];
    const r = uiXml.removeWidget(orig, w);
    ok('deleted', !r.error, r.error);
    ok('the widget is gone', !index(r.text).widgets.get('btn_ok_'));
    eq('widget count -1', index(r.text).ordered.length, idx.ordered.length - 1);
    ok('the zorder reference is gone too', !r.text.includes('<zorder>btn_ok_</zorder>'));
    ok('other widgets untouched', !!index(r.text).widgets.get('btn_cancel_'));
    ok('no big blank block left behind', !/\n\s*\n\s*<widget/.test(r.text));

    // deleting several: always use the latest index so offsets stay valid
    let text = orig;
    for (const name of ['btn_ok_', 'btn_cancel_']) {
        const cur = index(text);
        const target = cur.widgets.get(name);
        if (target) { text = uiXml.removeWidget(text, target[0]).text; }
    }
    eq('widget count is right after deleting two', index(text).ordered.length, idx.ordered.length - 2);
    ok('the XML still parses', !!uiXml.parseXml(text));
    ok('both are gone',
        !index(text).widgets.get('btn_ok_') && !index(text).widgets.get('btn_cancel_'));

    // widget inside a layout: the wrapping <item> goes with it, no empty slot left
    const layoutUi = `<ui version="4.0">
 <class>F</class>
 <widget class="QWidget" name="F">
  <layout class="QHBoxLayout" name="hl">
   <item>
    <widget class="QPushButton" name="a"/>
   </item>
   <item>
    <widget class="QPushButton" name="b"/>
   </item>
  </layout>
 </widget>
</ui>
`;
    const la = index(layoutUi).widgets.get('a')[0];
    const lr = uiXml.removeWidget(layoutUi, la);
    ok('a widget inside a layout can be deleted', !lr.error, lr.error);
    ok('a is gone', !index(lr.text).widgets.get('a'));
    ok('b in the same layout is still there', !!index(lr.text).widgets.get('b'));
    eq('the empty <item> is removed as well',
        (lr.text.match(/<item>/g) || []).length, 1);
}

console.log('\nGrid track insertion');
{
    const source = '<ui><widget class="QWidget" name="root"><layout class="QGridLayout" name="grid" columnstretch="1,7,2">'
        + '<item row="0" column="0" colspan="2"><widget class="QLabel" name="wide"/></item>'
        + '<item row="1" column="2"><widget class="QLabel" name="last"/></item></layout></widget></ui>';
    const layout = index(source).ordered[0].node.children[0];
    const inserted = uiXml.insertGridTrack(source, layout, { axis: 'column', index: 1 });
    const after = index(inserted.text);
    eq('a span crossing a new column keeps covering its original columns',
        after.widgets.get('wide')[0].layoutItem.attrs.colspan, '3');
    eq('an item after the insertion shifts its column index',
        after.widgets.get('last')[0].layoutItem.attrs.column, '3');
    eq('column stretch settings follow the original tracks',
        after.ordered[0].node.children[0].attrs.columnstretch, '1,0,7,2');
}

console.log('\nSafe editor range boundaries');
{
    eq('diffs do not split an emoji at matching high surrogates',
        uiXml.diffRange('A😀B', 'A😃B'), { start: 1, end: 3, insert: '😃' });
    eq('diffs replace the entire Windows newline when necessary',
        uiXml.diffRange('A\r\nB', 'A\nB'), { start: 1, end: 3, insert: '\n' });
}

console.log('\nDeleting widgets and joined references');
{
    const source = '<ui version="4.0"><class>F</class><widget class="QWidget" name="F">'
        + '<zorder>box</zorder><widget class="QLabel" name="label"><property name="buddy"><cstring>a</cstring></property></widget>'
        + '<widget class="QWidget" name="box"><layout class="QHBoxLayout" name="layout" stretch="2,5,3">'
        + '<item><widget class="QLineEdit" name="a"/></item>'
        + '<item><spacer name="spring"/></item><item><widget class="QPushButton" name="keep"/></item>'
        + '</layout></widget><widget class="QPushButton" name="other"/></widget>'
        + '<tabstops><tabstop>a</tabstop><tabstop>keep</tabstop></tabstops><connections>'
        + '<connection><sender>other</sender><receiver>a</receiver></connection>'
        + '<connection><sender>keep</sender><receiver>F</receiver></connection></connections></ui>';
    const root = uiXml.parseXml(source);
    const before = uiXml.indexUi(root);
    const changed = uiXml.renameWidget(source, before.widgets.get('a')[0], 'newField', root).text;
    ok('renaming changes the actual widget attribute and follows its references',
        !!index(changed).widgets.get('newField') && !index(changed).widgets.get('a')
        && changed.includes('<cstring>newField</cstring>') && changed.includes('<tabstop>newField</tabstop>')
        && changed.includes('<receiver>newField</receiver>') && !changed.includes('<sender>newField</sender>'));
    ok('renaming rejects an existing name',
        !!uiXml.renameWidget(source, before.widgets.get('a')[0], 'keep', root).error);
    const result = uiXml.removeWidgets(source, [before.widgets.get('a')[0], before.spacers.get('spring')[0],
        before.widgets.get('other')[0]], root).text;
    const after = index(result);
    eq('deleting several layout items keeps the matching stretch factor',
        after.widgets.get('box')[0].node.children[0].attrs.stretch, '3');
    ok('the matching tab stop, buddy and connection are removed and surviving references stay',
        !result.includes('<tabstop>a</tabstop>') && !result.includes('name="buddy"') && !result.includes('<receiver>a</receiver>')
        && result.includes('<tabstop>keep</tabstop>') && result.includes('<sender>keep</sender>') && result.includes('<zorder>box</zorder>'));
    const removedParent = uiXml.removeWidget(source, before.widgets.get('box')[0]).text;
    ok('deleting a parent also clears references to descendants',
        !removedParent.includes('<zorder>box</zorder>') && !removedParent.includes('<sender>keep</sender>')
        && !removedParent.includes('name="buddy"') && index(removedParent).widgets.has('other'));
}

console.log('\nItems (the <item> of a QComboBox)');
{
    const ui = `<ui version="4.0">
 <class>F</class>
 <widget class="QWidget" name="F">
  <widget class="ComboBox" name="cbb">
   <property name="geometry">
    <rect>
     <x>10</x>
     <y>10</y>
     <width>100</width>
     <height>30</height>
    </rect>
   </property>
   <item>
    <property name="text">
     <string>Continuous</string>
    </property>
   </item>
   <item>
    <property name="text">
     <string>Encoder</string>
    </property>
   </item>
   <item>
    <property name="icon">
     <iconset resource="r.qrc">
      <normaloff>:/i/a.png</normaloff>:/i/a.png</iconset>
    </property>
    <property name="text">
     <string>Sensor</string>
    </property>
   </item>
  </widget>
 </widget>
</ui>
`;
    const w = () => index(ui).widgets.get('cbb')[0];
    const texts = (text) => uiXml.listItems(index(text).widgets.get('cbb')[0])
        .map((i) => i.text);
    eq('three items are read', uiXml.listItems(w()).map((i) => i.text),
        ['Continuous', 'Encoder', 'Sensor']);

    const t1 = uiXml.setItemText(ui, w(), 1, 'Encoder 2');
    ok('item text changed', !t1.error, t1.error);
    eq('the new text is there', texts(t1.text), ['Continuous', 'Encoder 2', 'Sensor']);
    eq('only that word changed, the length follows the delta',
        t1.text.length, ui.length - 'Encoder'.length + 'Encoder 2'.length);

    const t2 = uiXml.setItemText(ui, w(), 2, 'A & B <c>');
    ok('special characters are escaped', t2.text.includes('<string>A &amp; B &lt;c&gt;</string>'));
    ok('the XML still parses after escaping', !!uiXml.parseXml(t2.text));
    ok('an item with an icon only changes its text', t2.text.includes(':/i/a.png'));

    const t3 = uiXml.addItem(ui, w(), 'New item');
    ok('item added', !t3.error, t3.error);
    eq('four items now', texts(t3.text), ['Continuous', 'Encoder', 'Sensor', 'New item']);
    ok('the XML still parses after adding', !!uiXml.parseXml(t3.text));
    ok('the new item keeps the indent of its neighbours',
        /\n   <item>\n    <property name="text">\n     <string>New item<\/string>/.test(t3.text),
        JSON.stringify(t3.text.slice(t3.text.indexOf('New item') - 120, t3.text.indexOf('New item') + 20)));

    const t4 = uiXml.removeItem(ui, w(), 0);
    eq('the first item is removed', texts(t4.text), ['Encoder', 'Sensor']);
    ok('no blank line left behind', !/\n\s*\n\s*<item>/.test(t4.text));
    ok('the XML still parses after removing', !!uiXml.parseXml(t4.text));

    const t5 = uiXml.moveItem(ui, w(), 0, 2);
    eq('the first item moved to the end', texts(t5.text), ['Encoder', 'Sensor', 'Continuous']);
    ok('reordering keeps the block contents', t5.text.includes(':/i/a.png') && !!uiXml.parseXml(t5.text));
    eq('out of range does not crash', uiXml.moveItem(ui, w(), 0, 9).text, ui);
    eq('a missing item reports an error', !!uiXml.setItemText(ui, w(), 9, 'x').error, true);

    // a widget without items: add the first one
    const bare = `<ui version="4.0">
 <class>F</class>
 <widget class="QWidget" name="F">
  <widget class="QComboBox" name="c2">
   <property name="currentIndex">
    <number>0</number>
   </property>
  </widget>
 </widget>
</ui>
`;
    const b2 = index(bare).widgets.get('c2')[0];
    eq('an empty widget has no items', uiXml.listItems(b2).length, 0);
    const t6 = uiXml.addItem(bare, b2, 'first');
    ok('the first item can be added', !t6.error, t6.error);
    eq('one item is read back',
        uiXml.listItems(index(t6.text).widgets.get('c2')[0]).map((i) => i.text), ['first']);
    ok('inserted before </widget> with the right indent',
        /\n   <item>\n    <property name="text">/.test(t6.text) && /<\/item>\n  <\/widget>/.test(t6.text),
        JSON.stringify(t6.text.slice(-260)));
    ok('the XML still parses after adding', !!uiXml.parseXml(t6.text));
}

console.log('\nMinimal diff: only the changed range is replaced');
{
    const a = 'aaaa<y>550</y>zzzz';
    const b = 'aaaa<y>551</y>zzzz';
    const d = uiXml.diffRange(a, b);
    eq('only the changed character is selected', [d.start, d.end, d.insert], [9, 10, '1']);
    eq('replacing that range reproduces the new text', a.slice(0, d.start) + d.insert + a.slice(d.end), b);

    const d2 = uiXml.diffRange(a, a);
    eq('identical -> empty range', [d2.start, d2.end, d2.insert], [a.length, a.length, '']);

    const d3 = uiXml.diffRange('abc', 'abcdef');
    eq('pure append', [d3.start, d3.end, d3.insert], [3, 3, 'def']);

    const d4 = uiXml.diffRange('abcdef', 'abc');
    eq('pure delete', [d4.start, d4.end, d4.insert], [3, 6, '']);

    // real case: changing one property value should touch far less than the whole file
    const orig = fs.readFileSync(sampleUi, 'utf8');
    const w = index(orig).widgets.get('btn_ok_')[0];
    const written = uiXml.setWidgetProperty(orig, w, 'text', 'string', 'OK2').text;
    const d5 = uiXml.diffRange(orig, written);
    ok('changing one property replaces a tiny range', d5.end - d5.start < 40,
        `replaced ${d5.end - d5.start} bytes of ${orig.length}`);
    eq('the content is right after the range replace',
        orig.slice(0, d5.start) + d5.insert + orig.slice(d5.end), written);
}

console.log('\nText property write-back');
{
    const source = '<ui><widget class="QWidget" name="Form">'
        + '<widget class="QLabel" name="label"><property name="text">'
        + '<string notr="true" comment="keep"> original </string></property></widget>'
        + '<widget class="QPushButton" name="empty"/></widget></ui>';
    const w = index(source).widgets.get('label')[0];
    eq('the index keeps the surrounding spaces', w.props.get('text').value, ' original ');
    const value = ' line one <content> &\nline two ';
    const edited = uiXml.setWidgetProperty(source, w, 'text', 'string', value).text;
    ok('editing text keeps the translation flag and comment', edited.includes('<string notr="true" comment="keep">'));
    eq('multi-line, spaces and XML special characters round-trip', index(edited).widgets.get('label')[0].props.get('text').value, value);
    const empty = index(edited).widgets.get('empty')[0];
    const expanded = uiXml.setWidgetProperty(edited, empty, 'text', 'string', 'submit').text;
    eq('an empty text on a self-closing widget is editable', index(expanded).widgets.get('empty')[0].props.get('text').value, 'submit');
}

console.log('\nCompound property fields');
{
    const source = '<ui><widget class="QWidget" name="parent">'
        + '<property name="font"><font><pointsize>14</pointsize></font></property>'
        + '<widget class="QPushButton" name="child"/></widget></ui>';
    const child = index(source).widgets.get('child')[0];
    const edited = uiXml.setCompoundField(source, child, 'font', 'font', 'bold', 'true',
        { family: 'Inherited', pointsize: '14', italic: 'false' });
    const font = edited.text && index(edited.text).widgets.get('child')?.[0]?.props.get('font');
    eq('changing bold leaves the other font fields inherited',
        font?.node.children[0].children.map((node) => node.tag), ['bold']);
    const updated = uiXml.setCompoundField(edited.text, index(edited.text).widgets.get('child')[0],
        'font', 'font', 'stylestrategy', 'NoAntialias', {});
    const newFont = index(updated.text).widgets.get('child')[0].props.get('font');
    eq('font antialiasing uses the Designer style strategy element',
        newFont.node.children[0].children.map((node) => [node.tag, node.text]),
        [['bold', 'true'], ['stylestrategy', 'NoAntialias']]);
}
{
    const source = '<ui><widget class="QWidget" name="Form"><property name="font"><font>'
        + '<family>Sans</family><pointsize>9</pointsize><italic>true</italic></font></property>'
        + '<property name="sizePolicy"><sizepolicy hsizetype="Preferred" vsizetype="Fixed">'
        + '<horstretch>0</horstretch><verstretch>0</verstretch></sizepolicy></property></widget></ui>';
    const widget = index(source).ordered[0];
    const resized = uiXml.setCompoundField(source, widget, 'font', 'font', 'pointsize', '17', {}).text;
    eq('changing the point size only replaces that XML', resized, source.replace('>9</pointsize>', '>17</pointsize>'));
    const bold = uiXml.setCompoundField(resized, index(resized).ordered[0], 'font', 'font', 'bold', 'true', {}).text;
    ok('adding bold keeps the size and italic', bold.includes('<bold>true</bold>') && bold.includes('<pointsize>17</pointsize>')
        && bold.includes('<italic>true</italic>'));
    const policy = uiXml.setCompoundField(source, widget, 'sizePolicy', 'sizepolicy', 'hsizetype', 'Expanding', {}).text;
    eq('only the horizontal size policy is edited', policy, source.replace('hsizetype="Preferred"', 'hsizetype="Expanding"'));
    const legacy = source.replace(' hsizetype="Preferred"', '').replace('<horstretch>', '<hsizetype>5</hsizetype><horstretch>');
    eq('the legacy numeric size policy is accepted', uiXml.setCompoundField(legacy, index(legacy).ordered[0],
        'sizePolicy', 'sizepolicy', 'hsizetype', 'Expanding', {}).text,
        legacy.replace('<hsizetype>5</hsizetype>', '<hsizetype>7</hsizetype>'));
    const empty = '<ui><widget class="QWidget" name="Form"/></ui>';
    const bareWidget = index(empty).ordered[0];
    const inherited = uiXml.setCompoundField(empty, bareWidget, 'font', 'font', 'italic', 'true', {}).text;
    ok('a new font override keeps the inherited fields', inherited.includes('<italic>true</italic>') && !inherited.includes('<family>'));
    ok('an invalid point size is rejected', !!uiXml.setCompoundField(source, widget, 'font', 'font', 'pointsize', '0', {}).error);
    const geom = uiXml.setCompoundField(empty, bareWidget, 'geometry', 'rect', 'width', '80',
        { x: '2', y: '3', width: '45', height: '50' }).text;
    eq('completing geometry keeps the other runtime fields', index(geom).ordered[0].props.get('geometry').value, '2,3,80,50');
}

console.log('\nDate widget properties');
{
    const source = '<ui><widget class="QDateTimeEdit" name="when"/></ui>';
    const widget = index(source).ordered[0];
    const leap = uiXml.setWidgetProperty(source, widget, 'date', 'date', '2024-02-29').text;
    eq('the date is written as Qt XML fields and read back', index(leap).ordered[0].props.get('date')?.value, '2024-02-29');
    ok('a non-existent date is rejected', !!uiXml.setWidgetProperty(source, widget, 'date', 'date', '2025-02-29').error);
    const time = uiXml.setWidgetProperty(source, widget, 'time', 'time', '08:09').text;
    eq('a time without seconds is written as :00', index(time).ordered[0].props.get('time')?.value, '08:09:00');
    const composed = uiXml.setWidgetProperty(source, widget, 'dateTime', 'datetime', '2025-12-08T08:09:17').text;
    eq('date and time round-trip with seconds', index(composed).ordered[0].props.get('dateTime')?.value, '2025-12-08T08:09:17');
}

console.log('\nStructured properties and item matrices');
{
    const table = '<ui><widget class="QTableWidget" name="table"><row/><column/>'
        + '<item row="0" column="0"><property name="text"><string notr="true">Old</string></property>'
        + '<property name="icon"><iconset><normaloff>:/image.png</normaloff></iconset></property></item></widget></ui>';
    const widget = index(table).ordered[0];
    const changed = uiXml.editItemMatrix(table, widget, widget.cls, 'cell', [0], 0, 'A & B').text;
    ok('editing a table cell keeps translation flags and other roles',
        changed.includes('<string notr="true">A &amp; B</string>') && changed.includes(':/image.png'));
    const larger = uiXml.editItemMatrix(changed, index(changed).ordered[0], widget.cls, 'addColumn', [], 0, '').text;
    eq('adding a column keeps the existing cell and exposes an empty one',
        uiXml.itemMatrix(index(larger).ordered[0], widget.cls).rows[0].cells, ['A & B', '']);
    const tree = '<ui><widget class="QTreeWidget" name="tree"><column/><column/>'
        + '<item><property name="text"><string>Parent</string></property><item/></item></widget></ui>';
    const edited = uiXml.editItemMatrix(tree, index(tree).ordered[0], 'QTreeWidget', 'cell', [0, 0], 1, 'Child value').text;
    eq('editing a nested second column writes the preceding text role and keeps hierarchy',
        uiXml.itemMatrix(index(edited).ordered[0], 'QTreeWidget').rows[1], { path: [0, 0], cells: ['', 'Child value'] });
    const icon = uiXml.setWidgetAttribute(tree, index(tree).ordered[0], 'icon', 'iconset', ':/images/a&b.png').text;
    ok('a resource path becomes a Qt icon attribute', icon.includes('<normaloff>:/images/a&amp;b.png</normaloff>'));
    ok('malformed structured XML is rejected', !!uiXml.setWidgetProperty(tree, index(tree).ordered[0],
        'palette', 'palette', '<palette><active></palette>').error);
}

console.log('\nWidget clipboard');
{
    const source = '<ui><widget class="QWidget" name="form"><widget class="CustomPanel" name="panel">'
        + '<widget class="QLabel" name="label"><property name="pixmap"><pixmap>images/logo.png</pixmap></property>'
        + '<property name="buddy"><cstring>entry</cstring></property></widget>'
        + '<widget class="QLineEdit" name="entry"/><tabstops><tabstop>label</tabstop><tabstop>entry</tabstop></tabstops><zorder>label</zorder></widget>'
        + '<widget class="QPushButton" name="button"><property name="icon"><iconset resource="icons.qrc">'
        + '<normaloff>:/icons/ok.png</normaloff></iconset></property></widget></widget>'
        + '<customwidgets><customwidget><class>CustomPanel</class><extends>QWidget</extends>'
        + '<header>custompanel.h</header></customwidget></customwidgets><resources><include location="icons.qrc"/></resources></ui>';
    const sourceIndex = index(source);
    const selection = ['panel', 'label', 'button'].map(name => ({ widget: sourceIndex.widgets.get(name)[0] }));
    const clipboard = uiXml.copyWidgets(source, selection, file => '/original/' + file);
    const decoded = uiXml.readWidgetClipboard(clipboard);
    ok('only a valid Qt Designer clipboard document is accepted',
        decoded && !uiXml.readWidgetClipboard(source) && !uiXml.readWidgetClipboard('<!DOCTYPE ui>' + clipboard));
    eq('selecting a parent and its child copies the child once',
        decoded?.children.find(node => node.tag === 'widget')?.children.map(node => node.attrs.name), ['panel', 'button']);
    const destination = '<ui><widget class="QWidget" name="main"><layout class="QGridLayout" name="grid">'
        + '<item row="0" column="0"><widget class="QLineEdit" name="entry"/></item></layout></widget></ui>';
    const pasted = uiXml.pasteWidgets(destination, index(destination).ordered[0], clipboard, decoded, 10,
        file => file.replace('/original/', '../original/')).text;
    const pastedIndex = index(pasted);
    eq('multiple widgets are placed in successive free layout rows',
        ['panel', 'button'].map(name => pastedIndex.widgets.get(name)?.[0]?.layoutItem?.attrs.row), ['1', '2']);
    ok('renaming a pasted descendant also updates clipboard-local references',
        pastedIndex.widgets.has('entry_2') && pasted.includes('<cstring>entry_2</cstring>'));
    ok('a pasted tab stop follows the renamed descendant',
        pasted.includes('<tabstop>entry_2</tabstop>'), pasted);
    ok('relative images and resource declarations stay valid in the destination form',
        pasted.includes('<pixmap>../original/images/logo.png</pixmap>')
        && pasted.includes('resource="../original/icons.qrc"') && pasted.includes(':/icons/ok.png')
        && pastedIndex.qrcIncludes.includes('../original/icons.qrc'));
    eq('the destination receives the custom widget definition', pastedIndex.customWidgets.CustomPanel, 'QWidget');
}

console.log('\nWidget clipboard placement (Qt Designer formwindow.cpp paste)');
{
    const source = '<ui><widget class="QWidget" name="form">'
        + '<widget class="QPushButton" name="ok"><property name="geometry"><rect><x>10</x><y>20</y>'
        + '<width>40</width><height>20</height></rect></property></widget>'
        + '<widget class="QPushButton" name="cancel"><property name="geometry"><rect><x>60</x><y>30</y>'
        + '<width>40</width><height>20</height></rect></property></widget></widget></ui>';
    const sourceIndex = index(source);
    const clipboard = uiXml.copyWidgets(source,
        ['ok', 'cancel'].map((name) => ({ widget: sourceIndex.widgets.get(name)[0] })), (file) => file);
    const decoded = uiXml.readWidgetClipboard(clipboard);
    const paste = (destination, placement) => {
        const target = index(destination).ordered[0];
        return uiXml.pasteWidgets(destination, target, clipboard, decoded, 10, (file) => file, placement);
    };
    const empty = '<ui><widget class="QWidget" name="main"/></ui>';

    // Grid::snapValue: the nearest line, a tie stays on the inner one
    eq('the grid snap rounds to the nearest line', [uiXml.snapToGrid(23, 10), uiXml.snapToGrid(27, 10)], [20, 30]);
    eq('a value exactly between two lines stays on the inner one',
        [uiXml.snapToGrid(25, 10), uiXml.snapToGrid(-25, 10), uiXml.snapToGrid(26, 10)], [20, -20, 30]);

    // the group's bounding box (10,20)-(100,50) moves to the snapped mouse point
    const placed = paste(empty, { x: 33, y: 47, grid: 10, width: 400, height: 300 });
    eq('the group bounding box lands on the grid-snapped mouse point',
        ['ok', 'cancel'].map((name) => geomOf(placed.text, name)), ['30,50,40,20', '80,60,40,20']);
    eq('the paste reports the inserted top-level names', placed.names, ['ok', 'cancel']);
    eq('a tie point stays on the inner grid line',
        ['ok', 'cancel'].map((name) => geomOf(paste(empty, { x: 25, y: 25, grid: 10 }).text, name)),
        ['20,20,40,20', '70,30,40,20']);
    eq('a mouse position outside the container falls back to the origin',
        ['ok', 'cancel'].map((name) => geomOf(paste(empty, { x: 500, y: 20, grid: 10, width: 400, height: 300 }).text, name)),
        ['0,0,40,20', '50,10,40,20']);
    eq('a point that only snaps outside the container falls back to the origin',
        ['ok', 'cancel'].map((name) => geomOf(paste(empty, { x: 97, y: 47, grid: 10, width: 100, height: 300 }).text, name)),
        ['0,0,40,20', '50,10,40,20']);


    // bottom-right corner on an existing child: shift diagonally until it is free
    const blocker = (w, h) => '<ui><widget class="QWidget" name="main">'
        + '<widget class="QLabel" name="blocker"><property name="geometry"><rect><x>0</x><y>0</y>'
        + '<width>' + w + '</width><height>' + h + '</height></rect></property></widget></widget></ui>';
    eq('the group is shifted by the grid while its bottom-right corner hits a child',
        ['ok', 'cancel'].map((name) => geomOf(paste(blocker(100, 100), { x: 0, y: 0, grid: 10, width: 400, height: 300 }).text, name)),
        ['20,20,40,20', '70,30,40,20']);
    // the shift stops as soon as the bottom-right corner passes the parent's last row
    const bottom = paste(blocker(400, 200), { x: 0, y: 0, grid: 10, width: 400, height: 25 });
    eq('the shift stops when the group bottom passes the parent bottom edge',
        ['ok', 'cancel'].map((name) => geomOf(bottom.text, name)), ['0,0,40,20', '50,10,40,20']);
    ok('the group is not clamped into the container (bottom 30 > height 25)',
        geomOf(bottom.text, 'cancel').split(',').map(Number)[1] + 20 > 25);
    // the host passes the rectangles the renderer really shows (hidden pages are not hit)
    eq('the host supplies the visible child rectangles of the frame',
        ['ok', 'cancel'].map((name) => geomOf(paste(empty, {
            x: 0, y: 0, grid: 10, width: 400, height: 300, siblings: [{ x: 0, y: 0, w: 100, h: 100 }],
        }).text, name)), ['20,20,40,20', '70,30,40,20']);
    const hiddenBlocker = '<ui><widget class="QWidget" name="main">'
        + '<widget class="QLabel" name="blocker"><property name="visible"><bool>false</bool></property>'
        + '<property name="geometry"><rect><x>0</x><y>0</y><width>400</width><height>200</height></rect></property>'
        + '</widget></widget></ui>';
    eq('an explicitly hidden child does not block the group',
        ['ok', 'cancel'].map((name) => geomOf(paste(hiddenBlocker, { x: 0, y: 0, grid: 10, width: 400, height: 300 }).text, name)),
        ['0,0,40,20', '50,10,40,20']);


    // Qt Designer never pastes into a layout; the legacy append path stays for internal callers
    const laidOut = '<ui><widget class="QWidget" name="main"><layout class="QGridLayout" name="grid">'
        + '<item><widget class="QPushButton" name="existing"/></item></layout></widget></ui>';
    const refused = paste(laidOut, { x: 10, y: 10, grid: 10 });
    ok('a container with a layout refuses a free paste', refused.text === undefined && !refused.error);
    const legacy = uiXml.pasteWidgets(laidOut, index(laidOut).ordered[0], clipboard, decoded, 10, (file) => file);
    eq('without a placement the widgets are still appended to the layout',
        ['ok', 'cancel'].map((name) => index(legacy.text).widgets.get(name)?.[0]?.layoutItem?.attrs.row), ['1', '2']);
}

console.log('\nMorph into / promote / demote');
{
    // ---------------------------------------------------------------- candidates
    eq('a button morphs into the other buttons', uiXml.morphWidgetCandidates('QPushButton'),
        ['QCheckBox', 'QRadioButton', 'QToolButton', 'QCommandLinkButton']);
    eq('an unknown class has no morph candidates', uiXml.morphWidgetCandidates('QLabel'), []);
    ok('the candidates are valid class names and never the current class',
        uiXml.morphWidgetCandidates('QTableWidget').every((cls) => cls !== 'QTableWidget'
            && uiXml.isWidgetClassName(cls)));
    eq('a plain container can be wrapped into a page container',
        uiXml.morphWidgetCandidates('QWidget').filter((cls) => ['QTabWidget', 'QStackedWidget', 'QToolBox'].includes(cls)),
        ['QTabWidget', 'QStackedWidget', 'QToolBox']);
    eq('a two-page container cannot become a plain container',
        uiXml.morphWidgetCandidates('QTabWidget', 2).filter((cls) => ['QWidget', 'QFrame', 'QGroupBox'].includes(cls)), []);
    eq('a one-page container can become a plain container',
        uiXml.morphWidgetCandidates('QTabWidget', 1).filter((cls) => ['QWidget', 'QFrame', 'QGroupBox'].includes(cls)),
        ['QWidget', 'QFrame', 'QGroupBox']);
    eq('without a page count the cross-group entries stay hidden',
        uiXml.morphWidgetCandidates('QToolBox').filter((cls) => ['QWidget', 'QFrame', 'QGroupBox'].includes(cls)), []);

    // ------------------------------------------------------- morph: properties
    const buttons = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<ui version="4.0">',
        ' <class>Form</class>',
        ' <widget class="QWidget" name="Form">',
        '  <property name="geometry">',
        '   <rect><x>0</x><y>0</y><width>400</width><height>300</height></rect>',
        '  </property>',
        '  <widget class="QPushButton" name="ok">',
        '   <property name="geometry">',
        '    <rect><x>10</x><y>20</y><width>80</width><height>30</height></rect>',
        '   </property>',
        '   <property name="text">',
        '    <string>OK</string>',
        '   </property>',
        '   <property name="flat">',
        '    <bool>true</bool>',
        '   </property>',
        '   <property name="autoDefault">',
        '    <bool>false</bool>',
        '   </property>',
        '   <property name="styleSheet">',
        '    <string notr="true">color: red</string>',
        '   </property>',
        '   <property name="role" stdset="0">',
        '    <string>primary</string>',
        '   </property>',
        '  </widget>',
        '  <zorder>ok</zorder>',
        ' </widget>',
        ' <connections>',
        '  <connection>',
        '   <sender>ok</sender>',
        '   <signal>clicked()</signal>',
        '   <receiver>Form</receiver>',
        '   <slot>close()</slot>',
        '  </connection>',
        ' </connections>',
        '</ui>',
        '',
    ].join('\n');
    const morphedButton = uiXml.morphWidget(buttons, index(buttons).widgets.get('ok')[0], 'QToolButton');
    ok('the class attribute is rewritten',
        !!morphedButton.text && index(morphedButton.text).widgets.get('ok')[0].cls === 'QToolButton');
    const toolButton = index(morphedButton.text).widgets.get('ok')[0];
    ok('properties the target does not have are dropped',
        !toolButton.props.has('flat') && !toolButton.props.has('autoDefault'));
    ok('text, geometry, the style sheet and dynamic properties stay',
        toolButton.props.get('text').value === 'OK'
        && toolButton.props.get('geometry').value === '10,20,80,30'
        && toolButton.props.get('styleSheet').value === 'color: red'
        && toolButton.props.get('role').value === 'primary');
    ok('connections and the z-order reference survive',
        morphedButton.text.includes('<sender>ok</sender>') && morphedButton.text.includes('<zorder>ok</zorder>'));
    ok('the untouched property blocks keep their indentation',
        morphedButton.text.includes('   <property name="text">\n    <string>OK</string>\n   </property>'));
    const morphedBack = uiXml.morphWidget(morphedButton.text, index(morphedButton.text).widgets.get('ok')[0], 'QPushButton');
    ok('morphing back keeps the file from growing',
        morphedBack.text.length <= buttons.length
        && index(morphedBack.text).widgets.get('ok')[0].cls === 'QPushButton');

    const spin = [
        '<ui><widget class="QWidget" name="form">',
        ' <widget class="QSpinBox" name="spin">',
        '  <property name="value"><number>7</number></property>',
        '  <property name="displayIntegerBase"><number>16</number></property>',
        '  <property name="prefix"><string>$</string></property>',
        ' </widget>',
        '</widget></ui>',
    ].join('\n');
    const doubleSpin = uiXml.morphWidget(spin, index(spin).widgets.get('spin')[0], 'QDoubleSpinBox').text;
    ok('an integer value becomes a double value',
        doubleSpin.includes('<property name="value"><double>7</double></property>'));
    ok('integer-only properties are dropped, shared ones stay',
        !doubleSpin.includes('displayIntegerBase') && doubleSpin.includes('<string>$</string>'));
    const intSpin = uiXml.morphWidget(doubleSpin, index(doubleSpin).widgets.get('spin')[0], 'QSpinBox').text;
    ok('a double value becomes an integer value again',
        intSpin.includes('<property name="value"><number>7</number></property>') && !intSpin.includes('<double>'));

    const textEdit = [
        '<ui><widget class="QWidget" name="form">',
        ' <widget class="QTextEdit" name="edit">',
        '  <property name="html"><string>&lt;p&gt;hi&lt;/p&gt;</string></property>',
        '  <property name="plainText"><string>hi</string></property>',
        '  <property name="acceptRichText"><bool>true</bool></property>',
        ' </widget>',
        '</widget></ui>',
    ].join('\n');
    const plainEdit = uiXml.morphWidget(textEdit, index(textEdit).widgets.get('edit')[0], 'QPlainTextEdit').text;
    ok('rich text properties are dropped for a plain text edit',
        !plainEdit.includes('name="html"') && !plainEdit.includes('acceptRichText'));
    ok('the plain text stays', plainEdit.includes('name="plainText"'));

    // ------------------------------------------------------------ morph: items
    const table = [
        '<ui><widget class="QWidget" name="form">',
        ' <widget class="QTableWidget" name="table">',
        '  <property name="showGrid"><bool>false</bool></property>',
        '  <property name="rowCount"><number>2</number></property>',
        '  <column><property name="text"><string>A</string></property></column>',
        '  <row/>',
        '  <item row="0" column="0">',
        '   <property name="text"><string>a1</string></property>',
        '  </item>',
        ' </widget>',
        '</widget></ui>',
    ].join('\n');
    const tableView = uiXml.morphWidget(table, index(table).widgets.get('table')[0], 'QTableView').text;
    ok('a model view loses the item list',
        !!tableView && !tableView.includes('<item') && !tableView.includes('<row') && !tableView.includes('<column'));
    ok('the grid property stays, the row count goes',
        tableView.includes('name="showGrid"') && !tableView.includes('rowCount'));

    const list = [
        '<ui><widget class="QWidget" name="form">',
        ' <widget class="QListWidget" name="list">',
        '  <item>',
        '   <property name="text"><string>one</string></property>',
        '  </item>',
        '  <item>',
        '   <property name="text"><string>two</string></property>',
        '  </item>',
        ' </widget>',
        '</widget></ui>',
    ].join('\n');
    const treeWidget = uiXml.morphWidget(list, index(list).widgets.get('list')[0], 'QTreeWidget').text;
    eq('list items survive as tree items',
        uiXml.itemMatrix(index(treeWidget).widgets.get('list')[0], 'QTreeWidget').rows.map((row) => row.cells),
        [['one'], ['two']]);
    ok('a tree widget gets the column header of its items', treeWidget.includes('<column/>'));

    const tree = [
        '<ui><widget class="QWidget" name="form">',
        ' <widget class="QTreeWidget" name="tree">',
        '  <column><property name="text"><string>Name</string></property></column>',
        '  <item>',
        '   <property name="text"><string>parent</string></property>',
        '   <item>',
        '    <property name="text"><string>child</string></property>',
        '   </item>',
        '  </item>',
        ' </widget>',
        '</widget></ui>',
    ].join('\n');
    const flatList = uiXml.morphWidget(tree, index(tree).widgets.get('tree')[0], 'QListWidget').text;
    ok('a list widget drops the column headers', !!flatList && !flatList.includes('<column'));
    eq('nested tree items are flattened into list items',
        uiXml.listItems(index(flatList).widgets.get('tree')[0]).map((item) => item.text), ['parent', 'child']);

    // ------------------------------------------------------------- morph: pages
    const tabs = [
        '<ui><widget class="QWidget" name="form">',
        ' <widget class="QTabWidget" name="tabs">',
        '  <property name="tabPosition"><enum>QTabWidget::West</enum></property>',
        '  <property name="currentIndex"><number>0</number></property>',
        '  <widget class="QWidget" name="tab">',
        '   <attribute name="title">',
        '    <string>First</string>',
        '   </attribute>',
        '   <widget class="QLineEdit" name="entry"/>',
        '  </widget>',
        '  <widget class="QWidget" name="tab_2">',
        '   <attribute name="title">',
        '    <string>Second</string>',
        '   </attribute>',
        '  </widget>',
        ' </widget>',
        '</widget></ui>',
    ].join('\n');
    const toolbox = uiXml.morphWidget(tabs, index(tabs).widgets.get('tabs')[0], 'QToolBox').text;
    ok('page titles become toolbox labels',
        !!toolbox && toolbox.includes('<attribute name="label">') && !toolbox.includes('<attribute name="title">'));
    ok('the tab position goes, the current index stays',
        !toolbox.includes('tabPosition') && toolbox.includes('name="currentIndex"'));
    ok('the pages and their children survive',
        index(toolbox).widgets.has('tab') && index(toolbox).widgets.has('entry') && index(toolbox).widgets.has('tab_2'));
    ok('a two-page container cannot become a plain widget',
        !!uiXml.morphWidget(tabs, index(tabs).widgets.get('tabs')[0], 'QWidget').error);

    const stack = [
        '<ui><widget class="QWidget" name="form">',
        ' <widget class="QStackedWidget" name="stack">',
        '  <property name="currentIndex"><number>0</number></property>',
        '  <widget class="QWidget" name="page">',
        '   <attribute name="title">',
        '    <string>Only</string>',
        '   </attribute>',
        '   <widget class="QPushButton" name="ok"/>',
        '  </widget>',
        ' </widget>',
        '</widget></ui>',
    ].join('\n');
    const plainHost = uiXml.morphWidget(stack, index(stack).widgets.get('stack')[0], 'QWidget');
    ok('a single page is lifted into the container',
        !!plainHost.text && !index(plainHost.text).widgets.has('page')
        && index(plainHost.text).widgets.get('ok')[0].parent.attrs.name === 'stack');
    ok('the lifted child keeps the container indentation',
        plainHost.text.includes('\n  <widget class="QPushButton" name="ok"/>'));
    const orderedStack = stack.replace('</widget></ui>',
        '</widget><tabstops><tabstop>page</tabstop><tabstop>ok</tabstop></tabstops></ui>');
    const orderedPlain = uiXml.morphWidget(orderedStack, index(orderedStack).widgets.get('stack')[0], 'QWidget').text;
    ok('lifting a page drops only its own entry from the form tab order',
        !!orderedPlain && orderedPlain.includes('<tabstops><tabstop>ok</tabstop></tabstops>'));
    ok('a referenced page is not removed', !!uiXml.morphWidget(
        stack.replace('</widget></ui>', '</widget><connections><connection><sender>page</sender>'
            + '<signal>destroyed()</signal><receiver>form</receiver><slot>close()</slot></connection>'
            + '</connections></ui>'), index(stack).widgets.get('stack')[0], 'QWidget').error);

    const frame = [
        '<ui><widget class="QWidget" name="form">',
        ' <widget class="QFrame" name="box">',
        '  <property name="frameShape"><enum>QFrame::Box</enum></property>',
        '  <widget class="QLabel" name="label"/>',
        ' </widget>',
        '</widget></ui>',
    ].join('\n');
    const wrapped = uiXml.morphWidget(frame, index(frame).widgets.get('box')[0], 'QTabWidget');
    ok('a plain container is wrapped into one tab page',
        !!wrapped.text && index(wrapped.text).widgets.has('tab')
        && index(wrapped.text).widgets.get('label')[0].parent.attrs.name === 'tab');
    ok('the frame shape goes, the page gets a title',
        !wrapped.text.includes('frameShape') && wrapped.text.includes('<attribute name="title">')
        && wrapped.text.includes('<string>Tab 1</string>'));

    // ------------------------------------------------------------ morph: guards
    ok('the root widget cannot be morphed',
        !!uiXml.morphWidget(buttons, index(buttons).widgets.get('Form')[0], 'QFrame').error);
    ok('a class name with markup is rejected',
        !!uiXml.morphWidget(buttons, index(buttons).widgets.get('ok')[0], 'QToolButton" x="1').error
        && !!uiXml.morphWidget(buttons, index(buttons).widgets.get('ok')[0], 'QTool<Button').error
        && !!uiXml.morphWidget(buttons, index(buttons).widgets.get('ok')[0], '').error);
    ok('a class outside the morph group is rejected',
        !!uiXml.morphWidget(buttons, index(buttons).widgets.get('ok')[0], 'QLabel').error);
    eq('morphing into the current class changes nothing',
        uiXml.morphWidget(buttons, index(buttons).widgets.get('ok')[0], 'QPushButton').text, buttons);

    // ------------------------------------------------------------------ promote
    const promoteSource = [
        '<ui><widget class="QWidget" name="form">',
        ' <widget class="QPushButton" name="ok"/>',
        ' <widget class="QPushButton" name="cancel"/>',
        ' <widget class="QLineEdit" name="entry"/>',
        '</widget></ui>',
    ].join('\n');
    const selection = (text, names) => names.map((name) => index(text).widgets.get(name)[0]);
    const definition = { cls: 'MyButton', base: 'QPushButton', header: 'mybutton.h', global: false };
    eq('a form without promotions has none', uiXml.widgetPromotions(uiXml.parseXml(promoteSource)), []);
    const promoted = uiXml.promoteWidgets(promoteSource, selection(promoteSource, ['ok', 'cancel']), definition);
    ok('the whole same-class selection is promoted',
        !!promoted.text && index(promoted.text).widgets.get('ok')[0].cls === 'MyButton'
        && index(promoted.text).widgets.get('cancel')[0].cls === 'MyButton');
    ok('the promoted widget keeps its object name',
        promoted.text.includes('<widget class="MyButton" name="ok"/>'));
    eq('the custom widget is registered once', index(promoted.text).customWidgets.MyButton, 'QPushButton');
    eq('the promotion is listed for the menu', uiXml.widgetPromotions(uiXml.parseXml(promoted.text)),
        [{ cls: 'MyButton', base: 'QPushButton', header: 'mybutton.h', global: false }]);
    eq('promoting again does not insert a second definition',
        uiXml.promoteWidgets(promoted.text, selection(promoted.text, ['ok', 'cancel']), definition).text,
        promoted.text);
    ok('a conflicting definition is rejected', !!uiXml.promoteWidgets(promoted.text,
        selection(promoted.text, ['ok']),
        { cls: 'MyButton', base: 'QPushButton', header: 'other.h', global: false }).error);
    ok('a base class that does not match the selection is rejected', !!uiXml.promoteWidgets(
        promoteSource, selection(promoteSource, ['ok']),
        { cls: 'MyButton', base: 'QWidget', header: 'mybutton.h', global: false }).error);
    ok('a mixed selection is rejected', !!uiXml.promoteWidgets(promoteSource,
        selection(promoteSource, ['ok', 'entry']), definition).error);
    ok('markup in the definition is rejected',
        !!uiXml.promoteWidgets(promoteSource, selection(promoteSource, ['ok']),
            { cls: 'My<Button', base: 'QPushButton', header: 'mybutton.h', global: false }).error
        && !!uiXml.promoteWidgets(promoteSource, selection(promoteSource, ['ok']),
            { cls: 'MyButton', base: 'QPushButton', header: 'a&b.h', global: false }).error);
    const namespaced = uiXml.promoteWidgets(promoteSource, selection(promoteSource, ['ok']),
        { cls: 'acme::Button', base: 'QPushButton', header: 'button.h', global: true });
    ok('a namespaced class name is accepted', !!namespaced.text);
    ok('a global include is marked in the header element',
        namespaced.text.includes('<header location="global">button.h</header>'));
    ok('the root widget cannot be promoted', !!uiXml.promoteWidgets(promoteSource,
        selection(promoteSource, ['form']), definition).error);
    eq('an incomplete custom widget is ignored', uiXml.widgetPromotions(uiXml.parseXml(
        '<ui><customwidgets><customwidget><class>A</class></customwidget>'
        + '<customwidget><class>B</class><extends>QWidget</extends><header> B.h </header></customwidget>'
        + '</customwidgets></ui>')), [{ cls: 'B', base: 'QWidget', header: 'B.h', global: false }]);

    // ------------------------------------------------------------------- demote
    const demoted = uiXml.demoteWidgets(promoted.text, selection(promoted.text, ['ok', 'cancel']));
    ok('demote restores the base class',
        !!demoted.text && index(demoted.text).widgets.get('ok')[0].cls === 'QPushButton'
        && index(demoted.text).widgets.get('cancel')[0].cls === 'QPushButton');
    eq('the registered definition stays for reuse',
        index(demoted.text).customWidgets.MyButton, 'QPushButton');
    ok('demoting a widget that is not promoted is rejected',
        !!uiXml.demoteWidgets(promoteSource, selection(promoteSource, ['ok'])).error);
    ok('the root widget cannot be demoted',
        !!uiXml.demoteWidgets(promoted.text, selection(promoted.text, ['form'])).error);
}

console.log('');
if (failures) {
    console.log(`x ${failures} failed`);
    process.exit(1);
}
console.log('All passed');
