#!/usr/bin/env node
/**
 * Unit tests for the Designer-style flag rows and the Qt scalar numeric guards.
 * Usage: node test/flagNumberEditors.js (after `npm run compile`)
 */
'use strict';

const {
    transformRows, prepareEdit, prepareFlagEdit, prepareNumberEdit, prepareSetValue,
    numericSpec, numericRow, isFlagProperty, flagKeysFor, flagState, splitFlagKeys, isEditError,
} = require('../out/flagNumberEditors.js');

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

// ---------------------------------------------------------------- fixtures

// QDialogButtonBox::StandardButton, values from Qt 5.15 qdialogbuttonbox.h
const STANDARD_BUTTONS = {
    'QDialogButtonBox::NoButton': 0x00000000,
    'QDialogButtonBox::Ok': 0x00000400,
    'QDialogButtonBox::Save': 0x00000800,
    'QDialogButtonBox::SaveAll': 0x00001000,
    'QDialogButtonBox::Open': 0x00002000,
    'QDialogButtonBox::Yes': 0x00004000,
    'QDialogButtonBox::No': 0x00010000,
    'QDialogButtonBox::Cancel': 0x00400000,
    'QDialogButtonBox::Close': 0x00200000,
    'QDialogButtonBox::FirstButton': 0x00000400,
    'QDialogButtonBox::YesAll': 0x00008000,
    'QDialogButtonBox::YesToAll': 0x00008000,
};

const buttonsRuntime = (keys, bits) => ({
    t: 'QDialogButtonBox::StandardButtons',
    flag: true,
    enum: Object.keys(STANDARD_BUTTONS),
    enumValues: STANDARD_BUTTONS,
    v: keys,
    flagBits: bits,
});

// Qt::AlignmentFlag, values from Qt 5.15 qnamespace.h
const ALIGNMENT = {
    'Qt::AlignLeft': 0x0001,
    'Qt::AlignLeading': 0x0001,
    'Qt::AlignRight': 0x0002,
    'Qt::AlignTrailing': 0x0002,
    'Qt::AlignHCenter': 0x0004,
    'Qt::AlignJustify': 0x0008,
    'Qt::AlignAbsolute': 0x0010,
    'Qt::AlignTop': 0x0020,
    'Qt::AlignBottom': 0x0040,
    'Qt::AlignVCenter': 0x0080,
    'Qt::AlignBaseline': 0x0100,
    'Qt::AlignCenter': 0x0084,
};

const alignmentRuntime = (keys, bits) => ({
    t: 'Qt::Alignment', flag: true, enum: Object.keys(ALIGNMENT), enumValues: ALIGNMENT, v: keys, flagBits: bits,
});

// Qt::TextInteractionFlag: a zero value and composites (TextEditorInteraction = 1|2|16)
const TEXT_FLAGS = {
    'Qt::NoTextInteraction': 0,
    'Qt::TextSelectableByMouse': 1,
    'Qt::TextSelectableByKeyboard': 2,
    'Qt::LinksAccessibleByMouse': 4,
    'Qt::TextEditable': 16,
    'Qt::TextEditorInteraction': 19,
    'Qt::TextBrowserInteraction': 13,
};
const textRuntime = (keys, bits) => ({
    t: 'Qt::TextInteractionFlags', flag: true, enum: Object.keys(TEXT_FLAGS), enumValues: TEXT_FLAGS, v: keys, flagBits: bits,
});

// Qt::WindowType: the high bit (0x80000000) is a negative int32 in JavaScript
const WINDOW_FLAGS = {
    'Qt::Widget': 0,
    'Qt::Window': 1,
    'Qt::FramelessWindowHint': 0x800,
    'Qt::WindowStaysOnBottomHint': 0x04000000,
};
const windowRuntime = (keys, bits) => ({
    t: 'Qt::WindowFlags', flag: true, enum: Object.keys(WINDOW_FLAGS), enumValues: WINDOW_FLAGS, v: keys, flagBits: bits,
});

const flagRow = (over = {}) => ({
    name: 'standardButtons', type: 'QDialogButtonBox::StandardButtons', value: 'QDialogButtonBox::Ok',
    editable: true, kind: 'set', declaringClass: 'QDialogButtonBox', section: 'other',
    options: ['QDialogButtonBox::Ok'], modified: true, resettable: true, ...over,
});

const byField = (rows, key) => rows.find((row) => row.field === key);
const checkedFields = (rows) => rows.filter((row) => row.kind === 'bool' && row.value === 'true').map((row) => row.field);

// ------------------------------------------------------------------- flags

console.log('Flag rows');
{
    ok('a flag property is recognised', isFlagProperty(buttonsRuntime('', 0)));
    ok('an enum property is not a flag', !isFlagProperty({ t: 'Qt::Orientation', enum: ['Qt::Horizontal'] }));

    // Qt::Alignment keeps the existing horizontal / vertical rows
    eq('Qt::Alignment is left to the panel', transformRows(flagRow({
        name: 'alignment', type: 'Qt::Alignment', value: 'Qt::AlignLeft|Qt::AlignVCenter',
    }), alignmentRuntime('Qt::AlignLeft|Qt::AlignVCenter', 0x81)), undefined);
    eq('Qt::AlignmentFlag (Qt 6) is left to the panel too', transformRows(flagRow({
        name: 'alignment', type: 'Qt::AlignmentFlag', value: 'Qt::AlignLeft',
    }), { t: 'Qt::AlignmentFlag', flag: true, enum: Object.keys(ALIGNMENT), enumValues: ALIGNMENT, v: 'Qt::AlignLeft' }), undefined);

    const rows = transformRows(flagRow(), buttonsRuntime('QDialogButtonBox::Ok|QDialogButtonBox::Cancel', 0x00400400),
        { value: 'QDialogButtonBox::Ok|QDialogButtonBox::Cancel' });
    ok('a flag row expands into parent + checkboxes', Array.isArray(rows) && rows.length > 2, rows && String(rows.length));
    eq('the parent keeps the merged value', rows[0].value, 'QDialogButtonBox::Ok|QDialogButtonBox::Cancel');
    eq('the parent is a read-only group', [rows[0].editable, rows[0].expandable, rows[0].options], [false, true, undefined]);
    eq('the children are indented bool rows', [rows[1].indent, rows[1].kind, rows[1].parent, rows[1].prop],
        [1, 'bool', 'standardButtons', 'standardButtons']);
    eq('the child field is the fully qualified enum token', byField(rows, 'QDialogButtonBox::Ok').field, 'QDialogButtonBox::Ok');
    eq('the child label drops the scope', byField(rows, 'QDialogButtonBox::Ok').label, 'Ok');
    eq('Ok is checked', byField(rows, 'QDialogButtonBox::Ok').value, 'true');
    eq('Cancel is checked', byField(rows, 'QDialogButtonBox::Cancel').value, 'true');
    eq('Save is unchecked', byField(rows, 'QDialogButtonBox::Save').value, 'false');

    // Qt Designer lists the zero value as an option, locked while other flags are set
    const zero = byField(rows, 'QDialogButtonBox::NoButton');
    ok('the zero value is offered', !!zero);
    eq('the zero value is unchecked and locked', [zero.value, zero.disabled, zero.editable], ['false', true, true]);
    const empty = transformRows(flagRow({ modified: false }), buttonsRuntime('', 0), { value: '' });
    eq('the zero value is checked when the set is empty',
        [byField(empty, 'QDialogButtonBox::NoButton').value, byField(empty, 'QDialogButtonBox::NoButton').disabled],
        ['true', false]);

    // aliases with the same value are dropped, one checkbox per value
    ok('an alias of an existing bit gets no checkbox', !byField(rows, 'QDialogButtonBox::FirstButton'));
    ok('a second alias of the same bit is dropped too',
        !byField(rows, 'QDialogButtonBox::YesToAll') && !!byField(rows, 'QDialogButtonBox::YesAll'));
    eq('one option per distinct value', flagKeysFor(buttonsRuntime('', 0)).length, 10);

    // composites are options too, checked and locked when the single flags cover the mask
    const composite = transformRows(flagRow({ name: 'textInteractionFlags', type: 'Qt::TextInteractionFlags' }),
        textRuntime('Qt::TextSelectableByMouse|Qt::TextEditable', 17), { value: 'Qt::TextEditorInteraction' });
    eq('the declared composite key stays in the parent value',
        composite[0].value, 'Qt::TextEditorInteraction|Qt::TextSelectableByMouse|Qt::TextEditable');
    const editor = byField(composite, 'Qt::TextEditorInteraction');
    ok('the composite gets its own option', !!editor);
    eq('the composite is checked and locked when the singles cover it', [editor.value, editor.disabled], ['true', true]);
    eq('the single flags of the composite are checked', checkedFields(composite),
        ['Qt::TextSelectableByMouse', 'Qt::TextSelectableByKeyboard', 'Qt::TextEditable', 'Qt::TextEditorInteraction']);
    const notCovered = transformRows(flagRow({ name: 'textInteractionFlags', type: 'Qt::TextInteractionFlags' }),
        textRuntime('Qt::TextSelectableByMouse', 1), { value: 'Qt::TextSelectableByMouse' });
    eq('a composite that is not covered is unchecked and editable',
        [byField(notCovered, 'Qt::TextEditorInteraction').value, byField(notCovered, 'Qt::TextEditorInteraction').disabled],
        ['false', false]);

    // high bit
    const high = transformRows(flagRow({ name: 'windowFlags', type: 'Qt::WindowFlags' }), windowRuntime('', 0x84000800));
    eq('the high bit is reported as set', byField(high, 'Qt::WindowStaysOnBottomHint').value, 'true');
    eq('the parent value is rebuilt from the bits', high[0].value, 'Qt::FramelessWindowHint|Qt::WindowStaysOnBottomHint');

    // unknown keys survive
    const unknown = transformRows(flagRow(), {
        t: 'QDialogButtonBox::StandardButtons', flag: true,
        enum: ['QDialogButtonBox::Ok', 'QDialogButtonBox::Future'], enumValues: { 'QDialogButtonBox::Ok': 0x400 },
        v: 'QDialogButtonBox::Ok|QDialogButtonBox::Future', flagBits: 0x400,
    });
    eq('an unknown key is kept verbatim', unknown[0].value, 'QDialogButtonBox::Ok|QDialogButtonBox::Future');
    ok('an unknown key still gets a checkbox', unknown.some((row) => row.field === 'QDialogButtonBox::Future' && row.value === 'true'));

    // mixed multi-selection
    const mixed = transformRows(flagRow({ mixed: true, value: '' }), buttonsRuntime('QDialogButtonBox::Ok', 0x400));
    ok('a mixed flag passes the mixed marker down', mixed.slice(1).every((row) => row.mixed === true));

    // disabled (designerEnabled === false)
    const disabled = transformRows(flagRow({ disabled: true, editable: false }), buttonsRuntime('QDialogButtonBox::Ok', 0x400));
    ok('a disabled flag keeps disabled checkboxes', disabled.slice(1).every((row) => row.disabled === true && row.editable === false));
}

console.log('\nFlag edits');
{
    const runtime = buttonsRuntime('QDialogButtonBox::Ok|QDialogButtonBox::Cancel', 0x00400400);
    const existing = { value: 'QDialogButtonBox::Ok|QDialogButtonBox::Cancel' };

    eq('checking a flag adds the bit', prepareFlagEdit('standardButtons', 'QDialogButtonBox::Save', 'true', runtime, existing),
        { kind: 'set', value: 'QDialogButtonBox::Ok|QDialogButtonBox::Save|QDialogButtonBox::Cancel' });
    eq('unchecking a flag removes the bit', prepareFlagEdit('standardButtons', 'QDialogButtonBox::Ok', 'false', runtime, existing),
        { kind: 'set', value: 'QDialogButtonBox::Cancel' });
    eq('unchecking the last flag empties the set', prepareFlagEdit('standardButtons', 'QDialogButtonBox::Ok', 'false',
        buttonsRuntime('QDialogButtonBox::Ok', 0x400), { value: 'QDialogButtonBox::Ok' }),
        { kind: 'set', value: '' });

    // the zero value is a whole value choice
    eq('checking the zero value clears every flag', prepareFlagEdit('standardButtons', 'QDialogButtonBox::NoButton', 'true', runtime, existing),
        { kind: 'set', value: '' });
    eq('the zero value survives a cleared set', prepareFlagEdit('textInteractionFlags', 'Qt::TextSelectableByMouse', 'false',
        textRuntime('Qt::TextSelectableByMouse', 1), { value: 'Qt::NoTextInteraction|Qt::TextSelectableByMouse' }),
        { kind: 'set', value: 'Qt::NoTextInteraction' });

    // composites set and clear their whole mask
    eq('checking a composite sets its mask', prepareFlagEdit('textInteractionFlags', 'Qt::TextEditorInteraction', 'true',
        textRuntime('Qt::TextSelectableByMouse', 1), { value: 'Qt::TextSelectableByMouse' }),
        { kind: 'set', value: 'Qt::TextSelectableByMouse|Qt::TextSelectableByKeyboard|Qt::TextEditable' });
    eq('unchecking a composite clears its mask', prepareFlagEdit('textInteractionFlags', 'Qt::TextEditorInteraction', 'false',
        textRuntime('Qt::TextSelectableByMouse|Qt::TextEditable', 17), { value: 'Qt::TextEditorInteraction' }),
        { kind: 'set', value: '' });
    eq('unchecking a composite keeps the bits outside the mask', prepareFlagEdit('textInteractionFlags', 'Qt::TextEditorInteraction', 'false',
        textRuntime('Qt::TextSelectableByMouse|Qt::TextEditable|Qt::LinksAccessibleByMouse', 21),
        { value: 'Qt::TextEditorInteraction|Qt::LinksAccessibleByMouse' }),
        { kind: 'set', value: 'Qt::LinksAccessibleByMouse' });

    eq('an alias is not duplicated', prepareFlagEdit('alignment', 'Qt::AlignRight', 'true',
        alignmentRuntime('Qt::AlignLeading', 0x1), { value: 'Qt::AlignLeading' }),
        { kind: 'set', value: 'Qt::AlignLeft|Qt::AlignRight' });
    eq('unchecking an alias removes the bit', prepareFlagEdit('alignment', 'Qt::AlignLeft', 'false',
        alignmentRuntime('Qt::AlignLeading', 0x1), { value: 'Qt::AlignLeading' }),
        { kind: 'set', value: '' });
    eq('the high bit survives a toggle', prepareFlagEdit('windowFlags', 'Qt::FramelessWindowHint', 'true',
        windowRuntime('', 0x84000800)),
        { kind: 'set', value: 'Qt::FramelessWindowHint|Qt::WindowStaysOnBottomHint' });
    eq('an unknown key is toggled by name', prepareFlagEdit('standardButtons', 'QDialogButtonBox::Future', 'false',
        { t: 'x', flag: true, enum: ['QDialogButtonBox::Ok', 'QDialogButtonBox::Future'], enumValues: { 'QDialogButtonBox::Ok': 0x400 }, v: 'QDialogButtonBox::Ok|QDialogButtonBox::Future', flagBits: 0x400 }),
        { kind: 'set', value: 'QDialogButtonBox::Ok' });

    // the declared .ui text is fresher than the helper snapshot of a previous render
    const stale = buttonsRuntime('QDialogButtonBox::Ok', 0x400);
    eq('a stale helper value does not drop a flag the .ui already has',
        prepareFlagEdit('standardButtons', 'QDialogButtonBox::Save', 'true', stale, { value: 'QDialogButtonBox::Ok|QDialogButtonBox::Cancel' }),
        { kind: 'set', value: 'QDialogButtonBox::Ok|QDialogButtonBox::Save|QDialogButtonBox::Cancel' });
    eq('a stale helper value does not resurrect a removed flag',
        prepareFlagEdit('standardButtons', 'QDialogButtonBox::Save', 'true', runtime, { value: 'QDialogButtonBox::Ok' }),
        { kind: 'set', value: 'QDialogButtonBox::Ok|QDialogButtonBox::Save' });
    eq('the state follows the declared .ui text',
        flagState(stale, { value: 'QDialogButtonBox::Ok|QDialogButtonBox::Cancel' }).bits, 0x00400400);
    eq('without a declared value the helper bits win', flagState(stale, undefined).bits, 0x400);

    ok('a non boolean value is rejected', isEditError(prepareFlagEdit('standardButtons', 'QDialogButtonBox::Ok', 'maybe', runtime)));
    ok('the error message names the property', /standardButtons/.test(prepareFlagEdit('standardButtons', 'QDialogButtonBox::Ok', '', runtime).error));
}

console.log('\nHand written <set> values');
{
    eq('a valid set is normalized', prepareSetValue('formAlignment', ' Qt::AlignLeft | Qt::AlignTop '),
        { kind: 'set', value: 'Qt::AlignLeft|Qt::AlignTop' });
    eq('an empty set is allowed', prepareSetValue('formAlignment', ''), { kind: 'set', value: '' });
    ok('a token without scope is rejected', isEditError(prepareSetValue('formAlignment', 'AlignLeft')));
    ok('a known key passes without a scope check', !isEditError(prepareSetValue('standardButtons', 'QDialogButtonBox::Ok',
        buttonsRuntime('', 0))));
}

// ------------------------------------------------------------------ numbers

console.log('\nNumeric guards');
{
    eq('int max', prepareNumberEdit('int', '2147483647'), { kind: 'number', value: '2147483647' });
    ok('int overflow is rejected', isEditError(prepareNumberEdit('int', '2147483648')));
    eq('int min', prepareNumberEdit('int', '-2147483648'), { kind: 'number', value: '-2147483648' });
    ok('int underflow is rejected', isEditError(prepareNumberEdit('int', '-2147483649')));
    ok('a fraction is not an int', isEditError(prepareNumberEdit('int', '3.0')));
    eq('a leading plus is dropped', prepareNumberEdit('int', '+42'), { kind: 'number', value: '42' });
    eq('-0 becomes 0', prepareNumberEdit('int', '-0'), { kind: 'number', value: '0' });
    ok('an empty value is rejected', isEditError(prepareNumberEdit('int', '   ')));
    ok('hex is rejected', isEditError(prepareNumberEdit('int', '0x10')));

    eq('uint is written as <uint>', prepareNumberEdit('uint', '4294967295'), { kind: 'uint', value: '4294967295' });
    ok('a negative uint is rejected', isEditError(prepareNumberEdit('uint', '-1')));
    ok('uint overflow is rejected', isEditError(prepareNumberEdit('uint', '4294967296')));
    eq('quint32 is the same type', prepareNumberEdit('quint32', '7'), { kind: 'uint', value: '7' });

    eq('long long keeps every digit', prepareNumberEdit('long long', '9223372036854775807'),
        { kind: 'longlong', value: '9223372036854775807' });
    ok('long long overflow is rejected', isEditError(prepareNumberEdit('long long', '9223372036854775808')));
    eq('a long long above 2^53 stays exact', prepareNumberEdit('qlonglong', '9007199254740993'),
        { kind: 'longlong', value: '9007199254740993' });
    eq('ulonglong is written as <ulonglong>', prepareNumberEdit('ulonglong', '18446744073709551615'),
        { kind: 'ulonglong', value: '18446744073709551615' });
    ok('ulonglong overflow is rejected', isEditError(prepareNumberEdit('ulonglong', '18446744073709551616')));
    eq('short stays <number>', prepareNumberEdit('short', '32767'), { kind: 'number', value: '32767' });
    ok('short overflow is rejected', isEditError(prepareNumberEdit('short', '32768')));
    eq('ushort stays <number>', prepareNumberEdit('ushort', '65535'), { kind: 'number', value: '65535' });
    eq('uchar stays <number>', prepareNumberEdit('uchar', '255'), { kind: 'number', value: '255' });

    eq('double keeps its shortest form', prepareNumberEdit('double', '0.10'), { kind: 'double', value: '0.1' });
    eq('double keeps 17 digits', prepareNumberEdit('double', '0.1234567890123456789'), { kind: 'double', value: '0.12345678901234568' });
    eq('double accepts an exponent', prepareNumberEdit('double', '1e-7'), { kind: 'double', value: '1e-7' });
    ok('double infinity is rejected', isEditError(prepareNumberEdit('double', '1e400')));
    ok('NaN is rejected', isEditError(prepareNumberEdit('double', 'NaN')));
    ok('a comma decimal is rejected', isEditError(prepareNumberEdit('double', '1,5')));
    eq('float is stored as <double>', prepareNumberEdit('float', '1.5'), { kind: 'double', value: '1.5' });
    eq('float accepts its max', prepareNumberEdit('float', '3.4028234663852886e38'),
        { kind: 'double', value: '3.4028234663852886e+38' });
    ok('float overflow is rejected', isEditError(prepareNumberEdit('float', '1e39')));
    ok('an unknown type is rejected', isEditError(prepareNumberEdit('QString', '1')));
}

console.log('\nNumeric ranges');
{
    eq('int range', pick(numericSpec('int')), { kind: 'number', integer: true, min: '-2147483648', max: '2147483647', exactUi: true, uiMin: -2147483648, uiMax: 2147483647 });
    eq('uint range', pick(numericSpec('uint')), { kind: 'uint', integer: true, min: '0', max: '4294967295', exactUi: true, uiMin: 0, uiMax: 4294967295 });
    eq('long long has no exact UI bounds', [numericSpec('long long').exactUi, numericSpec('long long').uiMin, numericSpec('long long').uiMax], [false, undefined, undefined]);
    eq('ulonglong has no exact UI bounds', [numericSpec('ulonglong').exactUi, numericSpec('ulonglong').uiMax], [false, undefined]);
    eq('long long keeps its exact string bounds', [numericSpec('qint64').min, numericSpec('qint64').max],
        ['-9223372036854775808', '9223372036854775807']);
    eq('double bounds are exact', numericSpec('double').exactUi, true);
    eq('double max is not rounded', numericSpec('double').max, '1.7976931348623157e308');
    eq('unknown type has no spec', numericSpec('QString'), undefined);

    const uint = numericRow({ name: 'count', type: 'uint', value: '3', kind: 'number', editable: true }, { t: 'uint' });
    eq('a uint row is written as <uint>', [uint.kind, uint.min, uint.max], ['uint', 0, 4294967295]);
    const big = numericRow({ name: 'bytes', type: 'qlonglong', value: '1', kind: 'number', editable: true }, { t: 'qlonglong' });
    eq('a long long row gets no rounded bounds', [big.kind, big.min, big.max], ['longlong', undefined, undefined]);
    const kept = numericRow({ name: 'grid', type: 'number', value: '1', kind: 'number', editable: true, min: 1, max: 64 }, { t: 'int' });
    eq('explicit bounds are not overwritten', [kept.kind, kept.min, kept.max], ['number', 1, 64]);
    const untouched = numericRow({ name: 'text', type: 'QString', value: 'a', kind: 'string', editable: true }, { t: 'QString' });
    eq('a non numeric row is untouched', untouched.kind, 'string');
}

function pick(spec) {
    return spec && {
        kind: spec.kind, integer: spec.integer, min: spec.min, max: spec.max,
        exactUi: spec.exactUi, uiMin: spec.uiMin, uiMax: spec.uiMax,
    };
}

console.log('\nDispatch');
{
    const runtime = buttonsRuntime('QDialogButtonBox::Ok', 0x400);
    eq('a checkbox edit becomes a <set> value',
        prepareEdit('bool', 'standardButtons', 'QDialogButtonBox::Cancel', 'true', runtime, { value: 'QDialogButtonBox::Ok' }),
        { kind: 'set', value: 'QDialogButtonBox::Ok|QDialogButtonBox::Cancel' });
    eq('a uint edit keeps its kind', prepareEdit('number', 'count', undefined, '4294967295', { t: 'uint' }),
        { kind: 'uint', value: '4294967295' });
    eq('a double edit keeps its kind', prepareEdit('double', 'ratio', undefined, '2.5', { t: 'double' }),
        { kind: 'double', value: '2.5' });

    // No native runtime type: the row kind itself carries the width and the signedness, so a
    // <uint> / <longlong> / <ulonglong> row must not be validated with the int range.
    eq('a uint row without a native type keeps the unsigned 32 bit range',
        prepareEdit('uint', 'count', undefined, '4294967295'), { kind: 'uint', value: '4294967295' });
    ok('a negative uint without a native type is rejected', isEditError(prepareEdit('uint', 'count', undefined, '-1')));
    ok('a uint overflow without a native type is rejected',
        isEditError(prepareEdit('uint', 'count', undefined, '4294967296')));
    eq('a longlong row without a native type keeps every digit',
        prepareEdit('longlong', 'bytes', undefined, '9223372036854775807'),
        { kind: 'longlong', value: '9223372036854775807' });
    eq('a longlong row without a native type stays exact above 2^53',
        prepareEdit('longlong', 'bytes', undefined, '9007199254740993'),
        { kind: 'longlong', value: '9007199254740993' });
    ok('a longlong overflow without a native type is rejected',
        isEditError(prepareEdit('longlong', 'bytes', undefined, '9223372036854775808')));
    eq('an ulonglong row without a native type keeps the unsigned 64 bit range',
        prepareEdit('ulonglong', 'mask', undefined, '18446744073709551615'),
        { kind: 'ulonglong', value: '18446744073709551615' });
    ok('a negative ulonglong without a native type is rejected',
        isEditError(prepareEdit('ulonglong', 'mask', undefined, '-1')));
    ok('an ulonglong overflow without a native type is rejected',
        isEditError(prepareEdit('ulonglong', 'mask', undefined, '18446744073709551616')));
    eq('a plain number row without a native type keeps the int range',
        prepareEdit('number', 'count', undefined, '2147483647'), { kind: 'number', value: '2147483647' });
    ok('a plain number row without a native type still rejects int overflow',
        isEditError(prepareEdit('number', 'count', undefined, '2147483648')));
    eq('a double row without a native type keeps its kind',
        prepareEdit('double', 'ratio', undefined, '2.5'), { kind: 'double', value: '2.5' });
    eq('a set text edit is validated', prepareEdit('set', 'formAlignment', undefined, 'Qt::AlignLeft|Qt::AlignTop'),
        { kind: 'set', value: 'Qt::AlignLeft|Qt::AlignTop' });
    ok('a read-only text row is rejected', isEditError(prepareEdit('string', 'text', undefined, 'x')));

    // helper round trip: the value we write must reproduce the same bits
    const written = prepareFlagEdit('standardButtons', 'QDialogButtonBox::Save', 'true', runtime, { value: 'QDialogButtonBox::Ok' });
    eq('the written keys split back', splitFlagKeys(written.value), ['QDialogButtonBox::Ok', 'QDialogButtonBox::Save']);
    const state = flagState({ ...runtime, v: written.value, flagBits: 0x400 | 0x800 }, { value: written.value });
    eq('the written value keeps both bits', state.bits, 0x400 | 0x800);
}

console.log('');
if (failures) {
    console.log(`${failures} test(s) failed`);
    process.exit(1);
}
console.log('All flag / number editor tests passed');
