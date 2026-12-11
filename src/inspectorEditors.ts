/**
 * Shared inspector integration: the bridge between the property table and the typed
 * editors of the built-in modules.
 *
 * The host (`panel.ts`) builds plain rows with `buildPropRows()` and draws them in
 * `media/client.js`. Everything a typed editor needs goes through this file:
 *
 *  1. ROWS   `expandInspectorRows(rows, context)` -> the rows the panel shows.
 *  2. WRITES `inspectorEdit()` (kind/value adapters) and `inspectorTextEdit()` /
 *            `applyInspectorTextEdits()` (adapters that need the document text).
 *  3. RESET  `inspectorResetField(row)` -> which part of the property a row owns.
 *  4. DIALOG `inspectorDialogRequest()` + `inspectorDialogStale()` for the palette.
 *
 * Nothing here writes the .ui file: every adapter returns an `EditResult` that the
 * host applies through its single write path (`applyText` with the undo/size guard).
 *
 * ---------------------------------------------------------------- host contract
 * Rows: `expandInspectorRows` is a single pass. A row is claimed by at most one
 * adapter; the produced sub-rows are final (`editor` + `propSig` are stamped on
 * them) and are never handed to another adapter again.
 *
 * Writes: the client sends `{ prop, field?, value, kind, propSig? }` where `prop`
 * is the real `.ui` property and `kind` is the *property* kind (`cursorShape`,
 * `locale`, `set`, `uint`, `stringlist`, ...), not the row kind. `propSig` is the
 * row signature the client rendered; a different current signature means the row
 * was rebuilt and the edit must be rejected instead of applied to a stale target.
 *
 * Multi selection: `inspectorEdit()` is per widget (same validation as a single
 * edit). `applyInspectorTextEdits()` applies the text based adapters last target
 * first, so the offsets of the earlier targets stay valid.
 */
import type { HelperProp, HelperWidget, PropertyCatalogs } from './render';
import type { PropRow } from './panel';
import type { EditResult, UiProp, UiWidget } from './uiXml';
import * as cursorLocale from './cursorLocale';
import * as flagNumberEditors from './flagNumberEditors';
import * as paletteEditor from './paletteEditor';
import * as structuredEditors from './structuredEditors';

/** Localization helper: `uiXml` style lazy require so the tests run without the vscode module. */
function localize(message: string): string {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const vscode = require('vscode') as typeof import('vscode');
        return vscode.l10n.t(message);
    } catch {
        // English fallback for the tests
        return message;
    }
}

/** Everything the row adapters need from the current panel state */
export interface InspectorContext {
    idBased?: boolean;
    /** Runtime widget the rows belong to */
    widget?: HelperWidget;
    /** Its `.ui` node */
    xml?: UiWidget;
    /** Native helper catalogs (`session.output.catalogs`) */
    catalogs?: PropertyCatalogs;
    /** Deduplicated brush records of the last render (`session.output.paletteRecords`) */
    paletteRecords?: unknown;
    /** Number of selected widgets; > 1 is a multi selection */
    selectionCount: number;
}

/** One inline edit as the webview sends it */
export interface InspectorEditInput {
    /** Real .ui property name */
    prop: string;
    /** `.ui` kind of the property (`cursorShape`, `locale`, `set`, `uint`, ...) */
    kind: string;
    /** Sub-field the edit belongs to (compound field, flag key, cursor / locale field) */
    field?: string;
    value: string;
    /** Current property node, so a field edit can rewrite the whole element */
    property?: UiProp;
    widget?: HelperWidget;
    catalogs?: PropertyCatalogs;
}

/** One text based edit: structured values and the palette rewrite whole elements */
export interface InspectorTextEditInput extends InspectorEditInput {
    /** Document text the target widget was parsed from */
    text: string;
    /** Parsed `.ui` widget of the target (`UiIndex`) */
    xml: UiWidget;
}

/** Kinds whose value `flagNumberEditors.prepareEdit()` validates */
const NUMERIC_KINDS = new Set(['set', 'number', 'uint', 'longlong', 'ulonglong', 'double', 'float']);

/** Webview assets of the typed editors (file names inside `media/`) */
export const INSPECTOR_WEBVIEW = {
    scripts: ['paletteEditor.js', 'textFontEditors.js'],
    styles: ['paletteEditor.css'],
} as const;

// ------------------------------------------------------------------------ rows

function propertyFor(row: PropRow, context: InspectorContext): UiProp | undefined {
    const prop = row.prop ?? row.name;
    const runtime = context.widget?.properties?.[prop];
    return (runtime?.designerAttribute ? context.xml?.attrs : context.xml?.props)?.get(prop);
}

function runtimeFor(row: PropRow, context: InspectorContext): HelperProp | undefined {
    return context.widget?.properties?.[row.prop ?? row.name];
}

/** Signature of the parts of a row an open editor depends on (structure, not the value) */
export function inspectorRowSig(row: PropRow): string {
    return JSON.stringify([
        row.name, row.prop ?? row.name, row.field ?? '', row.kind ?? '', row.type,
        row.editor ?? '', row.editable !== false, row.options ? row.options.length : 0,
    ]);
}

function stamp(row: PropRow, editor: string, dialog = false): PropRow {
    const stamped: PropRow = {
        ...row,
        editor: row.editor ?? editor,
        editorDialog: dialog || row.editorDialog,
    };
    stamped.propSig = inspectorRowSig(stamped);
    return stamped;
}

/**
 * The palette row is edited in its own dialog, so the table must not offer the raw
 * `<palette>` XML: the value is a short summary and `editorDialog` tells the client
 * to draw the editor button.
 *
 * The summary is a generated *label*, never a value of the property (the palette is
 * only ever written by the dialog), so it is localized here. The client shows it as
 * it is; it must not run the value through its string table, which is what kept the
 * summary English for a translated UI.
 */
function paletteRow(row: PropRow, context: InspectorContext): PropRow {
    const xml = context.xml ? paletteEditor.paletteXml(context.xml) : '';
    return {
        ...row,
        value: xml.trim() ? localize('Custom palette') : '',
        editable: false,
        multiline: false,
        declared: undefined,
        resourcePath: undefined,
    };
}

/**
 * Rows of one widget with every typed editor applied.
 *
 * Order matters: cursor / locale and the structured values expand first (they own
 * their kinds exclusively), then flags and the numeric bounds correction, then the
 * palette. A row no adapter claims is returned unchanged.
 */
export function expandInspectorRows(rows: PropRow[], context: InspectorContext): PropRow[] {
    return rows.map((row) => expandRow(row, context)).flat();
}

function expandRow(row: PropRow, context: InspectorContext): PropRow[] {
    if (row.kind === 'cursor') { row = {...row,kind:'cursorShape'}; }
    if (row.parent === 'font' && row.field === 'family' && context.catalogs?.fonts.length) {
        const fonts = context.catalogs.fonts;
        return [{...row, options: row.value && !fonts.includes(row.value) ? [row.value,...fonts] : fonts}];
    }
    if (!row.parent && row.kind === 'string' && row.editable && !row.disabled &&
        !['objectName','styleSheet','pageId','inputMask','currentItemName','currentPageName','currentTabName'].includes(row.name)) {
        const node = propertyFor(row,context)?.node.children[0];
        const attrs = node?.attrs ?? {};
        const keys = row.type === 'QKeySequence';
        const tip = row.name === 'toolTip' || row.name === 'whatsThis';
        const parent = {...row, expandable:true, editor: keys ? 'keySequence' : tip ? 'richTip' : row.editor,
            declared: tip || row.name === 'statusTip' ? undefined : row.declared,
            multiline: !keys && !tip && row.name !== 'statusTip' &&
                (row.value.includes('\n') || /^(description|html|plainText|accessibleDescription)$/.test(row.name))};
        const metadata = (field:string,label:string,kind:string,value:string): PropRow => ({name:row.name+'.'+field,
            parent:row.name, prop:row.name, field:'tr:'+field, label,kind,type:kind,value,editable:true,indent:1,
            section:row.section,declaringClass:row.declaringClass});
        return [parent, metadata('translatable','Translatable','bool',String(attrs.notr !== 'true')),
            context.idBased || attrs.id !== undefined ? metadata('id','Translation ID','string',attrs.id ?? '')
                : metadata('comment','Disambiguation','string',attrs.comment ?? ''),
            metadata('extracomment','Translator comment','string',attrs.extracomment ?? '')];
    }
    if (cursorLocale.isCursorLocaleKind(row.kind)) {
        const parts = cursorLocale.buildRows(row, propertyFor(row, context), {
            catalog: localeCatalog(context.catalogs),
            attachOptions: true,
            disabled: row.disabled,
            parts: runtimeFor(row, context)?.parts,
        });
        return parts.map((part) => stamp(part, 'cursorLocale'));
    }
    if (structuredEditors.isStructuredEditorKind(row.kind)) {
        const parts = structuredEditors.structuredEditorRows(
            row, propertyFor(row, context), runtimeFor(row, context)?.parts,
        );
        return parts.map((part) => stamp(part, 'structured'));
    }
    if (row.kind === 'palette') {
        return [stamp(paletteRow(row, context), 'palette', true)];
    }
    const runtime = runtimeFor(row, context);
    const flags = flagNumberEditors.transformRows(row, runtime, propertyFor(row, context));
    if (flags) { return flags.map((part) => stamp(part, 'flagNumber')); }
    const numeric = flagNumberEditors.numericRow(row, runtime);
    if (numeric !== row) { return [stamp(numeric, 'flagNumber')]; }
    return [row];
}

// --------------------------------------------------------------- kind/value writes

let localeCatalogSource: unknown;
let localeCatalogValue: cursorLocale.LocaleCatalog | undefined;

/**
 * `localeCatalogFrom()` of the native `locales` catalog, resolved once per catalog
 * object (the renderer caches it per helper binary). Never call it per widget: the
 * list holds ~250 languages.
 */
export function localeCatalog(catalogs?: PropertyCatalogs): cursorLocale.LocaleCatalog | undefined {
    if (localeCatalogSource !== catalogs) {
        localeCatalogSource = catalogs;
        localeCatalogValue = cursorLocale.localeCatalogFrom(catalogs?.locales);
    }
    return localeCatalogValue;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Validate one edit and return the value to write.
 *
 * `undefined` means "no typed editor owns this edit": the host keeps its own
 * compound / plain write path. A returned `kind` may differ from the row kind
 * (`uint`, `set`, `cursorShape`, ...) because the module knows which element the
 * `.ui` has to carry.
 *
 * Used for single *and* multi selection: call it once per target widget.
 */
export function inspectorEdit(
    input: InspectorEditInput,
): { kind: string; value: string } | { error: string } | undefined {
    try {
        if (cursorLocale.isCursorLocaleKind(input.kind)) {
            // The plain cursor row (a standard shape) is written by the default path;
            // only a sub-field edit needs the complete element.
            if (!input.field) { return undefined; }
            return cursorLocale.editField({
                prop: input.prop,
                kind: input.kind,
                field: input.field,
                value: input.value,
                property: input.property,
                catalog: localeCatalog(input.catalogs),
                parts: input.widget?.properties?.[input.prop]?.parts,
            });
        }
        if (!NUMERIC_KINDS.has(input.kind)) { return undefined; }
        return flagNumberEditors.prepareEdit(
            input.kind, input.prop, input.field, input.value,
            input.widget?.properties?.[input.prop], input.property,
        );
    } catch (error) {
        return { error: messageOf(error) };
    }
}

/**
 * Text based write: structured values (`brush`, `color`, `pointf`, `sizef`,
 * `rectf`, `char`, `stringlist`, `url`) and the palette rewrite the whole element,
 * so they need the document text and the parsed widget of the same parse.
 *
 * `undefined` means the edit is not a text based one (use `inspectorEdit()`).
 */
export function inspectorTextEdit(input: InspectorTextEditInput): EditResult | undefined {
    const native = input.widget?.properties?.[input.prop]?.parts;
    if (structuredEditors.isStructuredEditorKind(input.kind)) {
        return input.field
            ? structuredEditors.applyStructuredFieldEdit(
                input.text, input.xml, input.prop, input.kind, input.field, input.value, native,
            )
            : structuredEditors.applyStructuredValueEdit(
                input.text, input.xml, input.prop, input.kind, input.value,
            );
    }
    if (input.kind === 'palette' && !input.field) {
        return paletteEditor.writeWidgetPalette(input.text, input.xml, input.value);
    }
    return undefined;
}

/**
 * Multi selection: apply one text based edit per target, the last target first, so
 * the property offsets of the earlier targets stay valid. `undefined` when no
 * target is owned by a text based adapter.
 */
export function applyInspectorTextEdits(
    text: string, targets: InspectorTextEditInput[],
): EditResult | undefined {
    const anchor = (input: InspectorTextEditInput): number =>
        input.xml.props.get(input.prop)?.node.start ?? input.xml.node.start;
    const ordered = [...targets].sort((a, b) => anchor(b) - anchor(a));
    let updated = text;
    let applied = false;
    for (const target of ordered) {
        const result = inspectorTextEdit({ ...target, text: updated });
        if (!result) { continue; }
        if (result.error || result.text === undefined) { return result; }
        updated = result.text;
        applied = true;
    }
    return applied ? { text: updated } : undefined;
}

/** The palette editor produces a whole `<palette>` element; an empty value removes it */
export function inspectorPaletteWrite(text: string, xml: UiWidget, value: string): EditResult {
    return paletteEditor.writeWidgetPalette(text, xml, value);
}

/**
 * Field the host hands to `resetProperty()`. `undefined` resets the whole property:
 * a cursor / locale is all-or-nothing and `resetProperty()` only knows `<font>`
 * children, so passing one of its sub-fields would leave the row unchanged.
 *
 * Rows that are not resettable (geometry axes, official sub-fields without their own
 * element) are never offered a reset by the panel, so no adapter invents one here.
 */
export function inspectorResetField(row: PropRow): string | undefined {
    if (cursorLocale.isSubFieldRow(row)) { return undefined; }
    return row.field;
}

// ---------------------------------------------------------------------- dialog

/** Token-guarded host dialog of one row */
export interface InspectorDialogRequest {
    /** Webview message type the dialog module answers to */
    type: string;
    payload: Record<string, unknown>;
}

/** The dialog a row opens, or `undefined` when the row is edited inline */
export function inspectorDialogRequest(
    row: PropRow, context: InspectorContext,
): InspectorDialogRequest | undefined {
    if (row.kind !== 'palette' || !context.xml) { return undefined; }
    const runtime = runtimeFor(row, context);
    const records = context.paletteRecords;
    return {
        type: 'paletteDialog',
        payload: {
            name: row.name,
            prop: row.prop ?? row.name,
            widgetName: context.xml.name,
            // The widget's own entries and the ones it inherits from its parents: the
            // dialog shows both so an inherited role is not mistaken for an unset one.
            defaults: paletteEditor.hydratePalette(runtime?.palette, records),
            inherited: paletteEditor.hydratePalette(runtime?.superPalette, records),
            xml: paletteEditor.paletteXml(context.xml),
        },
    };
}

/** A host dialog that was opened for one row of one widget */
export interface InspectorDialogHandle {
    token: string;
    /** Webview message type the answer belongs to */
    type: string;
    /** `PropRow.name` the dialog edits */
    name: string;
    prop: string;
    /** Object name of the target widget; guards a re-used path */
    widgetName?: string;
    paths: number[][];
    /** Document text the dialog was opened against */
    base: string;
    /** Row signature at open time */
    sig: string;
}

/**
 * Why a dialog answer must be rejected: the document changed, the path now points
 * at another widget, or the row was rebuilt (other editor / options).
 */
export function inspectorDialogStale(
    handle: InspectorDialogHandle,
    current: { text: string; widgetName?: string; sig?: string },
): 'changed' | 'target' | 'stale' | undefined {
    if (current.text !== handle.base) { return 'changed'; }
    if (handle.widgetName !== undefined && current.widgetName !== undefined
        && handle.widgetName !== current.widgetName) { return 'target'; }
    if (current.sig !== undefined && current.sig !== handle.sig) { return 'stale'; }
    return undefined;
}
