/**
 * The commands of Qt Designer's context menu (`qdesigner_taskmenu.cpp`), as pure logic.
 *
 * Upstream `QDesignerTaskMenu::taskActions()` builds, in this order:
 *
 *     Change objectName...            (single widget)
 *     <morph menu, form layout menu>  (not implemented here)
 *     ---
 *     Change toolTip...               (whole selection)
 *     Change whatsThis...             (whole selection)
 *     Change styleSheet...            (handled elsewhere, not part of this module)
 *     ---
 *     Size Constraints > 6 entries    (whole selection)
 *
 * The menu of the preview already has its own entries (edit text, delete, ...), so this
 * module only contributes the Designer ones. The host splices `designerMenuItems()` into
 * its menu list, filters on `enabled` (separators are kept, dangling ones are trimmed by
 * the host) and forwards the clicked id to `runDesignerAction()`.
 *
 * Everything that does not need a dialog is a plain function over the .ui text, so it can
 * be tested without VS Code; only `runDesignerAction()` talks to the UI, through the
 * injectable `DesignerActionUi` adapter (`vscodeDesignerActionUi()` is the default).
 *
 * Editing reuses the existing write-back helpers (`renameWidget`, `applyPropEdits`) so the
 * diff stays minimal and every change is one undo step.
 */
import { applyPropEdits, indexUi, parseXml, renameWidget } from './uiXml';
import type { EditResult, PropEdit, UiIndex, UiWidget, XmlNode } from './uiXml';
import type { HelperWidget } from './render';

/**
 * Localization helper.
 *
 * This module is pure logic and is also loaded by the tests without the `vscode` module,
 * so `vscode.l10n` is resolved lazily and the English source is used as the fallback.
 */
function localize(message: string, ...args: (string | number | boolean)[]): string {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const vscode = require('vscode') as typeof import('vscode');
        return vscode.l10n.t(message, ...args);
    } catch {
        return message;
    }
}

// ------------------------------------------------------------------------ types

/**
 * One selected widget: the parsed .ui widget plus the rendered widget of the same frame.
 *
 * `xml` has to come from the same parse as the `text`/`index` handed to
 * `runDesignerAction()` - the write-back helpers address nodes by offset.
 */
export interface DesignerTarget {
    xml: UiWidget;
    /** Rendered widget; supplies the current geometry and the effective property values */
    runtime?: HelperWidget;
}

/** Where an entry belongs in the Designer context menu (the host may regroup by this) */
export type DesignerMenuGroup = 'object' | 'text' | 'size';

/** One context menu entry, shaped like the entries the preview already uses */
export interface DesignerMenuItem {
    id: string;
    label: string;
    enabled: boolean;
    /** Separator between two groups; the host keeps it and trims dangling ones */
    sep?: boolean;
    group?: DesignerMenuGroup;
}

/** `EditResult` plus the information the host needs to route a rename through its own flow */
export interface DesignerEditResult extends EditResult {
    /**
     * Set when the edit renamed an object. The host should run its rename flow with it
     * (draft spacer names, preview overrides, selection) instead of only writing the text.
     */
    renamedTo?: string;
}

export interface DesignerInputOptions {
    title: string;
    prompt: string;
    value: string;
    /** Inline validation; return a message to keep the box open */
    validate?: (value: string) => string | undefined;
}

export interface DesignerPickItem {
    id: string;
    label: string;
    description?: string;
    sep?: boolean;
}

export interface DesignerPickOptions {
    title: string;
    items: DesignerPickItem[];
}

/** The UI the actions need; injectable so the logic stays testable without VS Code */
export interface DesignerActionUi {
    input(options: DesignerInputOptions): Promise<string | undefined>;
    pick(options: DesignerPickOptions): Promise<string | undefined>;
}

// ------------------------------------------------------------------ identifiers

export const DESIGNER_OBJECT_NAME = 'designer:objectName';
export const DESIGNER_TOOL_TIP = 'designer:toolTip';
export const DESIGNER_WHATS_THIS = 'designer:whatsThis';
export const DESIGNER_SIZE_CONSTRAINTS = 'designer:sizeConstraints';

export type DesignerActionId =
    | typeof DESIGNER_OBJECT_NAME
    | typeof DESIGNER_TOOL_TIP
    | typeof DESIGNER_WHATS_THIS
    | typeof DESIGNER_SIZE_CONSTRAINTS;

/** Separator entry id, same convention as the entries the preview already produces */
const SEPARATOR_ID = 'sep';

/** The text properties Designer edits from the task menu */
export type DesignerTextProperty = 'toolTip' | 'whatsThis';

/** The six entries of Designer's "Size Constraints" sub menu */
export type SizeConstraintChoice =
    | 'minimumWidth' | 'minimumHeight' | 'minimumSize'
    | 'maximumWidth' | 'maximumHeight' | 'maximumSize';

/** QWIDGETSIZE_MAX: Qt's default maximum size, kept in the dimension that is not applied */
const SIZE_MAX = 16777215;

const SIZE_CONSTRAINT_FLAGS: Record<SizeConstraintChoice, {
    prop: 'minimumSize' | 'maximumSize';
    width: boolean;
    height: boolean;
}> = {
    minimumWidth: { prop: 'minimumSize', width: true, height: false },
    minimumHeight: { prop: 'minimumSize', width: false, height: true },
    minimumSize: { prop: 'minimumSize', width: true, height: true },
    maximumWidth: { prop: 'maximumSize', width: true, height: false },
    maximumHeight: { prop: 'maximumSize', width: false, height: true },
    maximumSize: { prop: 'maximumSize', width: true, height: true },
};

/** Qt's `isValidObjectName`: no leading digit, letters/digits/underscore only */
const OBJECT_NAME_PATTERN = /^[\p{L}_][\p{L}\p{N}_]*$/u;

// -------------------------------------------------------------------- eligibility

/**
 * A target the task menu can edit: a real `<widget>` with a name.
 *
 * Spacers have no `<widget>` node, and a design-time spacer that the preview draws as a
 * synthetic widget (`QSpacerItem`, `runtime.spacer`) is not a QWidget either - Designer
 * never offers these commands for it.
 */
function isWidgetTarget(target: DesignerTarget | undefined): target is DesignerTarget {
    return !!target && !!target.xml && target.xml.node?.tag === 'widget' && !!target.xml.name
        && !target.runtime?.spacer && target.xml.cls !== 'QSpacerItem';
}

function widgetTargets(targets: DesignerTarget[] | undefined): DesignerTarget[] {
    return Array.isArray(targets) ? targets.filter(isWidgetTarget) : [];
}

/** Designer's objectName entry works on the current widget only */
export function canChangeObjectName(targets: DesignerTarget[]): boolean {
    return Array.isArray(targets) && targets.length === 1 && isWidgetTarget(targets[0]);
}

/** Every selected target has to be an editable widget, otherwise nothing is offered */
function allWidgets(targets: DesignerTarget[] | undefined): DesignerTarget[] | undefined {
    const list = widgetTargets(targets);
    return list.length > 0 && list.length === (Array.isArray(targets) ? targets.length : 0) ? list : undefined;
}

/**
 * How the renderer describes one property of the selected widget.
 *
 * `unknown` means the frame carries no metadata for the class (for example an undeclared
 * custom widget), so the .ui is the only source and the command stays available.
 */
type PropertyState = 'ok' | 'unknown' | 'missing' | 'readonly' | 'hidden' | 'disabled';

function propertyState(target: DesignerTarget, name: string): PropertyState {
    const properties = target.runtime?.properties;
    if (!properties || !Object.keys(properties).length) { return 'unknown'; }
    const prop = properties[name];
    // Not in the meta object: the class has no such property (only a dynamic one in the .ui)
    if (!prop) { return target.xml.props.has(name) ? 'ok' : 'missing'; }
    if (prop.w === false) { return 'readonly'; }
    if (prop.designerVisible === false) { return 'hidden'; }
    if (prop.designerEnabled === false) { return 'disabled'; }
    return 'ok';
}

/**
 * Can the command write this property on this widget?
 *
 * Same rule as the property panel and QDesignerPropertySheet: a property that is missing,
 * read-only (`w: false`), hidden or disabled cannot be edited, and writing it would only
 * change the .ui without changing the form.
 */
function canWriteProperty(target: DesignerTarget, name: string): boolean {
    const state = propertyState(target, name);
    return state === 'ok' || state === 'unknown';
}

/**
 * toolTip / whatsThis apply to the whole selection (Designer: MultiSelectionMode).
 *
 * Without `prop` both text properties have to be editable; the menu asks per entry, so a
 * class that only exposes one of them still gets that entry.
 */
export function canChangeTextProperty(targets: DesignerTarget[], prop?: DesignerTextProperty): boolean {
    const list = allWidgets(targets);
    if (!list) { return false; }
    const names: DesignerTextProperty[] = prop ? [prop] : ['toolTip', 'whatsThis'];
    return names.every((name) => list.every((target) => canWriteProperty(target, name)));
}

/**
 * Size constraints need the rendered size of every selected widget and a writable
 * minimumSize / maximumSize. A mixed selection is refused as a whole - Designer never
 * applies a command to a part of the selection.
 */
export function canApplySizeConstraint(targets: DesignerTarget[]): boolean {
    const list = allWidgets(targets);
    return !!list && list.every((target) => geometryOf(target) !== undefined
        && canWriteProperty(target, 'minimumSize') && canWriteProperty(target, 'maximumSize'));
}

/** Rendered size of a widget, rounded to whole pixels */
function geometryOf(target: DesignerTarget): { w: number; h: number } | undefined {
    const geometry = target.runtime?.geometry;
    if (!geometry) { return undefined; }
    const w = Number(geometry.w);
    const h = Number(geometry.h);
    return Number.isFinite(w) && Number.isFinite(h) && w >= 0 && h >= 0
        ? { w: Math.round(w), h: Math.round(h) } : undefined;
}

// -------------------------------------------------------------------- menu items

/**
 * The Designer entries for the current selection, in Designer's order, grouped by intent.
 *
 * Disabled entries are returned as well (the host filters them out, exactly like it does
 * for its own entries); separators carry `sep: true` and an empty label.
 */
export function designerMenuItems(targets: DesignerTarget[]): DesignerMenuItem[] {
    const canRename = canChangeObjectName(targets);
    const canToolTip = canChangeTextProperty(targets, 'toolTip');
    const canWhatsThis = canChangeTextProperty(targets, 'whatsThis');
    const canSize = canApplySizeConstraint(targets);
    return [
        { id: DESIGNER_OBJECT_NAME, group: 'object', label: localize('Change objectName...'), enabled: canRename },
        { id: SEPARATOR_ID, group: 'object', label: '', enabled: false, sep: true },
        { id: DESIGNER_TOOL_TIP, group: 'text', label: localize('Change toolTip...'), enabled: canToolTip },
        { id: DESIGNER_WHATS_THIS, group: 'text', label: localize('Change whatsThis...'), enabled: canWhatsThis },
        { id: SEPARATOR_ID, group: 'text', label: '', enabled: false, sep: true },
        { id: DESIGNER_SIZE_CONSTRAINTS, group: 'size', label: localize('Size Constraints...'), enabled: canSize },
    ];
}

// ------------------------------------------------------------------ object name

/** Names already used in the form (widgets and spacers); empty when the index is missing */
function usedObjectNames(index: UiIndex | undefined, target: DesignerTarget): Set<string> {
    const names = new Set<string>();
    for (const [name, widgets] of index?.widgets ?? []) {
        if (widgets.some((widget) => widget !== target.xml)) { names.add(name); }
    }
    for (const [name, spacers] of index?.spacers ?? []) {
        if (spacers.some((widget) => widget !== target.xml)) { names.add(name); }
    }
    return names;
}

/**
 * Inline validation of a new object name: empty, malformed and duplicate names are
 * rejected before the .ui is touched. Returns undefined when the name is usable.
 */
export function validateObjectName(
    index: UiIndex | undefined, targets: DesignerTarget[], rawName: string,
): string | undefined {
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!name) { return localize('Enter a valid object name'); }
    if (!OBJECT_NAME_PATTERN.test(name)) {
        return localize('An object name must start with a letter or an underscore and may only contain letters, digits and underscores');
    }
    const target = widgetTargets(targets)[0];
    if (!target) { return localize('Only widgets have an object name'); }
    if (name === target.xml.name) { return undefined; }
    if (usedObjectNames(index, target).has(name)) {
        return localize('Object names must be unique in the form');
    }
    return undefined;
}

/**
 * Find the same widget in a fresh parse of `text`.
 *
 * `renameWidget` matches nodes by identity while it walks the tree, so it only works with
 * a widget that belongs to the root it is given - the caller's index may come from an
 * older snapshot, and passing the caller's widget with a freshly parsed root would silently
 * do nothing. The node offsets are the stable key.
 */
function freshWidget(text: string, xml: UiWidget): { root: XmlNode; widget: UiWidget } | undefined {
    const root = parseXml(text);
    if (!root) { return undefined; }
    const index = indexUi(root, text);
    const entries = xml.node.tag === 'spacer' ? index.spacers : index.widgets;
    const found = entries.get(xml.name)?.find((widget) => widget.node.start === xml.node.start);
    return found ? { root, widget: found } : undefined;
}

/**
 * "Change objectName...": rename one widget and keep every Designer reference in the file
 * (`zorder`, `tabstop`, `sender`/`receiver`, `buddy`, `addaction`) intact.
 *
 * Returns undefined when the target is not a single widget or no longer matches `text`;
 * `renamedTo` is set on success so the host can run its own rename flow.
 */
export function changeObjectName(
    text: string, index: UiIndex | undefined, targets: DesignerTarget[], rawName: string,
): DesignerEditResult | undefined {
    if (typeof text !== 'string' || !canChangeObjectName(targets)) { return undefined; }
    const target = targets[0];
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    const invalid = validateObjectName(index, targets, name);
    if (invalid) { return { error: invalid }; }
    if (name === target.xml.name) { return { text }; }
    const fresh = freshWidget(text, target.xml);
    if (!fresh) { return undefined; }
    const result = renameWidget(text, fresh.widget, name, fresh.root);
    if (result.error) { return { error: result.error }; }
    if (result.text === undefined) { return undefined; }
    return { text: result.text, renamedTo: name };
}

// --------------------------------------------------------------- toolTip / whatsThis

/** Current value of a text property: the .ui wins, then the rendered value */
export function currentText(targets: DesignerTarget[], prop: DesignerTextProperty): string {
    const target = widgetTargets(targets)[0];
    if (!target) { return ''; }
    const fromXml = target.xml.props.get(prop);
    if (fromXml) { return fromXml.value; }
    const runtime = target.runtime?.properties?.[prop]?.v;
    return typeof runtime === 'string' ? runtime : '';
}

/**
 * "Change toolTip..." / "Change whatsThis...": write the value to every selected widget.
 *
 * Like Designer, an empty value keeps the property (it is set to an empty string, not
 * removed). Widgets that already hold the value are left alone, so a multi selection with
 * mixed values only touches the ones that change.
 */
export function changeTextProperty(
    text: string, targets: DesignerTarget[], prop: DesignerTextProperty, value: string,
): DesignerEditResult | undefined {
    if (typeof text !== 'string' || (prop !== 'toolTip' && prop !== 'whatsThis')) { return undefined; }
    // The whole selection has to be editable: a partial write would leave the form half edited
    if (!canChangeTextProperty(targets, prop)) { return undefined; }
    const next = typeof value === 'string' ? value : '';
    const edits: PropEdit[] = [];
    for (const target of widgetTargets(targets)) {
        const existing = target.xml.props.get(prop);
        if (existing && existing.value === next) { continue; }
        // Keep a `<cstring>` (translatable) property as it is; everything else becomes <string>
        const kind = existing && existing.kind === 'cstring' ? 'cstring' : 'string';
        edits.push({ widget: target.xml, prop, kind, value: next });
    }
    if (!edits.length) { return { text }; }
    const result = applyPropEdits(text, edits);
    if (result.error) { return { error: result.error }; }
    return result.text === undefined ? undefined : { text: result.text };
}

// ----------------------------------------------------------------- size constraints

/** Parse a `<size>` value ("80x30") or a rendered QSize ("80x30") */
function sizeValue(raw: string | undefined, fallback: [number, number]): [number, number] {
    const match = /^\s*(\d+)\s*[x×,\s]\s*(\d+)\s*$/.exec(raw ?? '');
    if (!match) { return fallback; }
    return [Number(match[1]), Number(match[2])];
}

/** Current minimumSize / maximumSize of a widget, with Qt's defaults for a missing property */
function existingSize(target: DesignerTarget, prop: 'minimumSize' | 'maximumSize'): [number, number] {
    const fallback: [number, number] = prop === 'maximumSize' ? [SIZE_MAX, SIZE_MAX] : [0, 0];
    const fromXml = target.xml.props.get(prop);
    if (fromXml && fromXml.kind === 'size') { return sizeValue(fromXml.value, fallback); }
    const runtime = target.runtime?.properties?.[prop]?.v;
    return typeof runtime === 'string' ? sizeValue(runtime, fallback) : fallback;
}

/**
 * The `<size>` value one entry writes for one widget: the rendered size in the dimension
 * the entry applies, the widget's own current value in the other one (exactly what
 * `createSizeCommand()` does upstream).
 */
export function sizeConstraintValue(target: DesignerTarget, choice: SizeConstraintChoice): string | undefined {
    const flags = SIZE_CONSTRAINT_FLAGS[choice];
    if (!flags || !isWidgetTarget(target)) { return undefined; }
    const geometry = geometryOf(target);
    if (!geometry) { return undefined; }
    const [currentWidth, currentHeight] = existingSize(target, flags.prop);
    const width = flags.width ? geometry.w : currentWidth;
    const height = flags.height ? geometry.h : currentHeight;
    return width + 'x' + height;
}

/**
 * "Size Constraints > ...": set minimumSize / maximumSize of every selected widget from its
 * own rendered geometry. Both properties are written as `<size>`, so a widget without the
 * property gets it inserted in the usual place.
 */
export function applySizeConstraint(
    text: string, targets: DesignerTarget[], choice: SizeConstraintChoice,
): DesignerEditResult | undefined {
    if (typeof text !== 'string' || !SIZE_CONSTRAINT_FLAGS[choice]) { return undefined; }
    const list = allWidgets(targets);
    if (!list) { return undefined; }
    // Refuse the whole selection rather than writing to a part of it
    if (!list.every((target) => canWriteProperty(target, 'minimumSize')
        && canWriteProperty(target, 'maximumSize'))) { return undefined; }
    const flags = SIZE_CONSTRAINT_FLAGS[choice];
    const edits: PropEdit[] = [];
    for (const target of list) {
        const value = sizeConstraintValue(target, choice);
        if (value === undefined) {
            return { error: localize('The size of {0} is unknown, refresh the preview', target.xml.name) };
        }
        const existing = target.xml.props.get(flags.prop);
        if (existing && existing.kind === 'size' && existing.value === value) { continue; }
        edits.push({ widget: target.xml, prop: flags.prop, kind: 'size', value });
    }
    if (!edits.length) { return { text }; }
    const result = applyPropEdits(text, edits);
    if (result.error) { return { error: result.error }; }
    return result.text === undefined ? undefined : { text: result.text };
}

/**
 * The six entries of Designer's "Size Constraints" sub menu, in the upstream order and with
 * the upstream labels. With a single target the description shows the size that would be
 * written, so the QuickPick is not a blind choice.
 */
export function sizeConstraintChoices(targets?: DesignerTarget[]): DesignerPickItem[] {
    const list = widgetTargets(targets);
    const describe = (choice: SizeConstraintChoice): string | undefined => {
        if (list.length !== 1) { return undefined; }
        const value = sizeConstraintValue(list[0], choice);
        return value === undefined ? undefined : value.replace('x', ' × ');
    };
    const entry = (choice: SizeConstraintChoice, label: string): DesignerPickItem =>
        ({ id: choice, label, description: describe(choice) });
    return [
        entry('minimumWidth', localize('Set Minimum Width')),
        entry('minimumHeight', localize('Set Minimum Height')),
        entry('minimumSize', localize('Set Minimum Size')),
        { id: SEPARATOR_ID, label: '', sep: true },
        entry('maximumWidth', localize('Set Maximum Width')),
        entry('maximumHeight', localize('Set Maximum Height')),
        entry('maximumSize', localize('Set Maximum Size')),
    ];
}

// ------------------------------------------------------------------------ driver

/**
 * Default `DesignerActionUi`: VS Code's input box and QuickPick.
 *
 * `vscode` is required lazily because this module is also loaded by the tests.
 */
export function vscodeDesignerActionUi(): DesignerActionUi {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const vscode = require('vscode') as typeof import('vscode');
    return {
        async input(options: DesignerInputOptions): Promise<string | undefined> {
            return vscode.window.showInputBox({
                title: options.title,
                prompt: options.prompt,
                value: options.value,
                ignoreFocusOut: true,
                validateInput: options.validate
                    ? (value: string) => options.validate!(value) : undefined,
            });
        },
        async pick(options: DesignerPickOptions): Promise<string | undefined> {
            // `vscode` is only a value here, so the item type comes from an inline import
            const items: Array<import('vscode').QuickPickItem & { id?: string }> = options.items.map((item) =>
                item.sep
                    ? { label: '', kind: vscode.QuickPickItemKind.Separator }
                    : { label: item.label, description: item.description, id: item.id });
            const picked = await vscode.window.showQuickPick(items, {
                title: options.title, ignoreFocusOut: true, matchOnDescription: true,
            });
            return picked?.id;
        },
    };
}

/**
 * Run a Designer context menu entry that uses native VS Code input.
 *
 * Returns undefined when the entry does not apply, the user cancelled, or the edit found
 * nothing to do; `{ text }` is the new .ui source (one undo step), `{ error }` a message to
 * show. `renamedTo` is set by "Change objectName..." so the host can route the rename
 * through its own flow.
 *
 * `ui` is only needed by tests; the extension host gets the VS Code adapter.
 */
export async function runDesignerAction(
    id: string, text: string, index: UiIndex, targets: DesignerTarget[], ui?: DesignerActionUi,
): Promise<DesignerEditResult | undefined> {
    if (typeof id !== 'string' || typeof text !== 'string' || !Array.isArray(targets)) { return undefined; }
    let driver: DesignerActionUi | undefined;
    const getUi = (): DesignerActionUi => (driver ??= ui ?? vscodeDesignerActionUi());

    switch (id) {
        case DESIGNER_OBJECT_NAME: {
            if (!canChangeObjectName(targets)) { return undefined; }
            const value = await getUi().input({
                title: localize('Change Object Name'),
                prompt: localize('Object Name'),
                value: targets[0].xml.name,
                validate: (candidate: string) => validateObjectName(index, targets, candidate),
            });
            if (value === undefined) { return undefined; }
            return changeObjectName(text, index, targets, value);
        }
        case DESIGNER_SIZE_CONSTRAINTS: {
            if (!canApplySizeConstraint(targets)) { return undefined; }
            const picked = await getUi().pick({
                title: localize('Size Constraints'),
                items: sizeConstraintChoices(targets),
            });
            if (!picked || !SIZE_CONSTRAINT_FLAGS[picked as SizeConstraintChoice]) { return undefined; }
            return applySizeConstraint(text, targets, picked as SizeConstraintChoice);
        }
        default:
            return undefined;
    }
}
