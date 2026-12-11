#!/usr/bin/env node
/**
 * QCursor / QLocale row modelling and write-back (src/cursorLocale.ts).
 *
 * The traps these tests pin down:
 *  - an absent property must show the runtime value from `parts` (inheritance),
 *    never a made-up `ArrowCursor` / `C` default;
 *  - a .ui stores only standard shapes: no `<cursorShape resource=...>` is ever
 *    produced, and editing a legacy bitmap or numeric cursor normalizes to
 *    `<cursorShape>`;
 *  - editing the country of an inherited locale must keep the inherited
 *    language (German stays German, not C).
 *
 * Usage: node test/cursorLocale.js
 */
'use strict';

const assert = require('node:assert/strict');
const cl = require('../out/cursorLocale.js');
const uiXml = require('../out/uiXml.js');

let failures = 0;
function ok(name, cond, detail) {
    if (cond) { console.log(`  \u2713 ${name}`); }
    else { failures++; console.log(`  \u2717 ${name}${detail !== undefined ? ' \u2014 ' + detail : ''}`); }
}
function eq(name, actual, expected) {
    ok(name, JSON.stringify(actual) === JSON.stringify(expected),
        `expected ${JSON.stringify(expected)} actual ${JSON.stringify(actual)}`);
}

/** UiProp as the panel hands it over: node + value built by the real parser. */
function prop(xml, name = 'cursor', kind = 'cursorShape') {
    const node = uiXml.parseXml(xml, true);
    assert.ok(node, 'fixture parses: ' + xml);
    const child = node.children[0];
    return { rawValue: child ? child.text : '', kind, value: child ? child.text : '', node, name };
}
const uiSource = (inner) => `<ui version="4.0">\n <widget class="QPushButton" name="btn">\n${inner}\n  </widget>\n</ui>\n`;
const btn = (text) => uiXml.indexUi(uiXml.parseXml(text)).widgets.get('btn')[0];

const catalog = cl.localeCatalogFrom({
    locales: {
        languages: ['German', 'English', 'French'],
        countries: ['Germany', 'Austria', 'England', 'France'],
        countryDefaults: { German: 'Germany', English: 'England', French: 'France' },
        countriesFor: { German: 'Germany,Austria', English: 'England', French: 'France' },
        languageLabels: { German: 'German', C: 'C', Unknown: '' },
        countryLabels: { Germany: 'Germany', AnyCountry: 'Any' },
    },
});

console.log('Cursor: reading the stored form');
{
    eq('standard token', cl.parseCursor(prop('<cursorShape name="cursor"><cursorShape>PointingHandCursor</cursorShape></cursorShape>')),
        { shape: 'PointingHandCursor', resource: '', legacy: '', inherited: false });
    eq('numeric legacy code maps through the enum',
        cl.parseCursor(prop('<property name="cursor"><cursor>13</cursor></property>', 'cursor', 'cursorShape')),
        { shape: 'PointingHandCursor', resource: '', legacy: '13', inherited: false });
    const unknown = cl.parseCursor(prop('<property name="cursor"><cursor>FancyThing</cursor></property>', 'cursor', 'cursorShape'));
    eq('unknown name is kept as legacy, shape stays empty',
        unknown, { shape: '', resource: '', legacy: 'FancyThing', inherited: false });
    eq('bitmap cursor keeps its image for display',
        cl.parseCursor(prop('<property name="cursor"><cursor resource=":/c.cur">BusyCursor</cursor></property>', 'cursor', 'cursorShape')),
        { shape: 'BusyCursor', resource: ':/c.cur', legacy: 'cursor', inherited: false });
    eq('resource-only text is treated as an image',
        cl.parseCursor(prop('<property name="cursor"><cursor>:/c.png</cursor></property>', 'cursor', 'cursorShape')),
        { shape: '', resource: ':/c.png', legacy: ':/c.png', inherited: false });
    eq('display shows Designer labels with the image', cl.cursorDisplay(
        cl.parseCursor(prop('<property name="cursor"><cursor resource=":/c.cur">BusyCursor</cursor></property>', 'cursor', 'cursorShape'))),
        'Busy (:/c.cur)');
}

console.log('\nCursor: an absent property inherits, never defaults to Arrow');
{
    eq('no property, no parts -> Inherited', cl.parseCursor(undefined, undefined),
        { shape: '', resource: '', legacy: '', inherited: true });
    eq('no property, runtime shape wins', cl.parseCursor(undefined, { shape: 'WaitCursor' }),
        { shape: 'WaitCursor', resource: '', legacy: '', inherited: true });
    eq('display of an inherited value', cl.cursorDisplay(cl.parseCursor(undefined, { shape: 'WaitCursor' })), 'Wait');
    const row = { name: 'cursor', type: 'QCursor', value: '', editable: true, kind: 'cursorShape' };
    const [single] = cl.buildRows(row, undefined, { parts: { shape: 'SizeAllCursor' } });
    eq('the inherited shape selects the matching option token', single.value, 'SizeAllCursor');
    eq('still one editable combo row', [single.editable, cl.isSubFieldRow(single)], [true, false]);
    const [blank] = cl.buildRows(row, undefined, {});
    eq('an unknown inherited shape does not select a fabricated Arrow', blank.value, '');
}

console.log('\nCursor: rows and writes');
{
    const row = { name: 'cursor', type: 'QCursor', value: '', editable: true, kind: 'cursorShape' };
    const standard = prop('<cursorShape name="cursor"><cursorShape>ArrowCursor</cursorShape></cursorShape>');
    const rows = cl.buildRows(row, standard, {});
    eq('standard shape is a single row', rows.length, 1);
    eq('the row offers the Designer shapes', rows[0].options, cl.cursorShapeOptions({ current: 'ArrowCursor' }));
    eq('options exclude the drag shapes by default',
        rows[0].options.filter((t) => /Drag/.test(t)), []);
    eq('allCursorShapes adds them',
        cl.buildRows(row, standard, { allCursorShapes: true })[0].options.filter((t) => /Drag/.test(t)).length, 3);
    eq('attachOptions:false drops the list', cl.buildRows(row, standard, { attachOptions: false })[0].options, undefined);

    const bitmap = prop('<property name="cursor"><cursor resource=":/c.cur">BusyCursor</cursor></property>', 'cursor', 'cursorShape');
    const legacy = cl.buildRows(row, bitmap, {});
    eq('legacy cursor gets parent + shape + image rows', legacy.map((r) => r.name), ['cursor', 'cursor.shape', 'cursor.resource']);
    eq('parent is display-only and expandable', [legacy[0].editable, legacy[0].expandable], [false, true]);
    eq('shape sub-row is editable', [legacy[1].field, legacy[1].value, legacy[1].editable], ['shape', 'BusyCursor', true]);
    eq('image sub-row shows the path, is not editable',
        [legacy[2].value, legacy[2].editable, legacy[2].resourcePath], [':/c.cur', false, ':/c.cur']);
    ok('sub-rows are flagged', cl.isSubFieldRow(legacy[1]) && cl.isSubFieldRow(legacy[2]));

    eq('shape write is accepted', cl.editField({ prop: 'cursor', kind: 'cursorShape', field: 'shape', value: 'PointingHandCursor' }),
        { kind: 'cursorShape', value: 'PointingHandCursor' });
    ok('bitmap/unknown tokens are not offered for writing',
        cl.cursorShapeWrite('BitmapCursor') === undefined && cl.cursorShapeWrite('FancyThing') === undefined);
    ok('editing with an unknown shape is rejected',
        !!cl.editField({ prop: 'cursor', kind: 'cursorShape', field: 'shape', value: 'BitmapCursor' }).error);
    ok('a resource is never written',
        /stores a cursor shape/.test(cl.editField({ prop: 'cursor', kind: 'cursorShape', field: 'resource', value: ':/c.cur' }).error));
    eq('legacy parts are irrelevant for the write',
        cl.editField({ prop: 'cursor', kind: 'cursorShape', field: 'shape', value: 'WaitCursor', property: bitmap, parts: { shape: 'BusyCursor' } }),
        { kind: 'cursorShape', value: 'WaitCursor' });
    eq('buildRows passes other kinds through', cl.buildRows({ name: 'x', type: 'int', value: '1', editable: true }),
        [{ name: 'x', type: 'int', value: '1', editable: true }]);
}

console.log('\nCursor: write-back through uiXml');
{
    const source = uiSource('   <property name="cursor">\n    <cursor>13</cursor>\n   </property>');
    const edit = cl.editField({
        prop: 'cursor', kind: 'cursorShape', field: 'shape', value: 'WaitCursor',
        property: prop('<property name="cursor"><cursor>13</cursor></property>', 'cursor', 'cursorShape'),
    });
    const written = uiXml.setWidgetProperty(source, btn(source), 'cursor', edit.kind, edit.value);
    ok('numeric legacy cursor is replaced without error', !written.error, written.error);
    ok('stored as a canonical <cursorShape>', written.text.includes('<cursorShape>WaitCursor</cursorShape>'), written.text);
    const back = btn(written.text).props.get('cursor');
    eq('re-reads as the new shape', cl.parseCursor(back).shape, 'WaitCursor');

    const plain = uiSource('   <property name="geometry">\n    <rect><x>0</x><y>0</y><width>1</width><height>1</height></rect>\n   </property>');
    const added = uiXml.setWidgetProperty(plain, btn(plain), 'cursor', 'cursorShape', 'ArrowCursor');
    ok('a form without the property gains it', !added.error && added.text.includes('<cursorShape>ArrowCursor</cursorShape>'), added.error);

    const bitmapSource = uiSource('   <property name="cursor">\n    <cursor resource=":/c.cur">BusyCursor</cursor>\n   </property>');
    const bitmapProp = btn(bitmapSource).props.get('cursor');
    eq('the panel offers the shape combo for the legacy row', cl.buildRows(
        { name: 'cursor', type: 'QCursor', value: '', editable: true, kind: 'cursorShape' }, bitmapProp, {})[1].value, 'BusyCursor');
    const replaced = uiXml.setWidgetProperty(bitmapSource, btn(bitmapSource), 'cursor', 'cursorShape', 'ArrowCursor');
    ok('picking a shape replaces the bitmap element', !replaced.error && !replaced.text.includes(':/c.cur')
        && replaced.text.includes('<cursorShape>ArrowCursor</cursorShape>'), replaced.text);
    ok('setWidgetProperty rejects junk for cursorShape', !!uiXml.setWidgetProperty(
        bitmapSource, btn(bitmapSource), 'cursor', 'cursorShape', '<cursorShape resource=":/c.cur"/>').error);
}

console.log('\nLocale: reading and formatting');
{
    eq('canonical form', cl.parseLocale(prop('<locale name="locale"><locale language="German" country="Germany"/></locale>', 'locale', 'locale')),
        { language: 'German', country: 'Germany', attribute: 'country', inherited: false });
    eq('Qt 6 territory spelling is remembered',
        cl.parseLocale(prop('<locale name="locale"><locale language="German" territory="Austria"/></locale>', 'locale', 'locale')),
        { language: 'German', country: 'Austria', attribute: 'territory', inherited: false });
    eq('no property, no parts -> Inherited', cl.parseLocale(undefined, undefined),
        { language: '', country: '', attribute: 'country', inherited: true });
    eq('runtime parts are the inherited value', cl.parseLocale(undefined, { language: 'German', country: 'AnyCountry' }),
        { language: 'German', country: '', attribute: 'country', inherited: true });
    eq('formatLocale writes language always, country only when set',
        cl.formatLocale({ language: 'German', country: '', attribute: 'country', inherited: false }),
        '<locale language="German"/>');
    eq('formatLocale keeps the territory spelling',
        cl.formatLocale({ language: 'German', country: 'Austria', attribute: 'territory', inherited: false }),
        '<locale language="German" territory="Austria"/>');
    eq('AnyCountry is not written', cl.formatLocale(
        { language: 'English', country: 'AnyCountry', attribute: 'country', inherited: false }), '<locale language="English"/>');
    eq('empty language falls back to C', cl.formatLocale(
        { language: '', country: '', attribute: 'country', inherited: false }), '<locale language="C"/>');
    eq('display uses the catalog', cl.localeDisplay(
        cl.parseLocale(prop('<locale name="locale"><locale language="German" country="Germany"/></locale>', 'locale', 'locale')), catalog),
        'German, Germany');
    eq('inherited displays as Inherited', cl.localeDisplay(cl.parseLocale(), catalog), 'Inherited');
}

console.log('\nLocale: rows');
{
    const row = { name: 'locale', type: 'QLocale', value: '', editable: true, kind: 'locale' };
    const stored = prop('<locale name="locale"><locale language="German" country="Germany"/></locale>', 'locale', 'locale');
    const rows = cl.buildRows(row, stored, { catalog });
    eq('parent + language + country', rows.map((r) => r.name), ['locale', 'locale.language', 'locale.country']);
    eq('parent shows the locale and only expands', [rows[0].value, rows[0].editable, rows[0].expandable], ['German, Germany', false, true]);
    eq('language list has C first and the current value', rows[1].options, ['C', 'German', 'English', 'French']);
    eq('country list is the dependent one', rows[2].options, ['Germany', 'Austria']);
    ok('German has no synthetic AnyCountry choice', !rows[2].options.includes('AnyCountry'));
    ok('both children are sub-rows', cl.isSubFieldRow(rows[1]) && cl.isSubFieldRow(rows[2]));
    ok('parent is not a sub-row', !cl.isSubFieldRow(rows[0]));
    const slim = cl.buildRows(row, stored, { catalog, attachOptions: false });
    eq('attachOptions:false keeps only the dependent country list', [slim[1].options, slim[2].options.length > 1], [['German'], true]);

    const inherited = cl.buildRows(row, undefined, { catalog, parts: { language: 'German', country: 'Germany' } });
    eq('inherited locale shows the runtime value', inherited[0].value, 'German, Germany');
    eq('children show it too', [inherited[1].value, inherited[2].value], ['German', 'Germany']);
    const blank = cl.buildRows(row, undefined, { catalog });
    eq('nothing anywhere -> Inherited, not C', blank[0].value, 'Inherited');
    eq('language row still falls back to C for the combo', blank[1].value, 'C');
}

console.log('\nLocale: field edits');
{
    const stored = prop('<locale name="locale"><locale language="German" country="Germany"/></locale>', 'locale', 'locale');
    eq('country edit keeps the language',
        cl.editField({ prop: 'locale', kind: 'locale', field: 'country', value: 'Austria', property: stored, catalog }),
        { kind: 'locale', value: '<locale language="German" country="Austria"/>' });
    ok('AnyCountry is rejected for German', !!cl.editField({prop:'locale',kind:'locale',field:'country',value:'AnyCountry',property:stored,catalog}).error);
    eq('language edit keeps a country the new language also has',
        cl.editField({ prop: 'locale', kind: 'locale', field: 'language', value: 'English', property: prop(
            '<locale name="locale"><locale language="German" country="Austria"/></locale>', 'locale', 'locale'),
            catalog: { ...catalog, countriesFor: { ...catalog.countriesFor, English: 'England,Austria' } } }),
        { kind: 'locale', value: '<locale language="English" country="Austria"/>' });
    eq('a country the new language never got is dropped',
        cl.editField({ prop: 'locale', kind: 'locale', field: 'language', value: 'French', property: stored, catalog }),
        { kind: 'locale', value: '<locale language="French" country="France"/>' });
    eq('territory spelling survives an edit',
        cl.editField({ prop: 'locale', kind: 'locale', field: 'country', value: 'Austria',
            property: prop('<locale name="locale"><locale language="German" territory="Germany"/></locale>', 'locale', 'locale'), catalog }),
        { kind: 'locale', value: '<locale language="German" territory="Austria"/>' });

    // the coordinator's regression: inherited German + country edit must not write C
    const inheritedParts = { language: 'German', country: '' };
    eq('country edit on an inherited locale keeps the inherited language',
        cl.editField({ prop: 'locale', kind: 'locale', field: 'country', value: 'Austria', parts: inheritedParts, catalog }),
        { kind: 'locale', value: '<locale language="German" country="Austria"/>' });
    eq('language edit on an inherited locale keeps its country',
        cl.editField({ prop: 'locale', kind: 'locale', field: 'language', value: 'English',
            parts: { language: 'German', country: 'Austria' }, catalog }),
        { kind: 'locale', value: '<locale language="English" country="England"/>' });

    ok('unknown language rejected when the catalog is known',
        /not available/.test(cl.editField({ prop: 'locale', kind: 'locale', field: 'language', value: 'Klingon', catalog }).error));
    ok('unknown country rejected',
        /not available/.test(cl.editField({ prop: 'locale', kind: 'locale', field: 'country', value: 'Atlantis', property: stored, catalog }).error));
    ok('XML-injection value rejected',
        !!cl.editField({ prop: 'locale', kind: 'locale', field: 'country', value: 'x" y="z', property: stored, catalog }).error);
    ok('empty language rejected', !!cl.editField({ prop: 'locale', kind: 'locale', field: 'language', value: '', catalog }).error);
    ok('unknown field rejected', !!cl.editField({ prop: 'locale', kind: 'locale', field: 'zzz', value: 'German', catalog }).error);
    ok('foreign kind rejected', /Not a cursor/.test(cl.editField({ prop: 'font', kind: 'font', field: 'family', value: 'x' }).error));
}

console.log('\nLocale: write-back through uiXml');
{
    const source = uiSource('   <property name="locale">\n    <locale language="German" country="Germany"/>\n   </property>');
    const edit = cl.editField({ prop: 'locale', kind: 'locale', field: 'country', value: 'Austria',
        property: btn(source).props.get('locale'), catalog });
    const written = uiXml.setWidgetProperty(source, btn(source), 'locale', edit.kind, edit.value);
    ok('edited locale is written', !written.error, written.error);
    ok('new element stored', written.text.includes('<locale language="German" country="Austria"/>'), written.text);
    const back = btn(written.text).props.get('locale');
    eq('re-reads identically', cl.parseLocale(back), { language: 'German', country: 'Austria', attribute: 'country', inherited: false });

    const none = uiSource('   <property name="geometry">\n    <rect><x>0</x><y>0</y><width>1</width><height>1</height></rect>\n   </property>');
    const inheritedEdit = cl.editField({ prop: 'locale', kind: 'locale', field: 'country', value: 'Austria',
        parts: { language: 'German' }, catalog });
    const added = uiXml.setWidgetProperty(none, btn(none), 'locale', inheritedEdit.kind, inheritedEdit.value);
    ok('inherited German + country produces a German element, not C',
        !added.error && added.text.includes('<locale language="German" country="Austria"/>'), added.text || added.error);
    ok('setWidgetProperty rejects junk for locale', !!uiXml.setWidgetProperty(
        source, btn(source), 'locale', 'locale', '<locale language="German"/><locale language="C"/>').error);
}

console.log('\nCatalog parsing and option helpers');
{
    ok('helper envelope accepted', !!catalog);
    eq('labels limited to known tokens', Object.keys(catalog.languageLabels), ['German']);
    eq('countriesFor accepts the comma-string form', catalog.countriesFor.German, ['Germany', 'Austria']);
    ok('unusable input rejected', cl.localeCatalogFrom(undefined) === undefined
        && cl.localeCatalogFrom({}) === undefined
        && cl.localeCatalogFrom({ locales: { languages: [], countries: ['X'] } }) === undefined);
    ok('language-only payload rejected', cl.localeCatalogFrom({ languages: ['German'] }) === undefined);
    eq('languages already starting with C keep their order',
        cl.languageOptions({ ...catalog, languages: ['C', 'German'] }), ['C', 'German']);
    eq('C hoisted to the front', cl.languageOptions(catalog), ['C', 'German', 'English', 'French']);
    eq('value in the file is appended when the catalog lacks it',
        cl.languageOptions(catalog, 'Spanish'), ['C', 'German', 'English', 'French', 'Spanish']);
    eq('empty catalog retains C and imported language', cl.languageOptions(cl.EMPTY_LOCALE_CATALOG, 'German'), ['C','German']);
    eq('country list always offers AnyCountry', cl.countryOptions(cl.EMPTY_LOCALE_CATALOG, ''), ['AnyCountry']);
    eq('default country first, no duplicates',
        cl.countryOptions({ ...catalog, countryDefaults: { ...catalog.countryDefaults, German: 'Austria' } }, 'German', 'Austria'),
        ['Austria', 'Germany']);
    eq('imported country remains readable', cl.countryOptions(catalog, 'French', 'England'), ['France', 'England']);
    eq('language labels map C', cl.languageLabels(catalog).C, 'C (default)');
    eq('labels identical to the token are dropped', 'German' in cl.languageLabels(catalog), false);
    eq('country labels map AnyCountry', cl.countryLabels(catalog).AnyCountry, 'Any country');
    ok('unknown countries are not supplied as labels', !('Austria' in cl.countryLabels(catalog,'English')));
}

console.log('\nIntegration helpers');
{
    eq('kind detection', [cl.isCursorLocaleKind('cursorShape'), cl.isCursorLocaleKind('locale'), cl.isCursorLocaleKind('font')],
        [true, true, false]);
    ok('structured edit values accepted',
        cl.isStructuredEditValue('cursorShape', 'WaitCursor')
        && cl.isStructuredEditValue('locale', '<locale language="German" country="Germany"/>'));
    ok('junk rejected', !cl.isStructuredEditValue('cursorShape', 'NotAShape')
        && !cl.isStructuredEditValue('cursorShape', '<cursorShape>WaitCursor</cursorShape> extra')
        && !cl.isStructuredEditValue('locale', '<locale language="German"><x/></locale>')
        && !cl.isStructuredEditValue('font', '<locale language="German"/>'));
    eq('parts: .ui wins over runtime',
        cl.propertyParts('locale', prop('<locale name="locale"><locale language="German"/></locale>', 'locale', 'locale'),
            { language: 'English', country: 'England' }),
        { language: 'German', country: 'AnyCountry' });
    eq('parts: inherited country reports AnyCountry',
        cl.propertyParts('locale', undefined, { language: 'German' }), { language: 'German', country: 'AnyCountry' });
    eq('cursor parts', cl.propertyParts('cursorShape',
        prop('<property name="cursor"><cursor resource=":/c.cur">BusyCursor</cursor></property>', 'cursor', 'cursorShape')),
        { shape: 'BusyCursor', resource: ':/c.cur' });
    ok('no value -> no parts', cl.propertyParts('locale', undefined, undefined) === undefined
        && cl.propertyParts('cursorShape', undefined, undefined) === undefined
        && cl.propertyParts('font', undefined, undefined) === undefined);
    eq('attribute escaping', cl.escapeAttributeValue('a"&<>\'b'), 'a&quot;&amp;&lt;&gt;&apos;b');
}

if (failures) {
    console.error(`\n${failures} cursorLocale test(s) FAILED`);
    process.exit(1);
}
console.log('\nAll cursorLocale tests passed.');
