#!/usr/bin/env node
/**
 * Qt Designer context menu commands (src/designerActions.ts).
 *
 * The module mirrors `qdesigner_taskmenu.cpp`: Change objectName / toolTip / whatsThis and
 * the six "Size Constraints" entries. Everything except the dialogs is pure logic, so the
 * tests drive it without VS Code (the UI is an injectable adapter).
 *
 * Usage: node test/designerActions.js
 */
'use strict';

const da = require('../out/designerActions.js');
const uiXml = require('../out/uiXml.js');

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

const form = `<?xml version="1.0" encoding="UTF-8"?>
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
   <property name="toolTip">
    <string notr="true">old tip</string>
   </property>
   <property name="minimumSize">
    <size>
     <width>40</width>
     <height>12</height>
    </size>
   </property>
   <property name="text">
    <string>PushButton</string>
   </property>
  </widget>
  <widget class="QLabel" name="lbl">
   <property name="geometry">
    <rect>
     <x>120</x>
     <y>20</y>
     <width>60</width>
     <height>20</height>
    </rect>
   </property>
   <property name="text">
    <string>Label</string>
   </property>
  </widget>
  <tabstops>
   <tabstop>btn</tabstop>
   <tabstop>lbl</tabstop>
  </tabstops>
 </widget>
 <connections>
  <connection>
   <sender>btn</sender>
   <signal>clicked()</signal>
   <receiver>Form</receiver>
   <slot>close()</slot>
  </connection>
 </connections>
</ui>
`;

function indexOf(text) {
    return uiXml.indexUi(uiXml.parseXml(text), text);
}
/** A target with a rendered widget whose size differs from the .ui geometry on purpose */
function targetOf(text, name, size) {
    const index = indexOf(text);
    const xml = index.widgets.get(name)[0];
    const geometry = size || { x: 0, y: 0, w: 100, h: 30 };
    return {
        xml,
        runtime: { name, class: xml.cls, geometry, sizeHint: { w: 10, h: 10 }, properties: {} },
    };
}
function propOf(text, widgetName, propName) {
    const widget = indexOf(text).widgets.get(widgetName)[0];
    const prop = widget && widget.props.get(propName);
    return prop ? prop.value : undefined;
}
/**
 * A target whose rendered widget carries property metadata, like the helper reports it:
 * `w: false` (read-only), `designerVisible: false` (hidden), `designerEnabled: false`.
 */
function metaTarget(text, name, properties, size) {
    const target = targetOf(text, name, size);
    target.runtime.properties = properties;
    return target;
}
/** Metadata of an ordinary QWidget */
function meta(overrides) {
    return {
        toolTip: { t: 'QString', v: '' },
        whatsThis: { t: 'QString', v: '' },
        minimumSize: { t: 'QSize', v: '0x0' },
        maximumSize: { t: 'QSize', v: '16777215x16777215' },
        ...overrides,
    };
}
function enabledOf(items, id) {
    const item = items.find((i) => i.id === id);
    return item ? item.enabled : undefined;
}

// ----------------------------------------------------------------- menu entries
console.log('Context menu entries (qdesigner_taskmenu order)');
{
    const items = da.designerMenuItems([targetOf(form, 'btn')]);
    eq('labels are the Designer ones', items.filter((i) => !i.sep).map((i) => i.label),
        ['Change objectName...', 'Change toolTip...', 'Change whatsThis...', 'Size Constraints...']);
    eq('ids are namespaced', items.filter((i) => !i.sep).map((i) => i.id),
        ['designer:objectName', 'designer:toolTip', 'designer:whatsThis', 'designer:sizeConstraints']);
    ok('every action id starts with designer:',
        items.filter((i) => !i.sep).every((i) => i.id.startsWith('designer:')));
    eq('separators sit between the groups', items.map((i) => (i.sep ? '|' : i.group)),
        ['object', '|', 'text', 'text', '|', 'size']);
    ok('a single widget enables everything', items.every((i) => i.sep || i.enabled));

    const multi = da.designerMenuItems([targetOf(form, 'btn'), targetOf(form, 'lbl')]);
    eq('objectName is single selection only',
        multi.find((i) => i.id === 'designer:objectName').enabled, false);
    eq('toolTip works on a multi selection', multi.find((i) => i.id === 'designer:toolTip').enabled, true);
    eq('whatsThis works on a multi selection', multi.find((i) => i.id === 'designer:whatsThis').enabled, true);
    eq('size constraints work on a multi selection',
        multi.find((i) => i.id === 'designer:sizeConstraints').enabled, true);

    const noRuntime = { xml: targetOf(form, 'btn').xml };
    eq('size constraints need the rendered geometry',
        da.designerMenuItems([noRuntime]).find((i) => i.id === 'designer:sizeConstraints').enabled, false);
    eq('the other entries still work without a runtime',
        da.designerMenuItems([noRuntime]).filter((i) => !i.sep && i.enabled).length, 3);

    const spacer = { xml: { name: 's1', cls: 'HorizontalSpacer', node: { tag: 'spacer' }, props: new Map(), attrs: new Map() } };
    ok('a spacer has no Designer entries',
        da.designerMenuItems([spacer]).every((i) => i.sep || !i.enabled));
    ok('an empty selection has no Designer entries',
        da.designerMenuItems([]).every((i) => i.sep || !i.enabled));
    ok('a broken selection does not throw',
        da.designerMenuItems([null, undefined, {}]).every((i) => i.sep || !i.enabled));
}

// ------------------------------------------------- runtime property metadata
console.log('Runtime metadata (read-only, hidden, disabled, synthetic widgets)');
{
    const readonlyTip = [metaTarget(form, 'btn', meta({ toolTip: { t: 'QString', v: '', w: false } }))];
    const items = da.designerMenuItems(readonlyTip);
    eq('a read-only toolTip disables that entry', enabledOf(items, 'designer:toolTip'), false);
    eq('whatsThis stays available', enabledOf(items, 'designer:whatsThis'), true);
    eq('a read-only toolTip is not written',
        da.changeTextProperty(form, readonlyTip, 'toolTip', 'x'), undefined);

    const hiddenTip = [metaTarget(form, 'btn', meta({ toolTip: { t: 'QString', v: '', designerVisible: false } }))];
    eq('a hidden toolTip disables that entry',
        enabledOf(da.designerMenuItems(hiddenTip), 'designer:toolTip'), false);
    eq('a hidden toolTip is not written', da.changeTextProperty(form, hiddenTip, 'toolTip', 'x'), undefined);

    const disabledTip = [metaTarget(form, 'btn', meta({ whatsThis: { t: 'QString', v: '', designerEnabled: false } }))];
    eq('a disabled whatsThis disables that entry',
        enabledOf(da.designerMenuItems(disabledTip), 'designer:whatsThis'), false);
    eq('a disabled whatsThis is not written', da.changeTextProperty(form, disabledTip, 'whatsThis', 'x'), undefined);

    // The class has no such property at all (metadata present, key absent, no <property> in the .ui)
    const noProperty = [metaTarget(form, 'lbl', {
        text: { t: 'QString', v: 'Label' },
        minimumSize: { t: 'QSize', v: '0x0' },
        maximumSize: { t: 'QSize', v: '16777215x16777215' },
    })];
    eq('a class without toolTip gets no entry',
        enabledOf(da.designerMenuItems(noProperty), 'designer:toolTip'), false);
    eq('a class without the property is not written',
        da.changeTextProperty(form, noProperty, 'toolTip', 'x'), undefined);

    // A dynamic property that only lives in the .ui stays editable
    const dynamic = [metaTarget(form, 'btn', {
        text: { t: 'QString', v: 'PushButton' },
        minimumSize: { t: 'QSize', v: '40x12' },
        maximumSize: { t: 'QSize', v: '16777215x16777215' },
    })];
    eq('a property that only exists in the .ui stays editable',
        enabledOf(da.designerMenuItems(dynamic), 'designer:toolTip'), true);
    eq('and can still be written', propOf(
        da.changeTextProperty(form, dynamic, 'toolTip', 'new tip').text, 'btn', 'toolTip'), 'new tip');

    // An undeclared custom widget: no metadata at all, the .ui is the only source
    const undeclared = [{
        xml: targetOf(form, 'btn').xml,
        runtime: { name: 'btn', class: 'MyWidget', geometry: { x: 0, y: 0, w: 100, h: 30 }, sizeHint: { w: 1, h: 1 }, properties: {} },
    }];
    eq('a widget without metadata keeps the entries',
        enabledOf(da.designerMenuItems(undeclared), 'designer:toolTip'), true);
    eq('and keeps the size entries', enabledOf(da.designerMenuItems(undeclared), 'designer:sizeConstraints'), true);

    // Mixed selection: one widget can be edited, the other cannot -> nothing happens at all
    const mixed = [metaTarget(form, 'btn', meta()),
        metaTarget(form, 'lbl', meta({ toolTip: { t: 'QString', v: '', w: false } }))];
    eq('a mixed selection disables toolTip', enabledOf(da.designerMenuItems(mixed), 'designer:toolTip'), false);
    eq('a mixed selection writes nothing', da.changeTextProperty(form, mixed, 'toolTip', 'x'), undefined);
    ok('the writable widget was not touched either',
        form.includes('<string notr="true">old tip</string>'));

    // Size constraints: the same rule for minimumSize / maximumSize
    const readonlySize = [metaTarget(form, 'btn', meta({ minimumSize: { t: 'QSize', v: '0x0', w: false } }))];
    eq('a read-only minimumSize disables the size entries',
        enabledOf(da.designerMenuItems(readonlySize), 'designer:sizeConstraints'), false);
    eq('a read-only minimumSize is not written',
        da.applySizeConstraint(form, readonlySize, 'minimumSize'), undefined);
    const mixedSize = [metaTarget(form, 'btn', meta()),
        metaTarget(form, 'lbl', meta({ maximumSize: { t: 'QSize', v: '0x0', designerVisible: false } }))];
    eq('a mixed size selection writes nothing',
        da.applySizeConstraint(form, mixedSize, 'minimumSize'), undefined);

    // Synthetic widgets: a Line and a layout container are real QWidgets, so the entries stay
    // as long as the helper reports the properties as writable. A design-time spacer is not.
    const line = [{
        xml: { name: 'line', cls: 'Line', node: { tag: 'widget' }, props: new Map(), attrs: new Map() },
        runtime: {
            name: 'line', class: 'Line', geometry: { x: 0, y: 0, w: 120, h: 3 }, sizeHint: { w: 1, h: 1 },
            properties: meta({ frameShape: { t: 'QFrame::Shape', v: 'QFrame::HLine', designerVisible: false } }),
        },
    }];
    eq('a Line keeps its text entries', enabledOf(da.designerMenuItems(line), 'designer:toolTip'), true);
    eq('a Line keeps its size entries', enabledOf(da.designerMenuItems(line), 'designer:sizeConstraints'), true);
    const layoutWidget = [{
        xml: { name: 'verticalLayoutWidget', cls: 'QWidget', node: { tag: 'widget' }, props: new Map(), attrs: new Map() },
        runtime: {
            name: 'verticalLayoutWidget', class: 'QWidget', geometry: { x: 0, y: 0, w: 200, h: 120 },
            sizeHint: { w: 1, h: 1 }, properties: meta(),
        },
    }];
    eq('a layout container keeps its size entries',
        enabledOf(da.designerMenuItems(layoutWidget), 'designer:sizeConstraints'), true);
    const draftSpacer = [{
        xml: { name: 'spacer1', cls: 'QWidget', node: { tag: 'widget' }, props: new Map(), attrs: new Map() },
        runtime: {
            name: 'spacer1', class: 'QSpacerItem', spacer: 'horizontal',
            geometry: { x: 0, y: 0, w: 40, h: 20 }, sizeHint: { w: 40, h: 20 }, properties: meta(),
        },
    }];
    ok('a design-time spacer has no Designer entries',
        da.designerMenuItems(draftSpacer).every((i) => i.sep || !i.enabled));
    eq('a design-time spacer is never written',
        da.changeTextProperty(form, draftSpacer, 'toolTip', 'x'), undefined);
}

// ------------------------------------------------------------------ objectName
console.log('Change objectName');
{
    const targets = [targetOf(form, 'btn')];
    const result = da.changeObjectName(form, indexOf(form), targets, '  okButton  ');
    ok('rename succeeds', !!result && typeof result.text === 'string', JSON.stringify(result));
    eq('the new name is reported for the rename flow', result.renamedTo, 'okButton');
    const next = indexOf(result.text);
    ok('the widget is renamed', !!next.widgets.get('okButton'), [...next.widgets.keys()].join(','));
    ok('the old name is gone', !next.widgets.get('btn'));
    ok('tabstop follows the rename', result.text.includes('<tabstop>okButton</tabstop>'));
    ok('the connection sender follows the rename', result.text.includes('<sender>okButton</sender>'));
    ok('the rest of the file is untouched', result.text.includes('<receiver>Form</receiver>')
        && result.text.includes('<string>PushButton</string>'));
    eq('only the name and its three references changed in size',
        result.text.length - form.length, ('okButton'.length - 'btn'.length) * 3);

    const duplicate = da.changeObjectName(form, indexOf(form), targets, 'lbl');
    ok('a duplicate name is rejected', !!duplicate && !!duplicate.error, JSON.stringify(duplicate));
    ok('the duplicate message mentions uniqueness', /unique/.test(duplicate.error));

    ok('an empty name is rejected', !!da.changeObjectName(form, indexOf(form), targets, '   ').error);
    ok('a leading digit is rejected', !!da.changeObjectName(form, indexOf(form), targets, '1btn').error);
    ok('a name with a space is rejected', !!da.changeObjectName(form, indexOf(form), targets, 'my btn').error);

    const same = da.changeObjectName(form, indexOf(form), targets, 'btn');
    eq('an unchanged name writes nothing', same.text, form);
    eq('an unchanged name reports no rename', same.renamedTo, undefined);

    eq('a multi selection is refused',
        da.changeObjectName(form, indexOf(form), [targetOf(form, 'btn'), targetOf(form, 'lbl')], 'x'), undefined);
    eq('a spacer is refused', da.changeObjectName(form, indexOf(form), [{
        xml: { name: 's1', cls: 'HorizontalSpacer', node: { tag: 'spacer' }, props: new Map(), attrs: new Map() },
    }], 'x'), undefined);
    eq('a non-string name is refused', da.changeObjectName(form, indexOf(form), targets, 42).error,
        'Enter a valid object name');

    // The widget has to belong to the text: renameWidget matches nodes by identity.
    const otherText = form.replace('<class>Form</class>', '<class>Form</class>\n <!-- padding -->');
    const stale = targetOf(otherText, 'btn');
    eq('a stale target does not write', da.changeObjectName(form, indexOf(form), [stale], 'okButton'), undefined);

    ok('the inline validator accepts a free name',
        da.validateObjectName(indexOf(form), targets, 'okButton') === undefined);
    ok('the inline validator reports a duplicate',
        typeof da.validateObjectName(indexOf(form), targets, 'lbl') === 'string');
    ok('the inline validator accepts the current name',
        da.validateObjectName(indexOf(form), targets, 'btn') === undefined);
    ok('the inline validator works without an index',
        da.validateObjectName(undefined, targets, 'okButton') === undefined);
}

// --------------------------------------------------------- toolTip / whatsThis
console.log('Change toolTip / whatsThis');
{
    const single = [targetOf(form, 'btn')];
    const tip = da.changeTextProperty(form, single, 'toolTip', 'click me');
    eq('the value is replaced', propOf(tip.text, 'btn', 'toolTip'), 'click me');
    ok('the translation flag survives', tip.text.includes('<string notr="true">click me</string>'));
    eq('nothing else changed', propOf(tip.text, 'btn', 'text'), 'PushButton');

    const same = da.changeTextProperty(form, single, 'toolTip', 'old tip');
    eq('an unchanged value writes nothing', same.text, form);

    const both = [targetOf(form, 'btn'), targetOf(form, 'lbl')];
    const multi = da.changeTextProperty(form, both, 'toolTip', 'shared');
    eq('a multi selection writes both widgets', propOf(multi.text, 'btn', 'toolTip'), 'shared');
    eq('the second widget gets the property too', propOf(multi.text, 'lbl', 'toolTip'), 'shared');
    eq('the inserted property keeps the file parseable', indexOf(multi.text).ordered.length, 3);

    const whats = da.changeTextProperty(form, both, 'whatsThis', 'need <help> & "more"');
    eq('whatsThis is written for both', propOf(whats.text, 'lbl', 'whatsThis'), 'need <help> & "more"');
    eq('the value is escaped and read back unchanged',
        propOf(whats.text, 'btn', 'whatsThis'), 'need <help> & "more"');

    const empty = da.changeTextProperty(form, single, 'toolTip', '');
    eq('an empty value keeps the property', propOf(empty.text, 'btn', 'toolTip'), '');

    eq('a multi selection with a spacer is refused',
        da.changeTextProperty(form, [...single, {
            xml: { name: 's1', cls: 'HorizontalSpacer', node: { tag: 'spacer' }, props: new Map(), attrs: new Map() },
        }], 'toolTip', 'x'), undefined);
    eq('an unknown property is refused', da.changeTextProperty(form, single, 'statusTip', 'x'), undefined);
    eq('the current value comes from the .ui', da.currentText(single, 'toolTip'), 'old tip');
    eq('a missing property reads as empty', da.currentText(single, 'whatsThis'), '');
    eq('the runtime is the fallback for the current value',
        da.currentText([{ xml: single[0].xml, runtime: { properties: { toolTip: { v: 'runtime tip' } } } }], 'toolTip'),
        'old tip');
}

// -------------------------------------------------------------- size constraints
console.log('Size Constraints');
{
    const choices = da.sizeConstraintChoices([targetOf(form, 'btn')]);
    eq('the six official entries are offered',
        choices.filter((c) => !c.sep).map((c) => c.label),
        ['Set Minimum Width', 'Set Minimum Height', 'Set Minimum Size',
            'Set Maximum Width', 'Set Maximum Height', 'Set Maximum Size']);
    eq('they carry the choice ids', choices.filter((c) => !c.sep).map((c) => c.id),
        ['minimumWidth', 'minimumHeight', 'minimumSize', 'maximumWidth', 'maximumHeight', 'maximumSize']);
    eq('a separator splits minimum and maximum', choices.filter((c) => c.sep).length, 1);
    eq('the description previews the resulting size', choices[0].description, '100 × 12');
    eq('the combined entry shows the rendered size', choices[2].description, '100 × 30');
    eq('a multi selection has no preview', da.sizeConstraintChoices([targetOf(form, 'btn'), targetOf(form, 'lbl')])[0].description,
        undefined);

    const single = [targetOf(form, 'btn')];
    // rendered 100x30, .ui geometry 80x30, existing minimumSize 40x12
    eq('Set Minimum Width keeps the current height',
        propOf(da.applySizeConstraint(form, single, 'minimumWidth').text, 'btn', 'minimumSize'), '100x12');
    eq('Set Minimum Height keeps the current width',
        propOf(da.applySizeConstraint(form, single, 'minimumHeight').text, 'btn', 'minimumSize'), '40x30');
    eq('Set Minimum Size uses the rendered size',
        propOf(da.applySizeConstraint(form, single, 'minimumSize').text, 'btn', 'minimumSize'), '100x30');
    eq('Set Maximum Width keeps the default height',
        propOf(da.applySizeConstraint(form, single, 'maximumWidth').text, 'btn', 'maximumSize'), '100x16777215');
    eq('Set Maximum Size uses the rendered size',
        propOf(da.applySizeConstraint(form, single, 'maximumSize').text, 'btn', 'maximumSize'), '100x30');

    const written = da.applySizeConstraint(form, single, 'minimumWidth').text;
    const again = da.applySizeConstraint(written, [targetOf(written, 'btn')], 'minimumWidth');
    eq('writing the same constraint twice is a no-op', again.text, written);
    ok('the property block does not grow',
        written.length - form.length < 200, String(written.length - form.length));

    const both = [targetOf(form, 'btn'), targetOf(form, 'lbl', { x: 0, y: 0, w: 60, h: 20 })];
    const multi = da.applySizeConstraint(form, both, 'minimumSize').text;
    eq('each widget uses its own rendered size', propOf(multi, 'btn', 'minimumSize'), '100x30');
    eq('the second widget gets its own size', propOf(multi, 'lbl', 'minimumSize'), '60x20');

    eq('an unknown choice is refused', da.applySizeConstraint(form, single, 'minimumDiagonal'), undefined);
    const noGeometry = [{ xml: single[0].xml }];
    ok('a missing geometry is reported', !!da.applySizeConstraint(form, noGeometry, 'minimumSize').error);
    eq('a spacer is refused', da.applySizeConstraint(form, [{
        xml: { name: 's1', cls: 'HorizontalSpacer', node: { tag: 'spacer' }, props: new Map(), attrs: new Map() },
    }], 'minimumSize'), undefined);
}

// ---------------------------------------------------------------------- driver
console.log('runDesignerAction (cancellation, ids, invalid input)');
{
    const calls = [];
    const ui = {
        async input(options) {
            calls.push(options);
            return 'okButton';
        },
        async pick(options) {
            calls.push(options);
            return 'minimumSize';
        },
    };

    (async () => {
        const renamed = await da.runDesignerAction(
            'designer:objectName', form, indexOf(form), [targetOf(form, 'btn')], ui);
        eq('objectName runs the rename', renamed.renamedTo, 'okButton');
        ok('the rename wrote the file', renamed.text.includes('name="okButton"'));
        eq('the input box starts with the current name', calls[0].value, 'btn');
        eq('the input box validates inline', typeof calls[0].validate('lbl'), 'string');

        const size = await da.runDesignerAction(
            'designer:sizeConstraints', form, indexOf(form), [targetOf(form, 'btn')], ui);
        eq('size constraints apply the picked entry', propOf(size.text, 'btn', 'minimumSize'), '100x30');
        eq('the picker got the six entries', calls[1].items.filter((i) => !i.sep).length, 6);

        const cancelled = await da.runDesignerAction('designer:objectName', form, indexOf(form), [targetOf(form, 'btn')],
            { async input() { return undefined; }, async pick() { return undefined; } });
        eq('cancelling the input writes nothing', cancelled, undefined);

        const cancelledPick = await da.runDesignerAction('designer:sizeConstraints', form, indexOf(form),
            [targetOf(form, 'btn')], { async input() { return 'x'; }, async pick() { return undefined; } });
        eq('cancelling the picker writes nothing', cancelledPick, undefined);

        let touched = false;
        const spy = { async input() { touched = true; return 'x'; }, async pick() { touched = true; return 'minimumSize'; } };
        eq('an unknown id does nothing',
            await da.runDesignerAction('designer:unknown', form, indexOf(form), [targetOf(form, 'btn')], spy), undefined);
        eq('objectName on a multi selection does nothing',
            await da.runDesignerAction('designer:objectName', form, indexOf(form),
                [targetOf(form, 'btn'), targetOf(form, 'lbl')], spy), undefined);
        eq('size constraints without geometry do nothing',
            await da.runDesignerAction('designer:sizeConstraints', form, indexOf(form), [{ xml: targetOf(form, 'btn').xml }], spy),
            undefined);
        eq('no dialog was opened for the refused entries', touched, false);
        eq('broken arguments do nothing', await da.runDesignerAction(null, form, indexOf(form), null, spy), undefined);

        // A blocked property must not even open the dialog
        let opened = false;
        const blocked = { async input() { opened = true; return 'x'; }, async pick() { opened = true; return 'minimumSize'; } };
        eq('a read-only minimumSize does not open the picker',
            await da.runDesignerAction('designer:sizeConstraints', form, indexOf(form),
                [metaTarget(form, 'btn', meta({ minimumSize: { t: 'QSize', v: '0x0', w: false } }))], blocked), undefined);
        eq('no dialog was opened for the blocked entries', opened, false);

        console.log(failures ? `\n${failures} failure(s)` : '\nAll designer action checks passed');
        process.exit(failures ? 1 : 0);
    })();
}
