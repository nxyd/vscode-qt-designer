/**
 * Preview panel: the webview shows the real rendered PNG (with hotspots) on the left and
 * the widget tree + property table on the right.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { RenderOutput, Renderer, FlatWidget, findWidget, flatten, HelperWidget, HelperProp, PropertyCatalogs, StyleSheetIssue, TabRect, TextAnchor, commentOnlyStyleSheet } from './render';
import {
    COMPOUND_FIELDS, DEFAULT_DIALOG_BUTTONS, EditResult, PropEdit, UiIndex, UiWidget, XmlNode, addItem, applyGeometryEdits, applyPropEdits,
    applyWidgetLayout, changeStackingOrder, compoundPropertyValues, detachableLayout, detachWidgetLayout, diffRange,
    gridDimensions, GridTrack, insertGridTrack, isLayoutClass, isSpacerClass, layoutCell, LayoutClass, LayoutPlacement,
    LayoutWidget, LAYOUT_CLASSES, MAX_GRID_TRACKS, SpacerProperties, defaultSpacerProperties, shiftedGridCell,
    editItemMatrix, imagePropertyValue, includeUiResource, indexUi, insertPage, insertWidget, isEditableKind, itemMatrix, listItems, moveItem, parseXml, removeItem,
    STRUCTURED_KINDS, ICON_FIELDS, iconValues, isIconField, UiProp,
    demoteWidgets, morphWidget, morphWidgetCandidates, promoteWidgets, widgetPromotions,
    packBoxLayout, removeWidgets, renameWidget, reparentWidgets, swapPages, trailingSpacerItem,
    fontOverrideFields, resetProperty, removeXmlNodeAttribute, setCompoundField, setItemText,
    setWidgetAttribute, setWidgetProperty, setXmlNodeAttribute, singleWidgetUi,
    paletteChildren, PaletteChild, copyWidgets, pasteWidgets, PastePlacement, readWidgetClipboard,
} from './uiXml';
import { AlignMode, Container, alignRects, minSelection, rectToString } from './align';
import { paletteIcon } from './paletteIcons';
import { pickImage, pickResource, relativeAssetPath } from './imagePicker';
import { StyleSheetDraft, writeFormStyleSheet } from './formStyleSheet';
import { DESIGNER_TOOL_TIP, DESIGNER_WHATS_THIS, DesignerTarget, designerMenuItems, runDesignerAction } from './designerActions';
import {
    INSPECTOR_WEBVIEW, InspectorDialogHandle, expandInspectorRows, inspectorDialogRequest,
    inspectorDialogStale, inspectorEdit, inspectorPaletteWrite, inspectorResetField, inspectorRowSig,
} from './inspectorEditors';

import { isStructuredEditorKind, applyStructuredFieldEdit, applyStructuredValueEdit } from './structuredEditors';
import { configuredShowGrid, looksLikeStyleSheetPath } from './styleSheetSettings';
import { applyFontField } from './textFontEditors';
import { configuredResourceFiles, confirmResourceChange, resourceFileKey, showResourceEditor } from './resourceEditor';
import { removeUiResources } from './uiXml';
import { findResourceReferences } from './qrcXml';
import { configuredQmakePath, qmakeFallbackNote } from './toolchain';
type PageAction = 'appendPage' | 'insertPageBefore' | 'insertPageAfter' | 'deletePage'
    | 'movePageEarlier' | 'movePageLater';
type PalettePreview = { png: string; width: number; height: number };
type MenuItem = { id: string; label: string; enabled: boolean; sep?: boolean; items?: MenuItem[]; path?: number[] };

export interface PropRow {
    name: string;
    type: string;
    value: string;
    declared?: string;
    /** Decoded XML path when the editor displays raw pixmap XML or an icon summary. */
    resourcePath?: string;
    editable: boolean;
    disabled?: boolean;
    modified?: boolean;
    resettable?: boolean;
    kind?: string;
    options?: string[];
    optionLabels?: Record<string, string>;
    /** Values differ between the selected widgets */
    mixed?: boolean;
    /** Qt class that declares the property, used for grouping and tooltips */
    declaringClass?: string;
    /** Common group / other group, used to insert a separator in the panel */
    section?: 'common' | 'other';
    /** Real .ui property name to write (sub-rows: alignment.horizontal writes alignment) */
    prop?: string;
    /** Indent level of a sub-row (horizontal / vertical expanded from alignment) */
    indent?: number;
    /** Display name of a sub-row (horizontal / vertical); falls back to name */
    label?: string;
    expandable?: boolean;
    parent?: string;
    field?: string;
    layoutName?: string;
    gridItem?: boolean;
    multiline?: boolean;
    min?: number;
    max?: number;
    /** Flag sub-row: which axis it owns */
    axis?: 'h' | 'v';
    /** Flag sub-row: the value of the other axis, joined into a full `H|V` on submit */
    parts?: { h: string; v: string };
    /** Typed inspector editor that owns the row (see inspectorEditors.ts) */
    editor?: string;
    /** The row is edited in its own host dialog, not inline */
    editorDialog?: boolean;
    /** Signature of the row target; a different value means an open editor is stale */
    propSig?: string;
}

export interface RenderPayload {
    fileName: string;
    className: string;
    rootClass: string;
    declaredRootClass?: string;
    width: number;
    height: number;
    style: string;
    configuredStyle?: string;
    availableStyles?: string[];
    missingImageResources?: string[];
    elapsedMs: number;
    dirty: boolean;
    png: string;
    widgets: FlatWidget[];
    error?: string;
    customWidgets: Record<string, string>;
    warnings: string[];
    /**
     * Last nudge sequence number that reached the .ui file.
     * While the arrow key is held the client shifts widgets locally first; this value
     * tells which shifts are already on disk so an old frame cannot move them back.
     */
    nudgeSeq?: number;
    dragSeq?: number;
    /** Grid dot spacing in pixels; also the arrow-key step */
    gridSize?: number;
    /** Whether the grid dots are shown */
    showGrid?: boolean;
    /**
     * Canvas background from `qtDesigner.canvasColor`; empty follows the editor theme.
     * The webview keeps it in a CSS custom property, so a saved colour updates the open panel
     * without a reload and without a frame.
     */
    canvasColor?: string;
    /** Font that is actually in effect ("family,size") */
    font?: string;
    /** Whether a global style sheet was applied */
    styleSheet?: boolean;
    /**
     * Problems of the global style sheet setting (missing file, pasted C++ wrapper, broken
     * structure, a message Qt itself printed). The preview still renders; the webview shows
     * them in the collapsible warning strip, never as a render error.
     */
    styleSheetWarnings?: string[];
    /**
     * Widgets a paste just inserted (Qt Designer selects the pasted group). It rides on the
     * render frame that first contains them, so canvas, tree and properties can follow
     * without a second round trip; a stale frame cannot carry it.
     */
    pasteSelection?: { paths: number[][]; selectionEpoch?: number };
}

/** Qt runtime type -> property tag used in the .ui XML */
/**
 * Possible values of a flag (`<set>`, for example `alignment`).
 *
 * `Qt::Alignment` is special-cased into the usual "horizontal x vertical" combos: the .ui
 * stores `<set>Qt::AlignLeft|Qt::AlignVCenter</set>`, and picking a combo is nicer than
 * ticking bits. Other flags at least allow picking a single flag.
 */
function flagOptions(name: string, type: string, value: string, keys?: string[]): string[] {
    const out: string[] = [];
    if (type === 'Qt::Alignment' || name === 'alignment') {
        for (const h of ['Qt::AlignLeft', 'Qt::AlignHCenter', 'Qt::AlignRight']) {
            for (const v of ['Qt::AlignTop', 'Qt::AlignVCenter', 'Qt::AlignBottom']) {
                out.push(`${h}|${v}`);
            }
        }
    } else if (Array.isArray(keys)) {
        out.push(...keys);
    }
    if (name === 'standardButtons' && out.includes('QDialogButtonBox::Ok')
        && out.includes('QDialogButtonBox::Cancel')) {
        out.unshift(DEFAULT_DIALOG_BUTTONS);
    }
    // the current value must stay selectable even when it is not in the list (AlignJustify, ...)
    if (value && out.indexOf(value) < 0) { out.unshift(value); }
    return out;
}

/** The two axes of Qt::Alignment (the .ui stores `<set>H|V</set>`; Designer splits them too) */
const ALIGN_H = ['Qt::AlignLeft', 'Qt::AlignHCenter', 'Qt::AlignRight', 'Qt::AlignJustify'];
const ALIGN_V = ['Qt::AlignTop', 'Qt::AlignVCenter', 'Qt::AlignBottom', 'Qt::AlignBaseline'];

function alignPart(value: string, which: 'h' | 'v'): string {
    const list = which === 'h' ? ALIGN_H : ALIGN_V;
    const parts = String(value || '').split('|');
    const found = list.find((k) => parts.indexOf(k) >= 0);
    return found ?? (which === 'h' ? 'Qt::AlignLeft' : 'Qt::AlignVCenter');
}

function replaceAlignmentAxis(current: string, axis: 'h' | 'v', value: string): string {
    const parts = current.split('|').map((part) => part.trim()).filter(Boolean)
        .flatMap((part) => part === 'Qt::AlignCenter' ? ['Qt::AlignHCenter', 'Qt::AlignVCenter'] : [part]);
    const other = axis === 'h' ? 'v' : 'h';
    const replaced = axis === 'h' ? [...ALIGN_H, 'Qt::AlignLeading', 'Qt::AlignTrailing'] : ALIGN_V;
    const retained = parts.filter((part) => !replaced.includes(part));
    const otherFlags = other === 'h' ? [...ALIGN_H, 'Qt::AlignLeading', 'Qt::AlignTrailing'] : ALIGN_V;
    if (!retained.some((part) => otherFlags.includes(part))) { retained.push(alignPart(current, other)); }
    return [value, ...retained].join('|');
}

function kindForType(type: string, hasEnum: boolean): string | undefined {
    if (hasEnum) { return 'enum'; }
    switch (type) {
        case 'QString': case 'QKeySequence': return 'string';
        case 'QByteArray': return 'cstring';
        case 'bool': return 'bool';
        case 'int': case 'uint': case 'long long': case 'ulonglong': return 'number';
        case 'double': case 'float': return 'double';
        case 'QSize': return 'size';
        case 'QPoint': return 'point';
        case 'QRect': return 'rect';
        case 'QFont': return 'font';
        case 'QSizePolicy': return 'sizepolicy';
        case 'QDate': return 'date';
        case 'QTime': return 'time';
        case 'QDateTime': return 'datetime';
        case 'QIcon': return 'iconset';
        case 'QPixmap': return 'pixmap';
        case 'QPalette': return 'palette';
        case 'QCursor': return 'cursorShape';
        case 'QLocale': return 'locale';
        case 'QBrush': return 'brush';
        case 'QUrl': return 'url';
        case 'QPointF': return 'pointf';
        case 'QSizeF': return 'sizef';
        case 'QColor': return 'color';
        case 'QChar': return 'char';
        case 'qlonglong': case 'qint64': return 'longlong';
        case 'qulonglong': case 'quint64': return 'ulonglong';
        case 'QRectF': return 'rectf';
        case 'QStringList': return 'stringlist';
        default: return undefined;
    }
}

interface ValueEditor {
    prop: string;
    kind: 'number' | 'double' | 'date' | 'time' | 'datetime';
    type: 'number' | 'date' | 'time' | 'datetime-local';
    label: string;
    min?: string;
    max?: string;
    step?: string;
}

function controlValueEditor(widget?: HelperWidget): ValueEditor | undefined {
    const properties = widget?.properties;
    switch (widget?.class) {
        case 'QSpinBox':
        case 'QDoubleSpinBox': {
            const integer = widget.class === 'QSpinBox';
            return {
                prop: 'value', kind: integer ? 'number' : 'double', type: 'number',
                label: vscode.l10n.t('Edit value'), step: integer ? '1' : 'any',
                min: properties?.minimum?.v, max: properties?.maximum?.v,
            };
        }
        case 'QDateEdit':
            return {
                prop: 'date', kind: 'date', type: 'date', label: vscode.l10n.t('Edit date'),
                min: properties?.minimumDate?.v, max: properties?.maximumDate?.v,
            };
        case 'QTimeEdit':
            return {
                prop: 'time', kind: 'time', type: 'time', label: vscode.l10n.t('Edit time'), step: '1',
                min: properties?.minimumTime?.v, max: properties?.maximumTime?.v,
            };
        case 'QDateTimeEdit':
            return {
                prop: 'dateTime', kind: 'datetime', type: 'datetime-local', label: vscode.l10n.t('Edit date and time'), step: '1',
                min: properties?.minimumDateTime?.v, max: properties?.maximumDateTime?.v,
            };
        default:
            return undefined;
    }
}

function setControlValue(source: string, xml: UiWidget, editor: ValueEditor, input: string): EditResult {
    const value = input.trim();
    if (editor.type === 'number') {
        const number = Number(value);
        const min = Number(xml.props.get('minimum')?.value ?? editor.min ?? -Infinity);
        const max = Number(xml.props.get('maximum')?.value ?? editor.max ?? Infinity);
        if (!value || !Number.isFinite(number) || (editor.kind === 'number' && !Number.isInteger(number))
            || number < min || number > max) {
            return { error: vscode.l10n.t('Enter a number inside the widget range') };
        }
        return setWidgetProperty(source, xml, editor.prop, editor.kind, String(number));
    }

    const timeOnly = editor.kind === 'time' && value.length === 5;
    const dateWithMinutes = editor.kind === 'datetime' && value.length === 16;
    const normalized = timeOnly || dateWithMinutes ? value + ':00' : value;
    if ((editor.min && normalized < editor.min) || (editor.max && normalized > editor.max)) {
        return { error: vscode.l10n.t('The date or time is outside the widget range') };
    }

    const dateTime = xml.props.get('dateTime');
    const separate = xml.props.get(editor.prop);
    if (!dateTime || (separate && separate.node.start > dateTime.node.start)) {
        return setWidgetProperty(source, xml, editor.prop, editor.kind, normalized);
    }

    if (editor.kind === 'datetime') {
        const [date, time] = normalized.split('T');
        const edits: PropEdit[] = [{ widget: xml, prop: 'dateTime', kind: 'datetime', value: normalized }];
        for (const [prop, value] of [['date', date], ['time', time]]) {
            const existing = xml.props.get(prop);
            if (existing && existing.node.start > dateTime.node.start) {
                edits.push({ widget: xml, prop, kind: prop, value });
            }
        }
        return applyPropEdits(source, edits);
    }

    const [date, time] = dateTime.value.split('T');
    const combined = editor.kind === 'date' ? normalized + 'T' + time : date + 'T' + normalized;
    return setWidgetProperty(source, xml, 'dateTime', 'datetime', combined);
}

/**
 * Property priority: earlier means more common, following the Qt Designer property editor.
 * Properties outside the list come later, in QMetaObject declaration order (base first).
 */
/**
 * .ui files bigger than this are never parsed, rendered or written back.
 * Normal .ui files are tens of KB; once a file blows up (a past bug turned 2.3 KB into
 * 452 MB) parsing, hashing and temp files freeze the extension host completely.
 */
const MAX_UI_BYTES = 4 * 1024 * 1024;

/** Minimum gap between two renders: every render spawns a Qt process, unthrottled it eats the CPU */
const RENDER_MIN_GAP_MS = 120;

/**
 * Settings that decide how the preview looks. Saving one of them repaints the open previews,
 * so the tab does not have to be closed and reopened (`onConfigChanged`). `extraRcc` and
 * `autoDiscoverStyleResources` are the ones among them that also decide *which resources* are
 * compiled in, so their change drops the cached frames like an explicit refresh does.
 * `qmakePath` decides no value of its own but the whole kit: an open panel has to move to the
 * new qmake without a window reload. `Toolchain.ensure()` compares the configured value with
 * the one it checked last time, so the switch (or a repair of a broken path) rebuilds on
 * demand; every key here is simply what makes a saved change repaint at all.
 */
const LOOK_SETTINGS = ['styleSheet', 'font', 'style', 'paletteFrom', 'extraRcc', 'autoDiscoverStyleResources', 'qmakePath'];
const RESOURCE_LOOK_SETTINGS = new Set(['extraRcc', 'autoDiscoverStyleResources']);

const COMMON_PROPS = [
    'objectName',
    'text', 'title', 'placeholderText',
    'geometry',
    'sizePolicy', 'minimumSize', 'maximumSize',
    'minimumWidth', 'minimumHeight', 'maximumWidth', 'maximumHeight',
    'enabled', 'visible',
    'font', 'styleSheet', 'palette',
    'icon', 'iconSize', 'pixmap', 'scaledContents',
    'checkable', 'checked', 'tristate',
    'alignment', 'wordWrap', 'textFormat',
    'toolTip', 'statusTip', 'whatsThis',
    'readOnly', 'echoMode', 'maxLength', 'inputMask',
    'value', 'minimum', 'maximum', 'singleStep',
    'currentIndex', 'currentRow',
    'orientation', 'tickPosition', 'invertedAppearance',
    'flat', 'autoDefault', 'default', 'autoRaise',
    'windowTitle', 'windowIcon', 'windowModality',
    'layoutDirection', 'focusPolicy', 'cursor', 'contextMenuPolicy',
    'autoFillBackground', 'locale',
    'frameShape', 'frameShadow', 'lineWidth',
];

const COMMON_RANK = new Map(COMMON_PROPS.map((n, i) => [n, i]));

function iconPropertyRows(row: PropRow, property?: UiProp): PropRow[] {
    const values = iconValues(property);
    const parent = { ...row, expandable: true, multiline: false, declared: undefined,
        resourcePath: values.theme ? undefined : values.normaloff,
        value: values.theme || values.normaloff };
    return [parent, ...Object.keys(ICON_FIELDS).filter(isIconField).map((field) => ({
        ...row, name: `${row.name}.${field}`, parent: row.name, prop: row.name, field, indent: 1,
        label: vscode.l10n.t(ICON_FIELDS[field]), type: field === 'theme' ? 'QString' : 'QPixmap',
        value: values[field], modified: !!values[field], resettable: !!values[field] && row.editable,
        multiline: false, declared: undefined,
    }))];
}

/** Extra information `buildPropRows()` needs from the panel (it has no session) */
export interface PropRowContext {
    idBased?: boolean;
    /** Object names of the widgets of this form that can take focus (QLabel::buddy) */
    focusWidgets?: string[];
    /** Native helper catalogs (`session.output.catalogs`) */
    catalogs?: PropertyCatalogs;
    /** Deduplicated brush records of the last render (`session.output.paletteRecords`) */
    paletteRecords?: unknown;
    /** Number of selected widgets */
    selectionCount?: number;
}

/**
 * QLabel::buddy is an object name, not free text: offer the widgets of this form that
 * can take focus plus an empty entry that clears it. A name the list does not know
 * (imported from an older form) stays selectable, so an edit never drops it silently.
 */
function buddyOptions(value: string, self: string | undefined, focusWidgets?: string[]): string[] {
    const out = [''];
    for (const name of focusWidgets ?? []) {
        if (name && name !== self && out.indexOf(name) < 0) { out.push(name); }
    }
    const current = value.trim();
    if (current && out.indexOf(current) < 0) { out.push(current); }
    return out;
}

export function buildPropRows(widget: HelperWidget, xml?: UiWidget, context?: PropRowContext): PropRow[] {
    const runtime = widget.properties ?? {};
    const xmlProps = xml?.props;
    const items: { row: PropRow; rank: number; order: number }[] = [];

    for (const [name, prop] of Object.entries(runtime)) {
        const xmlProp = prop.designerAttribute ? xml?.attrs.get(name) : xmlProps?.get(name);
        // Qt Designer does not list a property it cannot write: QDesignerPropertySheet::isVisible()
        // returns false as soon as WriteAccess is missing (qdesigner_propertysheet.cpp, Qt 5.15 and 6).
        // Grey rows would only invite an edit that QUiLoader throws away, so they are left out here.
        if (prop.designerVisible === false || isReadOnlyProp(prop, name)) { continue; }
        const disabled = prop.designerEnabled === false;
        const hasEnum = Array.isArray(prop.enum) && prop.enum.length > 0;
        // flags (Qt::Alignment and friends) are always written back as <set>
        const kind = prop.flag
            ? 'set'
            : (xmlProp && isEditableKind(xmlProp.kind)
                ? xmlProp.kind
                : kindForType(prop.t, hasEnum));
        const metaIndex = typeof prop.i === 'number' ? prop.i : 0;
        const rank = COMMON_RANK.get(name);
        const section = rank === undefined ? 'other' : 'common';
        const modified = !!xmlProp;
        // The object name and the form's actual geometry are structural data.
        const resettable = modified && !disabled && name !== 'objectName' && name !== 'geometry' && xml?.node.tag !== 'spacer';

        // Qt::Alignment is split into "parent row (merged value, read-only) + horizontal +
        // vertical", exactly like Designer expands alignment into horizontal / vertical.
        if (prop.t === 'Qt::Alignment') {
            const full = String(prop.v || '');
            const parts = { h: alignPart(full, 'h'), v: alignPart(full, 'v') };
            const base = rank ?? 1000 + metaIndex;
            items.push({
                rank: base,
                order: metaIndex,
                row: {
                    name, type: prop.t, value: full, editable: false, kind: 'set',
                    declaringClass: prop.c, section, expandable: true, modified, resettable,
                },
            });
            for (const [i, axis] of (['h', 'v'] as const).entries()) {
                items.push({
                    rank: base + 0.1 * (i + 1),
                    order: metaIndex,
                    row: {
                        name: `${name}.${axis === 'h' ? 'horizontal' : 'vertical'}`,
                        label: axis === 'h' ? 'horizontal' : 'vertical',
                        type: prop.t,
                        value: parts[axis],
                        editable: !disabled,
                        disabled,
                        kind: 'set',
                        prop: name,
                        parent: name,
                        axis,
                        parts,
                        options: axis === 'h' ? ALIGN_H : ALIGN_V,
                        indent: 1,
                        declaringClass: prop.c,
                        section,
                    },
                });
            }
            continue;
        }

        items.push({
            rank: rank ?? 1000 + metaIndex,
            order: metaIndex,
            row: {
                name,
                type: prop.t,
                // A QPixmap is a file path, not markup: showing the raw <pixmap> element
                // only invites hand-editing XML, so the row carries the decoded path and
                // the image picker next to it (iconset rows are summarised the same way).
                value: kind === 'pixmap'
                    ? (xmlProp?.value ?? prop.v)
                    : (kind && STRUCTURED_KINDS.has(kind)
                        ? xmlProp?.rawValue ?? (kind === 'url' ? prop.v : '') : prop.v),
                resourcePath: kind === 'pixmap' ? (xmlProp?.value ?? prop.v) : undefined,
                modified,
                resettable,
                // The style sheet dialog is the only place to show the full QSS.
                declared: name !== 'styleSheet' && xmlProp && xmlProp.value !== prop.v ? xmlProp.value : undefined,
                disabled,
                editable: !disabled && !!kind && isEditableKind(kind)
                    && !((name === 'text' || name === 'cleanText') && controlValueEditor(widget)),
                kind,
                // A pixmap path is one line; only real markup (palette, iconset, ...) is multiline
                multiline: !!kind && STRUCTURED_KINDS.has(kind) && kind !== 'pixmap',
                options: name === 'buddy' && !hasEnum && !prop.flag
                    ? buddyOptions(prop.v, widget.name, context?.focusWidgets)
                    : prop.flag
                        ? flagOptions(name, prop.t, prop.v, prop.enum)
                        : (hasEnum ? prop.enum : undefined),
                optionLabels: name === 'buddy' ? { '': vscode.l10n.t('(no buddy)') }
                    : name === 'dockWidgetArea' ? {
                        '0': vscode.l10n.t('No dock area'), '1': vscode.l10n.t('Left'), '2': vscode.l10n.t('Right'),
                        '4': vscode.l10n.t('Top'), '8': vscode.l10n.t('Bottom'),
                    } : undefined,
                declaringClass: prop.c,
                section: rank === undefined ? 'other' : 'common',
            },
        });
    }

    // properties that exist in the .ui but not on the runtime object (dynamic properties)
    let extra = 0;
    for (const [name, p] of xmlProps ?? []) {
        if (runtime[name]) { continue; }
        const rank = COMMON_RANK.get(name);
        items.push({
            rank: rank ?? 5000 + extra,
            order: 5000 + extra,
            row: {
                name,
                type: p.kind,
                value: p.rawValue ?? p.value,
                resourcePath: p.kind === 'pixmap' ? p.value : undefined,
                modified: true,
                resettable: name !== 'geometry' && xml?.node.tag !== 'spacer',
                editable: isEditableKind(p.kind),
                kind: p.kind,
                multiline: STRUCTURED_KINDS.has(p.kind),
                // A Line's direction is a Designer-only property: the enum values are not on the
                // runtime object, so the options have to come from here.
                options: p.kind === 'enum' && name === 'orientation'
                    ? ['Qt::Horizontal', 'Qt::Vertical'] : undefined,
                section: rank === undefined ? 'other' : 'common',
            },
        });
        extra++;
    }

    items.sort((a, b) => (a.rank - b.rank) || (a.order - b.order));
    const rows = items.flatMap(({ row }) => {
        if (row.kind === 'iconset') {
            return iconPropertyRows(row, (runtime[row.name]?.designerAttribute ? xml?.attrs : xmlProps)?.get(row.name));
        }
        const fields = row.kind && COMPOUND_FIELDS.get(row.kind);
        if (!fields) { return [row]; }
        const runtimeValue = runtime[row.name];
        const values = compoundPropertyValues(row.kind!, row.value, runtimeValue?.parts, xmlProps?.get(row.name));
        const summary = row.kind === 'font'
            ? [values.family, Number(values.pointsize) > 0 ? values.pointsize + ' pt' : ''].filter(Boolean).join(', ')
            : fields.map((field) => values[field.name]).filter(Boolean).join(', ');
        const font = row.kind === 'font' ? xmlProps?.get(row.name)?.node.children[0] : undefined;
        const children: PropRow[] = fields.map((field) => {
            const overridden = !!font?.children.some((node) => fontOverrideFields(field.name).includes(node.tag));
            const resolved = overridden || (row.kind === 'font' && !!runtimeValue?.resolvedFields?.includes(field.name));
            const disabled = !!row.disabled || (row.name === 'geometry'
                && (!!xml?.inLayout || (!!widget.designerRoot && (field.name === 'x' || field.name === 'y'))));
            return {
                name: row.name + '.' + field.name,
                parent: row.name,
                prop: row.name,
                field: field.name,
                label: field.label,
                type: field.kind,
                kind: field.kind,
                value: values[field.name],
                modified: resolved,
                resettable: resolved && !disabled,
                options: field.options,
                min: field.min,
                max: field.max,
                indent: 1,
                editable: !disabled && !isReadOnlyProp(runtime[row.name], row.name),
                disabled,
                declaringClass: row.declaringClass,
                section: row.section,
            };
        });
        if (row.kind === 'font' && widget.renderedFonts) {
            for (const [part, font] of Object.entries(widget.renderedFonts)) {
                if (!font) { continue; }
                const weight = font.bold ? vscode.l10n.t('Bold') : vscode.l10n.t('Regular');
                const size = font.pointSize > 0 ? font.pointSize + ' pt' : font.pixelSize + ' px';
                children.push({
                    name: 'font.rendered.' + part,
                    parent: row.name,
                    label: part === 'title' ? vscode.l10n.t('Rendered title font') : vscode.l10n.t('Rendered description font'),
                    type: 'font',
                    value: [font.family, size, weight].join(', '),
                    editable: false,
                    indent: 1,
                    declaringClass: row.declaringClass,
                    section: row.section,
                });
            }
        }
        return [{ ...row, value: summary || row.value, declared: undefined, editable: false, expandable: true }, ...children];
    });
    // Typed editors (cursor / locale, flags, numbers, palette) get the chance to replace or
    // expand the plain rows. A row no editor claims stays exactly as built above.
    return expandInspectorRows(rows, {
        widget,
        xml,
        catalogs: context?.catalogs,
        idBased: context?.idBased,
        paletteRecords: context?.paletteRecords,
        selectionCount: context?.selectionCount ?? 1,
    });
}

interface GeometryChange {
    path: number[];
    rect: string;
    name?: string;
}

interface DraftSpacer extends SpacerProperties {
    name: string;
    owner: string;
    rect: string;
}

type HistoryEdit = ReturnType<typeof diffRange> & { drafts?: DraftSpacer[] };

interface Session {
    styleDraft?: StyleSheetDraft;
    tipDraft?: { token: string; baseText: string; paths: number[][]; names: string[]; prop: 'toolTip' | 'whatsThis' };
    /** Open token-guarded host dialog of a typed editor (palette) */
    inspectorDialog?: InspectorDialogHandle;
    panel: vscode.WebviewPanel;
    docUri: vscode.Uri;
    column: vscode.ViewColumn;
    index: UiIndex;
    output?: RenderOutput;
    nativeFrame?: { text: string; look: string; output: RenderOutput };
    flat: FlatWidget[];
    flatByPath: Map<string, FlatWidget>;
    draftSpacers: DraftSpacer[];
    availableStyles?: string[];
    previewStyle?: string;
    showGrid?: boolean;
    gridSize?: number;
    palettePreviews?: { key: string; images: Map<string, Promise<PalettePreview | undefined>> };
    parsed?: { text: string; root: ReturnType<typeof parseXml>; index: UiIndex };
    selectedPath?: number[];
    /** Paths of all selected widgets (used by the arrow-key nudge) */
    selection: number[][];
    selectionEpoch?: number;
    /**
     * Object names a paste just inserted: the next render that contains them resolves the
     * paths and selects them (a frame rendered before the write cannot find the names).
     * `hostEpoch` is the selection epoch at request time; a newer selection drops the paste.
     */
    pendingPaste?: { names: string[]; selectionEpoch?: number; hostEpoch?: number };
    /** Last render result; resent when the webview reloads, otherwise the panel stays empty */
    lastPayload?: RenderPayload;
    renderedText?: string;
    /** Text of the frame the last context menu was built on; its action must find it again */
    menuSnapshot?: string;
    /** Runtime overrides for the preview only (switching tabs, ...), never written back */
    overrides: Record<string, Record<string, unknown>>;
    /** Minimal inverse patches for designer edits. External edits invalidate these offsets. */
    undoStack: HistoryEdit[];
    redoStack: HistoryEdit[];
    /** Text we wrote last, used to tell "our edit" from "the user typed" */
    expectedText?: string;
    /** Consecutive edits of the same kind (holding an arrow key) merge into one undo step */
    lastEditKey?: string;
    lastEditAt?: number;
    /** Serial write queue: concurrent edits would compute on the same stale text and clobber each other */
    opQueue?: Promise<void>;
    /** Re-render right after a nudge (the 250 ms debounce would freeze the picture while a key is held) */
    fastRender?: boolean;
    /** Nudge deltas not yet written: a burst of key presses is merged into one edit */
    pendingNudge?: { dx: number; dy: number; paths: number[][]; seq: number };
    nudgeTimer?: NodeJS.Timeout;
    /** Callbacks waiting for that merged edit to hit the disk */
    nudgeWaiters?: (() => void)[];
    /** Last client nudge sequence number that reached the file */
    appliedNudgeSeq: number;
    appliedDragSeq?: number;
    /** When the last render really started, used for throttling */
    lastRenderAt?: number;
    /** Delayed render timer for throttling (separate from the debounce timer, do not clear each other) */
    renderTimer?: NodeJS.Timeout;
    /** Warn only once about an oversized file, do not spam */
    tooLargeWarned?: boolean;
    /** Last degrade note written to the log, so it is not repeated every frame */
    lastWarnKey?: string;
    /** Last style sheet warning written to the log, so it is not repeated every frame */
    lastSheetWarnKey?: string;
    /** The panel is disposed. Touching webview / panel APIs afterwards makes VS Code assert */
    disposed?: boolean;
    /**
     * "Epoch" that decides when the property table must be sent again. Bumped on
     * undo/redo/property edit/tab switch.
     * A boolean flag does not work: a render that was already running when the edit
     * happened clears the flag at its end, so the render that really carries the new
     * text never sees it (symptom: "press Enter after editing, the panel still shows
     * the old value"). A counter plus a snapshot taken at render start makes only the
     * frame that read the new text consume it.
     */
    propsEpoch?: number;
    /** Which epoch has already been sent */
    propsEpochSent?: number;
    /** When the user switched pages by hand; do not auto-switch back for a short while after */
    pageSwitchAt?: number;
    /** Selection whose page has already been synced, so repeated sends do not switch again */
    lastSyncedSel?: string;
    timer?: NodeJS.Timeout;
    busy: boolean;
    queued: boolean;
    refreshResources?: boolean;
    /** A forced render was requested while one was running; the queued frame must stay forced */
    queuedForce?: boolean;
}

export class PreviewManager implements vscode.Disposable {
    private readonly sessions = new Map<string, Session>();
    /** Document key of the preview panel that currently has the focus */
    private activePanelKey?: string;
    /** Throttling for persisting state */
    private readonly disposables: vscode.Disposable[] = [];

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly renderer: Renderer,
        private readonly log: vscode.OutputChannel,
    ) {
        this.disposables.push(
            vscode.workspace.onDidChangeTextDocument((e) => this.onDocChanged(e)),
            vscode.workspace.onDidSaveTextDocument((d) => this.onSaved(d)),
            vscode.workspace.onDidCloseTextDocument((d) => this.onClosed(d)),
            // a theme change only affects the canvas colour (CSS variable), no re-render needed
        );
        // A saved "look" setting has to reach the open previews (see onConfigChanged). Optional:
        // a minimal host may not offer configuration events at all, then the settings simply
        // apply to the next panel.
        if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
            this.disposables.push(
                vscode.workspace.onDidChangeConfiguration((e) => this.onConfigChanged(e)));
        }
    }

    dispose(): void {
        for (const d of this.disposables) { d.dispose(); }
        for (const s of this.sessions.values()) { s.panel.dispose(); }
        this.sessions.clear();
    }

    // ------------------------------------------------------------- lifecycle

    /**
     * Create a session for an existing WebviewPanel.
     * CustomTextEditorProvider hands us the panel VS Code created, so the preview lives
     * in the .ui file tab itself instead of opening a separate panel.
     */
    async attach(panel: vscode.WebviewPanel, doc: vscode.TextDocument): Promise<void> {
        const key = doc.uri.toString();
        if (this.sessions.has(key)) { return; }

        this.log.appendLine(`[attach] ${path.basename(doc.uri.fsPath)}`);
        const session: Session = {
            panel,
            docUri: doc.uri,
            column: panel.viewColumn ?? vscode.ViewColumn.One,
            index: { widgets: new Map(), spacers: new Map(), ordered: [], customWidgets: {}, qrcIncludes: [] },
            flat: [],
            flatByPath: new Map(),
            draftSpacers: [],
            busy: false,
            queued: false,
            overrides: Object.create(null),
            selection: [],
            undoStack: [],
            redoStack: [],
            appliedNudgeSeq: 0,
            propsEpoch: 0,
            propsEpochSent: 0,
        };
        this.sessions.set(key, session);
        this.activePanelKey = key;

        // Scripts are disabled by default in a custom editor webview: without this client.js
        // never runs and postMessage never gets an ack, so the editor stays on "loading".
        panel.webview.options = {
            enableScripts: true,
            localResourceRoots: [
                this.context.extensionUri,
                this.context.globalStorageUri,
                ...(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri),
                vscode.Uri.joinPath(doc.uri, '..'),
            ],
        };
        // The document is the scope of the settings: a multi-root window can have another
        // canvasColor / styleSheet per folder, and the first HTML must already use this one's.
        panel.webview.html = this.html(panel.webview, doc.uri);
        const panelDisposables: vscode.Disposable[] = [];
        panel.webview.onDidReceiveMessage((msg) => this.onMessage(session, msg), null, panelDisposables);
        panel.onDidChangeViewState((e) => {
            if (e.webviewPanel.active) { this.activePanelKey = key; }
        }, null, panelDisposables);
        panel.onDidDispose(() => {
            session.disposed = true;
            if (session.nudgeTimer) { clearTimeout(session.nudgeTimer); }
            if (session.renderTimer) { clearTimeout(session.renderTimer); }
            for (const w of session.nudgeWaiters ?? []) { w(); }
            session.nudgeWaiters = [];
            this.sessions.delete(key);
            if (this.activePanelKey === key) { this.activePanelKey = undefined; }
            if (session.timer) { clearTimeout(session.timer); }
            for (const disposable of panelDisposables) { disposable.dispose(); }
        }, null, panelDisposables);

        if (session.disposed) { return; }
        // No await: resolveCustomTextEditor must return quickly or VS Code keeps showing the
        // loading state, and postMessage before the webview is ready never resolves (deadlock).
        // catch: if the panel is closed meanwhile, the error must not escape to VS Code.
        void this.render(session).catch(() => undefined);
    }

    /**
     * Post a message to the webview.
     *
     * After the panel is disposed, webview.postMessage / setting panel.title makes VS Code
     * `assertNotDisposed` and throw; that error escapes from `void this.render()` and the user
     * sees "Unable to open xxx.ui / Assertion Failed". Every post goes through here.
     * (see above)
     */
    private post(session: Session, msg: unknown): void {
        if (session.disposed) { return; }
        try {
            const r = session.panel.webview.postMessage(msg);
            if (r && typeof (r as PromiseLike<boolean>).then === 'function') {
                void (r as Promise<boolean>).then(undefined, () => undefined);
            }
        } catch {
            session.disposed = true;
        }
    }

    /** Serialize write operations so concurrent edits cannot clobber each other */
    private enqueue(session: Session, fn: () => Promise<void>): Promise<void> {
        if (session.pendingNudge) {
            if (session.nudgeTimer) { clearTimeout(session.nudgeTimer); }
            session.nudgeTimer = undefined;
            void this.flushNudge(session);
        }
        const prev = session.opQueue ?? Promise.resolve();
        const run = async () => { if (!session.disposed) { await fn(); } };
        const next = prev.then(run, run).catch((error) => {
            this.log.appendLine('[edit] ' + String(error));
        });
        session.opQueue = next;
        return next;
    }

    async refreshActive(): Promise<void> {
        const s = this.activeSession();
        if (s) { await this.render(s, true, true); }
    }

    selectAllActive(): void {
        const session = this.activeSession();
        if (session) { this.post(session, { type: 'selectAll' }); }
    }

    /** Undo: prefer the focused preview panel, then the panel of the active editor */
    async undoActive(): Promise<void> {
        const s = this.activeSession();
        if (s) { await this.enqueue(s, () => this.undo(s)); }
    }

    async redoActive(): Promise<void> {
        const s = this.activeSession();
        if (s) { await this.enqueue(s, () => this.redo(s)); }
    }

    /**
     * Arrow-key nudge. Goes through "command + keybinding (activeWebviewPanelId)" so it does
     * not depend on the webview iframe having keyboard focus.
     */
    nudgeActive(dx: number, dy: number): void {
        const session = this.activeSession();
        if (session && Number.isFinite(dx) && Number.isFinite(dy)) {
            this.post(session, { type: 'nudgeSelection', dx, dy });
        }
    }

    private updateSelectionContext(session: Session): void {
        void vscode.commands.executeCommand(
            'setContext', 'qtui.hasSelection', session.selection.length > 0);
    }


    private activeSession(): Session | undefined {
        if (this.activePanelKey) {
            const s = this.sessions.get(this.activePanelKey);
            if (s) { return s; }
        }
        const editor = vscode.window.activeTextEditor;
        return editor ? this.sessions.get(editor.document.uri.toString()) : undefined;
    }

    async openResources(target?: vscode.Uri): Promise<void> {
        if (target && /\.qrc$/i.test(target.fsPath)) { await showResourceEditor(undefined, target); return; }
        await this.openSessionResources(this.activeSession());
    }

    private async openSessionResources(session?: Session): Promise<void> {
        if (!session || session.disposed) { await showResourceEditor(); return; }
        const directory = path.dirname(session.docUri.fsPath);
        await showResourceEditor({
            uri: session.docUri,
            linked: async () => (await this.freshIndex(session)).index.qrcIncludes.map((file) => path.resolve(directory, file)),
            setLinked: async (file, linked, paths) => {
                // Do not block other designer operations while the confirmation is open.
                const snapshot = await this.freshIndex(session);
                if (!linked && findResourceReferences(snapshot.text, paths).length
                    && !await confirmResourceChange(paths, { uri: session.docUri })) { return; }
                await this.enqueue(session, async () => {
                    const { text, index } = await this.freshIndex(session);
                    if (text !== snapshot.text) {
                        void vscode.window.showWarningMessage(vscode.l10n.t('The form changed. Open the context menu again.'));
                        return;
                    }
                    const root = parseXml(text, true);
                    if (root?.tag !== 'ui') { return; }
                    const matches = (entry: string) => resourceFileKey(path.resolve(directory, entry)) === resourceFileKey(file);
                    if (linked && index.qrcIncludes.some(matches)) { return; }
                    const next = linked ? includeUiResource(text, root, relativeAssetPath(directory, file))
                        : removeUiResources(text, root, matches);
                    if (next !== text) {
                        await this.applyText(session, next, true, undefined,
                            { baseText: text, allowTextResize: true });
                    }
                });
            },
        });
    }

    private onSaved(doc: vscode.TextDocument): void {
        if (/\.qrc$/i.test(doc.uri.fsPath)) {
            const changed = resourceFileKey(doc.uri.fsPath);
            for (const session of this.sessions.values()) {
                const directory = path.dirname(session.docUri.fsPath);
                const includes = new Set([...session.index.qrcIncludes, ...(session.parsed?.index.qrcIncludes ?? [])]);
                const files = [...Array.from(includes, (file) => path.resolve(directory, file)),
                    ...configuredResourceFiles(session.docUri)];
                const owner = vscode.workspace.getWorkspaceFolder?.(session.docUri)?.uri;
                const resourceOwner = vscode.workspace.getWorkspaceFolder?.(doc.uri)?.uri;
                const discover = owner && resourceOwner?.toString() === owner.toString()
                    && vscode.workspace.getConfiguration('qtDesigner', owner).get<boolean>('autoDiscoverStyleResources', false);
                if (discover || files.some((file) => resourceFileKey(file) === changed)) {
                    void this.render(session, true, true);
                }
            }
            return;
        }
        const s = this.sessions.get(doc.uri.toString());
        if (!s) { return; }
        if (s.draftSpacers.length) {
            void vscode.window.setStatusBarMessage(vscode.l10n.t(
                'Qt Designer: Spacers outside a layout are only kept in the current editor.'), 5000);
        }
        if (s.timer) {
            clearTimeout(s.timer);
            s.timer = undefined;
        }
        if (s.lastPayload && !s.lastPayload.error && s.renderedText === doc.getText()) {
            if (s.lastPayload.dirty) {
                s.lastPayload = { ...s.lastPayload, dirty: false };
                this.post(s, { type: 'dirty', dirty: false });
            }
        } else {
            void this.render(s);
        }
    }

    private onClosed(doc: vscode.TextDocument): void {
        const key = doc.uri.toString();
        const s = this.sessions.get(key);
        if (s) {
            s.panel.dispose();
            this.sessions.delete(key);
        }
    }

    private onDocChanged(e: vscode.TextDocumentChangeEvent): void {
        const s = this.sessions.get(e.document.uri.toString());
        if (!s || !e.contentChanges.length) { return; }

        // Look at the text itself first: when the document is replaced by a huge blob even getText() is costly
        for (const c of e.contentChanges) {
            if (c.text.length > MAX_UI_BYTES) { this.rejectHuge(s, c.text.length); return; }
        }
        const text = e.document.getText();
        if (this.rejectHuge(s, text.length)) { return; }

        // The user edited the file by hand -> our snapshot is stale, drop our undo stack,
        // otherwise undo would swallow what they typed.
        const fromDesigner = text === s.expectedText;
        if (!fromDesigner) {
            s.propsEpoch = (s.propsEpoch ?? 0) + 1;
            s.undoStack.length = 0;
            s.redoStack.length = 0;
            s.expectedText = undefined;
            s.lastEditKey = undefined;
        }
        if (!fromDesigner && !vscode.workspace.getConfiguration('qtDesigner').get('liveUpdate', true)) { return; }
        if (s.timer) { clearTimeout(s.timer); }
        // A nudge must be visible immediately: every edit resets the debounce timer, so with
        // 250 ms the picture stays old until the key is released.
        const delay = s.fastRender ? 0 : 250;
        s.fastRender = false;
        s.timer = setTimeout(() => {
            s.timer = undefined;
            void this.render(s);
        }, delay);
    }

    /**
     * A preview setting was saved: repaint the panels it belongs to, no close/reopen needed.
     *
     * Everything that decides the look (QStyle / font / global QSS / palette) and the resource
     * list is read at render time, so an open tab keeps the frame of the old value forever -
     * the user had to close and reopen it to see the new one. Each session is evaluated with
     * **its own document** as the scope, so a value that only differs in another folder does not
     * touch panels that still resolve to the same thing, and an unrelated section (editor.*,
     * another extension) never re-renders anything at all.
     *
     * What deliberately does *not* happen here: no webview reload (the panel keeps its
     * selection, its undo stack and its open dialogs), no XML write, and no reset of the style
     * picked in the panel toolbar - that pick outranks `qtDesigner.style` in `lookConfig`, so a
     * change of the setting is invisible for such a panel and re-rendering it would only burn a
     * Qt process. Re-rendering goes through `render()`, which merges a request into the frame in
     * flight (`queued` + `queuedForce`) or behind the throttle, so saving several look keys at
     * once costs one extra frame instead of one per key.
     */
    private onConfigChanged(event: vscode.ConfigurationChangeEvent): void {
        if (!this.sessions.size || typeof event?.affectsConfiguration !== 'function') { return; }
        for (const session of this.sessions.values()) {
            if (session.disposed) { continue; }
            // The keys are read with the document of this panel, not the active editor: a
            // multi-root window can have a different value per folder.
            const scope = session.docUri;
            const affected = (key: string): boolean => event.affectsConfiguration('qtDesigner.' + key, scope);
            // Canvas colour and grid are pure webview CSS: one small message to this panel and the
            // saved value is visible at once - no Qt frame for a dot spacing.
            this.applyCanvasSettings(session, affected);
            let look = false;
            for (const key of LOOK_SETTINGS) {
                // The toolbar pick wins over the setting for this panel, there is nothing to apply.
                if (key === 'style' && session.previewStyle !== undefined) { continue; }
                if (affected(key)) { look = true; break; }
            }
            // Both of these decide which .qrc files reach the helper; their compiled output is
            // cached per file, so the change has to drop the cache like an explicit refresh does.
            const resources = [...RESOURCE_LOOK_SETTINGS].some((key) => affected(key));
            if (!look && !resources) { continue; }
            // force: a saved setting is a user action and not typing - it must not wait out the
            // throttle behind unrelated frames.
            void this.render(session, true, resources).catch(() => undefined);
        }
    }

    /**
     * A saved change of `qtDesigner.canvasColor`, `qtDesigner.showGrid` or `qtDesigner.gridSize`
     * reaches the open panel the same way a click in the panel toolbar does: one small message to
     * the webview and the same field of the last payload, so nothing has to be re-rendered -
     * these three decide no pixel Qt draws, and a frame per dot spacing would be silly. Without
     * this the user had to close and reopen the tab to see a saved colour or grid.
     *
     * A pick in the panel toolbar (`session.showGrid` / `session.gridSize`) outranks the setting,
     * exactly like the style pick in `onConfigChanged`, so such a panel is left alone.
     */
    private applyCanvasSettings(session: Session, affected: (key: string) => boolean): void {
        const payload = session.lastPayload;
        if (!payload) { return; }
        const canvasColor = configuredCanvasColor(session.docUri);
        if (affected('canvasColor') && payload.canvasColor !== canvasColor) {
            payload.canvasColor = canvasColor;
            this.post(session, { type: 'canvasColor', canvasColor });
        }
        const cfg = vscode.workspace.getConfiguration('qtDesigner', session.docUri);
        // A pick in the panel toolbar outranks the setting for this panel: nothing to apply.
        const showGrid = configuredShowGrid(cfg);
        if (session.showGrid === undefined && affected('showGrid') && payload.showGrid !== showGrid) {
            payload.showGrid = showGrid;
            this.post(session, { type: 'gridVisibility', showGrid });
        }
        const gridSize = configuredGridSize(cfg);
        if (session.gridSize === undefined && affected('gridSize') && payload.gridSize !== gridSize) {
            payload.gridSize = gridSize;
            this.post(session, { type: 'gridSize', gridSize });
        }
    }

    /**
     * "Look" settings of the preview: QStyle / font / global style sheet.
     * The style sheet is either a .qss path or the sheet text itself; the latter is written to a
     * temp file by the renderer, which is the only form the Qt helper can load.
     * When the app calls setStyle / setFont / setStyleSheet itself, the preview shows the Qt
     * platform default and does not match; these three options line it up.
     */
    private lookConfig(session: Session): {
        look: { style?: string; font?: string; qss?: string; paletteFrom?: string };
        issues: StyleSheetIssue[];
    } {
        const cfg = vscode.workspace.getConfiguration('qtDesigner', session.docUri);
        const style = String(session.previewStyle ?? cfg.get<string>('style', '') ?? '').trim();
        const font = String(cfg.get<string>('font', '') ?? '').trim();
        const issues: StyleSheetIssue[] = [];
        // The setting holds either an inline style sheet or a path to one. A value that is
        // nothing but complete comments is a disabled entry: it carries no style sheet, so it
        // is skipped instead of warning about a file named after the comment.
        const styleRaw = cfg.get<unknown>('styleSheet', '');
        let qss = commentOnlyStyleSheet(styleRaw) ? '' : String(cfg.get<string>('styleSheet', '') ?? '').trim();
        // A path is a file to load, anything else is the style sheet text itself and goes to the
        // helper inline. One predicate for the preview and the settings.json diagnostics
        // (looksLikeStyleSheetPath), so `themes/dark`, `dark.txt` and `color: red` are decided
        // the same way in both places.
        const isPath = !!qss && looksLikeStyleSheetPath(qss);
        if (qss && !isPath) {
            // the text itself is checked by the helper, which has the file either way
            qss = this.renderer.inlineStyleSheet(qss) ?? '';
            if (!qss) { issues.push({ code: 'inlineWriteFailed' }); }
        } else if (qss && !path.isAbsolute(qss)) {
            // Relative to the folder the .ui belongs to (the settings live in that folder's
            // .vscode/settings.json), the first folder only as a fallback for a loose file.
            const root = vscode.workspace.getWorkspaceFolder?.(session.docUri)?.uri.fsPath
                ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
            if (root) { qss = path.resolve(root, qss); }
        }
        if (qss) {
            // The helper cannot say whether a quoted value was meant as a path or as a sheet,
            // so a missing file is reported here instead of falling back silently.
            let stat: fs.Stats | undefined = undefined;
            try { stat = fs.statSync(qss); } catch { stat = undefined; }
            if (!stat) {
                issues.push({ code: 'missingPath', detail: qss });
            } else if (!stat.isFile()) {
                issues.push({ code: 'notFile', detail: qss });
            }
            if (!stat?.isFile()) {
                this.log.appendLine(`[look] style sheet not found: ${qss}`);
                qss = '';
            }
        }
        const paletteFrom = String(cfg.get<string>('paletteFrom', '') ?? '').trim();
        return {
            look: {
                style: style || undefined,
                font: font || undefined,
                qss: qss || undefined,
                paletteFrom: paletteFrom || undefined,
            },
            issues,
        };
    }

    /** Refuse to process a file over the limit and tell the user how to restore it (once) */
    private rejectHuge(session: Session, length: number): boolean {
        if (length <= MAX_UI_BYTES) { return false; }
        if (!session.tooLargeWarned) {
            session.tooLargeWarned = true;
            this.log.appendLine(
                `[guard] ${path.basename(session.docUri.fsPath)} is ${length} bytes, over the limit, stopped`);
            void vscode.window.showErrorMessage(vscode.l10n.t(
                'Qt Designer: This .ui file is {0} MB, over the limit. Parsing stopped to keep the editor responsive. Restore it with "File: Revert File" or git.',
                (length / 1048576).toFixed(1)));
        }
        return true;
    }

    // -------------------------------------------------------------- rendering

    private async render(session: Session, force = false, refreshResources = false, reuseNativeFrame = false): Promise<void> {
        if (session.disposed) { return; }
        if (session.busy) {
            session.queued = true;
            session.refreshResources ||= refreshResources;
            // The frame in `finally` re-renders without `force`; without this a settings change
            // that lands mid-render would wait out the throttle for no reason.
            session.queuedForce ||= force;
            return;
        }
        // Throttle: holding an arrow key changes the text every 30 ms and every render spawns
        // a Qt process; without throttling the CPU is saturated and the window stutters.
        const now = Date.now();
        const since = now - (session.lastRenderAt ?? 0);
        if (!force && since < RENDER_MIN_GAP_MS) {
            if (!session.renderTimer) {
                session.renderTimer = setTimeout(() => {
                    session.renderTimer = undefined;
                    void this.render(session, false, false, reuseNativeFrame);
                }, RENDER_MIN_GAP_MS - since);
            }
            return;
        }
        session.busy = true;
        session.lastRenderAt = now;
        // Snapshot: only changes that happened after this render started count as unsent
        const propsEpochAtStart = session.propsEpoch ?? 0;
        try {
            const doc = await vscode.workspace.openTextDocument(session.docUri);
            if (session.disposed) { return; }
            const text = doc.getText();
            if (this.rejectHuge(session, text.length)) {
                this.post(session, {
                    type: 'render',
                    payload: {
                        fileName: path.basename(session.docUri.fsPath), className: '',
                        rootClass: '', width: 0, height: 0, style: '', elapsedMs: 0,
                        dirty: false, png: '', widgets: [], customWidgets: {}, warnings: [],
                        // The error frame replaces the last good one in the webview: it has to
                        // carry the canvas colour and the grid, or the first frame of a broken
                        // form would show the defaults of the HTML instead of the settings.
                        canvasColor: configuredCanvasColor(session.docUri),
                        showGrid: session.showGrid
                            ?? configuredShowGrid(vscode.workspace.getConfiguration('qtDesigner', session.docUri)),
                        error: vscode.l10n.t('The file is {0} MB, over the limit. Parsing and rendering stopped to keep the editor responsive. Restore it with \"File: Revert File\" or git.', (text.length / 1048576).toFixed(1)),
                    } as RenderPayload,
                });
                return;
            }
            // The sequence number must be snapshotted together with this text: a render takes
            // hundreds of ms and the file may change meanwhile. Stamping an old frame with the
            // final number makes the client believe its local shift is on disk, so it drops it
            // and the picture jumps back.
            const nudgeSeqAtRead = session.appliedNudgeSeq;
            const dragSeqAtRead = session.appliedDragSeq;
            const { root, index } = this.parseDocument(session, text);
            const previewStyleAtStart = session.previewStyle;
            const { look, issues: lookIssues } = this.lookConfig(session);
            const lookKey = JSON.stringify({ look, overrides: session.overrides });
            const frame = session.nativeFrame;
            const cached = reuseNativeFrame && !refreshResources && frame?.text === text && frame.look === lookKey
                ? frame.output : undefined;
            const native = cached ?? await this.renderer.render(
                text, path.dirname(doc.uri.fsPath), index, { ...session.overrides }, look, { refreshResources });
            const decorate = native.ok && (index.spacers.size > 0 || session.draftSpacers.length > 0);
            const out = decorate ? { ...native, root: copyWidgetTree(native.root) } : native;
            // the user may have closed the tab during those hundreds of ms
            if (session.disposed || session.previewStyle !== previewStyleAtStart) { return; }
            if (session.queued && doc.getText() !== text) { return; }
            session.index = index;
            session.nativeFrame = native.ok ? { text, look: lookKey, output: native } : undefined;
            session.output = out.ok ? out : undefined;
            if (out.availableStyles) { session.availableStyles = out.availableStyles; }

            const lines = new Map<string, number[]>();
            for (const w of [...index.ordered, ...[...index.spacers.values()].flat()]) {
                if (!w.name) { continue; }
                const arr = lines.get(w.name) ?? [];
                arr.push(w.line);
                lines.set(w.name, arr);
            }
            if (out.ok && (index.spacers.size || session.draftSpacers.length)) {
                attachSpacers(out.root, index, session.draftSpacers);
            }
            const drafts = new Set(session.draftSpacers.map((spacer) => spacer.name));
            session.flat = out.ok ? flatten(out.root, lines) : [];
            session.flatByPath = new Map(session.flat.map((f) => [f.path.join('.'), f]));
            // The renderer emits parents before their children. Match page owners through
            // the XML because Qt may insert internal stacks and scroll areas between them.
            const pagedWidgets = new Map<UiWidget['node'], number[]>();
            const layoutItemsByNode = new Map<UiWidget['node'], Map<UiWidget['node'], number>>();
            for (const f of session.flat) {
                const xml = this.uiWidgetFor(session, f.path);
                if (xml) {
                    if (f.pages) { pagedWidgets.set(xml.node, f.path); }
                    if (xml.parent && !xml.inLayout) {
                        f.pageOwner = pagedWidgets.get(xml.parent);
                    }
                    const parentClass = xml.parent?.attrs.class;
                    const managed = f.pageOwner !== undefined || f.page !== undefined
                        || (parentClass !== undefined && MANAGED_CHILD_CONTAINERS.has(parentClass));
                    f.inLayout = xml.inLayout || managed;
                    f.canReparent = !managed && !!xml.layoutItem
                        && (!xml.layout || trailingSpacerItem(xml.layout) !== xml.layoutItem);
                    f.alignable = f.path.length > 0 && !f.inLayout && !!xmlRect(xml);
                    const layout = xml.node.children.find((node) => node.tag === 'layout');
                    if (layout) {
                        f.laysOutChildren = true;
                        f.layoutClass = layout.attrs.class;
                        f.emptyLayout = !layout.children.some((node) => node.tag === 'item');
                        if (out.ok && isLayoutClass(layout.attrs.class)) {
                            const runtime = findWidget(out.root, f.path);
                            const rects = runtime?.layoutItemRects;
                            f.layoutTracks = runtime?.layoutTracks;
                            if (layout.attrs.class === 'QGridLayout') { f.gridDimensions = gridDimensions(layout); }
                            const items = layout.children.filter((node) => node.tag === 'item');
                            const itemIndices = new Map(items.map((item, i) => [item, i]));
                            layoutItemsByNode.set(layout, itemIndices);
                            const trailing = trailingSpacerItem(layout);
                            if (trailing) { f.layoutTrailingIndex = itemIndices.get(trailing); }
                            f.layoutItems = items.map((item, i) => ({
                                ...layoutCell(item), rect: rects?.length === items.length ? rects[i] : undefined,
                            }));
                            f.layoutReverse = runtime?.properties.layoutDirection?.v.split('::').pop() === 'RightToLeft';
                        }
                    }
                    if (xml.layout && xml.layoutItem) {
                        f.layoutItemIndex = layoutItemsByNode.get(xml.layout)?.get(xml.layoutItem);
                        const owner = session.flatByPath.get(f.path.slice(0, -1).join('.'));
                        const item = f.layoutItemIndex === undefined ? undefined : owner?.layoutItems?.[f.layoutItemIndex];
                        if (item) { item.rect = f.visible === false ? undefined : { x: f.x, y: f.y, w: f.w, h: f.h }; }
                    }
                    f.acceptsDrop = layout ? isLayoutClass(layout.attrs.class) : DROP_CONTAINERS.has(f.cls);
                }
                // The test is not the name prefix: some internal widgets are called
                // qt_tabwidget_stackedwidget, others have no objectName at all
                // (QComboBoxPrivateContainer / QScrollBar ...). The reliable test is:
                // **is it declared in the .ui file at all**.
                f.draftSpacer = !!f.spacer && !index.spacers.has(f.name) && drafts.has(f.name);
                f.internal = !f.name || (!f.draftSpacer && !(f.spacer ? index.spacers : index.widgets).has(f.name));
            }

            const warnings: string[] = [];
            if (out.ok) {
                const cw = Object.keys(out.customWidgets);
                if (cw.length > 0) {
                    warnings.push(vscode.l10n.t('Custom widgets are rendered as their base class: {0}', cw.map((c) => `${c} -> ${out.customWidgets[c]}`).join(', ')));
                }
            }

            const cfg = vscode.workspace.getConfiguration('qtDesigner', session.docUri);
            const gridSize = session.gridSize ?? configuredGridSize(cfg);
            // The degrade note belongs in the output panel (it used to sit in the corner, too noisy)
            const warnKey = warnings.join('|');
            if (warnKey && warnKey !== session.lastWarnKey) {
                session.lastWarnKey = warnKey;
                this.log.appendLine(`[degrade] ${warnings.join('；')}`);
            }

            // Problems of the global style sheet setting: the look level ones (missing file,
            // unwritable inline sheet) plus what the helper found in the sheet itself. They never
            // fail the render - the preview shows them in a strip, the log keeps the last set.
            const styleSheetWarnings = [...lookIssues, ...(out.ok ? out.styleSheetIssues ?? [] : [])]
                .map(styleSheetWarningText);
            // Settings only the *running* Qt can judge: a style/palette name it does not
            // know, and a qmakePath the detection fell back from (silent until now). They
            // join this same array and strip, so the QSS contract above stays untouched.
            // The font is deliberately not rejected: Qt substitutes unknown families through
            // aliases and fontconfig quietly, so only the picture would be honest here.
            if (out.ok) {
                styleSheetWarnings.push(...lookSettingWarnings({
                    // A toolbar pick is validated when it is made; only the plain setting
                    // can carry a bad name, and the pick must never be complained about.
                    style: session.previewStyle === undefined ? look.style : undefined,
                    paletteFrom: look.paletteFrom,
                    availableStyles: out.availableStyles ?? session.availableStyles,
                    appliedStyle: out.style,
                }));
                const qmakeNote = qmakeFallbackNote(configuredQmakePath(), this.renderer.qmakeInfo);
                if (qmakeNote) { styleSheetWarnings.push(qmakeNote); }
            }
            const sheetKey = styleSheetWarnings.join('|');
            if (sheetKey !== session.lastSheetWarnKey) {
                session.lastSheetWarnKey = sheetKey;
                if (sheetKey) {
                    this.log.appendLine(`[look] style sheet problems: ${styleSheetWarnings.join('；')}`);
                }
            }

            // Qt Designer selects the pasted group. Only the frame that carries the new text
            // can resolve the names, so a stale frame or the user's next click cannot win.
            const pasteSelection = this.resolvePasteSelection(session);
            const payload: RenderPayload = {
                gridSize,
                showGrid: session.showGrid ?? configuredShowGrid(cfg),
                // The canvas colour is pure CSS for the webview; it rides along so a reloaded
                // webview and a saved change both land on the same custom property.
                canvasColor: configuredCanvasColor(session.docUri),
                fileName: path.basename(doc.fileName),
                className: rootClassName(root),
                rootClass: out.ok ? out.root.class : '',
                declaredRootClass: out.ok ? out.root.declaredClass : undefined,
                width: out.size.w,
                height: out.size.h,
                style: out.style,
                configuredStyle: look.style ?? '',
                availableStyles: session.availableStyles,
                missingImageResources: out.missingImageResources,
                font: out.font,
                styleSheet: out.styleSheet,
                styleSheetWarnings,
                elapsedMs: out.elapsedMs,
                dirty: doc.isDirty,
                png: out.png,
                widgets: session.flat,
                error: out.ok ? undefined : out.error,
                customWidgets: out.customWidgets,
                warnings,
                nudgeSeq: nudgeSeqAtRead,
                dragSeq: dragSeqAtRead,
                pasteSelection,
            };
            session.renderedText = text;
            session.lastPayload = payload;
            if (!session.disposed) {
                try {
                    // the tab shows the file name only, no prefix (VS Code draws the dirty dot)
                    session.panel.title = payload.fileName;
                } catch { session.disposed = true; }
            }
            this.post(session, { type: 'render', payload });
            // The paste selection is a one-shot: a webview reload replays `lastPayload` and
            // must not select the pasted widgets again.
            if (payload.pasteSelection) {
                session.lastPayload = { ...payload, pasteSelection: undefined };
            }

            if (propsEpochAtStart > (session.propsEpochSent ?? 0)) {
                session.propsEpochSent = propsEpochAtStart;
                this.sendCurrentSelection(session);
            }
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            this.log.appendLine(`[render] failed: ${msg}`);
            const errorPayload: RenderPayload = {
                fileName: path.basename(session.docUri.fsPath), className: '', rootClass: '',
                width: 0, height: 0, style: '', elapsedMs: 0, dirty: false, png: '',
                // A failed frame is the only frame the webview may see: it must not fall back to
                // the defaults of the HTML, so the colour and the grid ride along here too.
                canvasColor: configuredCanvasColor(session.docUri),
                showGrid: session.showGrid
                    ?? configuredShowGrid(vscode.workspace.getConfiguration('qtDesigner', session.docUri)),
                widgets: [], error: msg, customWidgets: {}, warnings: [],
            };
            session.output = undefined;
            session.flat = [];
            session.flatByPath.clear();
            session.lastPayload = errorPayload;
            this.post(session, { type: 'render', payload: errorPayload });
        } finally {
            session.busy = false;
            if (session.queued) {
                const refresh = session.refreshResources === true;
                const forced = refresh || session.queuedForce === true;
                session.queued = false;
                session.refreshResources = false;
                session.queuedForce = false;
                void this.render(session, forced, refresh);
            }
        }
    }

    // ------------------------------------------------------------ interaction

    private uiWidgetFor(session: Session, pathArr: number[], index?: UiIndex): UiWidget | undefined {
        const flat = session.flatByPath.get(pathArr.join('.'));
        if (!flat || !flat.name) { return undefined; }
        const source = index ?? session.index;
        const list = (flat.spacer ? source.spacers : source.widgets).get(flat.name);
        if (!list || list.length === 0) { return undefined; }
        return list[Math.min(flat.nameIndex ?? 0, list.length - 1)];
    }

    private draftSpacerFor(session: Session, path: number[]): DraftSpacer | undefined {
        const flat = session.flatByPath.get(path.join('.'));
        return flat?.draftSpacer ? session.draftSpacers.find((spacer) => spacer.name === flat.name) : undefined;
    }

    private parseDocument(session: Session, text: string) {
        if (session.parsed?.text === text) { return session.parsed; }
        const root = parseXml(text);
        return session.parsed = { text, root, index: indexUi(root, text) };
    }

    /** XML offsets are only valid for the text they were parsed from. */
    private async freshIndex(session: Session): Promise<{
        doc: vscode.TextDocument; text: string; index: UiIndex;
    }> {
        const doc = await vscode.workspace.openTextDocument(session.docUri);
        const text = doc.getText();
        const { index } = this.parseDocument(session, text);
        return { doc, text, index };
    }

    /**
     * When the selected widget lives on another tab / page, switch the container to it.
     *
     * Walks up the path through every page container (QTabWidget / QStackedWidget / QToolBox),
     * checks which page the selection falls on and re-renders with an override when it differs.
     */
    private async syncContainerPages(session: Session, pathArr: number[]): Promise<void> {
        // Sync each selection only once: switching pages re-renders, and the client may send
        // "current selection" again - recomputing the page would drag a manual switch back.
        const selKey = pathArr.join('.');
        if (session.lastSyncedSel === selKey) { return; }
        session.lastSyncedSel = selKey;
        // The selected widget is already on screen in this frame (a canvas click can only hit
        // a visible widget), so there is nothing to switch. Without this check a widget on a
        // hidden page counts as "on another page" (overlapping geometry) and the view jumps.
        const self = session.flatByPath.get(pathArr.join('.'));
        if (self && self.visible !== false) { return; }
        let changed = false;
        for (let i = pathArr.length - 1; i >= 0; i--) {
            const ancestorPath = pathArr.slice(0, i);
            const xml = this.uiWidgetFor(session, ancestorPath);
            if (!xml || !xml.name) { continue; }
            if (xml.cls !== 'QTabWidget' && xml.cls !== 'QStackedWidget'
                && xml.cls !== 'QToolBox') { continue; }

            // The page number comes from the renderer (QStackedWidget::indexOf / QToolBox::indexOf).
            // The child index is not the page index: QUiLoader creates the objects in a different
            // order than insertWidget, and raise() moves the current page to the end of children().
            // The pages of a QTabWidget hide below the internal qt_tabwidget_stackedwidget.
            let pageWidget = session.flatByPath.get(pathArr.slice(0, i + 1).join('.'));
            if (pageWidget && pageWidget.page === undefined && i + 1 < pathArr.length) {
                pageWidget = session.flatByPath.get(pathArr.slice(0, i + 2).join('.'));
            }
            const idx = pageWidget ? pageWidget.page : undefined;
            if (idx === undefined) { continue; }
            const cur = this.currentPageOf(session, xml);
            if (cur === idx) { continue; }
            session.overrides[xml.name] = {
                ...(session.overrides[xml.name] ?? {}),
                currentIndex: idx,
            };
            changed = true;
        }
        // No re-entrancy lock: consecutive selections must let the last one win.
        // render() is serialized (busy/queued) and the overrides end up with the final value.
        if (changed) { await this.render(session, true); }
    }

    /** Page the container currently shows (preview override first, then currentIndex from the .ui) */
    private currentPageOf(session: Session, xml: UiWidget): number {
        const ov = session.overrides[xml.name]?.currentIndex;
        if (typeof ov === 'number') { return ov; }
        const p = xml.props.get('currentIndex');
        const n = p ? Number(p.value) : 0;
        return Number.isFinite(n) && n >= 0 ? n : 0;
    }

    /** Object names of the widgets of this form that can take focus (QLabel::buddy candidates) */
    private focusWidgetNames(session: Session): string[] {
        const out: string[] = [];
        const visit = (widget: HelperWidget): void => {
            const declared = session.index.widgets.has(widget.name) || session.index.spacers.has(widget.name);
            if (declared && widget.properties?.focusPolicy?.v !== 'Qt::NoFocus') { out.push(widget.name); }
            for (const child of widget.children ?? []) { visit(child); }
        };
        if (session.output) { visit(session.output.root); }
        return out;
    }

    /** Everything the typed editors need from the panel state */
    private propContext(session: Session, selectionCount: number, focusWidgets: string[]): PropRowContext {
        return {
            focusWidgets,
            catalogs: session.output?.catalogs,
            idBased: session.parsed?.root?.attrs.idbasedtr === 'true',
            paletteRecords: session.output?.paletteRecords,
            selectionCount,
        };
    }

    /** All property rows of one widget, with the typed editors applied */
    private propertyRowsFor(session: Session, pathArr: number[], widget: HelperWidget | undefined,
        xml: UiWidget | undefined, context: PropRowContext): PropRow[] {
        if (!widget) { return []; }
        return [...buildGridItemRows(xml), ...buildLayoutRows(widget, xml), ...buildPropRows(widget, xml, context),
            ...pagePropertyRows(this.pageFor(session, pathArr), session.index, widget)];
    }

    /**
     * `.ui` kind of a property. The typed editors dispatch on this, not on the row kind:
     * a cursor sub-row is `string` but its property is `cursorShape`.
     */
    private propertyKindFor(widget: HelperWidget | undefined, xml: UiWidget, prop: string): string {
        const runtime = widget?.properties?.[prop];
        const ui = (runtime?.designerAttribute ? xml.attrs : xml.props).get(prop);
        if (ui?.kind) { return ui.kind === 'cursor' ? 'cursorShape' : ui.kind; }
        if (runtime?.flag) { return 'set'; }
        return runtime ? kindForType(runtime.t, false) ?? '' : '';
    }

    /**
     * Validate one edit through the typed editors. `undefined` means no editor owns the
     * property and the caller keeps its own write path. Single and multi selection go
     * through here, so both reject exactly the same values.
     */
    private inspectorEditFor(session: Session, xml: UiWidget, widget: HelperWidget | undefined, prop: string,
        field: unknown, value: string): { kind: string; value: string } | { error: string } | undefined {
        const runtime = widget?.properties?.[prop];
        return inspectorEdit({
            prop,
            kind: this.propertyKindFor(widget, xml, prop),
            field: typeof field === 'string' ? field : undefined,
            value,
            property: (runtime?.designerAttribute ? xml.attrs : xml.props).get(prop),
            widget,
            catalogs: session.output?.catalogs,
        });
    }

    private sendCurrentSelection(session: Session): void {
        if (session.selection.length > 1) {
            this.sendMultiSelection(session, session.selection);
        } else if (session.selectedPath) {
            this.sendSelection(session, session.selectedPath);
        }
    }

    private sendSelection(session: Session, pathArr: number[]): void {
        if (session.disposed || !session.output) { return; }
        const widget = findWidget(session.output.root, pathArr);
        if (!widget) { return; }
        const xml = this.uiWidgetFor(session, pathArr);
        const props = this.propertyRowsFor(session, pathArr, widget, xml,
            this.propContext(session, 1, this.focusWidgetNames(session)));
        const docked = props.find((row) => row.name === 'docked');
        if (docked && xml && this.dockMainWindow(session.index, xml)) {
            docked.editable = true;
            docked.disabled = false;
        }
        if (this.draftSpacerFor(session, pathArr)) {
            const sizeHint = props.find((row) => row.name === 'sizeHint');
            if (sizeHint) { sizeHint.editable = true; }
        }
        this.post(session, {
            type: 'select',
            selectionEpoch: session.selectionEpoch,
            payload: {
                path: pathArr,
                info: {
                    name: widget.name,
                    cls: widget.class,
                    declaredClass: widget.declaredClass,
                    line: session.flatByPath.get(pathArr.join('.'))?.line,
                    geometry: widget.geometry,
                    sizeHint: widget.sizeHint,
                },
                props,
                items: this.itemsOf(widget, xml),
                itemMatrix: xml && itemMatrix(xml, widget.class),
            },
        });
    }

    /** For the context menu / items dialog: the item list of a path (undefined for other widgets) */
    private itemsFor(session: Session, pathArr: number[]): { text: string }[] | undefined {
        const widget = session.output ? findWidget(session.output.root, pathArr) : undefined;
        if (!widget) { return undefined; }
        return this.itemsOf(widget, this.uiWidgetFor(session, pathArr));
    }

    private itemMatrixFor(session: Session, pathArr: number[]) {
        const xml = this.uiWidgetFor(session, pathArr);
        const widget = session.output && findWidget(session.output.root, pathArr);
        return xml && widget ? itemMatrix(xml, widget.class) : undefined;
    }

    /** Items of a list widget (QComboBox / QListWidget), undefined for everything else */
    private itemsOf(widget: HelperWidget, xml?: UiWidget): { text: string }[] | undefined {
        if (!ITEM_CLASSES.has(widget.class) || !xml) { return undefined; }
        return listItems(xml).map((it) => ({ text: it.text }));
    }

    /** Add / remove / reorder the items from the properties panel */
    private async applyItemOp(session: Session, msg: Record<string, unknown>): Promise<void> {
        const p = msg.path as number[] | undefined;
        const op = String(msg.op ?? '');
        if (!Array.isArray(p)) { return; }
        const { text, index } = await this.freshIndex(session);
        const xml = this.uiWidgetFor(session, p, index);
        if (!xml) { return; }

        let result;
        if (op === 'matrix') {
            const widget = session.output && findWidget(session.output.root, p);
            if (!widget || xml.name !== msg.widgetName) { return; }
            result = editItemMatrix(text, xml, widget.class, String(msg.action ?? ''),
                msg.itemPath as number[], Number(msg.column), String(msg.text ?? ''));
            if (result.text === undefined && !result.error) { return; }
        } else if (op === 'text') {
            result = setItemText(text, xml, Number(msg.index ?? 0), String(msg.text ?? ''));
        } else if (op === 'add') {
            result = addItem(text, xml, String(msg.text ?? ''));
        } else if (op === 'remove') {
            result = removeItem(text, xml, Number(msg.index ?? 0));
        } else if (op === 'move') {
            result = moveItem(text, xml, Number(msg.index ?? 0), Number(msg.to ?? 0));
        } else {
            return;
        }
        if (result.error || result.text === undefined) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: {0}',
                result.error ?? vscode.l10n.t('Failed to change the items')));
            return;
        }
        // The items changed, the properties panel has to be rebuilt (it shows the item list)
        session.propsEpoch = (session.propsEpoch ?? 0) + 1;
        if (!(await this.applyText(session, result.text, true, op === 'text' ? 'item:' + xml.name + ':' + msg.index : undefined, {
            baseText: text,
            allowTextResize: true,
        }))) {
            void vscode.window.showErrorMessage(
                vscode.l10n.t('Qt Designer: Failed to change the items'));
        }
    }

    private async onMessage(session: Session, msg: Record<string, unknown>): Promise<void> {
        if (session.disposed) { return; }
        const type = String(msg.type ?? '');
        switch (type) {
            case 'ready':
                this.log.appendLine('[webview] ready');
                // The webview just loaded. The postMessage sent while opening the panel very likely
                // arrived before the script was ready and was dropped, so resend the last result.
                if (session.lastPayload) {
                    this.post(session, {
                        type: 'render', payload: session.lastPayload,
                    });
                    this.sendCurrentSelection(session);
                } else if (!session.busy) {
                    await this.render(session);
                }
                break;
            case 'select': {
                const p = msg.path as number[] | undefined;
                if (!Array.isArray(p) || !session.flatByPath.has(p.join('.'))) { break; }
                // A selection the user made after a paste request wins over the pending paste
                session.pendingPaste = undefined;
                session.selectionEpoch = typeof msg.selectionEpoch === 'number' ? msg.selectionEpoch : undefined;
                session.selection = [p];
                session.selectedPath = p;
                this.updateSelectionContext(session);
                await this.syncContainerPages(session, p);
                if (session.selectedPath === p) { this.sendSelection(session, p); }
                break;
            }
            case 'reveal': {
                const p = msg.path as number[] | undefined;
                if (!Array.isArray(p)) { break; }
                const flat = session.flatByPath.get(p.join('.'));
                if (!flat || !flat.line) { break; }
                const doc = await vscode.workspace.openTextDocument(session.docUri);
                const editor = await vscode.window.showTextDocument(doc, {
                    viewColumn: session.column === vscode.ViewColumn.Beside
                        ? vscode.ViewColumn.One : session.column,
                    preserveFocus: false,
                });
                const pos = new vscode.Position(Math.max(0, flat.line - 1), 0);
                editor.selection = new vscode.Selection(pos, pos);
                editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
                break;
            }
            case 'setProp': {
                await this.enqueue(session, () => this.applyPropertyEdit(session, msg));
                break;
            }
            case 'openPalette': await this.openPalette(session, msg); break;
            case 'closePalette':
                if (session.inspectorDialog?.token === msg.token) { session.inspectorDialog = undefined; } break;
            case 'savePalette': await this.enqueue(session, () => this.savePalette(session, msg)); break;
            case 'paletteFile': {
                const draft = session.inspectorDialog;
                if (!draft || draft.token !== msg.token) { break; }
                const filters = { 'Qt Palette XML': ['xml'] };
                try {
                    if (msg.mode === 'load') {
                        const [uri] = await vscode.window.showOpenDialog({filters, canSelectMany:false}) ?? [];
                        if (!uri || session.inspectorDialog !== draft) { break; }
                        if ((await vscode.workspace.fs.stat(uri)).size > MAX_UI_BYTES) { throw new Error('Palette exceeds the form size limit'); }
                        const text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8').replace(/^\uFEFF?\s*<\?xml[^?]*\?>/,'').trim();
                        const root = parseXml(text,true);
                        if (root?.tag !== 'palette' || /<!DOCTYPE/i.test(text)) { throw new Error('Expected <palette>'); }
                        this.post(session,{type:'paletteLoaded',token:draft.token,value:text.slice(root.start,root.end)});
                    } else if (msg.mode === 'export' && typeof msg.value === 'string') {
                        const value = msg.value.trim() || '<palette/>';
                        if (value.length > MAX_UI_BYTES || parseXml(value,true)?.tag !== 'palette') { break; }
                        const uri = await vscode.window.showSaveDialog({filters});
                        if (uri && session.inspectorDialog === draft) { await vscode.workspace.fs.writeFile(uri,Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n'+value+'\n')); }
                    }
                } catch (e) { void vscode.window.showWarningMessage(vscode.l10n.t('Qt Designer: {0}',String(e))); }
                break;
            }
            case 'openRichTip': await this.openRichTip(session, msg); break;
            case 'closeRichTip':
                if (session.tipDraft?.token === msg.token) { session.tipDraft = undefined; } break;
            case 'saveRichTip': await this.enqueue(session, () => this.saveRichTip(session, msg)); break;
            case 'openStyleSheet':
                if (Array.isArray(msg.path)) { await this.openStyleSheet(session, msg.path); }
                break;
            case 'closeStyleSheet':
                if (session.styleDraft?.token === msg.token) { session.styleDraft = undefined; }
                break;
            case 'styleSheetResource': {
                const draft = session.styleDraft;
                if (!draft || draft.token !== msg.token) { break; }
                let url = '';
                try {
                    const { index } = await this.freshIndex(session);
                    const picked = await pickResource(session.docUri, index.qrcIncludes, () => this.openSessionResources(session));
                    if (picked?.qrc && session.styleDraft === draft) {
                        url = picked.image;
                        draft.bundles.set(url, picked.qrc);
                    }
                } finally {
                    this.post(session, { type: 'styleSheetResourceResult', token: draft.token, path: url });
                }
                break;
            }
            case 'saveStyleSheet':
                await this.enqueue(session, () => this.saveStyleSheet(session, msg));
                break;
            case 'chooseImage': {
                await this.choosePropertyImage(session, msg);
                break;
            }
            case 'itemOp': {
                await this.enqueue(session, () => this.applyItemOp(session, msg));
                break;
            }
            case 'align': {
                const paths = msg.paths as number[][] | undefined;
                const mode = String(msg.mode ?? '') as AlignMode;
                if (Array.isArray(paths)) {
                    await this.enqueue(session, () => this.alignWidgets(session, paths, mode));
                }
                break;
            }
            case 'selectMany': {
                const many = msg.paths as number[][] | undefined;
                if (Array.isArray(many)) {
                    // A selection the user made after a paste request wins over the pending paste
                    session.pendingPaste = undefined;
                    session.selectionEpoch = typeof msg.selectionEpoch === 'number' ? msg.selectionEpoch : undefined;
                    session.selection = many.filter((p) => session.flatByPath.has(p.join('.')));
                    session.selectedPath = undefined;
                    session.lastSyncedSel = undefined;
                    this.updateSelectionContext(session);
                    this.sendCurrentSelection(session);
                }
                break;
            }
            case 'setPropMany': {
                await this.enqueue(session, () => this.applyManyPropertyEdit(session, msg));
                break;
            }
            case 'resetProp': {
                await this.enqueue(session, () => this.resetPropertyRow(session, msg));
                break;
            }
            case 'dragCommit':
                await this.enqueue(session, async () => {
                    const changes = this.geometryChanges(msg);
                    const destination = Array.isArray(msg.destination) ? msg.destination as number[] : undefined;
                    const applied = await this.commitGeometry(session, changes, destination, msg.destinationName, msg.layoutSlot).catch((error) => {
                        this.log.appendLine('[drag] ' + String(error));
                        return false;
                    });
                    if (typeof msg.request !== 'number') { return; }
                    if (!applied) {
                        this.post(session, { type: 'dragRejected', request: msg.request });
                        return;
                    }
                    session.appliedDragSeq = msg.request;
                    if (destination) { session.propsEpoch = (session.propsEpoch ?? 0) + 1; }
                    if (session.timer) {
                        clearTimeout(session.timer);
                        session.timer = undefined;
                    }
                    await this.render(session, true, false, true);
                });
                break;
            case 'setCurrentIndex': {
                const pagePath = msg.path as number[] | undefined;
                if (Array.isArray(pagePath)) {
                    await this.switchPage(session, pagePath, Number(msg.index ?? 0));
                }
                break;
            }
            case 'dragCapture': {
                const resize = msg.resize === true;
                const image = await this.captureDrag(session, this.geometryChanges(msg), resize, msg.spriteOnly === true);
                if (image || resize) { this.post(session, { type: 'dragCapture', request: msg.request, ...image }); }
                break;
            }
            case 'undo':
                await this.enqueue(session, () => this.undo(session));
                break;
            case 'redo':
                await this.enqueue(session, () => this.redo(session));
                break;
            case 'nudge': {
                const np = msg.paths as number[][] | undefined;
                const dx = Number(msg.dx ?? 0);
                const dy = Number(msg.dy ?? 0);
                if (!Array.isArray(np)) { break; }
                // No "same direction within 12 ms" de-duplication here: while an arrow key is held
                // the browser auto-repeat can be faster than that window and everything would be
                // swallowed ("one press moves one step, holding does nothing"). While the webview
                // has focus the keybinding never fires, so the two paths cannot collide.
                await this.queueNudge(
                    session, np, dx, dy,
                    Number.isFinite(Number(msg.seq)) ? Number(msg.seq) : undefined);
                break;
            }
            case 'webviewError': {
                const errText = String(msg.message ?? '');
                const where = String(msg.where ?? '');
                this.log.appendLine(
                    `[webview] script error: ${errText} (${where})\n${String(msg.stack ?? '')}`);
                void vscode.window.showErrorMessage(
                    vscode.l10n.t('Qt Designer: Script error: {0}', errText));
                break;
            }
            case 'clearSelection': {
                session.pendingPaste = undefined;
                session.selectionEpoch = typeof msg.selectionEpoch === 'number' ? msg.selectionEpoch : undefined;
                session.selection = [];
                session.selectedPath = undefined;
                session.lastSyncedSel = undefined;
                session.propsEpochSent = session.propsEpoch ?? 0;
                this.updateSelectionContext(session);
                break;
            }
            case 'contextMenu': {
                const p = msg.path as number[] | undefined;
                if (!Array.isArray(p)) { break; }
                const paths = Array.isArray(msg.paths) ? (msg.paths as number[][]) : [p];
                const tab = typeof msg.tab === 'number' ? msg.tab : undefined;
                const clipboard = await vscode.env.clipboard.readText().then(text => !!readWidgetClipboard(text), () => false);
                // The action has to find this exact document again: the menu and its single undo
                // step are built from the text of the frame the user is looking at.
                session.menuSnapshot = session.renderedText;
                this.post(session, { type: 'menu', path: p, tab, items: this.menuFor(session, p, paths, tab, clipboard), request: msg.request });
                break;
            }
            case 'menuAction': {
                const id = String(msg.id ?? '');
                const p = msg.path as number[] | undefined;
                const paths = Array.isArray(msg.paths) ? (msg.paths as number[][]) : (Array.isArray(p) ? [p] : []);
                if ((id === 'cut' || id === 'copy' || id === 'paste') && Array.isArray(p) && msg.tab === undefined) {
                    // Paste carries the mouse position in form coordinates (Qt Designer pastes at
                    // the cursor) and the client's selection epoch, so the paste selection cannot
                    // be overridden by an older frame or a click that happened before it.
                    const raw = id === 'paste' && msg.point && typeof msg.point === 'object'
                        ? msg.point as { x?: unknown; y?: unknown } : undefined;
                    const point = raw ? { x: Number(raw.x), y: Number(raw.y) } : undefined;
                    const selectionEpoch = typeof msg.selectionEpoch === 'number' ? msg.selectionEpoch : undefined;
                    await this.enqueue(session, () => this.editClipboard(session, id, p, paths, { point, selectionEpoch }));
                } else if (id.startsWith('designer:') && Array.isArray(p) && msg.tab === undefined) {
                    await this.enqueue(session, () => this.editDesignerAction(session, id, paths.length ? paths : [p]));
                } else if (Array.isArray(p) && msg.tab === undefined && (id.startsWith('morph:')
                    || id.startsWith('promote:') || id === 'promoteCustom' || id === 'demote')) {
                    // Qt Designer's "Change into" and "Promote to": the id carries a class name,
                    // so only a plain C++ identifier gets through, and the action re-checks the
                    // class against the document it is about to write.
                    const target = paths.length ? paths : [p];
                    if (id.startsWith('morph:') && PROMOTION_CLASS.test(id.slice(6))) {
                        await this.enqueue(session, () => this.morphSelection(session, id.slice(6), target));
                    } else if (id === 'demote') {
                        await this.enqueue(session, () => this.demoteSelection(session, target));
                    } else if (id === 'promoteCustom') {
                        await this.promoteDialog(session, target);
                    } else if (id.startsWith('promote:') && PROMOTION_CLASS.test(id.slice(8))) {
                        await this.enqueue(session, () => this.promoteSelection(session, id.slice(8), target));
                    }
                } else if (id === 'editStyleSheet' && Array.isArray(p) && paths.length <= 1 && msg.tab === undefined) {
                    await this.openStyleSheet(session, p);
                } else if (id === 'delete') {
                    await this.enqueue(session, () => this.deleteWidgets(session, paths));
                } else if (Array.isArray(p) && (id === 'appendPage' || id === 'insertPageBefore'
                    || id === 'insertPageAfter' || id === 'deletePage'
                    || id === 'movePageEarlier' || id === 'movePageLater')) {
                    const tab = typeof msg.tab === 'number' ? msg.tab : undefined;
                    await this.enqueue(session, () => this.editPages(session, p, id, tab));
                } else if (Array.isArray(p) && (id === 'addGridRow' || id === 'addGridColumn')) {
                    await this.enqueue(session, () => this.addGridTrack(session, p, id === 'addGridRow' ? 'row' : 'column'));
                } else if (Array.isArray(p) && (id === 'breakLayout' || isLayoutClass(id))) {
                    await this.enqueue(session, () => this.editLayout(session, p, paths, id));
                } else if (id === 'bringToFront' || id === 'sendToBack') {
                    await this.enqueue(session, () => this.restackWidgets(session, paths, id === 'bringToFront'));
                } else if (id === 'editText' && Array.isArray(p)) {
                    this.beginTextEdit(session, p, typeof msg.tab === 'number' ? msg.tab : undefined);
                } else if (id === 'editItems' && Array.isArray(p)) {
                    // The dialog is drawn inside the webview: send the current items along
                    this.post(session, {
                        type: 'itemsDialog', path: p, items: this.itemsFor(session, p) ?? [],
                        itemMatrix: this.itemMatrixFor(session, p),
                    });
                } else if (id === 'reveal' && Array.isArray(p)) {
                    await this.revealWidget(session, p);
                }
                break;
            }
            case 'palettePreview': {
                const cls = String(msg.cls ?? '');
                const defaults = Array.isArray(msg.defaults)
                    ? msg.defaults as [string, string, string][] : undefined;
                const preview = await this.palettePreview(session, cls, defaults);
                if (preview) { this.post(session, { type: 'palettePreview', request: msg.request, ...preview }); }
                break;
            }
            case 'addWidget': {
                const cls = String(msg.cls ?? '');
                if (cls) {
                    await this.enqueue(session, () => this.addWidget(session, cls, {
                        path: Array.isArray(msg.path) ? (msg.path as number[]) : undefined,
                        x: Number.isFinite(Number(msg.x)) ? Number(msg.x) : undefined,
                        y: Number.isFinite(Number(msg.y)) ? Number(msg.y) : undefined,
                        exactPosition: msg.exactPosition === true,
                        name: typeof msg.name === 'string' ? msg.name : undefined,
                        layoutSlot: msg.layoutSlot,
                        defaults: Array.isArray(msg.defaults)
                            ? msg.defaults as [string, string, string][] : undefined,
                    }));
                }
                break;
            }
            case 'deleteWidget': {
                const paths = msg.paths as number[][] | undefined;
                if (Array.isArray(paths)) {
                    await this.enqueue(session, () => this.deleteWidgets(session, paths));
                }
                break;
            }
            case 'editText': {
                const p = msg.path as number[] | undefined;
                const tab = Number.isFinite(Number(msg.tab)) ? Number(msg.tab) : undefined;
                if (Array.isArray(p)) {
                    // A list widget has no editable text: double-click means "edit items"
                    const items = this.itemsFor(session, p);
                    const matrix = this.itemMatrixFor(session, p);
                    if ((items || matrix) && !this.textTargetFor(session, p, tab)) {
                        this.post(session, { type: 'itemsDialog', path: p, items: items ?? [], itemMatrix: matrix });
                    } else {
                        this.beginTextEdit(session, p, tab);
                    }
                }
                break;
            }
            case 'setGridVisibility': {
                if (typeof msg.visible !== 'boolean') { break; }
                session.showGrid = msg.visible;
                if (session.lastPayload) { session.lastPayload.showGrid = msg.visible; }
                this.post(session, { type: 'gridVisibility', showGrid: msg.visible });
                break;
            }
            case 'setPreviewStyle': {
                if (typeof msg.style !== 'string') { break; }
                const requested = msg.style.toLowerCase();
                const style = session.availableStyles?.find((name) => name.toLowerCase() === requested);
                if (!style && msg.style !== '') { break; }
                session.previewStyle = style ?? '';
                await this.render(session, true);
                break;
            }
            case 'setGridSize': {
                const size = Math.round(Number(msg.size ?? 0));
                if (!Number.isFinite(size) || size < 1 || size > 200) { break; }
                session.gridSize = size;
                if (session.lastPayload) { session.lastPayload.gridSize = size; }
                this.post(session, { type: 'gridSize', gridSize: size });
                break;
            }
            case 'openResources':
                await this.openSessionResources(session);
                break;
            case 'refresh':
                // Explicit refresh also picks up edits to assets referenced by QRC files.
                await this.render(session, true, true);
                break;
            default:
                break;
        }
    }

    /** Multi-selection: the editable properties shared by all selected widgets */
    private sendMultiSelection(session: Session, paths: number[][]): void {
        if (session.disposed || !session.output || paths.length === 0) { return; }
        const widgets: HelperWidget[] = [];
        const xmls: (UiWidget | undefined)[] = [];
        for (const p of paths) {
            const w = findWidget(session.output.root, p);
            if (!w) { continue; }
            widgets.push(w);
            xmls.push(this.uiWidgetFor(session, p));
        }
        if (widgets.length === 0) { return; }

        let common = new Set(Object.keys(widgets[0].properties ?? {}));
        for (const w of widgets.slice(1)) {
            const keys = new Set(Object.keys(w.properties ?? {}));
            common = new Set([...common].filter((k) => keys.has(k)));
        }

        // Index the property table of every widget by name once, it is queried repeatedly
        const focusWidgets = this.focusWidgetNames(session);
        const context = this.propContext(session, widgets.length, focusWidgets);
        const perWidget = widgets.map((w, i) => {
            const m = new Map<string, PropRow>();
            for (const r of buildPropRows(w, xmls[i], context)) { m.set(r.name, r); }
            return m;
        });

        // Keep the single-selection order (objectName first, common properties by COMMON_RANK,
        // the rest by declaration order) and only keep properties every widget has.
        // It used to be [...common].sort(), which made the multi-selection table alphabetical.
        const rows: PropRow[] = [];
        for (const base of perWidget[0].values()) {
            if (base.name === 'docked' || base.name === 'dockWidgetArea') { continue; }
            if ((!base.editable && !base.expandable && !base.disabled) || !common.has(base.parent ?? base.name)) { continue; }
            const per = perWidget.map((m) => m.get(base.name));
            if (per.some((r) => !r || (!r.editable && !r.expandable && !r.disabled))) { continue; }
            const values = new Set(per.map((r) => r!.value));
            const disabled = per.some((row) => row?.disabled);
            const row: PropRow = {
                ...base,
                // A form requires unique names even when a selection shares the other fields.
                editable: base.name !== 'objectName' && base.editable && !disabled,
                disabled,
                declared: undefined,
                declaringClass: per.every((row) => row?.declaringClass === base.declaringClass)
                    ? base.declaringClass : undefined,
                value: values.size === 1 ? base.value : '',
                mixed: values.size > 1,
                modified: per.some((row) => row?.modified),
                resettable: !disabled && per.some((row) => row?.resettable),
                // A typed editor may only claim the row when it claims it on every widget.
                editor: per.every((entry) => entry?.editor === base.editor) ? base.editor : undefined,
                editorDialog: per.every((entry) => entry?.editorDialog === base.editorDialog)
                    ? base.editorDialog : undefined,
            };
            row.propSig = inspectorRowSig(row);
            rows.push(row);
        }

        const parents = new Set(rows.filter((row) => row.parent).map((row) => row.parent));
        const hasDrafts = paths.some((path) => !!this.draftSpacerFor(session, path));
        this.post(session, {
            type: 'selectMany',
            selectionEpoch: session.selectionEpoch,
            payload: { paths, count: widgets.length, props: hasDrafts ? [] : rows.filter((row) => !row.expandable || parents.has(row.name)) },
        });
    }

    /** Multi-selection: change the same property on all of them (one write, one undo step) */
    private async applyManyPropertyEdit(session: Session, msg: Record<string, unknown>): Promise<void> {
        const paths = msg.paths as number[][] | undefined;
        const prop = String(msg.prop ?? '');
        const kind = String(msg.kind ?? '');
        const value = String(msg.value ?? '');
        if (!Array.isArray(paths) || !prop || prop === 'objectName' || paths.some((p) => this.draftSpacerFor(session, p))) { return; }
        if (await this.structuredEdit(session, paths, msg)) { return; }

        const axis = prop === 'alignment' && (msg.axis === 'h' || msg.axis === 'v') ? msg.axis : undefined;
        if (axis && !(axis === 'h' ? ALIGN_H : ALIGN_V).includes(value)) { return; }
        const { text, index } = await this.freshIndex(session);
        const edits: PropEdit[] = [];
        for (const p of paths) {
            const xml = this.uiWidgetFor(session, p, index);
            if (axis) {
                const runtime = session.output && findWidget(session.output.root, p)?.properties?.alignment;
                if (!xml || runtime?.t !== 'Qt::Alignment') { return; }
                const current = xml.props.get('alignment')?.value ?? runtime.v;
                edits.push({ widget: xml, prop, kind: 'set', value: replaceAlignmentAxis(current, axis, value) });
                continue;
            }
            if (!xml) { continue; }
            const runtime = session.output ? findWidget(session.output.root, p) : undefined;
            // A typed editor (cursor / locale, flags, numbers) owns the whole property: it
            // validates the picked value and returns the complete element to write, for every
            // widget of the selection - the same path a single edit takes.
            if (isUnwritableProp(runtime, prop, !!geometryEditFor(xml, prop, value)) || runtime?.properties?.[prop]?.designerEnabled === false) { return; }
            const typed = GEOMETRY_FIELDS[prop] === undefined ? this.inspectorEditFor(session, xml, runtime, prop, msg.field, value) : undefined;
            if (typed && 'error' in typed) {
                void vscode.window.showWarningMessage(vscode.l10n.t('Qt Designer: {0}', typed.error));
                return;
            }
            if (typed) {
                edits.push({
                    widget: xml, prop, kind: typed.kind, value: typed.value,
                    attribute: runtime?.properties?.[prop]?.designerAttribute,
                });
                continue;
            }
            if (typeof msg.field === 'string') {
                const compound = this.compoundEdit(session, p, xml, prop, msg.field, value);
                if (!compound) {
                    void vscode.window.showWarningMessage(
                        vscode.l10n.t('Qt Designer: The selection has a property that cannot be edited'));
                    return;
                }
                edits.push(compound);
                continue;
            }
            // x/y/width/height are derived from geometry, each one becomes a new rect
            const geo = geometryEditFor(xml, prop, value);
            if (isUnwritableProp(runtime, prop, !!geo)) {
                void vscode.window.showWarningMessage(vscode.l10n.t(
                    'Qt Designer: {0} is a read-only Qt property and cannot be stored in the .ui file',
                    prop));
                return;
            }
            edits.push(geo
                ? { widget: xml, prop: 'geometry', kind: 'rect', value: geo }
                : { widget: xml, prop, kind, value, attribute: runtime?.properties?.[prop]?.designerAttribute });
        }
        if (edits.length === 0) { return; }

        const applied = prop === 'orientation'
            ? this.applyOrientationEdit(session, text, index, paths, value)
            : applyPropEdits(text, edits);
        if (applied.error || applied.text === undefined) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: {0}',
                applied.error ?? vscode.l10n.t('Batch edit failed')));
            return;
        }
        session.propsEpoch = (session.propsEpoch ?? 0) + 1;
        if (!(await this.applyText(session, applied.text, true, `many:${prop}:${axis ?? msg.field ?? ''}`, {
            baseText: text,
        }))) {
            void vscode.window.showErrorMessage(
                vscode.l10n.t('Qt Designer: Failed to write the batch edit'));
        }
        this.log.appendLine(`[setPropMany] ${prop}=${value} x ${edits.length} widgets`);
    }

    private designerTargets(session: Session, paths: number[][], index = session.index): DesignerTarget[] {
        const result: DesignerTarget[] = [];
        if (!session.output) { return result; }
        for (const p of paths) {
            if (!Array.isArray(p) || !p.every(Number.isInteger)) { return []; }
            const xml = this.uiWidgetFor(session, p, index);
            const runtime = findWidget(session.output.root, p);
            if (!xml || !runtime || xml.node.tag !== 'widget' || this.draftSpacerFor(session, p)) { return []; }
            if (!result.some((t) => t.xml === xml)) { result.push({ xml, runtime }); }
        }
        return result;
    }

    private async editDesignerAction(session: Session, id: string, paths: number[][]): Promise<void> {
        const { text, index, doc } = await this.freshIndex(session);
        const targets = this.designerTargets(session, paths, index);
        if (!targets.length || !designerMenuItems(targets).some((item) => item.id === id && item.enabled)) { return; }
        if (id === DESIGNER_TOOL_TIP || id === DESIGNER_WHATS_THIS) {
            const prop = id === DESIGNER_TOOL_TIP ? 'toolTip' : 'whatsThis';
            await this.openRichTip(session, { paths, prop }, { text, index });
            return;
        }
        const result = await runDesignerAction(id, text, index, targets);
        if (!result || session.disposed) { return; }
        if (result.error) { void vscode.window.showWarningMessage(result.error); return; }
        if (result.text === undefined || result.text === text) { return; }
        if (result.renamedTo && doc.getText() === text) {
            await this.applyPropertyEdit(session, { path: paths[0], prop: 'objectName', kind: 'string',
                widgetName: targets[0].xml.name, value: result.renamedTo });
            return;
        }
        session.propsEpoch = (session.propsEpoch ?? 0) + 1;
        session.fastRender = true;
        await this.applyText(session, result.text, true, undefined, { baseText: text, allowTextResize: true });
    }

    /**
     * The selection a morph / promote / restore write may touch, checked against the document
     * that is current when the write happens: every path is a declared `<widget>` of one and the
     * same class, none of them the form root, a design-time spacer, a layout, a Designer
     * internal, or a class Qt Designer refuses to promote (the blacklist above).
     *
     * A *container* that holds a layout (a QGroupBox with a QVBoxLayout, a QWidget with a form
     * layout) is an ordinary widget and keeps its menus: only the `<layout>` element itself is a
     * layout, and clipboardSelection already refuses it through `node.tag !== 'widget'`. Filtering
     * on `flat.layoutClass` here used to hide "Change into" / "Promote to" for exactly those
     * containers.
     */
    private promotionTargets(session: Session, paths: number[][], index = session.index) {
        if (!paths.length) { return undefined; }
        const selected = this.clipboardSelection(session, paths, index);
        if (selected.size !== paths.length) { return undefined; }
        const widgets: UiWidget[] = [];
        let cls: string | undefined;
        for (const [widget, flat] of selected) {
            if (!flat.path.length || flat.internal || flat.draftSpacer || flat.spacer
                || !isPromotableClass(widget.cls)) { return undefined; }
            if (cls !== undefined && cls !== widget.cls) { return undefined; }
            cls = widget.cls;
            widgets.push(widget);
        }
        return cls === undefined ? undefined
            : { widgets, cls, names: widgets.map((widget) => widget.name) };
    }

    /** The `<customwidget>` definitions of the text a class action is about to write. */
    private promotionsOf(session: Session, text: string): WidgetPromotion[] {
        const root = parseXml(text);
        return root ? widgetPromotions(root) : [];
    }

    /**
     * The "Change into" and "Promote to" group of Qt Designer's widget task menu, right below the
     * task entries. A widget that is promoted already only gets "Go to base class", a plain
     * widget only the two submenus. The tab pseudo selection never gets them.
     */
    private classMenuGroup(session: Session, pathArr: number[], paths: number[][], tab?: number): MenuItem[] {
        if (tab !== undefined) { return []; }
        const selection = paths.length ? paths : [pathArr];
        const group = this.promotionTargets(session, selection);
        if (!group) { return []; }
        const custom = Object.entries(session.index.customWidgets);
        const promoted = custom.find(([name]) => name === group.cls);
        if (promoted) {
            return [{ id: 'demote', label: vscode.l10n.t('Go to base class ({0})', promoted[1]), enabled: true }];
        }
        const out: MenuItem[] = [];
        if (selection.length === 1) {
            const morph = morphMenuItems(group.cls, pageCountOf(group.widgets[0]));
            if (morph.length) {
                out.push({ id: 'morphMenu', label: vscode.l10n.t('Change into'), enabled: true, items: morph });
            }
        }
        // Only a custom widget whose <extends> names exactly the selected class can take it over
        const targets = custom.filter(([name, base]) => base === group.cls && isPromotableClass(name))
            .map(([name]) => ({ id: 'promote:' + name, label: name, enabled: true }));
        out.push({
            id: 'promoteMenu', label: vscode.l10n.t('Promote to'), enabled: true,
            items: [...targets,
                ...(targets.length ? [{ id: 'sep', label: '', enabled: false, sep: true } as MenuItem] : []),
                { id: 'promoteCustom', label: vscode.l10n.t('Promote to…'), enabled: true }],
        });
        return out;
    }

    /** The menu was opened on a selection this document does not have any more. */
    private staleClassMenu(session: Session): void {
        void vscode.window.showWarningMessage(vscode.l10n.t(
            'The form changed. Open the context menu again.'));
        void this.render(session, true);
    }

    /**
     * One write for morph / promote / restore. A morph drops the properties the new class does
     * not know, so the text shrinks on purpose: guarded by the base text of the frame the menu
     * was opened on, and the result has to be valid .ui XML holding every selected widget.
     */
    private async applyClassEdit(session: Session, base: string, result: EditResult,
        names: string[], failure: string): Promise<boolean> {
        if (result.text === undefined) {
            void vscode.window.showWarningMessage(vscode.l10n.t('Qt Designer: {0}', result.error ?? failure));
            return false;
        }
        if (result.text === base) { return false; }
        const edited = indexUi(parseXml(result.text));
        if (names.some((name) => !edited.widgets.has(name))) {
            this.log.appendLine('[guard] refused the class edit: the result is no longer valid .ui XML');
            void vscode.window.showErrorMessage(vscode.l10n.t(
                'Qt Designer: The result of the change looks wrong, aborted (see the output panel)'));
            return false;
        }
        session.propsEpoch = (session.propsEpoch ?? 0) + 1;
        session.fastRender = true;
        return this.applyText(session, result.text, true, undefined,
            { baseText: base, allowShrink: true, allowTextResize: true });
    }

    /**
     * The document the context menu was drawn on must still be current when its action runs: the
     * menu, the promotion definition and the undo step all come from that one text. A change in
     * between — typed text, another edit, a late answer from an input dialog — is refused
     * instead of written over.
     */
    private promotionSnapshot(session: Session, text: string): boolean {
        if (text === session.menuSnapshot) { return true; }
        this.staleClassMenu(session);
        return false;
    }

    /** "Change into": morph the single selected widget into another Qt class. */
    private async morphSelection(session: Session, to: string, paths: number[][]): Promise<void> {
        const { text, index } = await this.freshIndex(session);
        if (!this.promotionSnapshot(session, text)) { return; }
        const selection = paths.length === 1 ? this.promotionTargets(session, paths, index) : undefined;
        const widget = selection?.widgets[0];
        if (!selection || !widget || to === selection.cls
            || !morphWidgetCandidates(selection.cls, pageCountOf(widget)).includes(to)) {
            this.staleClassMenu(session); return;
        }
        await this.applyClassEdit(session, text, morphWidget(text, widget, to), selection.names,
            vscode.l10n.t('Failed to change the widget into {0}', to));
    }

    /** "Go to base class": drop the promotion of every selected widget. */
    private async demoteSelection(session: Session, paths: number[][]): Promise<void> {
        const { text, index } = await this.freshIndex(session);
        if (!this.promotionSnapshot(session, text)) { return; }
        const selection = this.promotionTargets(session, paths, index);
        const promotion = selection
            ? this.promotionsOf(session, text)
                .find((item) => item.cls === selection.cls) : undefined;
        if (!selection || !promotion) { this.staleClassMenu(session); return; }
        await this.applyClassEdit(session, text, demoteWidgets(text, selection.widgets), selection.names,
            vscode.l10n.t('Failed to restore the base class'));
    }

    /** "Promote to" a custom widget the form declares already; <extends> must name this class. */
    private async promoteSelection(session: Session, cls: string, paths: number[][]): Promise<void> {
        const { text, index } = await this.freshIndex(session);
        if (!this.promotionSnapshot(session, text)) { return; }
        const selection = this.promotionTargets(session, paths, index);
        if (!selection) { this.staleClassMenu(session); return; }
        const found = this.promotionsOf(session, text)
            .find((item) => item.cls === cls);
        if (!found) {
            void vscode.window.showWarningMessage(vscode.l10n.t('Qt Designer: {0}',
                vscode.l10n.t('{0} is no custom widget of this form', cls)));
            return;
        }
        // a hand-made menu id must not promote to a class that extends another base class
        if (found.base !== selection.cls) {
            void vscode.window.showWarningMessage(vscode.l10n.t('Qt Designer: {0}',
                vscode.l10n.t('{0} does not extend {1}', cls, selection.cls)));
            return;
        }
        await this.applyClassEdit(session, text,
            promoteWidgets(text, selection.widgets, found), selection.names,
            vscode.l10n.t('Failed to promote the widget'));
    }

    /**
     * "Promote to…": Qt Designer's promotion dialog as the input boxes VS Code offers. Esc or an
     * empty answer at any step writes nothing; the answers are checked again against the document
     * that is current when the write happens, so a change during the dialogs is never overwritten.
     */
    private async promoteDialog(session: Session, paths: number[][]): Promise<void> {
        const { index } = await this.freshIndex(session);
        const opened = this.promotionTargets(session, paths, index);
        if (!opened) { this.staleClassMenu(session); return; }
        const base = opened.cls;
        const qtClasses = new Set(paletteGroups().flatMap(([, entries]) => entries.map((e) => e.cls)));
        const typed = await vscode.window.showInputBox({
            prompt: vscode.l10n.t('Class name'), placeHolder: 'My' + base,
            validateInput: (value) => promotionClassError(value ?? '', base,
                Object.keys(session.index.customWidgets), qtClasses),
        });
        if (!typed || session.disposed) { return; }
        const header = await vscode.window.showInputBox({
            prompt: vscode.l10n.t('Header file'), value: typed.trim() + '.h',
            validateInput: (value) => promotionHeaderError(value ?? ''),
        });
        if (!header || session.disposed) { return; }
        const scope = await vscode.window.showQuickPick([
            { label: vscode.l10n.t('Local include'), detail: '"' + header.trim() + '"', global: false },
            { label: vscode.l10n.t('Global include'), detail: '<' + header.trim() + '>', global: true },
        ], { title: vscode.l10n.t('Include mode'), placeHolder: vscode.l10n.t('How the header is included') });
        if (!scope || session.disposed) { return; }
        const cls = typed.trim();
        const headerFile = header.trim();
        const global = scope.global === true;
        await this.enqueue(session, async () => {
            const { text, index: fresh } = await this.freshIndex(session);
            if (!this.promotionSnapshot(session, text)) { return; }
            const selection = this.promotionTargets(session, paths, fresh);
            if (!selection || selection.cls !== base) { this.staleClassMenu(session); return; }
            const custom = this.promotionsOf(session, text);
            const error = promotionClassError(cls, base, custom.map((item) => item.cls), qtClasses)
                ?? promotionHeaderError(headerFile);
            if (error) {
                void vscode.window.showWarningMessage(vscode.l10n.t('Qt Designer: {0}', error));
                return;
            }
            // the same name may have been promoted to another base class in the meantime
            if (custom.some((item) => item.cls === cls && item.base !== base)) {
                void vscode.window.showWarningMessage(vscode.l10n.t('Qt Designer: {0}',
                    vscode.l10n.t('{0} does not extend {1}', cls, base)));
                return;
            }
            await this.applyClassEdit(session, text, promoteWidgets(text, selection.widgets,
                { cls, base, header: headerFile, global }), selection.names,
                vscode.l10n.t('Failed to promote the widget'));
        });
    }

    private async openPalette(session: Session, msg: Record<string, unknown>): Promise<void> {
        const p = msg.path;
        if (!session.output || !Array.isArray(p) || !p.every(Number.isInteger)) { return; }
        const { text, index } = await this.freshIndex(session);
        const xml = this.uiWidgetFor(session, p, index), widget = findWidget(session.output.root, p);
        if (!xml || !widget || (msg.widgetName !== undefined && msg.widgetName !== xml.name)) { return; }
        const ctx = this.propContext(session, 1, []);
        const row = buildPropRows(widget, xml, ctx).find(r => r.name === msg.prop && r.kind === 'palette' && !r.disabled);
        if (!row) { return; }
        const req = inspectorDialogRequest(row, { ...ctx, selectionCount: 1, widget, xml });
        if (!req) { return; }
        const token = randomNonce();
        session.inspectorDialog = { token, type:'palette', name:row.name, prop:row.name, widgetName:xml.name,
            paths:[p], base:text, sig:inspectorRowSig(row) };
        this.post(session, { ...req.payload, type:'paletteDialog', token, name:xml.name, className:xml.cls,
            value:xml.props.get(row.name)?.rawValue ?? '' });
    }

    private async savePalette(session: Session, msg: Record<string, unknown>): Promise<void> {
        const draft = session.inspectorDialog;
        if (!draft || draft.token !== msg.token || typeof msg.value !== 'string') { return; }
        let ok = false;
        try {
            const { text, index } = await this.freshIndex(session);
            const xml = this.uiWidgetFor(session, draft.paths[0], index);
            if (!xml || session.inspectorDialog !== draft || inspectorDialogStale(draft, {text,widgetName:xml.name})) {
                void vscode.window.showWarningMessage(vscode.l10n.t('The form changed. Reopen the palette editor before saving.')); return;
            }
            const existing = xml.props.get(draft.prop);
            const result = draft.prop === 'palette' ? inspectorPaletteWrite(text, xml, msg.value)
                : msg.value.trim() ? setWidgetProperty(text, xml, draft.prop, 'palette', msg.value)
                : {text: existing ? resetProperty(text, existing.node) : text};
            if (result.text === undefined) { return; }
            if (result.text === text) { ok = true; }
            else {
                session.propsEpoch = (session.propsEpoch ?? 0) + 1; session.fastRender = true;
                ok = await this.applyText(session, result.text, true, undefined, {baseText:text,allowTextResize:true});
                if (ok) { draft.base = session.expectedText ?? result.text; }
            }
            if (ok && msg.close === true && session.inspectorDialog === draft) { session.inspectorDialog = undefined; }
        } finally { this.post(session, {type:'paletteSaved',token:draft.token,ok}); }
    }

    private async structuredEdit(session: Session, paths: number[][], msg: Record<string, unknown>): Promise<boolean> {
        if (typeof msg.prop !== 'string' || msg.layoutName !== undefined || msg.gridItem || !paths.length || !session.output) { return false; }
        const prop = msg.prop, first = this.uiWidgetFor(session, paths[0]);
        if (!first) { return false; }
        const firstKind = this.propertyKindFor(findWidget(session.output.root, paths[0]), first, prop);
        const field = typeof msg.field === 'string' ? msg.field : '';
        const tr = firstKind === 'string' && ['tr:translatable','tr:comment','tr:extracomment','tr:id'].includes(field);
        if (!isStructuredEditorKind(firstKind) && !(firstKind === 'font' && field) && !tr) { return false; }
        const {text} = await this.freshIndex(session);
        let next = text;
        for (const p of paths) {
            const xml = this.uiWidgetFor(session, p, this.parseDocument(session, next).index), widget = findWidget(session.output.root, p);
            if (!xml || !widget || (msg.widgetName !== undefined && msg.widgetName !== xml.name) || isUnwritableProp(widget, prop, false)) { return true; }
            const kind = this.propertyKindFor(widget, xml, prop), runtime = widget.properties?.[prop];
            if (kind !== firstKind || runtime?.designerEnabled === false || runtime?.designerVisible === false) { return true; }
            const value = String(msg.value ?? '');
            let result: EditResult;
            if (kind === 'font') {
                result = applyFontField(next, xml, prop, field, value,
                    compoundPropertyValues('font',runtime?.v ?? '',runtime?.parts,xml.props.get(prop)));
            } else if (tr) {
                const attr = field === 'tr:translatable' ? 'notr' : field.slice(3);
                const attrValue = attr === 'notr' ? (value === 'false' ? 'true' : '') : value;
                let node = xml.props.get(prop)?.node.children[0];
                if (!node && !attrValue) { continue; }
                if (!node) {
                    const added = setWidgetProperty(next,xml,prop,'string',runtime?.v ?? '');
                    if (added.text === undefined) { return true; }
                    next = added.text; node = this.uiWidgetFor(session,p,this.parseDocument(session,next).index)?.props.get(prop)?.node.children[0];
                }
                if (node?.tag !== 'string') { return true; }
                result = {text:attrValue ? setXmlNodeAttribute(next,node,attr,attrValue) : removeXmlNodeAttribute(next,node,attr)};
            } else {
                result = field ? applyStructuredFieldEdit(next,xml,prop,kind,field,value,runtime?.parts) : applyStructuredValueEdit(next,xml,prop,kind,value);
            }
            if (result.text === undefined) { if (result.error) { void vscode.window.showWarningMessage(result.error); } return true; }
            next = result.text;
        }
        if (next !== text) {
            session.propsEpoch = (session.propsEpoch ?? 0) + 1; session.fastRender = true;
            await this.applyText(session,next,true,undefined,{baseText:text,allowTextResize:true});
        }
        return true;
    }

    private async openRichTip(
        session: Session, msg: Record<string, unknown>, snapshot?: { text: string; index: UiIndex },
    ): Promise<void> {
        const prop = msg.prop;
        const paths = Array.isArray(msg.paths) ? msg.paths : [msg.path];
        if ((prop !== 'toolTip' && prop !== 'whatsThis') || !paths.length
            || !paths.every(p => Array.isArray(p) && p.every(Number.isInteger))) { return; }
        const { text, index } = snapshot ?? await this.freshIndex(session);
        if (!session.output || session.disposed) { return; }
        const names: string[] = [];
        let value = '';
        for (const p of paths) {
            const xml = this.uiWidgetFor(session, p, index);
            const runtime = findWidget(session.output.root, p)?.properties?.[prop];
            if (!xml || !runtime || isReadOnlyProp(runtime, prop) || runtime.designerVisible === false
                || runtime.designerEnabled === false || (msg.widgetName && msg.widgetName !== xml.name)) { return; }
            if (!names.length) { value = xml.props.get(prop)?.value ?? runtime.v; }
            names.push(xml.name);
        }
        const token = randomNonce();
        session.tipDraft = { token, baseText: text, paths, names, prop };
        this.post(session, { type: 'richTipDialog', token, name: prop, value });
    }

    private async saveRichTip(session: Session, msg: Record<string, unknown>): Promise<void> {
        const draft = session.tipDraft;
        if (!draft || draft.token !== msg.token || typeof msg.value !== 'string') { return; }
        let ok = false;
        try {
            const { text, index } = await this.freshIndex(session);
            if (session.tipDraft !== draft || text !== draft.baseText) { return; }
            const edits: PropEdit[] = [];
            for (const [i,p] of draft.paths.entries()) {
                const widget = this.uiWidgetFor(session, p, index);
                if (!widget || widget.name !== draft.names[i]) { return; }
                const existing = widget.props.get(draft.prop);
                if ((existing?.value ?? '') !== msg.value && !edits.some(e => e.widget === widget)) {
                    edits.push({ widget, prop: draft.prop, kind: existing?.kind === 'cstring' ? 'cstring' : 'string', value: msg.value });
                }
            }
            const result = applyPropEdits(text, edits);
            if (result.text === undefined) { return; }
            if (result.text !== text) {
                session.propsEpoch = (session.propsEpoch ?? 0) + 1;
                session.fastRender = true;
            }
            ok = await this.applyText(session, result.text, true, undefined, { baseText: text, allowTextResize: true });
            if (ok && session.tipDraft === draft) { session.tipDraft = undefined; }
        } finally { this.post(session, { type: 'richTipSaved', token: draft.token, ok }); }
    }

    private canEditSheet(session: Session, p: number[]): boolean {
        const prop = session.output && findWidget(session.output.root, p)?.properties?.styleSheet;
        return !!prop && !isReadOnlyProp(prop, 'styleSheet') && prop.designerVisible !== false && prop.designerEnabled !== false;
    }

    private async openStyleSheet(session: Session, p: number[]): Promise<void> {
        if (!p.every(Number.isInteger) || !this.canEditSheet(session, p)) { return; }
        const { text, index } = await this.freshIndex(session);
        const xml = this.uiWidgetFor(session, p, index);
        if (!xml || session.disposed) { return; }
        const token = randomNonce();
        session.styleDraft = { token, base: text, path: p, name: xml.name, bundles: new Map() };
        this.post(session, { type: 'styleSheetDialog', token, name: xml.name,
            value: xml.props.get('styleSheet')?.value ?? '', fonts: session.output?.catalogs?.fonts ?? [] });
    }

    private async saveStyleSheet(session: Session, msg: Record<string, unknown>): Promise<void> {
        const draft = session.styleDraft;
        if (!draft || draft.token !== msg.token || typeof msg.value !== 'string') { return; }
        let ok = false;
        try {
            const { text, index } = await this.freshIndex(session);
            if (session.styleDraft !== draft) { return; }
            const xml = this.uiWidgetFor(session, draft.path, index);
            if (!xml || xml.name !== draft.name || text !== draft.base) {
                void vscode.window.showWarningMessage(vscode.l10n.t('The form changed. Reopen the style sheet editor before saving.'));
                return;
            }
            const result = writeFormStyleSheet(text, xml, msg.value, path.dirname(session.docUri.fsPath), index.qrcIncludes, draft.bundles);
            if (result.text === undefined) { return; }
            if (result.text === text) { ok = true; }
            else {
                session.propsEpoch = (session.propsEpoch ?? 0) + 1;
                session.fastRender = true;
                ok = await this.applyText(session, result.text, true, undefined, { baseText: text, allowTextResize: true });
                if (ok) { draft.base = session.expectedText ?? result.text; }
            }
            if (ok && msg.close === true && session.styleDraft === draft) { session.styleDraft = undefined; }
        } finally { this.post(session, { type: 'styleSheetSaved', token: draft.token, ok }); }
    }

    private async choosePropertyImage(session: Session, msg: Record<string, unknown>): Promise<void> {
        const { prop, kind } = msg;
        const paths = Array.isArray(msg.paths) ? msg.paths : [msg.path];
        if (typeof prop !== 'string' || (kind !== 'iconset' && kind !== 'pixmap') || !paths.length
            || paths.some((target) => !Array.isArray(target) || !target.every(Number.isInteger))) { return; }

        const { text, index } = await this.freshIndex(session);
        const targets: { widget: UiWidget; name: string; attribute: boolean }[] = [];
        for (const target of paths as number[][]) {
            const xml = this.uiWidgetFor(session, target, index);
            if (!xml || (typeof msg.widgetName === 'string' && msg.widgetName !== xml.name)) { return; }
            const page = this.pageFor(session, target);
            const pageField = page && pageFields(page.cls).find((field) => field.name === prop && field.kind === kind);
            if (page && pageField?.attr) {
                const widget = this.uiWidgetFor(session, page.path, index);
                if (!widget || widget.parent !== xml.node) { return; }
                targets.push({ widget, name: pageField.attr, attribute: true });
                continue;
            }
            const runtime = session.output && findWidget(session.output.root, target)?.properties?.[prop];
            if (isReadOnlyProp(runtime, prop) || runtime?.designerVisible === false || runtime?.designerEnabled === false
                || (xml.props.get(prop)?.kind ?? (runtime && kindForType(runtime.t, false))) !== kind) { return; }
            targets.push({ widget: xml, name: prop, attribute: false });
        }

        const field = msg.field ?? 'normaloff';
        if (!isIconField(field) || (kind !== 'iconset' && msg.field !== undefined)
            || (field === 'theme' && typeof msg.value !== 'string')) { return; }
        const picked = typeof msg.value === 'string' ? { image: msg.value.trim(), qrc: undefined }
            : await pickImage(session.docUri, index.qrcIncludes, () => this.openSessionResources(session));
        if (!picked || session.disposed) { return; }
        await this.enqueue(session, async () => {
            const current = await this.freshIndex(session);
            if (session.disposed) { return; }
            if (current.text !== text) {
                void vscode.window.showWarningMessage(vscode.l10n.t('The form changed while choosing an image. Select the image again.'));
                return;
            }
            const edits = targets.flatMap(({ widget, name, attribute }) => {
                const existing = (attribute ? widget.attrs : widget.props).get(name);
                if (kind === 'iconset' && !picked.image && !iconValues(existing)[field]) { return []; }
                return [{ widget, prop: name, attribute, kind,
                    value: imagePropertyValue(text, existing, kind, picked.image, field === 'theme' ? undefined : field,
                        field === 'theme' ? picked.image : undefined) }];
            });
            if (!edits.length) { return; }
            const result = applyPropEdits(text, edits);
            if (result.text === undefined) {
                if (result.error) { void vscode.window.showErrorMessage(result.error); }
                return;
            }
            let updated = result.text;
            const directory = path.dirname(session.docUri.fsPath);
            const manifest = picked.qrc;
            if (manifest && !index.qrcIncludes.some((include) =>
                !path.relative(path.resolve(directory, include), manifest))) {
                const root = parseXml(updated);
                if (!root) { return; }
                updated = includeUiResource(updated, root, relativeAssetPath(directory, manifest));
            }
            if (updated === text) { return; }
            session.propsEpoch = (session.propsEpoch ?? 0) + 1;
            session.fastRender = true;
            await this.applyText(session, updated, true, undefined, { baseText: text, allowTextResize: true });
        });
    }

    private async palettePreview(session: Session, cls: string,
        defaults?: [string, string, string][]): Promise<PalettePreview | undefined> {
        // Layouts and spacers have no standalone widget to render; every other class does.
        if (isSpacerClass(cls) || isLayoutClass(cls)) {
            return undefined;
        }
        const { look } = this.lookConfig(session);
        // The preview must carry the form's own font, or it will not match the created widget.
        const { text: docText, index } = await this.freshIndex(session);
        const fontNode = index.ordered[0]?.props.get('font')?.node;
        const fontXml = fontNode ? docText.slice(fontNode.start, fontNode.end) : undefined;
        const key = JSON.stringify([look, session.index.qrcIncludes, fontXml]);
        if (session.palettePreviews?.key !== key) {
            session.palettePreviews = { key, images: new Map() };
        }
        const cache = session.palettePreviews.images;
        const stem = paletteDefaultName(cls, defaults);
        const name = stem ? uniqueBaseName(index, stem, session.draftSpacers)
            : uniqueWidgetName(index, cls, session.draftSpacers);
        // Variants (vertical slider, line frame) render differently, so they cache separately.
        const cacheKey = JSON.stringify([cls, name, defaults]);
        const cached = cache.get(cacheKey);
        if (cached) { return cached; }

        // The widget-box template geometry is the only source of the drag footprint: the form font
        // and the style sheet change how the widget looks, never how large it is dropped. The helper
        // used to be asked for the live sizeHint/minimumSizeHint (paletteFootprint), which grew the
        // ghost with the font and, through addWidget, the stored <geometry> as well.
        const [width, height] = paletteSize(cls, defaults);
        // A top-level window cannot be narrower than the platform allows (about 148px on
        // Windows), which turned a 16px wide vertical scroll bar preview into a 148px one. The
        // widget therefore sits in a plain host and is captured on its own, exactly as created.
        const text = singleWidgetUi(cls, name, width, height, defaults, true, fontXml,
            paletteChildNames(index, cls, session.draftSpacers));
        const request = this.renderer.render(
            text, path.dirname(session.docUri.fsPath), index, undefined, look,
            { tree: false, dragWidgets: [name], spriteOnly: true },
        ).then((result) => {
            const png = result.ok && result.dragImages?.[name];
            // Report the widget-box box, not the captured pixels: a style with an explicit
            // minimum/maximum may paint a different size, and the ghost has to match the
            // <geometry> that addWidget stores anyway (otherwise the drop point drifts).
            return png ? { png, width, height } : undefined;
        }, () => undefined).then((preview) => {
            if (!preview) { cache.delete(cacheKey); }
            return preview;
        });
        cache.set(cacheKey, request);
        return request;
    }

    private geometryChanges(msg: Record<string, unknown>): GeometryChange[] {
        const changes = (Array.isArray(msg.moves) ? msg.moves : [msg]) as GeometryChange[];
        return changes.filter((change) => change && Array.isArray(change.path)
            && change.path.length > 0 && typeof change.rect === 'string');
    }

    private dragTargets(session: Session, changes: GeometryChange[], index: UiIndex, allowReparent = false) {
        return changes.flatMap((change) => {
            const flat = session.flatByPath.get(change.path.join('.'));
            const widget = this.uiWidgetFor(session, change.path, index);
            if (!flat || !widget || ((flat.inLayout || widget.inLayout)
                && !(allowReparent && flat.canReparent && widget.layoutItem))
                || flat.visible === false || (change.name !== undefined && widget.name !== change.name)) {
                return [];
            }
            const rect = this.toParentRect(session, change.path, change.rect);
            return rect ? [{ widget, rect }] : [];
        });
    }

    /** Write back every affected widget at once when a drag is committed. */
    private async commitGeometry(
        session: Session, changes: GeometryChange[], destPath?: number[], destName?: unknown, slot?: unknown,
    ): Promise<boolean> {
        if (!changes.length) { return false; }
        const { text, index } = await this.freshIndex(session);
        const draftMoves = new Map<DraftSpacer, GeometryChange>();
        const realChanges = changes.filter((change) => {
            const draft = this.draftSpacerFor(session, change.path);
            if (!draft) { return true; }
            draftMoves.set(draft, change);
            return false;
        });
        const targets = this.dragTargets(session, realChanges, index, destPath !== undefined);
        if (targets.length + draftMoves.size !== changes.length
            || [...draftMoves].some(([draft, change]) => change.name !== draft.name)) { return false; }

        let drafts: DraftSpacer[] | undefined;
        let result: EditResult;
        const destination = destPath && session.flatByPath.get(destPath.join('.'));
        if (draftMoves.size || (destination && !destination.laysOutChildren
            && targets.some(({ widget }) => widget.node.tag === 'spacer'))) {
            const parent = destPath && this.uiWidgetFor(session, destPath, index);
            if (destPath && (!destination?.acceptsDrop || destination.visible === false || !parent
                || parent.name !== destName || index.widgets.get(parent.name)?.length !== 1)) { return false; }
            const layout = parent?.node.children.find((node) => node.tag === 'layout');
            if (layout && parent) {
                if (draftMoves.size !== 1 || targets.length) { return false; }
                const draft = draftMoves.keys().next().value!;
                const placement = parseLayoutSlot(layout, slot, []);
                if (!placement || index.widgets.has(draft.name) || index.spacers.has(draft.name)) { return false; }
                const cls = draft.orientation.endsWith('Vertical') ? 'VerticalSpacer' : 'HorizontalSpacer';
                result = insertWidget(text, parent, cls, draft.name, draft.rect, placement, draft);
                drafts = session.draftSpacers.filter((item) => item !== draft);
            } else {
                if (slot !== undefined) { return false; }
                const incoming: DraftSpacer[] = [];
                if (parent && destination) {
                    for (const [i, { widget }] of targets.entries()) {
                        if (widget.node.tag !== 'spacer' || index.spacers.get(widget.name)?.length !== 1
                            || session.draftSpacers.some((draft) => draft.name === widget.name)) { return false; }
                        const props = spacerProperties(widget);
                        const rect = this.toParentRect(session, realChanges[i].path, realChanges[i].rect, destination);
                        if (!rect) { return false; }
                        const [x, y] = rect.split(',');
                        const [w, h] = props.sizeHint.split(/[,x]/).map((size) => Math.max(1, Number(size) || 1));
                        incoming.push({ ...props, name: widget.name, owner: parent.name, rect: [x, y, w, h].join(',') });
                    }
                }
                const moved = new Map<DraftSpacer, DraftSpacer>();
                for (const [draft, change] of draftMoves) {
                    const rect = this.toParentRect(session, change.path, change.rect, destination || undefined);
                    if (!rect) { return false; }
                    const sizeHint = rect.split(',').slice(2).join(',');
                    const resized = sizeHint !== draft.rect.split(',').slice(2).join(',');
                    moved.set(draft, { ...draft, owner: parent?.name ?? draft.owner, rect, sizeHint: resized ? sizeHint : draft.sizeHint });
                }
                drafts = [...session.draftSpacers.map((draft) => moved.get(draft) ?? draft), ...incoming];
                result = incoming.length ? removeWidgets(text, targets.map(({ widget }) => widget), this.parseDocument(session, text).root)
                    : targets.length ? applyGeometryEdits(text, targets) : { text };
            }
        } else if (destPath) {
            const flat = session.flatByPath.get(destPath.join('.'));
            const parent = this.uiWidgetFor(session, destPath, index);
            if (!flat?.acceptsDrop || flat.visible === false || !parent || parent.name !== destName
                || index.widgets.get(parent.name)?.length !== 1
                || targets.some(({ widget }) => (widget.node.tag === 'spacer' ? index.spacers : index.widgets)
                    .get(widget.name)?.length !== 1)) {
                return false;
            }
            const moves = targets.map(({ widget }, i) => ({
                widget,
                rect: this.toParentRect(session, destPath, changes[i].rect, flat) ?? '',
            }));
            if (moves.some((move) => !move.rect)) { return false; }
            const layout = parent.node.children.find((node) => node.tag === 'layout');
            const placement = parseLayoutSlot(layout, slot, moves.map(({ widget }) => widget));
            if (slot !== undefined && !placement) { return false; }
            if (moves.some(({ widget }) => widget.node.tag === 'spacer' && !placement)) { return false; }
            result = reparentWidgets(text, parent, moves, placement);
        } else {
            result = applyGeometryEdits(text, targets);
        }
        if (result.error || result.text === undefined) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: {0}',
                result.error ?? vscode.l10n.t('Failed to write geometry')));
            return false;
        }
        if (result.text === text && !drafts) { return false; }
        const applied = await this.applyText(session, result.text, true, undefined, {
            baseText: text, drafts, allowTextResize: !!drafts, allowShrink: !!drafts,
        });
        if (!applied) {
            void vscode.window.showErrorMessage(
                vscode.l10n.t('Qt Designer: Failed to write geometry'));
        }
        return applied;
    }

    private async captureDrag(session: Session, changes: GeometryChange[], resize: boolean, spriteOnly: boolean):
        Promise<Pick<RenderOutput, 'png' | 'dragImages' | 'dragImageSizes'> | undefined> {
        if (!session.output || !changes.length) { return; }
        try {
            const doc = await vscode.workspace.openTextDocument(session.docUri);
            const text = doc.getText();
            if (session.disposed || this.rejectHuge(session, text.length)) { return; }
            const { index } = this.parseDocument(session, text);
            const targets = this.dragTargets(session, changes, index, !resize);
            if (targets.length !== changes.length) { return; }
            const names = targets.map(({ widget }) => widget.name);
            if (names.some((name) => index.widgets.get(name)?.length !== 1)) { return; }
            const overrides = { ...session.overrides };
            if (resize) {
                if (targets.length !== 1) { return; }
                const { widget, rect } = targets[0];
                const geometry = rect.split(',').map(Number);
                if (geometry[2] * geometry[3] > 2_000_000) { return; }
                overrides[widget.name] = { ...overrides[widget.name], geometry };
            }
            const out = await this.renderer.render(
                text, path.dirname(doc.uri.fsPath), index, overrides, this.lookConfig(session).look,
                { tree: false, dragWidgets: names, spriteOnly: resize && spriteOnly });
            if (out.ok && out.dragImages) {
                return { png: out.png, dragImages: out.dragImages, dragImageSizes: out.dragImageSizes };
            }
        } catch {
            // The Webview can keep using its local crop of the last complete frame.
        }
        return undefined;
    }

    /**
     * Switch the current page of a QTabWidget / QStackedWidget.
     * Preview-only: adds an override and re-renders, nothing is written to the .ui.
     */
    private async switchPage(session: Session, pathArr: number[], index: number): Promise<void> {
        if (!Number.isFinite(index) || index < 0) { return; }
        const flat = session.flatByPath.get(pathArr.join('.'));
        if (!flat || !flat.name) { return; } // without an objectName there is no override key
        session.overrides[flat.name] = {
            ...(session.overrides[flat.name] ?? {}),
            currentIndex: index,
        };
        // After a manual page switch the same selection must not drag it back (see lastSyncedSel)
        session.propsEpoch = (session.propsEpoch ?? 0) + 1;
        await this.render(session, true);
    }

    /**
     * Every path that writes the file goes through here:
     *  - record the undo stack (consecutive edits of the same kind merge into one step)
     *  - remember the expected text to tell "our edit" from "the user typed"
     */
    private async applyText(
        session: Session, newText: string, record: boolean, coalesceKey?: string,
        opts?: { allowShrink?: boolean; baseText?: string; allowTextResize?: boolean; drafts?: DraftSpacer[] },
    ): Promise<boolean> {
        const doc = await vscode.workspace.openTextDocument(session.docUri);
        if (session.disposed) { return false; }
        const current = doc.getText();
        if (opts?.baseText !== undefined && current !== opts.baseText) {
            void vscode.window.showWarningMessage(vscode.l10n.t(
                'Qt Designer: The .ui file was changed by another edit. Refresh and try again.'));
            void this.render(session, true);
            return false;
        }
        if (current === newText) {
            if (opts?.drafts) {
                if (record) {
                    session.undoStack.push({ start: 0, end: 0, insert: '', drafts: session.draftSpacers });
                    if (session.undoStack.length > 200) { session.undoStack.shift(); }
                    session.redoStack.length = 0;
                    session.lastEditKey = undefined;
                }
                session.draftSpacers = opts.drafts;
            }
            return true;
        }
        const previousDrafts = session.draftSpacers;
        const d = diffRange(current, newText);
        if (doc.eol) {
            const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
            const insert = d.insert.replace(/\r?\n/g, eol);
            if (insert !== d.insert) {
                d.insert = insert;
                newText = current.slice(0, d.start) + insert + current.slice(d.end);
                if (current === newText) { return true; }
            }
        }
        if (this.rejectHuge(session, Math.max(current.length, newText.length))) { return false; }

        // Safety net: a write should only touch a few bytes. A sudden jump in length means the
        // write logic is broken (a doubled indent once turned 2.3 KB into 452 MB in 30 nudges).
        // Better to fail than to corrupt the file of the user.
        //
        const tooBig = Math.abs(newText.length - current.length) > current.length * 0.5 + 200;
        if (record && tooBig && !opts?.allowTextResize && !(opts?.allowShrink && newText.length < current.length)) {
            this.log.appendLine('[guard] refused write ' + current.length + ' -> ' + newText.length + ' (abnormal size change)');
            void vscode.window.showErrorMessage(vscode.l10n.t(
                'Qt Designer: This write would change the file size abnormally, aborted (see the output panel)'));
            return false;
        }

        // Replace only the range that really changed, not the whole document:
        // a full replace makes VS Code re-diff and re-tokenize the XML, slow on big files.
        const edit = new vscode.WorkspaceEdit();
        edit.replace(session.docUri,
            new vscode.Range(doc.positionAt(d.start), doc.positionAt(d.end)), d.insert);

        // The "expected text" must be recorded first: applyEdit fires onDidChangeTextDocument
        // synchronously, a later assignment would look like a manual edit and clear the undo stack.
        const previousExpected = session.expectedText;
        session.expectedText = newText;
        let ok = false;
        try {
            ok = await vscode.workspace.applyEdit(edit);
        } finally {
            if (!ok && session.expectedText === newText) { session.expectedText = previousExpected; }
        }
        if (ok && record && session.expectedText === newText) {
            const now = Date.now();
            const merge = !opts?.drafts && coalesceKey !== undefined && session.lastEditKey === coalesceKey
                && now - (session.lastEditAt ?? 0) < 600;
            const history = session.undoStack;
            const previous = history[history.length - 1];
            if (merge && previous) {
                history[history.length - 1] = diffRange(newText, applyHistoryEdit(current, previous));
            } else {
                history.push({ ...reverseHistoryEdit(current, d), drafts: opts?.drafts ? previousDrafts : undefined });
                if (history.length > 200) { history.shift(); }
            }
            session.lastEditKey = coalesceKey;
            session.lastEditAt = now;
            session.redoStack.length = 0;
        }
        if (ok && opts?.drafts) { session.draftSpacers = opts.drafts; }
        return ok;
    }

    private async undo(session: Session): Promise<void> {
        await this.replayHistory(session, session.undoStack, session.redoStack, vscode.l10n.t('Qt Designer: Nothing to undo'));
    }

    private async redo(session: Session): Promise<void> {
        await this.replayHistory(session, session.redoStack, session.undoStack, vscode.l10n.t('Qt Designer: Nothing to redo'));
    }

    private async replayHistory(session: Session, from: HistoryEdit[], to: HistoryEdit[], emptyMessage: string): Promise<void> {
        const change = from[from.length - 1];
        if (change === undefined) {
            void vscode.window.setStatusBarMessage(emptyMessage, 2000);
            return;
        }
        const doc = await vscode.workspace.openTextDocument(session.docUri);
        const current = doc.getText();
        if (from[from.length - 1] !== change) { return; }
        session.propsEpoch = (session.propsEpoch ?? 0) + 1;
        const next = applyHistoryEdit(current, change);
        const previousDrafts = session.draftSpacers;
        if (await this.applyText(session, next, false, undefined, {
            baseText: current, drafts: change.drafts, allowTextResize: !!change.drafts, allowShrink: !!change.drafts,
        })) {
            if (from[from.length - 1] !== change) { return; }
            from.pop();
            to.push({ ...reverseHistoryEdit(current, change), drafts: change.drafts ? previousDrafts : undefined });
            session.lastEditKey = undefined;
            if (change.drafts) { await this.render(session, true, false, next === current); }
        }
    }

    /**
     * Arrow-key nudge entry point.
     *
     * While a key is held, keydown fires about every 30 ms. Writing the file and re-rendering
     * every time makes the renders overwrite each other and the picture jumps around. So the
     * deltas are accumulated and the file is written at most every 16 ms with the sum.
     */
    private queueNudge(
        session: Session, paths: number[][], dx: number, dy: number, seq?: number,
    ): Promise<void> {
        if (!dx && !dy) { return Promise.resolve(); }
        if (session.pendingNudge && JSON.stringify(session.pendingNudge.paths) !== JSON.stringify(paths)) {
            if (session.nudgeTimer) { clearTimeout(session.nudgeTimer); }
            session.nudgeTimer = undefined;
            void this.flushNudge(session);
        }
        const prev = session.pendingNudge;
        session.pendingNudge = {
            dx: (prev?.dx ?? 0) + dx,
            dy: (prev?.dy ?? 0) + dy,
            paths,
            seq: Math.max(prev?.seq ?? 0, seq ?? 0),
        };
        const done = new Promise<void>((resolve) => {
            if (!session.nudgeWaiters) { session.nudgeWaiters = []; }
            session.nudgeWaiters.push(resolve);
        });
        if (!session.nudgeTimer) {
            session.nudgeTimer = setTimeout(() => {
                session.nudgeTimer = undefined;
                void this.flushNudge(session);
            }, 16);
        }
        return done;
    }

    private async flushNudge(session: Session): Promise<void> {
        const pend = session.pendingNudge;
        session.pendingNudge = undefined;
        const waiters = session.nudgeWaiters ?? [];
        session.nudgeWaiters = [];
        if (pend) {
            await this.enqueue(session, async () => {
                const moved = await this.nudgeWidgets(session, pend.paths, pend.dx, pend.dy).catch((error) => {
                    this.log.appendLine('[nudge] ' + String(error));
                    return false;
                });
                const advanced = pend.seq > session.appliedNudgeSeq;
                session.appliedNudgeSeq = Math.max(session.appliedNudgeSeq, pend.seq);
                if (moved || advanced) {
                    if (session.timer) {
                        clearTimeout(session.timer);
                        session.timer = undefined;
                    }
                    void this.render(session, false, false, true);
                }
            });
        }
        for (const w of waiters) { w(); }
    }

    private stackGroup(session: Session, paths: number[][], index = session.index) {
        const selected = paths.map((p) => {
            const flat = session.flatByPath.get(p.join('.'));
            return flat && !flat.spacer && flat.page === undefined ? this.uiWidgetFor(session, p, index) : undefined;
        });
        const parentNode = selected[0]?.parent;
        if (!parentNode || selected.some((w) => !w || w.parent !== parentNode)) { return undefined; }
        const parent = index.ordered.find((w) => w.node === parentNode);
        const byName = new Set(index.ordered.filter((w) => w.parent === parentNode && w.name).map((w) => w.name));
        if (!parent || MANAGED_CHILD_CONTAINERS.has(parent.cls) || byName.size < 2
            || [...byName].some((name) => index.widgets.get(name)?.length !== 1)) {
            return undefined;
        }
        const names = session.flat.filter((w) => !w.internal && byName.has(w.name)).map((w) => w.name);
        if (names.length !== byName.size) { return undefined; }
        return { parent, names, selection: new Set(selected.map((w) => w!.name)) };
    }

    private async restackWidgets(session: Session, paths: number[][], front: boolean): Promise<void> {
        const { text, index } = await this.freshIndex(session);
        const group = this.stackGroup(session, paths, index);
        if (!group) { return; }
        const edit = changeStackingOrder(text, group.parent, group.names, group.selection, front);
        if (edit.text === undefined || edit.text === text) { return; }
        if (await this.applyText(session, edit.text, true, undefined, { baseText: text })) {
            if (session.timer) { clearTimeout(session.timer); session.timer = undefined; }
            await this.render(session, true);
        }
    }

    private layoutSelection(session: Session, path: number[], paths: number[][], index = session.index) {
        const selected = paths.length > 1 ? paths : [path];
        const source = this.uiWidgetFor(session, selected[0], index);
        const group = selected.length > 1;
        const ownerPath = group ? selected[0].slice(0, -1) : path;
        const owner = group ? this.uiWidgetFor(session, ownerPath, index) : source;
        const container = session.flatByPath.get(ownerPath.join('.'));
        if (!owner || !container?.acceptsDrop || owner.node.children.some((node) => node.tag === 'layout')) {
            return undefined;
        }
        const drafts = group ? selected.flatMap((path) => this.draftSpacerFor(session, path) ?? [])
            : session.draftSpacers.filter((spacer) => spacer.owner === owner.name);
        if (drafts.some((spacer) => spacer.owner !== owner.name || index.widgets.has(spacer.name)
            || index.spacers.has(spacer.name)) || new Set(drafts).size !== drafts.length) { return undefined; }
        const entries = group
            ? selected.filter((p) => !this.draftSpacerFor(session, p)).map((p) => this.uiWidgetFor(session, p, index))
            : index.ordered.filter((widget) => widget.parent === owner.node);
        if (new Set(entries).size !== entries.length) { return undefined; }
        const widgets: LayoutWidget[] = drafts.map((spacer) => {
            const [x, y, w, h] = spacer.rect.split(',').map(Number);
            return { spacer, x: container.x + x, y: container.y + y, w, h };
        });
        for (const widget of entries) {
            if (!widget || widget.parent !== owner.node || widget.inLayout
                || index.widgets.get(widget.name)?.length !== 1) { return undefined; }
            const geometry = xmlRect(widget);
            const rendered = session.flat.find((w) => w.name === widget.name && !w.internal);
            if (rendered?.inLayout || (!rendered && !geometry)) { return undefined; }
            const bounds = rendered ?? {
                x: container.x + geometry!.x, y: container.y + geometry!.y, w: geometry!.w, h: geometry!.h,
            };
            widgets.push({ widget, x: bounds.x, y: bounds.y, w: bounds.w, h: bounds.h });
        }
        return { owner, container, group, widgets, drafts };
    }

    private layoutToBreak(session: Session, path: number[], index = session.index) {
        const owner = this.uiWidgetFor(session, path, index);
        const flat = session.flatByPath.get(path.join('.'));
        const layout = owner && detachableLayout(owner);
        if (!owner || !flat || !layout) { return undefined; }
        const geometries = new Map<UiWidget['node'], string>();
        const draftSpacers: DraftSpacer[] = [];
        const trailing = trailingSpacerItem(layout);
        for (const item of layout.children.filter((node) => node.tag === 'item' && node !== trailing)) {
            const node = item.children[0];
            const name = node.attrs.name;
            const spacer = node.tag === 'spacer';
            const widget = name && (spacer ? index.spacers : index.widgets).get(name);
            const rendered = session.flat.find((w) => w.name === name && !w.internal);
            if (!widget || widget.length !== 1 || widget[0].node !== node || !rendered) { return undefined; }
            const x = rendered.x - flat.x;
            const y = rendered.y - flat.y;
            if (spacer) {
                if (session.draftSpacers.some((draft) => draft.name === name)) { return undefined; }
                const props = spacerProperties(widget[0]);
                const [w, h] = props.sizeHint.split(/[,x]/).map((size) => Math.max(1, Number(size) || 1));
                draftSpacers.push({ ...props, name, owner: owner.name, rect: [x, y, w, h].join(',') });
            } else {
                if (rendered.w <= 0 || rendered.h <= 0) { return undefined; }
                geometries.set(node, [x, y, rendered.w, rendered.h].join(','));
            }
        }
        return { owner, layout, geometries, draftSpacers };
    }

    private async editLayout(session: Session, path: number[], paths: number[][], action: LayoutClass | 'breakLayout') {
        const { text, index } = await this.freshIndex(session);
        let edit: EditResult;
        let drafts: DraftSpacer[] | undefined;
        if (action === 'breakLayout') {
            const target = this.layoutToBreak(session, path, index);
            if (!target) { return; }
            edit = detachWidgetLayout(text, target.owner, target.layout, target.geometries);
            if (target.draftSpacers.length) { drafts = [...session.draftSpacers, ...target.draftSpacers]; }
        } else {
            const selection = this.layoutSelection(session, path, paths, index);
            if (!selection) { return; }
            const { owner, container, group, widgets } = selection;
            let wrapper;
            if (group) {
                const x = Math.min(...widgets.map((w) => w.x));
                const y = Math.min(...widgets.map((w) => w.y));
                const width = Math.max(...widgets.map((w) => w.x + w.w)) - x;
                const height = Math.max(...widgets.map((w) => w.y + w.h)) - y;
                wrapper = { name: uniqueWidgetName(index, action), rect: [x - container.x, y - container.y, width, height].join(',') };
            }
            edit = applyWidgetLayout(text, owner, action, widgets, wrapper);
            if (selection.drafts.length) { drafts = session.draftSpacers.filter((item) => !selection.drafts.includes(item)); }
        }
        if (edit.text === undefined || edit.text === text) { return; }
        if (await this.applyText(session, edit.text, true, undefined, { baseText: text, allowTextResize: true, drafts })) {
            if (session.timer) { clearTimeout(session.timer); session.timer = undefined; }
            await this.render(session, true);
        }
    }

    private async addGridTrack(session: Session, path: number[], axis: GridTrack['axis']): Promise<void> {
        const { text, index } = await this.freshIndex(session);
        const owner = this.uiWidgetFor(session, path, index);
        const layout = owner?.node.children.find((node) => node.tag === 'layout');
        if (layout?.attrs.class !== 'QGridLayout') { return; }
        const indexAt = gridDimensions(layout)[axis === 'row' ? 'rows' : 'columns'];
        const result = insertGridTrack(text, layout, { axis, index: indexAt }, 20);
        if (result.text === undefined) { return; }
        session.propsEpoch = (session.propsEpoch ?? 0) + 1;
        if (await this.applyText(session, result.text, true, undefined, { baseText: text, allowTextResize: true })) {
            if (session.timer) { clearTimeout(session.timer); session.timer = undefined; }
            await this.render(session, true);
        }
    }

    private clipboardSelection(session: Session, paths: number[][], index = session.index) {
        const selected = new Map<UiWidget, FlatWidget>();
        for (const p of paths) {
            if (!Array.isArray(p) || !p.length || !p.every(Number.isInteger)) { return new Map<UiWidget, FlatWidget>(); }
            const widget = this.uiWidgetFor(session, p, index);
            const flat = session.flatByPath.get(p.join('.'));
            const page = this.pageContextFor(session, p, undefined, index);
            if (!flat || !widget || widget.node.tag !== 'widget' || (page && page.containerPath.length < p.length)) {
                return new Map<UiWidget, FlatWidget>();
            }
            selected.set(widget, flat);
        }
        return selected;
    }

    /**
     * The deepest visible widget under a form point. Qt Designer picks the paste container from
     * the selection; a paste at the mouse is expected to land where the pointer is, so the
     * container under the pointer wins when there is one (a leaf falls through to its parent).
     */
    private pathAtPoint(session: Session, point: { x: number; y: number } | undefined): number[] | undefined {
        if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) { return undefined; }
        let best: FlatWidget | undefined;
        for (const flat of session.flat) {
            if (flat.visible === false || flat.internal) { continue; }
            if (point.x < flat.x || point.y < flat.y
                || point.x >= flat.x + flat.w || point.y >= flat.y + flat.h) { continue; }
            if (!best || flat.path.length > best.path.length) { best = flat; }
        }
        return best?.path;
    }

    /**
     * Qt Designer pastes into the closest container without a layout: the selection itself,
     * one of its ancestors, or the page a page container shows right now. The form (root or
     * central widget) is the fallback; a form whose root has a layout has no free space, which
     * Designer reports instead of pasting into the layout.
     */
    private pasteParent(
        session: Session, pathArr: number[], index = session.index,
    ): { widget: UiWidget; flat: FlatWidget } | undefined {
        if (!pathArr.every(Number.isInteger)) { return undefined; }
        const free = (p: number[]): { widget: UiWidget; flat: FlatWidget } | undefined => {
            const flat = session.flatByPath.get(p.join('.'));
            const widget = this.uiWidgetFor(session, p, index);
            if (!flat || !widget || flat.visible === false || !flat.acceptsDrop) { return undefined; }
            return widget.node.children.some((node) => node.tag === 'layout') ? undefined : { widget, flat };
        };
        for (let depth = pathArr.length; depth >= 0; depth--) {
            const p = pathArr.slice(0, depth);
            const own = free(p);
            if (own) { return own; }
            const flat = session.flatByPath.get(p.join('.'));
            if (!flat || !PAGE_HOSTS.has(flat.cls)) { continue; }
            // The container extends the current page: the page it shows is the paste target
            const page = session.flat.find((w) => w.visible !== false && w.acceptsDrop
                && w.path.length > p.length && p.every((part, i) => part === w.path[i]));
            const target = page && free(page.path);
            if (target) { return target; }
        }
        return undefined;
    }

    /**
     * Qt Designer's paste position: the mouse point inside the container, (0, 0) when unknown.
     * The children come from the render, so hidden pages and Qt's internal widgets are out.
     */
    private pastePlacement(
        session: Session, container: FlatWidget, point: { x: number; y: number } | undefined, grid: number,
    ): PastePlacement {
        const x = point ? point.x - container.x : 0;
        const y = point ? point.y - container.y : 0;
        const prefix = container.path;
        const siblings = session.flat
            .filter((w) => w.visible !== false && !w.internal && w.path.length === prefix.length + 1
                && prefix.every((part, i) => part === w.path[i]))
            .map((w) => ({ x: w.x - container.x, y: w.y - container.y, w: w.w, h: w.h }));
        return {
            x: Number.isFinite(x) ? x : 0,
            y: Number.isFinite(y) ? y : 0,
            grid,
            width: container.w,
            height: container.h,
            siblings,
            pointer: !!point,
        };
    }

    /**
     * Resolve the object names a paste inserted against the fresh frame and select them.
     * Only the render that carries the pasted widgets finds the names, so a frame that was
     * already running cannot replace the paste selection. A selection the user made after the
     * paste request wins: its epoch moved on, so the pending paste is dropped.
     */
    private resolvePasteSelection(
        session: Session,
    ): { paths: number[][]; selectionEpoch?: number } | undefined {
        const pending = session.pendingPaste;
        if (!pending) { return undefined; }
        if (session.selectionEpoch !== pending.hostEpoch) {
            session.pendingPaste = undefined;
            return undefined;
        }
        const paths = pending.names.flatMap((name) => {
            const flat = session.flat.find((w) => w.name === name && !w.internal);
            return flat ? [flat.path] : [];
        });
        if (paths.length !== pending.names.length) { return undefined; }
        session.pendingPaste = undefined;
        session.selection = paths;
        session.selectedPath = paths.length === 1 ? paths[0] : undefined;
        session.selectionEpoch = pending.selectionEpoch ?? session.selectionEpoch;
        session.lastSyncedSel = undefined;
        this.updateSelectionContext(session);
        return { paths, selectionEpoch: pending.selectionEpoch };
    }

    private async editClipboard(
        session: Session, action: 'copy' | 'cut' | 'paste', p: number[], paths: number[][],
        opts?: { point?: { x: number; y: number }; selectionEpoch?: number },
    ): Promise<void> {
        const { text, index } = await this.freshIndex(session);
        const dir = path.dirname(session.docUri.fsPath);
        if (action === 'paste') {
            const clipboard = await vscode.env.clipboard.readText();
            const ui = readWidgetClipboard(clipboard);
            if (!ui) { return; }
            // The pointer decides the container when it is over one; the selection is the
            // fallback (Qt Designer's own rule) when the pointer is outside the form.
            const pointerPath = this.pathAtPoint(session, opts?.point);
            const parent = (pointerPath && this.pasteParent(session, pointerPath, index))
                ?? this.pasteParent(session, p, index);
            if (!parent) {
                void vscode.window.setStatusBarMessage(vscode.l10n.t(
                    'Qt Designer: The form has a layout, so there is no free space to paste into'), 3000);
                return;
            }
            const grid = session.gridSize ?? session.lastPayload?.gridSize
                ?? configuredGridSize(vscode.workspace.getConfiguration('qtDesigner', session.docUri));
            const placement = this.pastePlacement(session, parent.flat, opts?.point, grid);
            const result = pasteWidgets(text, parent.widget, clipboard, ui, grid, location =>
                path.isAbsolute(location) ? relativeAssetPath(dir, location) : location, placement);
            const names = result.names ?? [];
            if (result.text === undefined || result.text === text || !names.length) { return; }
            // The pasted group becomes the selection, but only once the frame that contains it
            // arrives: the old render cannot resolve the names. A request whose epoch is older
            // than the selection the host already has is not armed at all.
            const hostEpoch = session.selectionEpoch;
            if (opts?.selectionEpoch === undefined || hostEpoch === undefined || hostEpoch <= opts.selectionEpoch) {
                session.pendingPaste = { names, selectionEpoch: opts?.selectionEpoch, hostEpoch };
            }
            session.propsEpoch = (session.propsEpoch ?? 0) + 1;
            session.fastRender = true;
            if (!(await this.applyText(session, result.text, true, undefined, { baseText: text, allowTextResize: true }))) {
                session.fastRender = false;
                session.pendingPaste = undefined;
            }
            return;
        }
        const selected = this.clipboardSelection(session, paths, index);
        const widgets = [...selected].map(([widget, flat]) => {
            const parent = session.flatByPath.get(flat.path.slice(0, -1).join('.'));
            const rect = parent && rectToString({ x: flat.x - parent.x, y: flat.y - parent.y, w: flat.w, h: flat.h });
            return { widget, rect };
        });
        const clipboard = copyWidgets(text, widgets, location => path.resolve(dir, location).replace(/\\/g, '/'));
        if (!clipboard) { return; }
        await vscode.env.clipboard.writeText(clipboard);
        if (action === 'cut') {
            await this.deleteWidgets(session, paths, { text, index });
        }
    }

    /** Context menu groups follow the form editor's task, widget, Edit and Layout actions. */
    private menuFor(
        session: Session, pathArr: number[], paths: number[][], tab?: number, hasClipboard = false,
    ): MenuItem[] {
        const selection = paths.length ? paths : [pathArr];
        const count = selection.length;
        const stacking = tab === undefined && this.stackGroup(session, selection);
        const canStack = !!stacking && stacking.selection.size < stacking.names.length;
        const textTarget = this.textTargetFor(session, pathArr, tab);
        const isRoot = pathArr.length === 0;
        const line = session.flatByPath.get(pathArr.join('.'))?.line;
        // List widgets get an extra "Edit items..." entry that opens the dialog
        const items = this.itemsFor(session, pathArr);
        const tasks: MenuItem[] = [
            { id: 'editText', label: textTarget?.editor?.label ?? vscode.l10n.t('Edit text'), enabled: !!textTarget },
            {
                id: 'editItems',
                label: items ? vscode.l10n.t('Edit items ({0})...', items.length) : vscode.l10n.t('Edit items...'),
                enabled: !!items || !!this.itemMatrixFor(session, pathArr),
            },
        ];
        if (tab === undefined && count <= 1 && this.canEditSheet(session, pathArr)) {
            tasks.push({ id: 'editStyleSheet', label: vscode.l10n.t('Edit Style Sheet…'), enabled: true });
        }
        if (tab === undefined) { tasks.push(...designerMenuItems(this.designerTargets(session, selection))); }
        const page = count <= 1 ? this.pageContextFor(session, pathArr, tab) : undefined;
        const pages: MenuItem[] = page ? [
                { id: 'appendPage', label: vscode.l10n.t('Add page at end'), enabled: true },
                { id: 'insertPageBefore', label: vscode.l10n.t('Insert page before'), enabled: page.at >= 0 },
                { id: 'insertPageAfter', label: vscode.l10n.t('Insert page after'), enabled: page.at >= 0 },
                { id: 'movePageEarlier', label: vscode.l10n.t('Move page earlier'), enabled: page.at > 0 },
                { id: 'movePageLater', label: vscode.l10n.t('Move page later'), enabled: page.at >= 0 && page.at + 1 < page.pages.length },
                { id: 'deletePage', label: vscode.l10n.t('Delete page'), enabled: page.at >= 0 },
        ].filter(it => it.enabled) : [];
        const arrangement: MenuItem[] = [
            { id: 'sendToBack', label: vscode.l10n.t('Send to back'), enabled: canStack },
            { id: 'bringToFront', label: vscode.l10n.t('Bring to front'), enabled: canStack },
        ].filter(item => item.enabled);
        const layout: MenuItem[] = tab === undefined && this.layoutSelection(session, pathArr, selection)
            ? LAYOUT_CLASSES.map((cls) => ({ id: cls, label: layoutLabel(cls), enabled: true })) : [];
        if (tab === undefined && count <= 1 && this.layoutToBreak(session, pathArr)) {
            layout.push({ id: 'breakLayout', label: vscode.l10n.t('Break Layout'), enabled: true });
        }
        if (tab === undefined && count <= 1 && session.flatByPath.get(pathArr.join('.'))?.layoutClass === 'QGridLayout') {
            layout.push(
                { id: 'addGridRow', label: vscode.l10n.t('Add grid row'), enabled: true },
                { id: 'addGridColumn', label: vscode.l10n.t('Add grid column'), enabled: true });
        }
        const edit: MenuItem[] = [];
        if (tab === undefined) {
            const canCopy = this.clipboardSelection(session, selection).size > 0;
            if (!isRoot) {
                edit.push({ id: 'cut', label: vscode.l10n.t('Cut'), enabled: canCopy },
                    { id: 'copy', label: vscode.l10n.t('Copy'), enabled: canCopy });
            }
            // Qt Designer only offers Paste when a container without a layout is available
            edit.push({ id: 'paste', label: vscode.l10n.t('Paste'), enabled: hasClipboard && !!this.pasteParent(session, pathArr) });
            const ancestors = pathArr.flatMap((_, i) => {
                const path = pathArr.slice(0, i);
                const ancestor = session.flatByPath.get(path.join('.'));
                return ancestor && !ancestor.internal ? [{ id: 'selectAncestorPath', label: ancestor.name || ancestor.cls, enabled: true, path }] : [];
            }).reverse();
            if (ancestors.length) { edit.push({ id: 'selectAncestor', label: vscode.l10n.t('Select Ancestor'), enabled: true, items: ancestors }); }
            edit.push({ id: 'selectAll', label: vscode.l10n.t('Select All'), enabled: session.flat.some(w => w.path.length && !w.internal && w.visible !== false) });
            if (!isRoot && (!page || page.containerPath.length === pathArr.length)) {
                edit.push({ id: 'delete', label: count > 1 ? vscode.l10n.t('Delete the {0} selected widgets', count)
                    : vscode.l10n.t('Delete widget'), enabled: true });
            }
        }
        // Qt Designer's widget task menu: "Change into" and "Promote to" right below the task
        // entries, and never for a tab or page title (the tab pseudo selection).
        const classMenu = this.classMenuGroup(session, pathArr, paths, tab);
        const groups: MenuItem[][] = [tasks.filter(it => it.enabled || it.sep), classMenu, pages.length
            ? [{ id: 'pageActions', label: vscode.l10n.t('Page'), enabled: true, items: pages }] : [], arrangement, edit,
        layout.length ? [{ id: 'layoutActions', label: vscode.l10n.t('Lay out'), enabled: true, items: layout }] : [],
        [{ id: 'reveal', label: vscode.l10n.t('Go to source'), enabled: !!line },
            { id: 'props', label: vscode.l10n.t('Properties'), enabled: true }].filter(it => it.enabled)];
        const shown = groups.filter(group => group.length).flatMap((group, i) =>
            i ? [{ id: 'sep', label: '', enabled: false, sep: true }, ...group] : group);
        return shown.filter((it, i) => !it.sep || (i > 0 && !shown[i - 1].sep && shown.slice(i + 1).some((next) => !next.sep)));
    }

    /**
     * Find "the text a double-click can edit".
     *
     * Order: the `text` property -> `title` (QGroupBox) -> the page title of a page container.
     * The text of QTabWidget / QStackedWidget is not on the widget itself but on each page's
     * `<attribute name="title">`; QToolBox uses `<attribute name="label">`.
     */
    private textTargetFor(
        session: Session, pathArr: number[], tabIndex?: number,
    ): {
        path: number[]; prop: string; kind: string; isAttribute: boolean;
        value: string; align: 'left' | 'center' | 'right'; multiline?: boolean;
        anchor?: TabRect | TextAnchor;
        editor?: ValueEditor;
    } | undefined {
        const xml = this.uiWidgetFor(session, pathArr);
        if (!xml) { return undefined; }

        // Checking the .ui for the <property> is not enough: Qt Designer omits it for empty
        // text, so a button with empty text could never be edited. Use the runtime property
        // instead (the class supports text); setWidgetProperty inserts the missing <property>.
        const widget = session.output ? findWidget(session.output.root, pathArr) : undefined;
        const cls = widget?.class ?? xml.cls;
        const editor = controlValueEditor(widget);
        if (editor) {
            const value = widget?.properties?.[editor.prop]?.v;
            if (value !== undefined) {
                return {
                    path: pathArr, prop: editor.prop, kind: editor.kind, isAttribute: false,
                    value, align: widget?.textAnchor?.align ?? alignOf(xml), anchor: widget?.textAnchor, editor,
                };
            }
        }
        const multiline = ['QTextEdit', 'QPlainTextEdit', 'QTextBrowser'].includes(cls);
        // The progress bar's text is generated from its editable format string.
        if (cls === 'QProgressBar' && widget?.properties?.textVisible?.v === 'false') { return undefined; }
        const candidates = cls === 'QProgressBar' ? ['format']
            : cls === 'QTextEdit' || cls === 'QTextBrowser'
            ? (xml.props.has('html') ? ['html'] : ['plainText'])
            : cls === 'QPlainTextEdit' ? ['plainText'] : ['text', 'title'];
        for (const name of candidates) {
            const p = xml.props.get(name);
            const rt = widget?.properties?.[name];
            const kind = p && isEditableKind(p.kind)
                ? p.kind
                : (rt ? kindForType(rt.t, false) : undefined);
            if (!kind || !isEditableKind(kind)) { continue; }
            return {
                path: pathArr, prop: name, kind, isAttribute: false,
                value: p?.value ?? rt?.v ?? '', align: widget?.textAnchor?.align ?? alignOf(xml),
                anchor: widget?.textAnchor, multiline: multiline || widget?.textAnchor?.multiline,
            };
        }

        const page = this.pageFor(session, pathArr, tabIndex);
        if (page && page.cls !== 'QStackedWidget') {
            const key = page.cls === 'QToolBox' ? 'label' : 'title';
            const attr = page.widget.attrs.get(key);
            const tab = session.flatByPath.get(pathArr.join('.'))?.tabs?.find((t) => t.i === page.index);
            return {
                path: page.path,
                prop: key,
                kind: attr?.kind ?? 'string',
                isAttribute: true,
                value: attr?.value ?? '',
                align: tab?.textAnchor?.align ?? 'center',
                anchor: tab?.textAnchor ?? tab,
            };
        }
        return undefined;
    }

    private pageContextFor(session: Session, pathArr: number[], tab?: number, index = session.index) {
        const target = this.uiWidgetFor(session, pathArr, index);
        if (!target) { return undefined; }
        for (let depth = pathArr.length; depth >= 0; depth--) {
            const containerPath = pathArr.slice(0, depth);
            const flat = session.flatByPath.get(containerPath.join('.'));
            const cls = flat?.cls;
            if (flat?.internal || (cls !== 'QTabWidget' && cls !== 'QStackedWidget' && cls !== 'QToolBox')) {
                continue;
            }
            const container = this.uiWidgetFor(session, containerPath, index);
            if (!container) { continue; }
            const pages = container.node.children.filter((child) => child.tag === 'widget');
            const current = pages.length ? Math.max(0, Math.min(
                flat?.pages?.index ?? this.currentPageOf(session, container), pages.length - 1)) : -1;
            const at = target === container ? (tab ?? current) : pages.indexOf(target.node);
            if (container !== target && at < 0) { continue; }
            if (!Number.isInteger(at) || at >= pages.length || (at < 0 && pages.length > 0)) {
                return undefined;
            }
            return { container, containerPath, pages, cls, at, current };
        }
        return undefined;
    }

    private async editPages(session: Session, pathArr: number[], action: PageAction, tab?: number): Promise<void> {
        const shown = this.pageContextFor(session, pathArr, tab);
        const { text, index } = await this.freshIndex(session);
        const page = this.pageContextFor(session, pathArr, tab, index);
        if (!page || !shown || shown.at !== page.at || shown.container.name !== page.container.name
            || shown.pages.length !== page.pages.length
            || shown.pages.some((node, i) => node.attrs.name !== page.pages[i].attrs.name)) {
            void this.render(session, true);
            return;
        }
        const { container, cls, pages, at, current } = page;
        if (action !== 'appendPage' && at < 0) { return; }

        const deleting = action === 'deletePage';
        const moving = action === 'movePageEarlier' || action === 'movePageLater';
        const destination = at + (action === 'movePageEarlier' ? -1 : 1);
        if (moving && !pages[destination]) { return; }
        const name = uniqueWidgetName(index, 'Page');
        const removed = deleting ? pages[at] : undefined;
        const insertion = action === 'appendPage' ? pages.length : at + Number(action === 'insertPageAfter');
        const attr = cls === 'QTabWidget' ? 'title' : cls === 'QToolBox' ? 'label' : undefined;
        let caption: { attribute: 'title' | 'label'; text: string } | undefined;
        if (!deleting && !moving && attr) {
            const pageNodes = new Set(pages);
            const titles = new Set(index.ordered.filter((w) => pageNodes.has(w.node))
                .map((w) => w.attrs.get(attr)?.value));
            let number = pages.length + 1;
            while (titles.has(vscode.l10n.t('Page {0}', number))) { number++; }
            caption = { attribute: attr, text: vscode.l10n.t('Page {0}', number) };
        }
        const victim = removed && index.ordered.find((w) => w.node === removed);
        if (deleting && !victim) { return; }
        const edited = moving ? swapPages(text, pages[at], pages[destination])
            : victim ? removeWidgets(text, [victim], this.parseDocument(session, text).root)
                : insertPage(text, container, name, insertion, caption);
        if (edited.text === undefined) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: {0}',
                edited.error ?? vscode.l10n.t('Failed to edit pages')));
            return;
        }

        const parsed = parseXml(edited.text);
        const after = indexUi(parsed);
        const nextContainer = this.uiWidgetFor(session, page.containerPath, after);
        const nextPages = nextContainer?.node.children.filter((child) => child.tag === 'widget');
        const expectedPages = pages.map((node) => node.attrs.name);
        const kept = removed ? index.ordered.filter((w) => w.node.start < removed.start
            || w.node.end > removed.end) : index.ordered;
        if (moving) {
            [expectedPages[at], expectedPages[destination]] = [expectedPages[destination], expectedPages[at]];
        } else if (deleting) { expectedPages.splice(at, 1); }
        else { expectedPages.splice(insertion, 0, name); }
        const survivors = deleting || moving ? after.ordered : after.ordered.filter((w) => w.name !== name);
        const comparable = (widgets: UiWidget[]) => widgets.map((widget) => widget.cls + '\u0000' + widget.name).sort();
        const originalOrder = moving ? comparable(kept) : kept.map((widget) => widget.cls + '\u0000' + widget.name);
        const actualOrder = moving ? comparable(survivors) : survivors.map((widget) => widget.cls + '\u0000' + widget.name);
        if (!parsed || !nextContainer || nextPages?.length !== expectedPages.length
            || expectedPages.some((expected, i) => nextPages[i].attrs.name !== expected)
            || survivors.length !== kept.length
            || originalOrder.some((widget, i) => widget !== actualOrder[i])) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: Failed to edit pages'));
            return;
        }

        const nextIndex = moving
            ? (current === at ? destination : current === destination ? at : current)
            : deleting ? Math.min(current - Number(at < current), expectedPages.length - 1) : insertion;
        const next = setWidgetProperty(edited.text, nextContainer, 'currentIndex', 'number', String(nextIndex));
        if (next.text === undefined) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: Failed to edit pages'));
            return;
        }
        if (!(await this.applyText(session, next.text, true, undefined, { baseText: text, allowTextResize: deleting }))) {
            return;
        }
        const override = session.overrides[container.name];
        if (override) { delete override.currentIndex; }
        if (session.timer) {
            clearTimeout(session.timer);
            session.timer = undefined;
        }
        await this.render(session, true);
    }

    /**
     * Which child widget is page N of a page container (QTabWidget/QStackedWidget/QToolBox).
     *
     * It has to be resolved by **XML structure**: in the render tree the children of a
     * QTabWidget are the internal `qt_tabwidget_stackedwidget` / `qt_tabwidget_tabbar` and
     * the pages hide inside them, so a render path index points at internals, not at pages.
     */
    private pageFor(
        session: Session, pathArr: number[], tabIndex?: number,
    ): { path: number[]; cls: string; widget: UiWidget; index: number } | undefined {
        const xml = this.uiWidgetFor(session, pathArr);
        if (!xml) { return undefined; }
        const container = session.flatByPath.get(pathArr.join('.'));
        const cls = container?.cls;
        if (cls !== 'QTabWidget' && cls !== 'QToolBox' && cls !== 'QStackedWidget') { return undefined; }
        const pages = xml.node.children.filter((c) => c.tag === 'widget');
        if (pages.length === 0) { return undefined; }

        const idx = tabIndex ?? container?.pages?.index ?? this.currentPageOf(session, xml);
        if (!Number.isInteger(idx) || idx < 0 || idx >= pages.length) { return undefined; }
        const flat = session.flat.find((candidate) => !candidate.internal
            && candidate.name === pages[idx].attrs.name
            && this.uiWidgetFor(session, candidate.path)?.node === pages[idx]);
        const widget = flat && this.uiWidgetFor(session, flat.path);
        if (!flat || !widget) { return undefined; }
        return { path: flat.path, cls, widget, index: idx };
    }

    /** Double-click: inline text editor when the widget has text, nothing otherwise */
    private beginTextEdit(session: Session, pathArr: number[], tabIndex?: number): void {
        const target = this.textTargetFor(session, pathArr, tabIndex);
        // Nothing editable -> do nothing (double-click no longer jumps to the source)
        if (!target) { return; }
        this.post(session, {
            type: 'textEdit',
            path: target.path,
            value: target.value,
            prop: target.prop,
            kind: target.kind,
            isAttribute: target.isAttribute,
            align: target.align,
            multiline: target.multiline,
            anchor: target.anchor,
            editor: target.editor,
            widgetName: session.flatByPath.get(target.path.join('.'))?.name,
        });
    }

    private async revealWidget(session: Session, pathArr: number[]): Promise<void> {
        const flat = session.flatByPath.get(pathArr.join('.'));
        if (!flat || !flat.line) { return; }
        const doc = await vscode.workspace.openTextDocument(session.docUri);
        const editor = await vscode.window.showTextDocument(doc, { preserveFocus: false });
        const pos = new vscode.Position(Math.max(0, flat.line - 1), 0);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    }

    /** Add a new widget to the selected container (or to the root) */
    private async addWidget(
        session: Session, cls: string,
        at?: { path?: number[]; x?: number; y?: number; exactPosition?: boolean; layoutSlot?: unknown; name?: string; defaults?: [string, string, string][] },
    ): Promise<void> {
        const { text, index } = await this.freshIndex(session);
        const special = new Set([
            'QTabWidget', 'QStackedWidget', 'QToolBox', 'QTabBar', 'QScrollBar',
            'QMenu', 'QMenuBar', 'QStatusBar', 'QToolBar', 'QSplitter',
        ]);
        // Prefer the widget under the cursor (Designer does the same), then the selection, then the root
        const pickPath = at?.path ?? session.selectedPath;
        let target = pickPath ? this.uiWidgetFor(session, pickPath, index) : undefined;
        if (at?.path && (!target || !session.flatByPath.get(at.path.join('.'))?.acceptsDrop)) { return; }
        if (!target || special.has(target.cls)) {
            target = index.ordered.find((w) => !special.has(w.cls));
        }
        if (!target) { return; }

        // Designer's widget-box entry name (buttonBox, horizontalSlider, verticalLayoutWidget, ...)
        // wins over the class-derived default, exactly like dropping the entry in Designer. The
        // same name is used when the widget is added without the palette payload (tests, keys).
        const entryName = at?.name ?? paletteDefaultName(cls, at?.defaults);
        const name = entryName
            ? uniqueBaseName(index, entryName, session.draftSpacers)
            : uniqueWidgetName(index, cls, session.draftSpacers);
        // Qt Designer's widget-box templates bring their pages / contents widget along.
        const children = paletteChildNames(index, cls, session.draftSpacers);
        // The widget box entry carries a variant: a vertical scroll bar, slider or line has to
        // be created with the box turned around, not with the horizontal class default.
        const layout = target.node.children.find((node) => node.tag === 'layout');
        // The widget-box template box is the only source of the new <geometry>, exactly as in Qt
        // Designer: the form font and the style sheet change the look of the widget, not its size.
        // The render preview is not needed here (and must not decide the size), so adding a widget
        // no longer waits for it.
        const size: [number, number] = paletteSize(cls, at?.defaults);
        const gridSize = session.gridSize ?? session.lastPayload?.gridSize
            ?? configuredGridSize(vscode.workspace.getConfiguration('qtDesigner', session.docUri));
        const rect = (at?.x !== undefined && at?.y !== undefined)
            ? placeRect(cls, at.x, at.y, at.exactPosition ? 1 : gridSize, size)
            : defaultRect(index, gridSize, size);
        if (isSpacerClass(cls) && !layout) {
            if (at?.layoutSlot !== undefined || index.widgets.get(target.name)?.length !== 1) { return; }
            const draft = { name, owner: target.name, rect, ...defaultSpacerProperties(cls) };
            if (await this.applyText(session, text, true, undefined, { baseText: text, drafts: [...session.draftSpacers, draft] })) {
                await this.render(session, true, false, true);
            }
            return;
        }
        const targetFlat = pickPath && session.flatByPath.get(pickPath.join('.'));
        const placement = at?.layoutSlot !== undefined ? parseLayoutSlot(layout, at.layoutSlot, [])
            : at?.exactPosition && layout && targetFlat
                ? layoutDropPlacement(session.flat, targetFlat, layout, at.x ?? 0, at.y ?? 0) : undefined;
        if (at?.layoutSlot !== undefined && !placement) { return; }
        const r = insertWidget(text, target, cls, name, rect, placement, undefined, at?.defaults, children);
        if (r.error || r.text === undefined) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: {0}',
                r.error ?? vscode.l10n.t('Failed to add the widget')));
            return;
        }
        session.fastRender = true;
        if (!(await this.applyText(session, r.text, true, undefined, { baseText: text, allowTextResize: true }))) {
            session.fastRender = false;
            void vscode.window.showErrorMessage(
                vscode.l10n.t('Qt Designer: Failed to add the widget'));
        }
        this.log.appendLine(`[add] ${cls} ${name} → ${target.name || '(root)'}`);
    }

    /** Delete widgets (all of them at once, one write, one undo step) */
    private async deleteWidgets(
        session: Session, paths: number[][], snapshot?: { text: string; index: UiIndex },
    ): Promise<void> {
        if (paths.length === 1) {
            const page = this.pageContextFor(session, paths[0]);
            if (page && page.containerPath.length < paths[0].length) {
                await this.editPages(session, paths[0], 'deletePage');
                return;
            }
        }
        const { text, index } = snapshot ?? await this.freshIndex(session);
        const targets = [...new Set(paths.flatMap((path) => {
            const widget = path.length ? this.uiWidgetFor(session, path, index) : undefined;
            return widget ? [widget] : [];
        }))];
        const selectedDrafts = new Set(paths.flatMap((p) => this.draftSpacerFor(session, p) ?? []));
        const remaining = session.draftSpacers.filter((spacer) => !selectedDrafts.has(spacer)
            && !index.widgets.get(spacer.owner)?.some((owner) => targets.some((target) =>
                target.node.start <= owner.node.start && target.node.end >= owner.node.end)));
        const drafts = remaining.length < session.draftSpacers.length ? remaining : undefined;
        if (!targets.length && !drafts) {
            void vscode.window.setStatusBarMessage(vscode.l10n.t('Qt Designer: The root widget cannot be deleted'), 2000);
            return;
        }
        const root = this.parseDocument(session, text).root;
        const result = targets.length ? removeWidgets(text, targets, root) : { text };
        const parsed = result.text !== undefined && parseXml(result.text);
        const contains = (widget: UiWidget) => targets.some((target) => target.node.start <= widget.node.start
            && widget.node.end <= target.node.end);
        const entries = (view: UiIndex) => [...view.ordered, ...[...view.spacers.values()].flat()];
        const expected = entries(index).filter((widget) => !contains(widget));
        const actual = parsed ? entries(indexUi(parsed)) : [];
        if (result.text === undefined || !parsed || actual.length !== expected.length
            || actual.some((widget, i) => widget.name !== expected[i].name || widget.cls !== expected[i].cls)) {
            void vscode.window.showErrorMessage(vscode.l10n.t(
                'Qt Designer: The result of the delete looks wrong, aborted (see the output panel)'));
            return;
        }
        session.fastRender = true;
        if (!(await this.applyText(session, result.text, true, undefined, { baseText: text, allowShrink: true, drafts }))) {
            session.fastRender = false;
            void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: Failed to delete the widget'));
            return;
        }
        session.selection = [];
        session.selectedPath = undefined;
        session.propsEpochSent = session.propsEpoch ?? 0;
        this.updateSelectionContext(session);
        this.log.appendLine('[delete] ' + targets.map((widget) => widget.name).join(', '));
        if (!targets.length && drafts) {
            session.fastRender = false;
            await this.render(session, true, false, true);
        }
    }

    /** Arrow-key nudge: move the selected widgets by a parent-relative delta */
    private async nudgeWidgets(
        session: Session, paths: number[][], dx: number, dy: number,
    ): Promise<boolean> {
        if (!dx && !dy) { return false; }
        const { text, index } = await this.freshIndex(session);
        const edits: { widget: UiWidget; rect: string }[] = [];
        let skippedByLayout = 0;
        let notFound = 0;
        const draftMoves = new Map<DraftSpacer, DraftSpacer>();
        const moved: string[] = [];
        const movable = new Set(paths.filter((p) => {
            const flat = session.flatByPath.get(p.join('.'));
            const xml = this.uiWidgetFor(session, p, index);
            return p.length && flat && (xml || flat.draftSpacer) && !flat.inLayout && !xml?.inLayout;
        }).map((p) => p.join('.')));
        for (const p of paths) {
            if (p.length === 0 || p.some((_, i) => movable.has(p.slice(0, i).join('.')))) { continue; }
            const draft = this.draftSpacerFor(session, p);
            if (draft) {
                const [x, y, w, h] = draft.rect.split(',').map(Number);
                draftMoves.set(draft, { ...draft, rect: [x + dx, y + dy, w, h].join(',') });
                continue;
            }
            const xml = this.uiWidgetFor(session, p, index);
            if (!xml) { notFound++; continue; }
            // Widgets inside a layout are positioned by it, Qt Designer cannot drag them either
            if (xml.inLayout || session.flatByPath.get(p.join('.'))?.inLayout) {
                skippedByLayout++;
                continue;
            }
            // Consecutive nudges use the latest document coordinates; missing geometry comes from the render
            const flat = session.flatByPath.get(p.join('.'));
            const local = flat && this.toParentRect(session, p, [flat.x, flat.y, flat.w, flat.h].join(','));
            const [x, y, w, h] = (local || '').split(',').map(Number);
            const r = xmlRect(xml) ?? (local ? { x, y, w, h } : undefined);
            if (!r) { continue; }
            edits.push({
                widget: xml,
                rect: `${r.x + dx},${r.y + dy},${r.w},${r.h}`,
            });
            moved.push(`${xml.name} ${r.x},${r.y}→${r.x + dx},${r.y + dy}`);
        }
        // Log every nudge: it shows whether the key reached the extension and why nothing moved
        this.log.appendLine(
            `[nudge] dx=${dx} dy=${dy} paths=${JSON.stringify(paths)} `
            + `edits=${edits.length} layout=${skippedByLayout} notFound=${notFound}`
            + (moved.length ? ` ${moved.join(' | ')}` : ''));
        if (edits.length === 0 && !draftMoves.size) {
            if (skippedByLayout > 0) {
                void vscode.window.setStatusBarMessage(vscode.l10n.t(
                    'Qt Designer: The selected widgets are positioned by a layout and cannot be nudged'), 2500);
            } else if (notFound > 0) {
                void vscode.window.setStatusBarMessage(vscode.l10n.t(
                    'Qt Designer: The widget was not found in the .ui file'), 2500);
            }
            return false;
        }

        const applied = edits.length ? applyGeometryEdits(text, edits) : { text };
        if (applied.error || applied.text === undefined) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: {0}',
                applied.error ?? vscode.l10n.t('Nudge failed')));
            return false;
        }
        const drafts = draftMoves.size ? session.draftSpacers.map((draft) => draftMoves.get(draft) ?? draft) : undefined;
        return this.applyText(session, applied.text, true, 'nudge:' + JSON.stringify(paths), { baseText: text, drafts });
    }

    /** Root-relative rect -> parent-relative rect */
    private toParentRect(
        session: Session, pathArr: number[], rect: string, destination?: FlatWidget,
    ): string | undefined {
        const nums = rect.split(',').map(Number);
        if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) { return undefined; }
        const parent = destination ?? (pathArr.length === 0
            ? undefined
            : session.flatByPath.get(pathArr.slice(0, -1).join('.')));
        const px = parent ? parent.x : 0;
        const py = parent ? parent.y : 0;
        const [x, y, w, h] = nums;
        return `${Math.round(x - px)},${Math.round(y - py)},`
            + `${Math.max(1, Math.round(w))},${Math.max(1, Math.round(h))}`;
    }

    private async alignWidgets(session: Session, paths: number[][], mode: AlignMode): Promise<void> {
        const parentKey = (p: number[]): string => p.slice(0, -1).join('.');
        const parents = new Set(paths.map(parentKey));
        if (parents.size > 1) {
            void vscode.window.showWarningMessage(vscode.l10n.t(
                'Qt Designer: Only widgets with the same parent can be aligned'));
            return;
        }

        const items: { widget: UiWidget; x: number; y: number; w: number; h: number }[] = [];
        const skipped: string[] = [];
        let container: Container | undefined;

        const { text, index } = await this.freshIndex(session);
        const rootXml = index.ordered[0];
        for (const p of paths) {
            if (p.length === 0) { continue; } // the root has no parent, it cannot be aligned
            const xml = this.uiWidgetFor(session, p, index);
            if (!xml) { continue; }
            const label = xml.name || xml.cls;
            if (xml.inLayout || session.flatByPath.get(p.join('.'))?.inLayout) {
                skipped.push(label);
                continue;
            }
            const r = xmlRect(xml);
            if (!r) { skipped.push(label); continue; }

            // Under the same parent the geometry in the .ui is directly comparable, use it
            const parentPath = p.slice(0, -1);
            const parentXml = parentPath.length === 0
                ? rootXml
                : this.uiWidgetFor(session, parentPath, index);
            const pr = parentXml ? xmlRect(parentXml) : undefined;
            container = pr
                ? { w: pr.w, h: pr.h }
                : { w: session.output?.size.w ?? 0, h: session.output?.size.h ?? 0 };

            items.push({ widget: xml, x: r.x, y: r.y, w: r.w, h: r.h });
        }

        const need = minSelection(mode);
        if (items.length < need) {
            void vscode.window.showWarningMessage(
                vscode.l10n.t('Qt Designer: This needs at least {0} absolutely positioned widgets',
                    need)
                + (skipped.length
                    ? ' ' + vscode.l10n.t('({0} in a layout were skipped)', skipped.length)
                    : ''));
            return;
        }

        const result = alignRects(items.map((i) => ({ x: i.x, y: i.y, w: i.w, h: i.h })), mode, container);
        if ('error' in result) {
            void vscode.window.showWarningMessage(
                vscode.l10n.t('Qt Designer: {0}', result.error));
            return;
        }

        const edits = items.map((it, idx) => ({ widget: it.widget, rect: rectToString(result[idx]) }));
        const applied = applyGeometryEdits(text, edits);
        if (applied.error || applied.text === undefined) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: {0}',
                applied.error ?? vscode.l10n.t('Failed to write the alignment')));
            return;
        }

        if (!(await this.applyText(session, applied.text, true, 'align:' + mode, { baseText: text }))) {
            void vscode.window.showErrorMessage(
                vscode.l10n.t('Qt Designer: Failed to write the alignment'));
        }
        this.log.appendLine(
            `[align] ${mode}: ${items.length} widgets aligned` +
            (skipped.length ? `, skipped widgets inside a layout: ${skipped.join(', ')}` : ''));
    }

    private compoundEdit(session: Session, pathArr: number[], xml: UiWidget, prop: string,
        field: string, value: string): PropEdit | undefined {
        if (READONLY_PROPS.has(prop)
            || (prop === 'geometry' && (xml.inLayout || session.flatByPath.get(pathArr.join('.'))?.inLayout))) {
            return undefined;
        }
        const widget = session.output && findWidget(session.output.root, pathArr);
        const runtime = widget?.properties?.[prop];
        const existing = xml.props.get(prop);
        const kind = existing?.kind ?? (runtime && kindForType(runtime.t, false));
        if (!kind || !COMPOUND_FIELDS.get(kind)?.some((candidate) => candidate.name === field)) { return undefined; }
        return {
            widget: xml, prop, kind, value,
            field,
            otherValues: compoundPropertyValues(kind, runtime?.v ?? existing?.value ?? '', runtime?.parts, existing),
        };
    }

    private applyOrientationEdit(session: Session, text: string, index: UiIndex,
        paths: number[][], value: string): EditResult {
        const direction = value.split('::').pop();
        if (direction !== 'Horizontal' && direction !== 'Vertical') {
            return { error: vscode.l10n.t('This property field is not editable') };
        }
        const edits: PropEdit[] = [];
        const rotated: { ordinal: number; rect: string }[] = [];
        for (const path of paths) {
            const xml = this.uiWidgetFor(session, path, index);
            if (!xml) { continue; }
            edits.push({ widget: xml, prop: 'orientation', kind: 'enum', value: 'Qt::' + direction });
            const flat = session.flatByPath.get(path.join('.'));
            // A "Line" is a QFrame at runtime, so its class has to come from the .ui: Designer's
            // line is the same widget with the direction turned around, and its box follows.
            const rotates = ROTATE_ON_ORIENTATION.has(flat?.cls ?? '') || xml.cls === 'Line';
            if (!flat || !rotates || flat.inLayout || xml.inLayout) { continue; }
            const widget = session.output && findWidget(session.output.root, path);
            const current = xml.props.get('orientation')?.value ?? widget?.properties.orientation?.v;
            const previous = current?.split('::').pop();
            if (!previous || previous === direction) { continue; }
            const fromXml = xmlRect(xml);
            const local = fromXml ? undefined
                : this.toParentRect(session, path, [flat.x, flat.y, flat.w, flat.h].join(','));
            const rect = fromXml ? [fromXml.x, fromXml.y, fromXml.w, fromXml.h] : local?.split(',').map(Number);
            if (!rect) { continue; }
            const [x, y, width, height] = rect;
            // A box that agrees with the old direction simply turns around. A box that disagrees
            // with it (an older drop, or a hand-written .ui) keeps its length and takes the class
            // thickness, so turning the bar around repairs it instead of mirroring the mistake.
            const coherent = previous === 'Vertical' ? height >= width : width >= height;
            const [w, h] = coherent
                ? [height, width]
                : orientedFootprint(flat.cls, direction, Math.max(width, height));
            rotated.push({ ordinal: index.ordered.indexOf(xml), rect: [x, y, w, h].join(',') });
        }
        const oriented = applyPropEdits(text, edits);
        if (!rotated.length || oriented.text === undefined || oriented.error) { return oriented; }
        const updated = indexUi(parseXml(oriented.text));
        if (updated.ordered.length !== index.ordered.length) {
            return { error: vscode.l10n.t('This property field is not editable') };
        }
        return applyGeometryEdits(oriented.text, rotated.map(({ ordinal, rect }) => ({
            widget: updated.ordered[ordinal], rect,
        })));
    }

    private async resetPropertyRow(session: Session, msg: Record<string, unknown>): Promise<void> {
        const targets = Array.isArray(msg.paths) ? msg.paths : [msg.path];
        if (typeof msg.name !== 'string' || !session.output) { return; }
        const { text, index } = await this.freshIndex(session);
        const edits = new Map<number, (source: string) => string>();
        const context = this.propContext(session, targets.length, this.focusWidgetNames(session));
        for (const target of targets) {
            if (!Array.isArray(target) || this.draftSpacerFor(session, target)) { continue; }
            const xml = this.uiWidgetFor(session, target, index);
            const widget = findWidget(session.output.root, target);
            if (!xml || !widget || (typeof msg.widgetName === 'string' && xml.name !== msg.widgetName)) { continue; }
            const page = this.pageFor(session, target);
            const row = this.propertyRowsFor(session, target, widget, xml, context)
                .find((candidate) => candidate.name === msg.name && candidate.resettable);
            if (!row) { continue; }
            const prop = row.prop ?? row.name;
            if (row.name === 'activeSubWindowTitle' && widget.activeSubWindow) {
                const current = index.widgets.get(widget.activeSubWindow)?.find((candidate) => candidate.parent === xml.node);
                const property = current?.props.get('windowTitle')?.node;
                if (property) { edits.set(property.start, (source) => resetProperty(source, property)); }
            } else if (page && pageFields(page.cls).some((field) => field.name === row.name)) {
                const attr = pageFields(page.cls).find((field) => field.name === row.name)?.attr;
                const current = this.uiWidgetFor(session, page.path, index);
                const property = attr && current?.parent === xml.node ? current.attrs.get(attr)?.node : undefined;
                if (property) { edits.set(property.start, (source) => resetProperty(source, property)); }
            } else if (row.gridItem && xml.layoutItem) {
                const item = xml.layoutItem;
                edits.set(item.start, (source) => removeXmlNodeAttribute(source, item, prop === 'rows' ? 'rowspan' : 'colspan'));
            } else if (row.layoutName !== undefined) {
                const layout = xml.node.children.find((node) => node.tag === 'layout');
                if (!layout) { continue; }
                const property = layout.children.find((node) => node.tag === 'property' && node.attrs.name === prop);
                if (property) {
                    edits.set(property.start, (source) => resetProperty(source, property));
                } else {
                    edits.set(layout.start, (source) => removeXmlNodeAttribute(source, layout, prop));
                }
            } else {
                const property = (widget.properties[prop]?.designerAttribute ? xml.attrs : xml.props).get(prop)?.node;
                // A sub-row of an all-or-nothing property (cursor / locale) resets the whole
                // property: `resetProperty()` only removes `<font>` children and would keep
                // the element, leaving the row unchanged.
                if (property) { edits.set(property.start, (source) => resetProperty(source, property, inspectorResetField(row))); }
            }
        }
        let updated = text;
        for (const [, edit] of [...edits].sort(([a], [b]) => b - a)) { updated = edit(updated); }
        if (updated === text) { return; }
        session.propsEpoch = (session.propsEpoch ?? 0) + 1;
        if (!(await this.applyText(session, updated, true, undefined, { baseText: text }))) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: Failed to modify the .ui file'));
        }
    }

    private dockMainWindow(index: UiIndex, widget: UiWidget): UiWidget | undefined {
        let parent = widget.parent;
        while (parent) {
            const owner = index.widgets.get(parent.attrs.name)?.find((candidate) => candidate.node === parent);
            if (!owner || owner.cls === 'QMainWindow') { return owner; }
            parent = owner.parent;
        }
        return undefined;
    }

    private async applyPropertyEdit(session: Session, msg: Record<string, unknown>): Promise<void> {
        const p = msg.path as number[] | undefined;
        const prop = String(msg.prop ?? '');
        const kind = String(msg.kind ?? '');
        const value = String(msg.value ?? '');
        if (!Array.isArray(p) || !prop) { return; }

        const { text, index } = await this.freshIndex(session);
        const draft = this.draftSpacerFor(session, p);
        if (draft) {
            if (typeof msg.widgetName === 'string' && msg.widgetName !== draft.name) { return; }
            const edited = { ...draft };
            const [x, y, width, height] = draft.rect.split(',').map(Number);
            let w = width;
            let h = height;
            if (prop === 'objectName') {
                const name = value.trim();
                if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) || name === draft.name
                    || index.widgets.has(name) || index.spacers.has(name)
                    || session.draftSpacers.some((item) => item.name === name)) { return; }
                edited.name = name;
            } else if (prop === 'orientation' && ['Qt::Horizontal', 'Qt::Vertical'].includes(value)) {
                if (value === draft.orientation) { return; }
                edited.orientation = value;
                [w, h] = [h, w];
                edited.sizeHint = draft.sizeHint.split(/[,x]/).reverse().join(',');
            } else if (prop === 'sizeType' && SPACER_POLICIES.includes(value)) {
                edited.sizeType = value;
            } else if (prop === 'sizeHint') {
                const size = draft.sizeHint.split(/[,x]/).map(Number);
                if (msg.field === 'width') { size[0] = Number(value); }
                else if (msg.field === 'height') { size[1] = Number(value); }
                else { size.splice(0, 2, ...value.split(/[,x]/).map(Number)); }
                if (size.length !== 2 || size.some((n) => !Number.isInteger(n) || n < 0 || n > 16777215)) { return; }
                edited.sizeHint = size.join(',');
                [w, h] = size.map((n) => Math.max(1, n));
            } else { return; }
            edited.rect = [x, y, w, h].join(',');
            const drafts = session.draftSpacers.map((item) => item === draft ? edited : item);
            if (await this.applyText(session, text, true, undefined, { baseText: text, drafts })) {
                if (edited.name !== draft.name) {
                    this.post(session, { type: 'renameWidget', path: p, previous: draft.name, name: edited.name });
                }
                session.propsEpoch = (session.propsEpoch ?? 0) + 1;
                await this.render(session, true, false, true);
            }
            return;
        }
        const xml = this.uiWidgetFor(session, p, index);
        if (!xml || (typeof msg.widgetName === 'string' && xml.name !== msg.widgetName)) {
            void vscode.window.showWarningMessage(vscode.l10n.t(
                'Qt Designer: The widget was not found in the .ui file, cannot write property {0}',
                prop));
            return;
        }

        const widget = session.output && findWidget(session.output.root, p);
        const editor = controlValueEditor(widget);
        // Typed editors (cursor / locale, flags, numbers) validate the edit and hand back the
        // complete property value. `undefined` means no editor owns it and the chain below decides.
        if (await this.structuredEdit(session, [p], msg)) { return; }
        const typed = msg.layoutName === undefined && !msg.gridItem && GEOMETRY_FIELDS[prop] === undefined
            ? this.inspectorEditFor(session, xml, widget, prop, msg.field, value) : undefined;
        if (typed && 'error' in typed) {
            void vscode.window.showWarningMessage(vscode.l10n.t('Qt Designer: {0}', typed.error));
            this.post(session, { type: 'propError', name: String(msg.name ?? ''), path: p, message: typed.error });
            return;
        }
        let result;
        const page = this.pageFor(session, p);
        const pageField = page && pageFields(page.cls).find((field) => field.name === prop);
        if (widget?.class === 'QMdiArea' && (prop === 'activeSubWindowName' || prop === 'activeSubWindowTitle')) {
            const active = widget.activeSubWindow && index.widgets.get(widget.activeSubWindow)
                ?.find((subWindow) => subWindow.parent === xml.node);
            if (!active) { return; }
            result = prop === 'activeSubWindowName'
                ? renameWidget(text, active, value, this.parseDocument(session, text).root)
                : setWidgetProperty(text, active, 'windowTitle', 'string', value);
        } else if (widget?.class === 'QDockWidget' && prop === 'docked') {
            const main = this.dockMainWindow(index, xml);
            const target = value === 'true' ? main : index.ordered.find((candidate) =>
                candidate.parent === main?.node && candidate.cls === 'QWidget');
            if (!target || !main || xml.parent === target.node || xml.inLayout) { return; }
            const bounds = session.flat.find((candidate) => candidate.name === target.name && !candidate.internal);
            const rect = session.flatByPath.get(p.join('.'));
            if (!bounds || !rect) { return; }
            result = reparentWidgets(text, target, [{ widget: xml, rect: [
                Math.max(0, rect.x - bounds.x), Math.max(0, rect.y - bounds.y), rect.w, rect.h,
            ].join(',') }]);
        } else if (widget?.class === 'QDockWidget' && prop === 'dockWidgetArea') {
            if (!['1', '2', '4', '8'].includes(value) || xml.parent?.attrs.class !== 'QMainWindow') { return; }
            result = setWidgetAttribute(text, xml, prop, 'number', value);
        } else if (page && pageField) {
            const freshPage = this.uiWidgetFor(session, page.path, index);
            if (!freshPage || freshPage.parent !== xml.node) { return; }
            result = pageField.attr
                ? setWidgetAttribute(text, freshPage, pageField.attr, pageField.kind, value)
                : renameWidget(text, freshPage, value, this.parseDocument(session, text).root);
        } else if (prop === 'objectName' && msg.layoutName === undefined) {
            if (session.draftSpacers.some((item) => item.name === value.trim())) {
                void vscode.window.showWarningMessage(vscode.l10n.t('Object names must be unique in the form'));
                return;
            }
            result = renameWidget(text, xml, value, this.parseDocument(session, text).root);
        } else if (msg.gridItem === true) {
            result = editGridPosition(text, xml, prop, value);
        } else if (typeof msg.layoutName === 'string') {
            const layout = xml.node.children.find((node) => node.tag === 'layout');
            if (!layout || (layout.attrs.name ?? '') !== msg.layoutName) { return; }
            if (prop === 'packToStart' && (layout.attrs.class === 'QHBoxLayout' || layout.attrs.class === 'QVBoxLayout')) {
                if (value !== 'true' && value !== 'false') { return; }
                const trailing = trailingSpacerItem(layout);
                if (value === 'true' && !trailing) {
                    let name = 'qtuiTrailingSpacer';
                    for (let i = 2; index.widgets.has(name) || index.spacers.has(name); i++) { name = 'qtuiTrailingSpacer_' + i; }
                    result = packBoxLayout(text, xml, layout, name);
                } else if (value === 'false' && trailing) {
                    const name = trailing.children.find((child) => child.tag === 'spacer')?.attrs.name;
                    const spacer = name && index.spacers.get(name)?.find((item) => item.layoutItem === trailing);
                    if (!spacer) { return; }
                    result = removeWidgets(text, [spacer], this.parseDocument(session, text).root);
                } else {
                    return;
                }
            } else {
                result = editLayoutProperty(text, layout, prop, value);
            }
        } else if (xml.node.tag === 'spacer' && prop === 'orientation') {
            if (value !== 'Qt::Horizontal' && value !== 'Qt::Vertical') { return; }
            result = setWidgetProperty(text, xml, prop, 'enum', value);
        } else if (editor?.prop === prop) {
            result = setControlValue(text, xml, editor, value);
        } else if (typed) {
            if (isUnwritableProp(widget, prop, false) || widget?.properties?.[prop]?.designerEnabled === false) { return; }
            result = widget?.properties?.[prop]?.designerAttribute ? setWidgetAttribute(text, xml, prop, typed.kind, typed.value)
                : setWidgetProperty(text, xml, prop, typed.kind, typed.value);
        } else if (typeof msg.field === 'string') {
            // a stale panel can still offer a field of a READ-only property (sizeHint.width)
            const edit = isUnwritableProp(widget, prop, false)
                ? undefined : this.compoundEdit(session, p, xml, prop, msg.field, value);
            result = edit
                ? setCompoundField(text, xml, prop, edit.kind, msg.field, value, edit.otherValues ?? {})
                : { error: vscode.l10n.t('This property field is not editable') };
        } else if (msg.isAttribute || widget?.properties?.[prop]?.designerAttribute) {
            result = setWidgetAttribute(text, xml, prop, kind, value);
        } else if (prop === 'orientation') {
            result = this.applyOrientationEdit(session, text, index, [p], value);
        } else {
            const geo = geometryEditFor(xml, prop, value);
            // A READ-only Qt property (QProgressBar::text, QComboBox::count ...) has no setter, so
            // writing it only leaves a dead <property> in the file. Refuse even if an older panel
            // (or a helper built without the `w` flag) still offered the row.
            if (isUnwritableProp(widget, prop, !!geo)) {
                void vscode.window.showWarningMessage(vscode.l10n.t(
                    'Qt Designer: {0} is a read-only Qt property and cannot be stored in the .ui file',
                    prop));
                return;
            }
            result = geo
                ? setWidgetProperty(text, xml, 'geometry', 'rect', geo)
                : setWidgetProperty(text, xml, prop, kind, value);
        }
        if (result.error || result.text === undefined) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: {0}',
                result.error ?? vscode.l10n.t('Failed to write')));
            return;
        }
        session.propsEpoch = (session.propsEpoch ?? 0) + 1;
        const renamedOwner = prop === 'objectName' && msg.layoutName === undefined
            && session.draftSpacers.some((item) => item.owner === xml.name);
        if (!(await this.applyText(session, result.text, true, `prop:${prop}:${msg.field ?? ''}:${xml.name}`, {
            baseText: text,
            drafts: renamedOwner ? session.draftSpacers.map((item) =>
                item.owner === xml.name ? { ...item, owner: value.trim() } : item) : undefined,
            allowTextResize: kind === 'string' || kind === 'cstring' || STRUCTURED_KINDS.has(kind)
                || prop === 'packToStart',
        }))) {
            void vscode.window.showErrorMessage(
                vscode.l10n.t('Qt Designer: Failed to modify the .ui file'));
        } else if (prop === 'objectName' && result.text !== text) {
            const name = value.trim();
            if (session.overrides[xml.name]) {
                session.overrides[name] = session.overrides[xml.name];
                delete session.overrides[xml.name];
            }
            this.post(session, { type: 'renameWidget', path: p, previous: xml.name, name });
        }
    }

    // -------------------------------------------------------------- HTML

    private html(webview: vscode.Webview, scope?: vscode.Uri): string {
        const nonce = randomNonce();

        // Webview strings: the English key is the source, vscode.l10n injects the translation
        const L10N_KEYS = [
            'Unsaved',
            '{0} (click to switch)',
            'Manage pages',
            'Select page container',
            'Move into {0}', 'Place in {0}',
            'Insert row {0}', 'Insert column {0}', 'Row {0}, column {1}',
            'Line {0}',
            'No widget matches "{0}"',
            'Click the arrow beside a widget, or use the Expand button at the top right',
            'Expand {0}',
            'Collapse {0}',
            'The selected widgets are positioned by a layout and cannot be nudged',
            'Nothing selected',
            '{0} selected',
            'Rubber band: {0} widgets',
            '(multiple values)',
            'Class',
            '(rendered as {0})',
            'Object name',
            'Position',
            'Source: ',
            'Line {0} ↗',
            '(empty)',
            'Item #{0}',
            'Move up',
            'Move down',
            'Delete this item',
            '+ Add item',
            'Append an item',
            'Edit Items',
            'Close (Esc)',
            'Changes are written to the .ui immediately; Ctrl+Z undoes them',
            'Close',
            'Common properties',
            'Dynamic properties',
            'No property matches', 'Increase value', 'Decrease value', 'Reset {0}', 'Choose image for {0}',
            'Edit Style Sheet…', 'Resource not found in the preview: {0}. Check the path or include its resource bundle.',
            'Rendered gap between items: {0} px',
            'Free space inside vertical margins (top / bottom): {0} / {1} px',
            'Free space inside horizontal margins (left / right): {0} / {1} px',
            '({0} selected)',
            'Multi-selection',
            '{0} widgets',
            'Note',
            'Only properties shared by all selected widgets are listed; edits apply to all of them',
            '   declared in {0}',
            'set explicitly in the .ui file',
            'System default',
            '(unavailable)',
            'Edit widget text',
            'Enter to save · Shift+Enter for a new line · Esc to cancel',
            'Enter to save · Esc to cancel',
            'Script error: {0}',
        ];
        const l10n: Record<string, string> = { ...vscode.l10n.bundle };
        for (const k of L10N_KEYS) { l10n[k] = vscode.l10n.t(k); }

        // The webview of a custom editor may read the extension's own folder (official example)
        // Append the file mtime as a query string so the webview does not reuse cached JS/CSS
        const media = (f: string): vscode.Uri => {
            const p = vscode.Uri.joinPath(this.context.extensionUri, 'media', f);
            const uri = webview.asWebviewUri(p);
            let stamp = '';
            try { stamp = String(Math.round(fs.statSync(p.fsPath).mtimeMs)); } catch { /* ignore */ }
            if (!stamp || typeof uri.with !== 'function') { return uri; }
            return uri.with({ query: 'v=' + stamp });
        };
        // The color lands in a style attribute of the <body>. A real color never carries
        // HTML syntax or a semicolon, so this only fences a broken setting out of the
        // attribute and out of a second CSS declaration; valid values pass through as they are.
        // Every later change arrives through the render payload (see canvasColor there), so the
        // webview never has to be reloaded for a saved colour.
        // Same scope as the render payload below, so the first frame and the HTML cannot disagree
        // about the colour of a multi-root window.
        const canvas = configuredCanvasColor(scope);
        return `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: ${webview.cspSource}; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${media('preview.css')}">
<link rel="stylesheet" href="${media('styleSheetEditor.css')}">
<link rel="stylesheet" href="${media('richTipEditor.css')}">
<link rel="stylesheet" href="${media('textEditorDialog.css')}">
${INSPECTOR_WEBVIEW.styles.map(f => `<link rel="stylesheet" href="${media(f)}">`).join('\n')}
<title>Qt Designer</title>
</head>
<body${canvas ? ` style="--qtui-canvas:${canvas}"` : ''}>
  <header id="bar">
    <span id="title" class="title">Qt Designer</span>
    <span id="meta" class="meta"></span>
    <div class="grid-tools" role="group" aria-label="${vscode.l10n.t('Canvas grid')}">
      <button id="gridToggle" type="button" aria-label="${vscode.l10n.t('Show grid')}" aria-pressed="true" title="${vscode.l10n.t('Show or hide the grid')}">
        ${toolbarIcon('M3 3h.01M8 3h.01M13 3h.01M3 8h.01M8 8h.01M13 8h.01M3 13h.01M8 13h.01M13 13h.01')}
      </button>
      <label class="grid-ctl" title="${vscode.l10n.t('Grid spacing; also the arrow-key step')}">
        <span>${vscode.l10n.t('Grid')}</span>
        <input id="gridInput" aria-label="${vscode.l10n.t('Grid spacing')}" type="number" min="1" max="200" step="1" value="10">
        <span>px</span>
      </label>
    </div>
    <label class="style-ctl" title="${vscode.l10n.t('Qt widget style for the preview')}">
      <span>${vscode.l10n.t('Style')}</span>
      <select id="previewStyle" aria-label="${vscode.l10n.t('Qt preview style')}" disabled><option value="">${vscode.l10n.t('System default')}</option></select>
    </label>
    <button id="paletteToggle" aria-controls="palette" aria-expanded="true">${vscode.l10n.t('Widget box')}</button>
    <button id="openResources">${vscode.l10n.t('Resource Editor…')}</button>
    <button id="undo" aria-label="${vscode.l10n.t('Undo')}" title="${vscode.l10n.t('Undo (Ctrl+Z)')}">↶</button>
    <button id="redo" aria-label="${vscode.l10n.t('Redo')}" title="${vscode.l10n.t('Redo (Ctrl+Shift+Z)')}">↷</button>
    <button id="zoomOut" aria-label="${vscode.l10n.t('Zoom out')}" title="${vscode.l10n.t('Zoom out')}">−</button>
    <span id="zoomLabel" class="zoom">100%</span>
    <button id="zoomIn" aria-label="${vscode.l10n.t('Zoom in')}" title="${vscode.l10n.t('Zoom in')}">+</button>
    <button id="fit" title="${vscode.l10n.t('Fit to window')}">${vscode.l10n.t('Fit')}</button>
    <button id="refresh" title="${vscode.l10n.t('Re-render')}">${vscode.l10n.t('Refresh')}</button>
  </header>
  <div id="alignBar">
    <span id="selCount" class="sel-count">${vscode.l10n.t('Nothing selected')}</span>
    <span class="grow"></span>
    <div id="textAlign" class="align-tools" role="group" aria-label="${vscode.l10n.t('Text alignment')}" hidden>
      ${toolbarButton('ta', 'left', vscode.l10n.t('Text left'), 'M3 3.5h10M3 6.5h6M3 9.5h10M3 12.5h6')}
      ${toolbarButton('ta', 'hcenter', vscode.l10n.t('Text centered'), 'M3 3.5h10M5 6.5h6M3 9.5h10M5 12.5h6')}
      ${toolbarButton('ta', 'right', vscode.l10n.t('Text right'), 'M3 3.5h10M7 6.5h6M3 9.5h10M7 12.5h6')}
    </div>
    <div id="layoutTools" class="layout-tools" hidden>
      <div class="align-tools" role="group" aria-label="${vscode.l10n.t('Horizontal widget alignment')}">
        ${toolbarButton('align', 'left', vscode.l10n.t('Align left'), 'M3 2v12M5 4h6v3H5zM5 9h9v3H5z')}
        ${toolbarButton('align', 'hcenter', vscode.l10n.t('Align horizontal center'), 'M8 2v2m0 3v2m0 3v2M4 4h8v3H4zM2 9h12v3H2z')}
        ${toolbarButton('align', 'right', vscode.l10n.t('Align right'), 'M13 2v12M5 4h6v3H5zM2 9h9v3H2z')}
      </div>
      <div class="align-tools" role="group" aria-label="${vscode.l10n.t('Vertical widget alignment')}">
        ${toolbarButton('align', 'top', vscode.l10n.t('Align top'), 'M2 3h12M4 5h3v6H4zM9 5h3v9H9z')}
        ${toolbarButton('align', 'vcenter', vscode.l10n.t('Align vertical center'), 'M2 8h2m3 0h2m3 0h2M4 4h3v8H4zM9 2h3v12H9z')}
        ${toolbarButton('align', 'bottom', vscode.l10n.t('Align bottom'), 'M2 13h12M4 5h3v6H4zM9 2h3v9H9z')}
      </div>
      <div class="align-tools" role="group" aria-label="${vscode.l10n.t('Widget size')}">
        ${toolbarButton('align', 'sameWidth', vscode.l10n.t('Same width'), 'M2 3v10M14 3v10M4 6h8v4H4z')}
        ${toolbarButton('align', 'sameHeight', vscode.l10n.t('Same height'), 'M3 2h10M3 14h10M6 4h4v8H6z')}
        ${toolbarButton('align', 'sameSize', vscode.l10n.t('Same size'), 'M3 3h8v8H3zM13 5v8H5')}
      </div>
      <div class="align-tools" role="group" aria-label="${vscode.l10n.t('Widget spacing')}">
        ${toolbarButton('align', 'hdistribute', vscode.l10n.t('Distribute horizontally'), 'M2 5h2v6H2zM7 5h2v6H7zM12 5h2v6h-2z')}
        ${toolbarButton('align', 'vdistribute', vscode.l10n.t('Distribute vertically'), 'M5 2h6v2H5zM5 7h6v2H5zM5 12h6v2H5z')}
        ${toolbarButton('align', 'hspaceEven', vscode.l10n.t('Space evenly horizontally'), 'M2 3v10M14 3v10M5 5h2v6H5zM9 5h2v6H9z')}
        ${toolbarButton('align', 'vspaceEven', vscode.l10n.t('Space evenly vertically'), 'M3 2h10M3 14h10M5 5h6v2H5zM5 9h6v2H5z')}
      </div>
    </div>
  </div>
  <div id="sheetWarnings" class="sheet-warnings" aria-label="${vscode.l10n.t('Qt Designer setting problems')}" hidden>
    <button type="button" id="sheetWarningsToggle" class="sheet-warnings-head" aria-expanded="false" aria-controls="sheetWarningsBody">
      <span class="sheet-warnings-icon" aria-hidden="true"></span>
      <span id="sheetWarningsTitle" class="sheet-warnings-title"></span>
      <span class="sheet-warnings-chevron" aria-hidden="true"></span>
    </button>
    <div id="sheetWarningsBody" class="sheet-warnings-body" hidden></div>
  </div>
  <main id="designerMain" class="inspector-auto-hide">
    <aside id="palette" aria-label="${vscode.l10n.t('Widget box')}">
      <div class="side-search"><input id="paletteSearch" type="search" aria-label="${vscode.l10n.t('Filter the widget box')}" placeholder="${vscode.l10n.t('Filter widgets')}"></div>
${paletteHtml()}
      <div id="paletteEmpty" class="tree-hint" hidden>${vscode.l10n.t('No widget matches')}</div>
    </aside>
    <section id="viewport"><div id="canvasWrap"><canvas id="rulerH"></canvas><canvas id="rulerV"></canvas><div id="stage"><img id="shot" alt=""><img id="nativeHover" alt="" hidden><div id="nudgeLayer" aria-hidden="true"></div><div id="dragLayer" aria-hidden="true"></div><div id="grid"></div><div id="hover" hidden></div><div id="ghost" hidden></div><div id="hotspots"></div><div id="layoutDecorations" aria-hidden="true"></div><div id="guides"></div><div id="markers"></div><div id="pageCtl"></div><div id="band" hidden></div></div></div></section>
    <aside id="side" aria-label="${vscode.l10n.t('Inspector')}">
      <div id="sideTabs" class="side-tabs" role="group" aria-label="${vscode.l10n.t('Inspector')}">
        <button type="button" class="side-tab" data-pane="tree" aria-controls="paneTree" aria-expanded="false" title="${vscode.l10n.t('Widget tree')}">${vscode.l10n.t('Widget tree')}</button>
        <button type="button" class="side-tab" data-pane="props" aria-controls="paneProps" aria-expanded="false" title="${vscode.l10n.t('Properties')}">${vscode.l10n.t('Properties')}</button>
      </div>
      <button type="button" id="sidePin" aria-controls="sideContent" aria-pressed="false" aria-label="${vscode.l10n.t('Pin inspector')}" title="${vscode.l10n.t('Pin inspector')}" hidden>
        <span class="side-pin-icon" aria-hidden="true"></span>
      </button>
      <div id="sideContent" class="side-content" hidden>
        <div id="paneTree" class="side-pane" hidden>
          <div class="side-head">${vscode.l10n.t('Widget tree')}<span class="grow"></span><button id="treeExpand" class="mini" title="${vscode.l10n.t('Expand all')}">${vscode.l10n.t('Expand')}</button><button id="treeCollapse" class="mini" title="${vscode.l10n.t('Collapse all')}">${vscode.l10n.t('Collapse')}</button></div>
          <div class="side-search"><input id="treeSearch" type="text" placeholder="${vscode.l10n.t('Search widgets (object name / class)')}"></div>
          <div id="tree" class="tree"></div>
        </div>
        <div id="paneProps" class="side-pane" hidden>
          <div class="side-head">${vscode.l10n.t('Properties')} <span id="propFor" class="muted"></span></div>
          <div class="side-search"><input id="propSearch" type="text" aria-label="${vscode.l10n.t('Search properties or class names')}" placeholder="${vscode.l10n.t('Search properties or class names')}"></div>
          <div id="props" class="props"></div>
        </div>
      </div>
    </aside>
  </main>
  <div id="hud" hidden></div>
  <div id="coords" hidden></div>
  <div id="error" role="alert" hidden></div>
  <div id="status" role="status"></div>
  <script nonce="${nonce}">window.__qtuiL10n = ${JSON.stringify(l10n).replace(/</g, '\\u003c')};</script>
  <script nonce="${nonce}" src="${media('tree.js')}"></script>
  <script nonce="${nonce}" src="${media('styleSheetEditor.js')}"></script>
  <script nonce="${nonce}" src="${media('richTipEditor.js')}"></script>
  ${INSPECTOR_WEBVIEW.scripts.map(f => `<script nonce="${nonce}" src="${media(f)}"></script>`).join('\n')}
  <script nonce="${nonce}" src="${media('client.js')}"></script>
</body>
</html>`;
    }
}

// -------------------------------------------------------------------- helpers

/**
 * Widgets with "items" (an `<item>` list): the properties panel shows an editable list.
 * The test uses the **runtime class**, so custom widgets degraded to QComboBox count too.
 */
const ITEM_CLASSES = new Set(['QComboBox', 'QListWidget']);

/**
 * Fallback for read-only properties the helper cannot report: a helper built before the `w`
 * flag existed still dumps them as ordinary values, so they are greyed out by name as well.
 */
const READONLY_PROPS = new Set([
    'sizeHint', 'minimumSizeHint', 'frameGeometry', 'normalGeometry',
    'childrenRect', 'rect', 'size', 'pos', 'frameSize',
    // geometry itself is writable (through the rect path), it must not be listed here
]);

/** These are derived from geometry: changing them must rewrite <rect>, not a standalone <property> */
const GEOMETRY_FIELDS: Record<string, number> = { x: 0, y: 1, width: 2, height: 3 };

/**
 * The few read-only Qt properties the panel may still change, because the edit is rewritten
 * into a writable one: x / y / width / height become a new geometry <rect> (geometryEditFor).
 */
const DERIVED_EDITABLE_PROPS = new Set(Object.keys(GEOMETRY_FIELDS));

/**
 * One problem of the global style sheet setting as the user reads it. The codes come from
 * lookConfig (path problems of the extension) and from the helper (structure of the sheet and
 * the messages the real Qt parser printed), so the wording lives here, once.
 */
function styleSheetWarningText(issue: StyleSheetIssue): string {
    const detail = issue.detail ?? '';
    switch (issue.code) {
        case 'missingPath':
            return vscode.l10n.t('Style sheet file not found: {0}', detail);
        case 'notFile':
            return vscode.l10n.t('The style sheet path is not a file: {0}', detail);
        case 'readFailed':
            return vscode.l10n.t('The style sheet file could not be read: {0}', detail);
        case 'inlineWriteFailed':
            return vscode.l10n.t('The style sheet text could not be written to a temporary file, so it was not applied');
        case 'quotedWrapper':
            return vscode.l10n.t('The whole style sheet is wrapped in quotes, Qt ignores it. Paste the text without the outer quotes of setStyleSheet("...")');
        case 'setStyleSheetCall':
            return vscode.l10n.t('The style sheet looks like C++ code (setStyleSheet(...)), paste only the sheet text');
        case 'unclosedBrace':
            return vscode.l10n.t('The style sheet has a rule that is never closed with }');
        case 'unexpectedBrace':
            return vscode.l10n.t('The style sheet has a } without a matching {');
        case 'unclosedUrl':
            return vscode.l10n.t('The style sheet has an unclosed url(');
        // The same wording as the settings.json diagnostic (styleSheetIssueText in
        // styleSheetSettings.ts): one problem reads the same in both places.
        case 'invalidSelector':
            return vscode.l10n.t('The widget selector {0} starts with a digit and can prevent Qt from parsing the style sheet. Use a class name such as QCheckBox', detail);
        case 'qtParseError':
            return vscode.l10n.t('Qt reported a style sheet problem: {0}', detail);
        default:
            return detail ? `${issue.code}: ${detail}` : issue.code;
    }
}

/**
 * The settings only the *running* Qt can judge: `qtDesigner.style` and `qtDesigner.paletteFrom`
 * go to QStyleFactory::create(), which answers an unknown name with nothing at all, so the
 * preview used to keep the platform style and palette in silence. The helper reports its real
 * QStyleFactory::keys() (`out.availableStyles`), so an unknown name becomes a strip entry
 * instead of a shrug. Empty means "platform default", the compare is case-insensitive (Qt
 * reports "Fusion", users type "fusion"), and no catalog (an older helper) means no verdict.
 * `qtDesigner.font` is deliberately absent: QFont resolves unknown families through aliases
 * and font substitution, so `catalogs.fonts` is not the set of accepted spellings and a miss
 * would be a false alarm - the preview honestly shows the resolved family (`out.font`).
 */
export function lookSettingWarnings(look: {
    style?: string;
    paletteFrom?: string;
    availableStyles?: string[];
    appliedStyle?: string;
}): string[] {
    const known = look.availableStyles;
    if (!known || known.length === 0) { return []; }
    const unknown = (value: string | undefined) => {
        const name = (value ?? '').trim();
        return name && !known.some((k) => k.toLowerCase() === name.toLowerCase()) ? name : '';
    };
    const out: string[] = [];
    const style = unknown(look.style);
    if (style) {
        out.push(vscode.l10n.t('The style "{0}" is not available with this Qt; the preview uses "{1}".',
            style, look.appliedStyle ?? ''));
    }
    const paletteFrom = unknown(look.paletteFrom);
    if (paletteFrom) {
        out.push(vscode.l10n.t('The palette style "{0}" is not available with this Qt, so it was ignored.', paletteFrom));
    }
    return out;
}

/**
 * `qtDesigner.canvasColor`, trimmed and empty when it is not set. The value comes out of a
 * hand-typed settings.json, so it may be a number, an object or null: those are "no colour" and
 * are dropped here instead of being stringified - anything without `.replace()` used to throw
 * while the panel HTML was built, which left every preview closed.
 * One reader for both places the colour travels (the initial HTML and the render payload), so
 * the two can never disagree about what the setting says.
 */
function configuredCanvasColor(scope?: vscode.Uri): string {
    const raw = vscode.workspace.getConfiguration('qtDesigner', scope).get<unknown>('canvasColor');
    return sanitizeCanvasColor(typeof raw === 'string' ? raw.trim() : '');
}

/**
 * qtDesigner.canvasColor goes into the body's style attribute of the panel HTML. HTML
 * metacharacters leave the attribute alone and a semicolon could open a second declaration;
 * no CSS color contains either, so every legitimate value passes byte for byte unchanged.
 * The webview gets this same value: in a CSS custom property an entity is meaningless, but no
 * real colour carries one, so one sanitizer covers both paths.
 */
function sanitizeCanvasColor(value: unknown): string {
    if (typeof value !== 'string') { return ''; }
    const entities: Record<string, string> = {
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    };
    return value.replace(/[&<>"']/g, (c) => entities[c] ?? c).replace(/;/g, '');
}

/**
 * Qt declares some properties READ-only (`Q_PROPERTY(QString text READ text)`): QProgressBar::text,
 * QLineEdit::displayText, QComboBox::count, QWidget::sizeHint ... With no setter QUiLoader drops
 * the <property>, so Designer hides those rows (QDesignerPropertySheet::isVisible) and so does this
 * panel. `prop` is undefined for properties that only exist in the .ui (dynamic ones): still listed.
 */
function isReadOnlyProp(prop: HelperProp | undefined, name: string): boolean {
    // x / y / width / height are READ-only in Qt as well, but the editor rewrites them into <rect>
    if (DERIVED_EDITABLE_PROPS.has(name)) { return false; }
    return prop?.w === false || READONLY_PROPS.has(name);
}

/**
 * Would a plain <property> write be ignored by Qt? Either the property has no setter, or it is a
 * geometry field and the widget has no <rect> left to rewrite (layout-managed widgets).
 * `rewritten` means geometryEditFor already produced a new rect for this edit.
 */
function isUnwritableProp(widget: HelperWidget | undefined, name: string, rewritten: boolean): boolean {
    return !rewritten
        && (isReadOnlyProp(widget?.properties?.[name], name) || GEOMETRY_FIELDS[name] !== undefined);
}

/**
 * When the user edits x / y / width / height, turn it into a new "x,y,w,h" for geometry.
 * In Qt those are read-only derived values and QUiLoader ignores a standalone <property name="height">,
 * so writing the property would change the file but not the picture.
 */
function geometryEditFor(w: UiWidget, prop: string, value: string): string | undefined {
    const idx = GEOMETRY_FIELDS[prop];
    if (idx === undefined) { return undefined; }
    const r = xmlRect(w);
    if (!r) { return undefined; }
    const v = Math.round(Number(value));
    if (!Number.isFinite(v)) { return undefined; }
    const nums = [r.x, r.y, r.w, r.h];
    nums[idx] = idx >= 2 ? Math.max(1, v) : v;
    return nums.join(',');
}

/**
 * Guess the horizontal text alignment: prefer the alignment property from the .ui,
 * otherwise fall back to a per-class default (buttons centred, everything else left).
 */
function alignOf(w: UiWidget): 'left' | 'center' | 'right' {
    const a = w.props.get('alignment')?.value ?? '';
    if (a) {
        if (a.includes('AlignHCenter') || a.includes('AlignCenter')) { return 'center'; }
        if (a.includes('AlignRight')) { return 'right'; }
        if (a.includes('AlignLeft')) { return 'left'; }
    }
    switch (w.cls) {
        case 'QPushButton':
        case 'QToolButton':
            return 'center';
        default:
            return 'left';
    }
}

const ROTATE_ON_ORIENTATION = new Set(['QSlider', 'QProgressBar', 'QScrollBar']);
const MANAGED_CHILD_CONTAINERS = new Set([
    'QMainWindow', 'QScrollArea', 'QSplitter', 'QDockWidget', 'QMdiArea',
    'QTabWidget', 'QStackedWidget', 'QToolBox', 'QWizard',
]);
const DROP_CONTAINERS = new Set(['QWidget', 'QFrame', 'QGroupBox', 'QDialog', 'QWizardPage', 'QMdiArea']);
/**
 * Containers whose visible child is the page a free paste lands on (Qt Designer's
 * "the container extends the current page").
 */
const PAGE_HOSTS = new Set(['QMainWindow', 'QTabWidget', 'QStackedWidget', 'QToolBox', 'QScrollArea']);

/**
 * Default size of a widget-box entry, straight from Qt Designer's widgetbox.xml: the geometry its
 * <ui> template declares, or - for the entries Designer leaves to the widget itself - Qt's
 * sizeHint at the default style and font (measured once, so that a drop stays deterministic).
 */
const DEFAULT_SIZES: Record<string, [number, number]> = {
    // Layouts: Designer drops a 160x80 container that holds the layout.
    QVBoxLayout: [160, 80], QHBoxLayout: [160, 80], QGridLayout: [160, 80], QFormLayout: [160, 80],
    // Buttons
    QPushButton: [75, 23], QToolButton: [37, 18], QRadioButton: [89, 16], QCheckBox: [71, 16],
    QCommandLinkButton: [185, 41], QDialogButtonBox: [156, 23],
    // Item views, item widgets, text browser and graphics view
    QListView: [256, 192], QTreeView: [256, 192], QTableView: [256, 192], QColumnView: [256, 192],
    QUndoView: [256, 192], QListWidget: [256, 192], QTreeWidget: [256, 192], QTableWidget: [256, 192],
    QTextBrowser: [256, 192], QGraphicsView: [256, 192],
    // Containers
    QGroupBox: [120, 80], QScrollArea: [120, 80], QTabWidget: [120, 80], QStackedWidget: [120, 80],
    QFrame: [120, 80], QWidget: [120, 80], QDockWidget: [120, 80], QMdiArea: [200, 160],
    QToolBox: [120, 172],
    // Input widgets
    QComboBox: [41, 22], QFontComboBox: [41, 22], QLineEdit: [113, 20], QTextEdit: [104, 64],
    QPlainTextEdit: [104, 64], QSpinBox: [42, 22], QDoubleSpinBox: [62, 22], QTimeEdit: [118, 22],
    QDateEdit: [110, 22], QDateTimeEdit: [194, 22], QDial: [50, 64],
    QScrollBar: [160, 16], QSlider: [160, 16], QKeySequenceEdit: [113, 20],
    // Display widgets
    QLabel: [54, 12], QCalendarWidget: [248, 197], QLCDNumber: [64, 23], QProgressBar: [118, 23],
    Line: [118, 3], QOpenGLWidget: [300, 200],
    // Spacers
    HorizontalSpacer: [40, 20], VerticalSpacer: [20, 40],
};

/** Vertical widget-box variants: Designer's vertical line is shorter than the horizontal one */
const VERTICAL_SIZES: Record<string, [number, number]> = {
    QScrollBar: [16, 160], QSlider: [16, 160], Line: [3, 61],
};

/**
 * Qt's minimumSizeHint of the entry, measured with the widget-box defaults. Designer never drops a
 * widget smaller than this: widgetbox_dnditem.cpp takes the template geometry (or the sizeHint
 * when the template has none) and raises it to the minimumSizeHint.
 */
const MINIMUM_SIZES: Record<string, [number, number]> = {
    QPushButton: [75, 23], QToolButton: [37, 18], QRadioButton: [89, 16], QCheckBox: [71, 16],
    QCommandLinkButton: [185, 41], QDialogButtonBox: [156, 23],
    QListView: [64, 64], QTreeView: [62, 62], QTableView: [62, 62], QColumnView: [62, 62],
    QUndoView: [64, 64], QListWidget: [64, 64], QTreeWidget: [62, 62], QTableWidget: [62, 62],
    QGroupBox: [70, 12], QScrollArea: [62, 62], QTabWidget: [127, 26], QMdiArea: [160, 60],
    QDockWidget: [78, 22],
    QComboBox: [67, 19], QFontComboBox: [211, 19], QLineEdit: [41, 17], QTextEdit: [62, 62],
    QPlainTextEdit: [62, 62], QSpinBox: [36, 17], QDoubleSpinBox: [54, 17], QTimeEdit: [54, 19],
    QDateEdit: [84, 19], QDateTimeEdit: [120, 19], QDial: [50, 50], QSlider: [11, 11],
    QKeySequenceEdit: [41, 19], QLabel: [54, 12], QTextBrowser: [62, 62], QGraphicsView: [62, 62],
    QCalendarWidget: [248, 197], QProgressBar: [87, 14],
};

function isVerticalDefaults(defaults?: [string, string, string][]): boolean {
    return defaults?.some((entry) => entry[0] === 'orientation' && entry[2] === 'Qt::Vertical') ?? false;
}

/**
 * Footprint of a widget-box entry: a vertical scroll bar, slider or line is the same class with
 * `orientation` turned around, so its box comes from the vertical variant instead of the
 * horizontal default (a Qt::Vertical scroll bar used to be dropped into a 160x16 box).
 */
function paletteSize(cls: string, defaults?: [string, string, string][]): [number, number] {
    const vertical = isVerticalDefaults(defaults) ? VERTICAL_SIZES[cls] : undefined;
    const [w, h] = vertical ?? DEFAULT_SIZES[cls] ?? [160, 40];
    const [minW, minH] = MINIMUM_SIZES[cls] ?? [0, 0];
    const size: [number, number] = [Math.max(w, minW), Math.max(h, minH)];
    // Designer's rule: never below the minimumSizeHint, and only an empty box becomes 16x16.
    return size[0] > 0 && size[1] > 0 ? size : [Math.max(16, size[0]), Math.max(16, size[1])];
}

/**
 * Object name Designer gives a widget-box entry (and, for sliders and scroll bars, the direction).
 * Used when a widget is added without the palette payload, e.g. from a test or a key binding.
 */
function paletteDefaultName(cls: string, defaults?: [string, string, string][]): string | undefined {
    if (isLayoutClass(cls)) { return LAYOUT_WIDGET_NAMES[cls]; }
    if (cls === 'QDialogButtonBox') { return 'buttonBox'; }
    if (cls === 'QSlider' || cls === 'QScrollBar') {
        const direction = isVerticalDefaults(defaults) ? 'vertical' : 'horizontal';
        return direction + (cls === 'QSlider' ? 'Slider' : 'ScrollBar');
    }
    return undefined;
}

/**
 * Bar box for one direction: the class default supplies the thickness, the length is whatever
 * the widget has left. Used when the stored box contradicts the stored orientation.
 */
function orientedFootprint(cls: string, direction: 'Horizontal' | 'Vertical', length?: number): [number, number] {
    const [long, thickness] = DEFAULT_SIZES[cls] ?? [160, 40];
    const side = Math.max(thickness, length ?? long);
    return direction === 'Vertical' ? [thickness, side] : [side, thickness];
}

/** pushButton / pushButton_2 / ... for a base name, skipping widgets, spacers and drafts */
function uniqueBaseName(index: UiIndex, base: string, drafts: DraftSpacer[] = [],
    taken: Set<string> = new Set()): string {
    const used = (name: string) => taken.has(name) || index.widgets.has(name) || index.spacers.has(name)
        || drafts.some((spacer) => spacer.name === name);
    if (!used(base)) { return base; }
    for (let i = 2; i < 1000; i++) {
        const n = `${base}_${i}`;
        if (!used(n)) { return n; }
    }
    return `${base}_${Date.now() % 10000}`;
}

/** QPushButton -> pushButton / pushButton_2 / pushButton_3 ... (same as Qt Designer) */
function uniqueWidgetName(index: UiIndex, cls: string, drafts: DraftSpacer[] = []): string {
    const base = cls.replace(/^Q/, '');
    return uniqueBaseName(index, base.charAt(0).toLowerCase() + base.slice(1), drafts);
}

/** Widget-box template children (tab pages, scroll-area contents, ...) with unique names */
function paletteChildNames(index: UiIndex, cls: string, drafts: DraftSpacer[]): PaletteChild[] {
    const taken = new Set<string>();
    return paletteChildren(cls).map((child) => {
        const name = uniqueBaseName(index, child.name, drafts, taken);
        taken.add(name);
        return { ...child, name };
    });
}

/** Default position: snapped to the grid, staggered by the number of existing children */
function defaultRect(index: UiIndex, gridSize: number, [w, h]: [number, number]): string {
    const used = index.ordered.length - 1;
    const snap = (v: number): number => Math.round(v / gridSize) * gridSize;
    return `${snap(10 + (used % 6) * gridSize)},${snap(10 + Math.floor(used / 6) * (h + gridSize))},${w},${h}`;
}

/** Place at the mouse position: top-left snapped to the grid, size from the class default */
function placeRect(cls: string, x: number, y: number, grid: number, size?: [number, number]): string {
    const [w, h] = size ?? DEFAULT_SIZES[cls] ?? [160, 40];
    const snap = (v: number): number => Math.round(v / grid) * grid;
    return `${snap(x)},${snap(y)},${w},${h}`;
}

const SPACER_POLICIES = ['Fixed', 'Minimum', 'Maximum', 'Preferred', 'Expanding', 'MinimumExpanding', 'Ignored']
    .map((name) => 'QSizePolicy::' + name);

function previewSpacer(name: string, spacer: SpacerProperties, geometry: HelperWidget['geometry'], visible?: boolean): HelperWidget {
    const [w, h] = spacer.sizeHint.split(/[,x]/).map(Number);
    return {
        name, class: 'QSpacerItem', spacer: spacer.orientation.endsWith('Vertical') ? 'vertical' : 'horizontal',
        geometry, sizeHint: { w, h }, visible,
        properties: {
            objectName: { t: 'QString', v: name, c: 'QObject' },
            orientation: { t: 'Qt::Orientation', v: spacer.orientation, enum: ['Qt::Horizontal', 'Qt::Vertical'], c: 'QSpacerItem' },
            sizeType: { t: 'QSizePolicy::Policy', v: spacer.sizeType, enum: SPACER_POLICIES, c: 'QSpacerItem' },
            sizeHint: { t: 'QSize', v: w + 'x' + h, c: 'QSpacerItem' },
        },
    };
}

function spacerProperties(widget: UiWidget): SpacerProperties {
    const orientation = widget.props.get('orientation')?.value.endsWith('Vertical') ? 'Qt::Vertical' : 'Qt::Horizontal';
    const policy = widget.props.get('sizeType')?.value.split('::').pop() ?? 'Expanding';
    return { orientation, sizeType: 'QSizePolicy::' + policy, sizeHint: widget.props.get('sizeHint')?.value ?? '0,0' };
}

// Spacer overlays append children to the tree. Keep the cached native tree intact.
function copyWidgetTree(widget: HelperWidget): HelperWidget {
    return { ...widget, children: widget.children?.map(copyWidgetTree) };
}

function attachSpacers(root: HelperWidget, index: UiIndex, drafts: DraftSpacer[]): void {
    const byOwner = new Map<string, Map<string, UiWidget[]>>();
    for (const entries of index.spacers.values()) {
        for (const spacer of entries) {
            const owner = spacer.parent?.attrs.name;
            const layout = spacer.layout?.attrs.name;
            if (!owner || !layout) { continue; }
            const layouts = byOwner.get(owner) ?? new Map<string, UiWidget[]>();
            const items = layouts.get(layout) ?? [];
            items.push(spacer);
            layouts.set(layout, items);
            byOwner.set(owner, layouts);
        }
    }
    const draftsByOwner = new Map<string, DraftSpacer[]>();
    for (const draft of drafts) {
        if (index.widgets.has(draft.name) || index.spacers.has(draft.name)) { continue; }
        const group = draftsByOwner.get(draft.owner) ?? [];
        group.push(draft);
        draftsByOwner.set(draft.owner, group);
    }
    const visit = (widget: HelperWidget): void => {
        widget.children?.forEach(visit);
        if (index.widgets.get(widget.name)?.length !== 1 || !byOwner.has(widget.name) && !draftsByOwner.has(widget.name)) { return; }
        const layouts = byOwner.get(widget.name);
        for (const [layout, rects] of Object.entries(widget.spacerRects ?? {})) {
            const items = layouts?.get(layout);
            if (!items || items.length !== rects.length) { continue; }
            items.sort((a, b) => a.node.start - b.node.start);
            for (const [i, item] of items.entries()) {
                (widget.children ??= []).push(previewSpacer(item.name, spacerProperties(item), rects[i], widget.visible));
            }
        }
        for (const draft of draftsByOwner.get(widget.name) ?? []) {
            const [x, y, w, h] = draft.rect.split(',').map(Number);
            (widget.children ??= []).push(previewSpacer(draft.name, draft,
                { x: widget.geometry.x + x, y: widget.geometry.y + y, w, h }, widget.visible));
        }
    };
    visit(root);
}

function applyHistoryEdit(text: string, change: HistoryEdit): string {
    return text.slice(0, change.start) + change.insert + text.slice(change.end);
}

function reverseHistoryEdit(text: string, { start, end, insert }: HistoryEdit): HistoryEdit {
    return { start, end: start + insert.length, insert: text.slice(start, end) };
}

function configuredGridSize(cfg: vscode.WorkspaceConfiguration): number {
    const value = Number(cfg.get<number>('gridSize', 10));
    return Number.isFinite(value) && value >= 1 ? Math.min(200, Math.round(value)) : 10;
}

function layoutLabel(cls: LayoutClass): string {
    switch (cls) {
        case 'QHBoxLayout': return vscode.l10n.t('Horizontal Layout');
        case 'QVBoxLayout': return vscode.l10n.t('Vertical Layout');
        case 'QGridLayout': return vscode.l10n.t('Grid Layout');
        case 'QFormLayout': return vscode.l10n.t('Form Layout');
    }
}


const LAYOUT_CONSTRAINTS = [
    'SetDefaultConstraint', 'SetNoConstraint', 'SetMinimumSize', 'SetFixedSize',
    'SetMaximumSize', 'SetMinAndMaxSize',
].map((value) => 'QLayout::' + value);

function pageFields(cls: string): { name: string; attr?: string; kind: string }[] {
    if (cls === 'QStackedWidget') { return [{ name: 'currentPageName', kind: 'string' }]; }
    const tab = cls === 'QTabWidget';
    const prefix = tab ? 'currentTab' : 'currentItem';
    return [
        { name: prefix + 'Name', kind: 'string' },
        { name: prefix + 'Text', attr: tab ? 'title' : 'label', kind: 'string' },
        { name: prefix + 'Icon', attr: 'icon', kind: 'iconset' },
        { name: prefix + 'ToolTip', attr: 'toolTip', kind: 'string' },
        ...(tab ? [{ name: prefix + 'WhatsThis', attr: 'whatsThis', kind: 'string' }] : []),
    ];
}

function pagePropertyRows(page: { cls: string; widget: UiWidget } | undefined, index: UiIndex, widget: HelperWidget): PropRow[] {
    if (widget.class === 'QMdiArea') {
        const active = widget.activeSubWindow ? index.widgets.get(widget.activeSubWindow)?.[0] : undefined;
        const title = active?.props.get('windowTitle');
        return [
            { name: 'activeSubWindowName', type: 'string', kind: 'string', declaringClass: widget.class,
                value: active?.name ?? '', editable: !!active, disabled: !active },
            { name: 'activeSubWindowTitle', type: 'string', kind: 'string', declaringClass: widget.class,
                value: title?.value ?? '', editable: !!active, disabled: !active, modified: !!title, resettable: !!title },
        ];
    }
    if (!page) { return []; }
    return pageFields(page.cls).flatMap(({ name, attr, kind }) => {
        const property = attr ? page.widget.attrs.get(attr) : undefined;
        const row: PropRow = {
            name, prop: name, kind, type: kind, declaringClass: page.cls,
            value: attr ? property?.rawValue ?? property?.value ?? '' : page.widget.name, editable: true,
            multiline: STRUCTURED_KINDS.has(kind),
            modified: !!property, resettable: !!property,
        };
        return kind === 'iconset' ? iconPropertyRows(row, property) : [row];
    });
}

function layoutFields(cls: string) {
    const numbers = [
        ['leftMargin', vscode.l10n.t('Left margin')], ['topMargin', vscode.l10n.t('Top margin')],
        ['rightMargin', vscode.l10n.t('Right margin')], ['bottomMargin', vscode.l10n.t('Bottom margin')],
        ...(['QGridLayout', 'QFormLayout'].includes(cls)
            ? [['horizontalSpacing', vscode.l10n.t('Horizontal spacing')], ['verticalSpacing', vscode.l10n.t('Vertical spacing')]]
            : [['spacing', vscode.l10n.t('Base spacing')]]),
    ];
    const lists = cls === 'QGridLayout' ? [
        ['rowstretch', vscode.l10n.t('Row stretch')], ['columnstretch', vscode.l10n.t('Column stretch')],
        ['rowminimumheight', vscode.l10n.t('Row minimum height')], ['columnminimumwidth', vscode.l10n.t('Column minimum width')],
    ] : cls === 'QFormLayout' ? [] : [['stretch', vscode.l10n.t('Stretch factors')]];
    return [
        ...numbers.map(([name, label]) => ({ name, label, kind: 'number', attribute: false, options: undefined })),
        { name: 'sizeConstraint', label: vscode.l10n.t('Size constraint'), kind: 'enum', attribute: false, options: LAYOUT_CONSTRAINTS },
        ...(cls === 'QFormLayout' ? [
            { name: 'fieldGrowthPolicy', label: vscode.l10n.t('Field growth policy'), kind: 'enum', attribute: false,
                options: ['FieldsStayAtSizeHint', 'ExpandingFieldsGrow', 'AllNonFixedFieldsGrow'].map((v) => 'QFormLayout::' + v) },
            { name: 'rowWrapPolicy', label: vscode.l10n.t('Row wrap policy'), kind: 'enum', attribute: false,
                options: ['DontWrapRows', 'WrapLongRows', 'WrapAllRows'].map((v) => 'QFormLayout::' + v) },
            { name: 'formAlignment', label: vscode.l10n.t('Form alignment'), kind: 'set', attribute: false, options: undefined },
            { name: 'labelAlignment', label: vscode.l10n.t('Label alignment'), kind: 'set', attribute: false, options: undefined },
        ] : []),
        ...lists.map(([name, label]) => ({ name, label, kind: 'string', attribute: true, options: undefined })),
    ];
}

function buildLayoutRows(widget: HelperWidget, xml?: UiWidget): PropRow[] {
    const layout = xml?.node.children.find((node) => node.tag === 'layout');
    if (!layout || !isLayoutClass(layout.attrs.class)) { return []; }
    const layoutName = layout.attrs.name ?? '';
    const rows: PropRow[] = layoutFields(layout.attrs.class).map(({ name, label, kind, attribute, options }) => {
        const property = layout.children.find((node) => node.tag === 'property' && node.attrs.name === name);
        const defaultValue = name === 'sizeConstraint' ? LAYOUT_CONSTRAINTS[0] : widget.layoutValues?.[name] ?? -1;
        const value = attribute ? layout.attrs[name] ?? '' : property?.children[0]?.text.trim() ?? defaultValue;
        const modified = attribute ? layout.attrs[name] !== undefined : !!property;
        return {
            name: 'layout.' + name, prop: name, label, type: kind, kind, options, value: String(value),
            editable: true, declaringClass: vscode.l10n.t('Layout properties ({0})', layout.attrs.class), layoutName,
            modified, resettable: modified,
            min: kind === 'number' ? -1 : undefined,
        };
    });
    rows.unshift({
        name: 'layout.objectName', prop: 'objectName', label: vscode.l10n.t('Layout name'),
        type: 'string', kind: 'string', value: layoutName, editable: true,
        declaringClass: vscode.l10n.t('Layout properties ({0})', layout.attrs.class), layoutName,
    });
    if (layout.attrs.class === 'QHBoxLayout' || layout.attrs.class === 'QVBoxLayout') {
        rows.push({
            name: 'layout.packToStart', prop: 'packToStart', label: vscode.l10n.t('Pack items at start'),
            type: 'bool', kind: 'bool', value: String(!!trailingSpacerItem(layout)), editable: true,
            declaringClass: vscode.l10n.t('Layout properties ({0})', layout.attrs.class), layoutName,
        });
    }
    return rows;
}

function editLayoutProperty(text: string, layout: XmlNode, prop: string, raw: string): EditResult {
    const cls = layout.attrs.class;
    const field = isLayoutClass(cls) && layoutFields(cls).find(({ name }) => name === prop);
    const value = raw.trim();
    if (prop === 'objectName' && isLayoutClass(cls)) {
        const root = parseXml(text);
        const nameInUse = (node: XmlNode): boolean => (node !== root && node.start !== layout.start
            && ['layout', 'widget', 'spacer', 'action', 'actiongroup'].includes(node.tag) && node.attrs.name === value)
            || node.children.some(nameInUse);
        return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) && root && !nameInUse(root)
            ? { text: setXmlNodeAttribute(text, layout, 'name', value) }
            : { error: vscode.l10n.t('Object names must be unique in the form') };
    }
    const boundedNumber = (v: string, min: number) => /^-?\d+$/.test(v) && Number(v) >= min && Number(v) <= 16777215;
    if (!field || (field.kind === 'number' && !boundedNumber(value, -1))
        || (field.options && !field.options.includes(value))
        || (field.kind === 'set' && !/^Qt::Align\w+(?:\|Qt::Align\w+)*$/.test(value))
        || (field.attribute && value && !value.split(',').every((v) => boundedNumber(v.trim(), 0)))) {
        return { error: vscode.l10n.t('This property field is not editable') };
    }
    if (field.attribute) {
        return { text: setXmlNodeAttribute(text, layout, prop, value.split(',').map((v) => v.trim()).join(',')) };
    }
    const node = layout.children.find((child) => child.tag === 'property' && child.attrs.name === prop);
    const props = node ? new Map([[prop, { name: prop, kind: field.kind, value, node }]]) : new Map();
    return setWidgetProperty(text, { node: layout, props }, prop, field.kind, value);
}

function layoutCellsOverlap(a: ReturnType<typeof layoutCell>, b: ReturnType<typeof layoutCell>): boolean {
    return a.row < b.row + b.rows && b.row < a.row + a.rows
        && a.column < b.column + b.columns && b.column < a.column + a.columns;
}

function gridPositionFields() {
    return [
        { key: 'row', attr: 'row', label: vscode.l10n.t('Row'), offset: 1 },
        { key: 'column', attr: 'column', label: vscode.l10n.t('Column'), offset: 1 },
        { key: 'rows', attr: 'rowspan', label: vscode.l10n.t('Row span'), offset: 0 },
        { key: 'columns', attr: 'colspan', label: vscode.l10n.t('Column span'), offset: 0 },
    ] as const;
}

function buildGridItemRows(xml?: UiWidget): PropRow[] {
    if (!xml?.layoutItem || xml.layout?.attrs.class !== 'QGridLayout') { return []; }
    const current = layoutCell(xml.layoutItem);
    return gridPositionFields().map(({ key, label, offset }) => ({
        name: 'grid.' + key, prop: key, label, type: 'number', kind: 'number', value: String(current[key] + offset),
        declaringClass: vscode.l10n.t('Grid position'), gridItem: true, editable: true, min: 1, max: MAX_GRID_TRACKS,
        modified: offset === 0 && current[key] > 1,
        resettable: offset === 0 && current[key] > 1,
    }));
}

function editGridPosition(text: string, widget: UiWidget, prop: string, raw: string): EditResult {
    const item = widget.layoutItem;
    const field = gridPositionFields().find(({ key }) => key === prop);
    const value = Number(raw);
    if (!item || widget.layout?.attrs.class !== 'QGridLayout' || !field || !/^\d+$/.test(raw)
        || !Number.isInteger(value) || value < 1 || value > MAX_GRID_TRACKS) {
        return { error: vscode.l10n.t('This property field is not editable') };
    }
    const position = { ...layoutCell(item), [field.key]: value - field.offset };
    if (position.row + position.rows > MAX_GRID_TRACKS || position.column + position.columns > MAX_GRID_TRACKS
        || widget.layout.children.some((other) => other !== item && other.tag === 'item'
            && layoutCellsOverlap(position, layoutCell(other)))) {
        return { error: vscode.l10n.t('The requested grid position is occupied or outside the supported range') };
    }
    return { text: setXmlNodeAttribute(text, item, field.attr, String(value - field.offset)) };
}

function parseLayoutSlot(layout: XmlNode | undefined, value: unknown, widgets: UiWidget[]): LayoutPlacement | undefined {
    if (!layout || !isLayoutClass(layout.attrs.class) || !value || typeof value !== 'object') { return; }
    const slot = value as Record<string, unknown>;
    const items = layout.children.filter((node) => node.tag === 'item');
    if (slot.count !== items.length) { return; }
    const local = widgets.filter((widget) => widget.layout === layout);
    if (local.length && local.length !== widgets.length) { return; }
    if (layout.attrs.class === 'QHBoxLayout' || layout.attrs.class === 'QVBoxLayout') {
        if (slot.before === null) { return { before: trailingSpacerItem(layout) }; }
        if (typeof slot.before !== 'number' || !Number.isInteger(slot.before)) { return; }
        const before = items[slot.before];
        return before && !local.some((widget) => widget.layoutItem === before) ? { before } : undefined;
    }
    const { row, column } = slot;
    if (widgets.length > 1 || typeof row !== 'number' || typeof column !== 'number'
        || !Number.isSafeInteger(row) || !Number.isSafeInteger(column) || row < 0 || column < 0) { return; }
    const cell = local[0]?.layoutItem ? layoutCell(local[0].layoutItem) : { rows: 1, columns: 1 };
    const target = { ...cell, row, column };
    let cells = items.map(layoutCell);
    const isGrid = layout.attrs.class === 'QGridLayout';
    const size = isGrid ? gridDimensions(layout)
        : { rows: cells.reduce((end, item) => Math.max(end, item.row + item.rows), 0), columns: 2 };
    let insertion: GridTrack | undefined;
    if (slot.insert !== undefined) {
        if (!isGrid || !slot.insert || typeof slot.insert !== 'object') { return; }
        const { axis, index } = slot.insert as Record<string, unknown>;
        if ((axis !== 'row' && axis !== 'column') || typeof index !== 'number' || !Number.isInteger(index)) { return; }
        const dimension = axis === 'row' ? 'rows' : 'columns';
        if (index < 0 || index > size[dimension] || size[dimension] >= MAX_GRID_TRACKS
            || (axis === 'row' ? row : column) !== index) { return; }
        const track: GridTrack = { axis, index };
        insertion = track;
        cells = cells.map((original) => shiftedGridCell(original, track));
        size[dimension]++;
    }
    if (column + target.columns > size.columns || (isGrid ? row + target.rows > size.rows : row > size.rows)) { return; }
    const overlapping = cells.flatMap((item, i) => items[i] !== local[0]?.layoutItem && layoutCellsOverlap(target, item)
        ? [{ ...item, node: items[i] }] : []);
    if (!overlapping.length) { return insertion ? { row, column, insert: insertion } : { row, column }; }
    if (insertion) { return; }
    const [other] = overlapping;
    if (local.length && overlapping.length === 1 && other.row === row && other.column === column
        && other.rows === target.rows && other.columns === target.columns) {
        const original = cell as ReturnType<typeof layoutCell>;
        if (!cells.some((item, i) => items[i] !== other.node && items[i] !== local[0].layoutItem
            && layoutCellsOverlap(original, item))) { return { row, column, swap: other.node }; }
    }
    return undefined;
}

function layoutDropPlacement(flat: FlatWidget[], container: FlatWidget, layout: UiWidget['node'], x: number, y: number) {
    const cls = layout.attrs.class;
    const children = new Map(flat.filter((w) => !w.internal && w.visible !== false
        && samePathParent(w.path, container.path)).map((w) => [w.name, w]));
    const nodes = layout.children.filter((node) => node.tag === 'item');
    const childOf = (node: UiWidget['node']) => children.get(node.children.find((item) =>
        item.tag === 'widget' || item.tag === 'spacer')?.attrs.name ?? '');
    if (cls === 'QHBoxLayout' || cls === 'QVBoxLayout') {
        const horizontal = cls === 'QHBoxLayout';
        const items = nodes.flatMap((node) => {
            const widget = childOf(node);
            return widget ? [{ node, center: horizontal ? widget.x + widget.w / 2 : widget.y + widget.h / 2 }] : [];
        });
        const cursor = horizontal ? x + container.x : y + container.y;
        const reverse = items.length > 1 && items[0].center > items[items.length - 1].center;
        const match = items.find((item) => reverse ? cursor > item.center : cursor < item.center);
        return match && { before: match.node };
    }
    const form = cls === 'QFormLayout';
    if (!form && cls !== 'QGridLayout') { return undefined; }
    const items = nodes.map((node) => ({
        row: Number(node.attrs.row) || 0, column: Number(node.attrs.column) || 0,
        rows: Math.max(1, Number(node.attrs.rowspan) || 1),
        columns: Math.max(1, Number(node.attrs.colspan) || 1),
        widget: childOf(node),
    }));
    const columns = form ? 2 : items.reduce((n, item) => Math.max(n, item.column + item.columns), 2);
    const column = Math.max(0, Math.min(columns - 1, Math.floor(x / Math.max(1, container.w) * columns)));
    const last = items.reduce((n, item) => Math.max(n, item.row + item.rows), 0);
    const onRow = items.find((item) => {
        const { widget } = item;
        return widget && y + container.y >= widget.y - 3 && y + container.y <= widget.y + widget.h + 3;
    });
    const row = onRow?.row ?? last;
    const occupied = items.some((item) => row >= item.row && row < item.row + item.rows
        && column >= item.column && column < item.column + item.columns);
    return { row: occupied ? last : row, column };
}

function samePathParent(path: number[], parent: number[]): boolean {
    return path.length === parent.length + 1 && parent.every((part, i) => path[i] === part);
}

function toolbarIcon(data: string): string {
    return `<svg class="toolbar-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${data}"/></svg>`;
}

/** Icon-only button: the label lives in `title` / `aria-label`, the SVG is decorative. */
function toolbarButton(action: 'ta' | 'align', id: string, label: string, icon: string): string {
    const pressed = action === 'ta' ? ' aria-pressed="false"' : '';
    return `<button type="button" data-${action}="${id}" aria-label="${label}" title="${label}"${pressed}>${toolbarIcon(icon)}</button>`;
}

/** One widget-box row: a class plus the variant properties that make it distinct. */
type PaletteEntry = {
    cls: string;
    label: string;
    /** objectName Designer gives the entry (buttonBox, horizontalSlider, verticalLayoutWidget, ...) */
    name?: string;
    defaults?: [string, string, string][];
};

function escapeAttr(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Designer's layout entries: the container is `<x>LayoutWidget`, the layout itself `<x>Layout` */
const LAYOUT_WIDGET_NAMES: Record<LayoutClass, string> = {
    QVBoxLayout: 'verticalLayoutWidget', QHBoxLayout: 'horizontalLayoutWidget',
    QGridLayout: 'gridLayoutWidget', QFormLayout: 'formLayoutWidget',
};

/**
 * Qt Designer never promotes or morphs these classes: the design-time pseudo widgets (the line
 * is a QFrame with a shape, a spacer is a QSpacerItem), the classes whose promotion breaks the
 * form (the main window, the dialog, the MDI area) and the Designer and layout internals.
 */
const NON_PROMOTABLE = new Set(['Line', 'QAction', 'QSpacerItem', 'QMainWindow', 'QDialog',
    'QMdiArea', 'QMdiSubWindow']);

/**
 * A class name Designer accepts in <class> and <extends>: a C++ identifier, optionally namespace
 * qualified (`acme::Button`). The same shape as uiXml.isWidgetClassName, which the promote /
 * morph writes check: a stricter pattern here would build a `promote:acme::Button` menu entry
 * that the action then silently refuses.
 */
const PROMOTION_CLASS = /^[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*$/;

/** One entry of <customwidgets>: the class, the base it extends, the header, global include. */
type WidgetPromotion = { cls: string; base: string; header: string; global: boolean };

/** Scope check of the context menu: which class may be promoted, morphed or restored at all. */
function isPromotableClass(cls: string): boolean {
    return !!cls && !NON_PROMOTABLE.has(cls) && !isSpacerClass(cls) && !isLayoutClass(cls)
        && !cls.startsWith('QDesigner') && !cls.startsWith('QLayout');
}

/**
 * Widget-box label of every class. The box draws the orientation variants of QScrollBar and
 * QSlider twice; the morph menu has one entry per class and shows the neutral label.
 */
function morphLabels(): Map<string, string> {
    const labels = new Map<string, string>();
    const twice = new Set<string>();
    for (const [, entries] of paletteGroups()) {
        for (const entry of entries) {
            if (labels.has(entry.cls)) { twice.add(entry.cls); continue; }
            labels.set(entry.cls, entry.label);
        }
    }
    for (const cls of twice) {
        labels.set(cls, cls === 'QScrollBar' ? vscode.l10n.t('Scroll Bar') : vscode.l10n.t('Slider'));
    }
    return labels;
}

/** Pages of a widget, counted the way the morph rules do: its direct `<widget>` children. */
function pageCountOf(widget: UiWidget): number {
    return widget.node.children.filter((child) => child.tag === 'widget').length;
}

/**
 * "Change into": the classes the XML helper lets this widget become, drawn in the group order of
 * Qt Designer's widget box with its labels; a candidate outside the box comes in a last group.
 * The page count decides the simple/page rules, so the menu and the action must pass the same one.
 */
function morphMenuItems(cls: string, pageCount: number): MenuItem[] {
    const candidates = [...new Set(morphWidgetCandidates(cls, pageCount))]
        .filter((target) => target !== cls && isPromotableClass(target));
    const labels = morphLabels();
    const items: MenuItem[] = [];
    const used = new Set<string>();
    const add = (target: string): void => {
        if (used.has(target)) { return; }
        used.add(target);
        items.push({ id: 'morph:' + target, label: labels.get(target) ?? target, enabled: true });
    };
    for (const [, entries] of paletteGroups()) {
        const group = entries.filter((entry) => candidates.includes(entry.cls));
        if (!group.length) { continue; }
        if (items.length) { items.push({ id: 'sep', label: '', enabled: false, sep: true }); }
        group.forEach((entry) => add(entry.cls));
    }
    const rest = candidates.filter((target) => !used.has(target));
    if (rest.length) {
        if (items.length) { items.push({ id: 'sep', label: '', enabled: false, sep: true }); }
        rest.forEach(add);
    }
    return items;
}

/**
 * Name check of the "Promote to…" dialog: Designer writes the name into <class>, so it has to be
 * a plain identifier that is neither a Qt widget class nor already promoted in this form.
 */
function promotionClassError(value: string, base: string, custom: readonly string[],
    qtClasses: ReadonlySet<string>): string | undefined {
    const cls = value.trim();
    if (!PROMOTION_CLASS.test(cls)) { return vscode.l10n.t('Enter a valid C++ class name'); }
    if (cls === base) { return vscode.l10n.t('The class name must differ from the base class {0}', base); }
    if (!isPromotableClass(cls) || qtClasses.has(cls)) {
        return vscode.l10n.t('{0} is a Qt widget class and cannot be promoted', cls);
    }
    if (custom.includes(cls)) { return vscode.l10n.t('{0} is already promoted in this form', cls); }
    return undefined;
}

/**
 * The header goes into the .ui file verbatim, so only a plain file name or a relative path is
 * accepted: no XML syntax, no backslash, no "..", no absolute path, no trailing slash.
 */
function promotionHeaderError(value: string): string | undefined {
    const header = value.trim();
    if (!header) { return vscode.l10n.t('Enter a header file name'); }
    if (!/^[\w+.$/-]+$/.test(header) || header.includes('..') || /^[./]/.test(header)
        || header.includes(':') || header.endsWith('/')) {
        return vscode.l10n.t('This is not a valid header file name: {0}', header);
    }
    return undefined;
}

/** Left widget box: categories, order and labels mirror Qt Designer's widgetbox.xml.
 * The "Change into" submenu reads the same table, so both use the same group order. */
function paletteGroups(): [string, PaletteEntry[]][] {
    return [
        [vscode.l10n.t('Layouts'), LAYOUT_CLASSES.map((cls) => ({
            cls, label: layoutLabel(cls), name: LAYOUT_WIDGET_NAMES[cls],
        }))],
        [vscode.l10n.t('Spacers'), [
            { cls: 'HorizontalSpacer', label: vscode.l10n.t('Horizontal Spacer') },
            { cls: 'VerticalSpacer', label: vscode.l10n.t('Vertical Spacer') },
        ]],
        [vscode.l10n.t('Buttons'), [
            { cls: 'QPushButton', label: vscode.l10n.t('Push Button'),
                defaults: [['text', 'string', 'PushButton']] },
            { cls: 'QToolButton', label: vscode.l10n.t('Tool Button'),
                defaults: [['text', 'string', '...']] },
            { cls: 'QRadioButton', label: vscode.l10n.t('Radio Button'),
                defaults: [['text', 'string', 'RadioButton']] },
            { cls: 'QCheckBox', label: vscode.l10n.t('Check Box'),
                defaults: [['text', 'string', 'CheckBox']] },
            { cls: 'QCommandLinkButton', label: vscode.l10n.t('Command Link Button'),
                defaults: [['text', 'string', 'CommandLinkButton']] },
            { cls: 'QDialogButtonBox', label: vscode.l10n.t('Dialog Button Box'),
                defaults: [['standardButtons', 'set', 'QDialogButtonBox::Ok|QDialogButtonBox::Cancel']],
                name: 'buttonBox' },
        ]],
        [vscode.l10n.t('Item Views (Model-Based)'), [
            { cls: 'QListView', label: vscode.l10n.t('List View') },
            { cls: 'QTreeView', label: vscode.l10n.t('Tree View') },
            { cls: 'QTableView', label: vscode.l10n.t('Table View') },
            { cls: 'QColumnView', label: vscode.l10n.t('Column View') },
            { cls: 'QUndoView', label: vscode.l10n.t('Undo View') },
        ]],
        [vscode.l10n.t('Item Widgets (Item-Based)'), [
            { cls: 'QListWidget', label: vscode.l10n.t('List Widget') },
            { cls: 'QTreeWidget', label: vscode.l10n.t('Tree Widget') },
            { cls: 'QTableWidget', label: vscode.l10n.t('Table Widget') },
        ]],
        [vscode.l10n.t('Containers'), [
            { cls: 'QGroupBox', label: vscode.l10n.t('Group Box'),
                defaults: [['title', 'string', 'GroupBox']] },
            { cls: 'QScrollArea', label: vscode.l10n.t('Scroll Area'),
                defaults: [['widgetResizable', 'bool', 'true']] },
            { cls: 'QToolBox', label: vscode.l10n.t('Tool Box'),
                defaults: [['currentIndex', 'number', '0']] },
            { cls: 'QTabWidget', label: vscode.l10n.t('Tab Widget') },
            { cls: 'QStackedWidget', label: vscode.l10n.t('Stacked Widget') },
            { cls: 'QFrame', label: vscode.l10n.t('Frame'),
                defaults: [['frameShape', 'enum', 'QFrame::StyledPanel'],
                    ['frameShadow', 'enum', 'QFrame::Raised']] },
            { cls: 'QWidget', label: vscode.l10n.t('Widget') },
            { cls: 'QMdiArea', label: vscode.l10n.t('MDI Area') },
            { cls: 'QDockWidget', label: vscode.l10n.t('Dock Widget') },
        ]],
        [vscode.l10n.t('Input Widgets'), [
            { cls: 'QComboBox', label: vscode.l10n.t('Combo Box') },
            { cls: 'QFontComboBox', label: vscode.l10n.t('Font Combo Box') },
            { cls: 'QLineEdit', label: vscode.l10n.t('Line Edit') },
            { cls: 'QTextEdit', label: vscode.l10n.t('Text Edit') },
            { cls: 'QPlainTextEdit', label: vscode.l10n.t('Plain Text Edit') },
            { cls: 'QSpinBox', label: vscode.l10n.t('Spin Box') },
            { cls: 'QDoubleSpinBox', label: vscode.l10n.t('Double Spin Box') },
            { cls: 'QTimeEdit', label: vscode.l10n.t('Time Edit') },
            { cls: 'QDateEdit', label: vscode.l10n.t('Date Edit') },
            { cls: 'QDateTimeEdit', label: vscode.l10n.t('Date/Time Edit') },
            { cls: 'QDial', label: vscode.l10n.t('Dial') },
            { cls: 'QScrollBar', label: vscode.l10n.t('Horizontal Scroll Bar'),
                defaults: [['orientation', 'enum', 'Qt::Horizontal']],
                name: 'horizontalScrollBar' },
            { cls: 'QScrollBar', label: vscode.l10n.t('Vertical Scroll Bar'),
                defaults: [['orientation', 'enum', 'Qt::Vertical']],
                name: 'verticalScrollBar' },
            { cls: 'QSlider', label: vscode.l10n.t('Horizontal Slider'),
                defaults: [['orientation', 'enum', 'Qt::Horizontal']],
                name: 'horizontalSlider' },
            { cls: 'QSlider', label: vscode.l10n.t('Vertical Slider'),
                defaults: [['orientation', 'enum', 'Qt::Vertical']],
                name: 'verticalSlider' },
            { cls: 'QKeySequenceEdit', label: vscode.l10n.t('Key Sequence Edit') },
        ]],
        [vscode.l10n.t('Display Widgets'), [
            { cls: 'QLabel', label: vscode.l10n.t('Label'),
                defaults: [['text', 'string', 'TextLabel']] },
            { cls: 'QTextBrowser', label: vscode.l10n.t('Text Browser') },
            { cls: 'QGraphicsView', label: vscode.l10n.t('Graphics View') },
            { cls: 'QCalendarWidget', label: vscode.l10n.t('Calendar Widget') },
            { cls: 'QLCDNumber', label: vscode.l10n.t('LCD Number') },
            { cls: 'QProgressBar', label: vscode.l10n.t('Progress Bar'),
                defaults: [['value', 'number', '24']] },
            { cls: 'Line', label: vscode.l10n.t('Horizontal Line'),
                defaults: [['orientation', 'enum', 'Qt::Horizontal']] },
            { cls: 'Line', label: vscode.l10n.t('Vertical Line'),
                defaults: [['orientation', 'enum', 'Qt::Vertical']] },
            { cls: 'QOpenGLWidget', label: vscode.l10n.t('OpenGL Widget') },
        ]],
    ];
}

function paletteHtml(): string {
    const out: string[] = [];
    for (const [title, items] of paletteGroups()) {
        out.push(`      <section class="pal-section" data-palette-group><div class="pal-group">${title}</div>`);
        out.push('      <div class="pal-grid">');
        for (const entry of items) {
            const { cls, label, defaults } = entry;
            const [width, height] = paletteSize(cls, defaults);
            const icon = paletteIcon(cls, isVerticalDefaults(defaults));
            out.push(`        <button class="pal-item" draggable="true" data-cls="${cls}"`
                + (isLayoutClass(cls) ? ' data-layout="true"' : '')
                + (isSpacerClass(cls) ? ' data-spacer="' + (cls === 'VerticalSpacer' ? 'vertical' : 'horizontal') + '"' : '')
                + (defaults?.length ? ` data-defaults="${escapeAttr(JSON.stringify(defaults))}"` : '')
                + (entry.name ? ` data-name="${escapeAttr(entry.name)}"` : '')
                + ` data-width="${width}" data-height="${height}" title="`
                + `${vscode.l10n.t('Drag to the canvas to add {0}', cls)}">`
                + `<span class="pal-ico">${icon}</span>`
                + `<span class="pal-txt">${label}</span></button>`);
        }
        out.push('      </div></section>');
    }
    return out.join('\n');
}



/** Read the geometry declared in the .ui (parent-relative) */
function xmlRect(w: UiWidget): { x: number; y: number; w: number; h: number } | undefined {
    const g = w.props.get('geometry');
    if (!g) { return undefined; }
    const n = g.value.split(',').map(Number);
    if (n.length !== 4 || n.some((v) => !Number.isFinite(v))) { return undefined; }
    return { x: n[0], y: n[1], w: n[2], h: n[3] };
}
function rootClassName(root: ReturnType<typeof parseXml>): string {
    if (!root) { return ''; }
    for (const c of root.children) {
        if (c.tag === 'class') { return c.text.trim(); }
    }
    return '';
}

function randomNonce(): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < 32; i++) { s += chars[Math.floor(Math.random() * chars.length)]; }
    return s;
}
