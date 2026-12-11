/**
 * Designer-style flag properties and Qt scalar numeric guards.
 *
 * Qt Designer shows a flag property (a `<set>`, for example `standardButtons` or
 * `textInteractionFlags`) as an expandable row whose children are one checkbox per
 * flag, and it edits numbers with the range of the declared C++ type. The panel used
 * to render every flag as a single `<select>` - which can only hold one value - and it
 * wrote every integer as `<number>`, so `uint` and `long long` values were truncated
 * and combined flags could not be edited at all.
 *
 * This module is pure: it does not import `vscode` for values, never touches the .ui
 * text and only imports `PropRow` as a type. The panel hands it the property row plus
 * the helper metadata and writes the returned `{ kind, value }`.
 *
 * `Qt::Alignment` keeps the specialised `horizontal` / `vertical` rows the panel already
 * builds, so `transformRows` returns `undefined` for it.
 *
 * Bit arithmetic runs on unsigned 32-bit numbers (`>>> 0`). A `QFlags` value with the
 * high bit set (0x80000000) is a negative JS int32, so a plain `&` comparison would
 * report those flags as unset.
 */
import type { PropRow } from './panel';

function localize(message: string, ...args: (string | number)[]): string {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const vscode = require('vscode') as typeof import('vscode');
        return vscode.l10n.t(message, ...args);
    } catch {
        return message.replace(/\{(\d+)\}/g, (match, index: string) => {
            const value = args[Number(index)];
            return value === undefined ? match : String(value);
        });
    }
}

/**
 * The parts of a `HelperProp` this module needs.
 *
 * `enum` lists every key of the enum in declaration order, `enumValues` maps the same
 * fully qualified tokens to their native `QMetaEnum` value and `flagBits` is the current
 * `QFlags` value as an unsigned 32-bit number.
 */
export interface FlagRuntime {
    /** Qt type name, for example `Qt::Alignment` or `uint` */
    t?: string;
    /** Current value, `Key|Key` for flags */
    v?: string;
    /** Qt declares the property as a QFlags type */
    flag?: boolean;
    /** Every key of the enum, in declaration order */
    enum?: string[];
    /** Native value of every key in `enum`, unsigned 32-bit */
    enumValues?: Record<string, number>;
    /** Current QFlags value, unsigned 32-bit */
    flagBits?: number;
    designerEnabled?: boolean;
}

/** The `<property>` node of the .ui file, as far as this module cares */
export interface XmlPropLike {
    value?: string;
    rawValue?: string;
}

export interface PreparedEdit {
    /** Property kind to write: `set`, `number`, `uint`, `longlong`, `ulonglong`, `double` */
    kind: string;
    /** Normalized value, ready for `setWidgetProperty` */
    value: string;
}

export interface EditError {
    error: string;
}

export type EditPreparation = PreparedEdit | EditError;

export function isEditError(value: EditPreparation): value is EditError {
    return (value as EditError).error !== undefined;
}

// ------------------------------------------------------------------ flag values

const ALIGNMENT_TYPES = new Set(['Qt::Alignment', 'Qt::AlignmentFlag']);

/** Exactly one bit set (0x80000000 included, which is a negative int32) */
function singleBit(value: number): boolean {
    return value !== 0 && ((value & (value - 1)) >>> 0) === 0;
}

/** `mask` is fully contained in `bits`; both are unsigned 32-bit */
function covers(bits: number, mask: number): boolean {
    return mask !== 0 && ((bits & mask) >>> 0) === (mask >>> 0);
}

function flagTable(runtime?: FlagRuntime): Record<string, number> {
    const table: Record<string, number> = {};
    for (const [key, value] of Object.entries(runtime?.enumValues ?? {})) {
        if (typeof value === 'number' && Number.isFinite(value)) { table[key] = value >>> 0; }
    }
    return table;
}

/** `Qt::AlignLeft|Qt::AlignVCenter` -> `['Qt::AlignLeft', 'Qt::AlignVCenter']` */
export function splitFlagKeys(value: string | undefined): string[] {
    const keys: string[] = [];
    for (const key of String(value ?? '').split('|')) {
        const trimmed = key.trim();
        if (trimmed && keys.indexOf(trimmed) < 0) { keys.push(trimmed); }
    }
    return keys;
}

export interface FlagState {
    /** Current value as an unsigned 32-bit bit mask */
    bits: number;
    /** Current keys in display order: helper keys first, then keys only the .ui knows */
    keys: string[];
    /** Native value per key, empty when the helper sent no `enumValues` */
    table: Record<string, number>;
}

/**
 * Current keys and bits of a flag property.
 *
 * The declared .ui value wins over `runtime.flagBits`: after a quick sequence of edits the
 * helper snapshot is one render behind, while the .ui text already holds the last write.
 * Without a declared value the helper value is used, and its keys are the canonical ones.
 * Composite (`Qt::TextEditorInteraction`) and alias (`Qt::AlignLeading`) keys are kept, and
 * keys without numeric data are preserved verbatim - they may come from a newer Qt than
 * the helper knows.
 */
export function flagState(runtime?: FlagRuntime, existing?: string | XmlPropLike): FlagState {
    const table = flagTable(runtime);
    const keys: string[] = [];
    const add = (key: string) => { if (key && keys.indexOf(key) < 0) { keys.push(key); } };

    const runtimeKeys = splitFlagKeys(runtime?.v);
    const existingKeys = splitFlagKeys(existingValue(existing));
    // A UiProp object means the .ui really declares the property, even when the set is
    // empty; a bare string cannot tell "empty" from "unknown", so it only counts when set.
    const declared = existing !== undefined && (existingKeys.length > 0 || typeof existing !== 'string');

    let bits = 0;
    if (declared) {
        for (const key of existingKeys) {
            const value = table[key];
            if (value !== undefined) { bits = (bits | value) >>> 0; }
        }
    } else if (typeof runtime?.flagBits === 'number' && Number.isFinite(runtime.flagBits)) {
        bits = runtime.flagBits >>> 0;
    } else {
        for (const key of runtimeKeys) {
            const value = table[key];
            if (value !== undefined) { bits = (bits | value) >>> 0; }
        }
    }

    if (declared) {
        // The .ui text is what the next write continues from, so its tokens come first and
        // every other key that is still covered is added after them.
        for (const key of existingKeys) { add(key); }
        for (const key of runtimeKeys) {
            const value = table[key];
            if (value === undefined) { continue; }
            if (value === 0 ? bits === 0 : covers(bits, value)) { add(key); }
        }
    } else {
        // The helper only reports single-bit keys, so rebuild the full token list from the
        // bits; unknown tokens of the helper value are kept as they are.
        for (const key of emitFlagKeys(bits, table, runtimeKeys, runtime?.enum)) { add(key); }
    }
    return { bits, keys, table };
}

/**
 * Every option the property editor offers, in declaration order: the zero value
 * (`Qt::NoTextInteraction`), single flags and composites (`Qt::TextEditorInteraction`).
 * Aliases that repeat an earlier value are dropped, so `Qt::AlignLeading` does not get a
 * second checkbox next to `Qt::AlignLeft`.
 */
export function flagKeysFor(runtime?: FlagRuntime): string[] {
    const table = flagTable(runtime);
    const keys: string[] = [];
    const seen = new Set<number>();
    for (const key of runtime?.enum ?? []) {
        const value = table[key];
        if (value === undefined) {
            // No numeric data: the token can still be toggled by name.
            if (keys.indexOf(key) < 0) { keys.push(key); }
            continue;
        }
        if (seen.has(value)) { continue; }
        seen.add(value);
        keys.push(key);
    }
    return keys;
}

/** A flag property the panel can expand into checkboxes */
export function isFlagProperty(runtime?: FlagRuntime): boolean {
    return runtime?.flag === true && Array.isArray(runtime.enum) && runtime.enum.length > 0;
}

function flagLabel(key: string): string {
    const at = key.lastIndexOf('::');
    return at >= 0 ? key.slice(at + 2) : key;
}

/**
 * Checked / locked state of one option.
 *
 * Qt Designer keeps the zero value (`Qt::NoTextInteraction`, `Qt::NoFocus`) checked while
 * nothing else is set and locks it otherwise, and it locks a composite as soon as its
 * single flags already cover the mask.
 */
function flagOption(state: FlagState, key: string): { checked: boolean; locked: boolean } {
    const value = state.table[key];
    if (value === undefined) { return { checked: state.keys.indexOf(key) >= 0, locked: false }; }
    if (value === 0) { return { checked: state.bits === 0, locked: state.bits !== 0 }; }
    const covered = covers(state.bits, value);
    return { checked: covered, locked: covered && !singleBit(value) };
}

function existingValue(existing?: string | XmlPropLike): string {
    if (typeof existing === 'string') { return existing; }
    return existing?.value ?? existing?.rawValue ?? '';
}

/** One canonical key per single bit, in the enum declaration order of the helper */
function canonicalSingles(table: Record<string, number>, order?: string[]): [string, number][] {
    const keys = [...(order ?? [])];
    for (const key of Object.keys(table)) {
        if (keys.indexOf(key) < 0) { keys.push(key); }
    }
    const seen = new Set<number>();
    const out: [string, number][] = [];
    for (const key of keys) {
        const value = table[key];
        if (value === undefined || !singleBit(value) || seen.has(value)) { continue; }
        seen.add(value);
        out.push([key, value]);
    }
    return out;
}

/**
 * Turn a bit mask back into a `Key|Key` value.
 *
 * Keys the helper has no value for are kept verbatim, composite keys that were already in
 * the value survive as long as all their bits are still set (`Qt::TextEditorInteraction`
 * stays a single token), the zero key survives an empty mask and everything else is
 * written as canonical single flags.
 */
function emitFlagKeys(bits: number, table: Record<string, number>, previous: string[], order?: string[]): string[] {
    const out: string[] = [];
    let remaining = bits >>> 0;

    // Tokens the helper has no value for cannot be reasoned about: they stay, but after the
    // known keys so the written value keeps the familiar order.
    const unknown = previous.filter((key) => table[key] === undefined);

    if (remaining === 0) {
        const zero = previous.find((key) => table[key] === 0);
        if (zero !== undefined) { out.push(zero); }
        return [...out, ...unknown];
    }

    const composites = previous
        .filter((key) => {
            const value = table[key];
            return value !== undefined && value !== 0 && !singleBit(value) && covers(remaining, value);
        })
        .sort((a, b) => table[b] - table[a]);
    for (const key of composites) {
        const value = table[key];
        if (out.indexOf(key) >= 0 || !covers(remaining, value)) { continue; }
        out.push(key);
        remaining = (remaining & ~value) >>> 0;
    }

    for (const [key, value] of canonicalSingles(table, order)) {
        if (!covers(remaining, value)) { continue; }
        out.push(key);
        remaining = (remaining & ~value) >>> 0;
    }
    return [...out, ...unknown];
}

function parseBool(value: string): boolean | undefined {
    switch (String(value ?? '').trim().toLowerCase()) {
        case 'true': case '1': case 'checked': case 'on': return true;
        case 'false': case '0': case 'off': return false;
        default: return undefined;
    }
}

/**
 * Check or uncheck one flag of `name`.
 *
 * `field` is the fully qualified enum token of the checkbox, `runtime` the helper entry of
 * the whole flag property and `existing` the current .ui value (a string or the UiProp).
 * The native `enumValues` turn the token into a mask: the zero value clears every bit, a
 * composite sets or clears its whole mask, a single flag touches one bit. Unknown tokens
 * are toggled by name so a newer Qt flag survives a round trip.
 */
export function prepareFlagEdit(
    name: string, field: string, value: string, runtime?: FlagRuntime, existing?: string | XmlPropLike,
): EditPreparation {
    const on = parseBool(value);
    if (on === undefined) {
        return { error: localize('{0} expects true or false, not {1}', name, value) };
    }
    const state = flagState(runtime, existing);
    const mask = state.table[field];
    if (mask === undefined) {
        // Unknown token: toggle the token itself, every other key stays untouched.
        const keys = state.keys.filter((key) => key !== field);
        if (on) { keys.push(field); }
        return { kind: 'set', value: keys.join('|') };
    }
    let bits: number;
    if (mask === 0) {
        // The zero value is a whole-value choice: checking it clears the set.
        bits = on ? 0 : state.bits;
    } else {
        bits = on ? ((state.bits | mask) >>> 0) : ((state.bits & ~mask) >>> 0);
    }
    return { kind: 'set', value: emitFlagKeys(bits, state.table, state.keys, runtime?.enum).join('|') };
}

/** Validate a hand written `<set>` value (`Qt::AlignLeft|Qt::AlignTop`) */
export function prepareSetValue(name: string, value: string, runtime?: FlagRuntime): EditPreparation {
    const keys = splitFlagKeys(value);
    const known = new Set(runtime?.enum ?? []);
    const table = flagTable(runtime);
    for (const key of keys) {
        if (known.has(key) || table[key] !== undefined) { continue; }
        if (!/^[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)+$/.test(key)) {
            return { error: localize('{0} is not a flag of {1}', key, name) };
        }
    }
    return { kind: 'set', value: keys.join('|') };
}

// --------------------------------------------------------------- flag rows

/**
 * Expand a flag property into `[parent, ...checkboxes]`, or return `undefined` when the
 * row is not a flag this module handles (the caller then keeps its own row).
 *
 * The parent row keeps the merged value and is read-only, exactly like the alignment
 * parent; every child is a `bool` row whose `field` is the enum token and whose `prop` is
 * the real property name, so the existing sub-row plumbing carries the edit.
 */
export function transformRows(row: PropRow, runtime?: FlagRuntime, xmlProp?: XmlPropLike): PropRow[] | undefined {
    if (!isFlagProperty(runtime)) { return undefined; }
    // Qt::Alignment keeps the specialised horizontal / vertical rows of the panel.
    if (ALIGNMENT_TYPES.has(row.type) || ALIGNMENT_TYPES.has(runtime?.t ?? '') || row.name === 'alignment') {
        return undefined;
    }
    const keys = flagKeysFor(runtime);
    if (keys.length === 0) { return undefined; }

    const state = flagState(runtime, xmlProp);
    const parent: PropRow = {
        ...row,
        kind: 'set',
        value: state.keys.join('|'),
        // The children carry the edits, the parent only shows the merged value.
        editable: false,
        expandable: true,
        multiline: false,
        options: undefined,
        optionLabels: undefined,
        declared: undefined,
    };
    const editable = !!row.editable && !row.disabled;
    const children: PropRow[] = keys.map((key) => {
        const option = flagOption(state, key);
        return {
            name: `${row.name}.${key}`,
            parent: row.name,
            prop: row.name,
            field: key,
            label: flagLabel(key),
            type: row.type,
            kind: 'bool',
            value: option.checked ? 'true' : 'false',
            editable,
            // The zero value and an already covered composite cannot be toggled off.
            disabled: !!row.disabled || option.locked,
            modified: option.checked && !!row.modified,
            // Resetting a single flag would need its own write path; the parent resets all.
            resettable: false,
            mixed: row.mixed,
            indent: 1,
            declaringClass: row.declaringClass,
            section: row.section,
        };
    });
    return [parent, ...children];
}

// ------------------------------------------------------------ numeric values

export interface NumericSpec {
    /** Property kind to write into the .ui file */
    kind: 'number' | 'uint' | 'longlong' | 'ulonglong' | 'double';
    integer: boolean;
    /** Exact decimal bounds of the C++ type, never rounded */
    min: string;
    max: string;
    step: string;
    /** Bounds for `<input type=number>`; unset when they would be rounded */
    uiMin?: number;
    uiMax?: number;
    /** False when an exact value of the type does not fit a double (long long) */
    exactUi: boolean;
}

interface NumericType {
    kind: NumericSpec['kind'];
    integer: boolean;
    min: string;
    max: string;
}

const SIGNED_32: NumericType = { kind: 'number', integer: true, min: '-2147483648', max: '2147483647' };
const UNSIGNED_32: NumericType = { kind: 'uint', integer: true, min: '0', max: '4294967295' };
const SIGNED_16: NumericType = { kind: 'number', integer: true, min: '-32768', max: '32767' };
const UNSIGNED_16: NumericType = { kind: 'number', integer: true, min: '0', max: '65535' };
const SIGNED_8: NumericType = { kind: 'number', integer: true, min: '-128', max: '127' };
const UNSIGNED_8: NumericType = { kind: 'number', integer: true, min: '0', max: '255' };
const SIGNED_64: NumericType = {
    kind: 'longlong', integer: true, min: '-9223372036854775808', max: '9223372036854775807',
};
const UNSIGNED_64: NumericType = { kind: 'ulonglong', integer: true, min: '0', max: '18446744073709551615' };
const DOUBLE: NumericType = {
    kind: 'double', integer: false, min: '-1.7976931348623157e308', max: '1.7976931348623157e308',
};
const FLOAT: NumericType = {
    kind: 'double', integer: false, min: '-3.4028234663852886e38', max: '3.4028234663852886e38',
};

/** Qt metatype name -> C++ range and the .ui element Designer writes for it */
const NUMERIC_TYPES: Record<string, NumericType> = {
    int: SIGNED_32, qint32: SIGNED_32,
    uint: UNSIGNED_32, quint32: UNSIGNED_32,
    short: SIGNED_16, qint16: SIGNED_16,
    ushort: UNSIGNED_16, quint16: UNSIGNED_16,
    char: SIGNED_8, qint8: SIGNED_8,
    uchar: UNSIGNED_8, quint8: UNSIGNED_8,
    'long long': SIGNED_64, longlong: SIGNED_64, qlonglong: SIGNED_64, qint64: SIGNED_64,
    ulonglong: UNSIGNED_64, 'unsigned long long': UNSIGNED_64, qulonglong: UNSIGNED_64, quint64: UNSIGNED_64,
    double: DOUBLE, qreal: DOUBLE,
    float: FLOAT,
};

const NUMERIC_KINDS = new Set(['number', 'uint', 'longlong', 'ulonglong', 'double', 'float']);

/** Range, .ui kind and editor bounds of a Qt scalar type */
export function numericSpec(type: string): NumericSpec | undefined {
    const base = NUMERIC_TYPES[String(type ?? '').trim()];
    if (!base) { return undefined; }
    const min = Number(base.min);
    const max = Number(base.max);
    // A `<input type=number>` holds a double: 64-bit bounds would be rounded, so they
    // are left out instead of showing a limit the user cannot reach exactly.
    const exactUi = base.integer
        ? Number.isSafeInteger(min) && Number.isSafeInteger(max)
        : Number.isFinite(min) && Number.isFinite(max);
    return {
        kind: base.kind,
        integer: base.integer,
        min: base.min,
        max: base.max,
        step: base.integer ? '1' : 'any',
        exactUi,
        uiMin: exactUi ? min : undefined,
        uiMax: exactUi ? max : undefined,
    };
}

const INTEGER_TEXT = /^[+-]?\d+$/;
const DECIMAL_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Validate and normalize a scalar numeric edit.
 *
 * Integers are compared with `BigInt`, so `long long` keeps every digit (a double would
 * silently turn 9007199254740993 into ...992) and `uint`/`ulonglong` stay unsigned.
 * Doubles are written in their shortest round-trip form.
 */
export function prepareNumberEdit(type: string, value: string): EditPreparation {
    const spec = numericSpec(type);
    if (!spec) { return { error: localize('Unsupported numeric type {0}', type) }; }
    const text = String(value ?? '').trim();
    if (!text) { return { error: localize('Enter a number for {0}', type) }; }

    if (spec.integer) {
        if (!INTEGER_TEXT.test(text)) {
            return { error: localize('{0} is not a whole number ({1})', text, type) };
        }
        const number = BigInt(text.replace(/^\+/, ''));
        if (number < BigInt(spec.min) || number > BigInt(spec.max)) {
            return { error: localize('{0} is outside the range of {1} ({2} to {3})', text, type, spec.min, spec.max) };
        }
        return { kind: spec.kind, value: number.toString() };
    }

    if (!DECIMAL_TEXT.test(text)) {
        return { error: localize('{0} is not a number ({1})', text, type) };
    }
    const number = Number(text);
    if (!Number.isFinite(number) || number < Number(spec.min) || number > Number(spec.max)
        || (type === 'float' && !Number.isFinite(Math.fround(number)))) {
        return { error: localize('{0} is outside the range of {1}', text, type) };
    }
    return { kind: spec.kind, value: String(number) };
}

/**
 * Correct the .ui kind and the editor bounds of a scalar numeric row.
 *
 * `uint` used to be written as `<number>` and `long long` as `<number>` as well, which
 * QUiLoader then read back as `int`.
 */
export function numericRow(row: PropRow, runtime?: FlagRuntime): PropRow {
    const spec = numericSpec(runtime?.t ?? '');
    if (!spec || !NUMERIC_KINDS.has(row.kind ?? '')) { return row; }
    return {
        ...row,
        kind: spec.kind,
        min: row.min !== undefined ? row.min : spec.uiMin,
        max: row.max !== undefined ? row.max : spec.uiMax,
    };
}

// ------------------------------------------------------------------ dispatch

/**
 * Numeric type of a row kind when the helper sent no native type.
 *
 * The .ui element a row is written as already carries the width and signedness of the
 * property, so it must not be narrowed to `int`: a `<uint>` row holds 4294967295 and a
 * `<longlong>` / `<ulonglong>` row holds the full 64-bit range.
 */
const KIND_NUMERIC_TYPES: Record<string, string> = {
    number: 'int',
    uint: 'uint',
    longlong: 'long long',
    ulonglong: 'ulonglong',
    double: 'double',
    // a float row is stored as <double>, so it is validated with the double range
    float: 'double',
};

function numericTypeOf(kind: string, runtime?: FlagRuntime): string | undefined {
    const declared = String(runtime?.t ?? '').trim();
    if (declared && NUMERIC_TYPES[declared]) { return declared; }
    return KIND_NUMERIC_TYPES[kind];
}

/**
 * Turn one panel edit into the value that has to be written.
 *
 * * a flag checkbox (`field` set on a flag property) becomes a new `<set>` value,
 * * a scalar numeric row becomes a validated number in the right .ui kind,
 * * a hand written `<set>` value is validated token by token.
 *
 * `existing` may be the current .ui value or the UiProp itself; it is only needed to
 * keep composite / alias keys that the helper does not report.
 */
export function prepareEdit(
    kind: string,
    name: string,
    field: string | undefined,
    value: string,
    runtime?: FlagRuntime,
    existing?: string | XmlPropLike,
): EditPreparation {
    if (field !== undefined && field !== ''
        && (runtime?.flag === true || kind === 'set' || (runtime?.enum?.length ?? 0) > 0)) {
        return prepareFlagEdit(name, field, value, runtime, existing);
    }
    const type = numericTypeOf(kind, runtime);
    if (type) { return prepareNumberEdit(type, value); }
    if (kind === 'set') { return prepareSetValue(name, value, runtime); }
    return { error: localize('This property field is not editable') };
}
