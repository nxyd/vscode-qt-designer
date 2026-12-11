/**
 * Designer-style editor rows and writeback for the two Qt "value object"
 * properties that are stored as structured XML instead of a plain value:
 *
 *   cursor  (QCursor)  -> <property name="cursor"><cursorShape>PointingHandCursor</cursorShape></property>
 *   locale  (QLocale)  -> <property name="locale"><locale language="English" country="UnitedStates"/></property>
 *
 * Designer's behaviour this mirrors (Qt 5.15 Designer / QtPropertyBrowser):
 *  * `cursor` is one combo box. QtCursorDatabase pairs each `Qt::CursorShape`
 *    with the label that combo shows ("Arrow", "Pointing Hand", ...); the `.ui`
 *    file only ever stores the enum key, never the label, and never anything but
 *    a standard shape. Designer's list has 19 entries; the drag cursors exist in
 *    Qt's enum but are not offered there.
 *  * `locale` is expanded into the two sub-properties "Language" and "Country"
 *    (QtLocalePropertyManager). Both enum lists are whatever `QLocale` knows, so
 *    the token set comes from the native catalog (helper/cursorlocale.h ->
 *    `--property-catalogs`), never from a table in here. Designer always writes
 *    `language`, and writes `country` only when it is not `AnyCountry`.
 *  * An unmodified cursor / locale is *inherited*: neither the .ui nor the panel
 *    may claim a value for it. When the property is missing, the values come from
 *    the helper's runtime `parts` (`parts.shape` / `parts.language` /
 *    `parts.country`), and an edit of one sub-field writes the complete element
 *    with the inherited other field kept - editing the country of an inherited
 *    German locale writes `language="German"`, not `language="C"`.
 *  * A cursor / locale property is all-or-nothing: Designer resets it as one
 *    property, and a sub-field edit rewrites the complete `<cursorShape>` /
 *    `<locale>` element. That is why `editField()` returns a whole
 *    `{ kind, value }` pair instead of pseudo fields for `COMPOUND_FIELDS`.
 *
 * ------------------------------------------------------------------ integration
 * `panel.ts` / `media/client.js` are owned by the coordinator; this module is
 * the only new extension-side file.
 *
 * 1. ROWS - `buildPropRows()` ends with a `flatMap`; add a case before the
 *    `COMPOUND_FIELDS` lookup (cursor / locale are not compound properties):
 *        if (isCursorLocaleKind(row.kind)) {
 *            return buildRows(row, xmlProps?.get(row.name), {
 *                catalog: session.localeCatalog, parts: runtime[row.name]?.parts,
 *            });
 *        }
 *    A row of any other kind comes back unchanged, so the call is safe for every
 *    row. Rows are plain `PropRow` - no new PropRow field is needed: a sub-row
 *    marks itself with `prop` (the real .ui property), `field`
 *    (`shape` | `resource` | `language` | `country`), `parent` and `indent: 1`.
 *
 * 2. WRITE - in `applyPropertyEdit()`, inside the `typeof msg.field === 'string'`
 *    branch, *before* `compoundEdit()` (which only knows rect / font / sizepolicy):
 *        const structured = editField({ prop, kind, field: msg.field, value,
 *            property: xml.props.get(prop), catalog: session.localeCatalog,
 *            parts: widget?.properties?.[prop]?.parts });
 *        result = 'error' in structured
 *            ? { error: structured.error }
 *            : setWidgetProperty(text, xml, prop, structured.kind, structured.value);
 *    `structured.value` is a bare shape token or a complete `<locale .../>`
 *    element; uiXml writes both and replaces a legacy `<cursor>` element with the
 *    canonical `<cursorShape>` on the way. Picking a plain cursor shape needs no
 *    field edit at all: that row is editable itself and the existing default
 *    `setWidgetProperty(..., 'cursorShape', token)` already writes it.
 *
 * 3. RESET / UNDO - `resetPropertyRow()` hands `row.field` to `resetProperty()`,
 *    which only removes `<font>` children. For these sub-rows reset the whole
 *    property instead (Designer does the same, and the panel's undo stack then
 *    records one inverse patch for the whole property):
 *        const field = isSubFieldRow(row) ? undefined : row.field;
 *        ... resetProperty(source, property, field)
 *
 * 4. CATALOG - the coordinator runs `qtui-render --property-catalogs` once per
 *    helper binary and hands its `locales` object to `localeCatalogFrom()`. It is
 *    ~250 languages, so it must NOT be repeated per widget: send it to the
 *    webview once (like `availableStyles`) and call `buildRows()` with
 *    `{ attachOptions: false }`. Rows then carry values, labels and the short
 *    dependent country list only, and the client fills the language combo from
 *    the cached catalog with `languageOptions(catalog)`.
 */
import type { PropRow } from './panel';
import { UiProp, escapeXml, parseXml } from './uiXml';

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

/** `.ui` type tag of the two structured properties (`kindForType()` maps QCursor / QLocale to these). */
export type CursorLocaleKind = 'cursorShape' | 'locale';

/** Sub-rows of a cursor / locale property. `shape` and `resource` write `<cursorShape>`, the others `<locale>`. */
export type CursorLocaleField = 'shape' | 'resource' | 'language' | 'country';

export const CURSOR_SHAPE_KIND = 'cursorShape';
export const LOCALE_KIND = 'locale';

/** `AnyCountry`: Designer leaves the `country` attribute away instead of writing this token. */
export const ANY_COUNTRY = 'AnyCountry';

/** QLocale::C - the default locale, stored as `language="C"`. A .ui has no "any language". */
export const DEFAULT_LANGUAGE = 'C';

/**
 * Row value of a cursor / locale that is neither stored in the .ui nor reported by the
 * runtime. It is a generated *label*, not a value: it is shown localized and is never
 * written back, so it is passed through `localize()` where it is displayed.
 */
export const INHERITED_LABEL = 'Inherited';

const XML_TOKEN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NUMERIC = /^\d+$/;

/** Runtime `parts` of a property, as the helper sends them (`shape`, `language`, `country`). */
export type PropertyParts = Record<string, string | number | boolean | undefined | null>;

/** Token of a runtime part; `''` when the runtime reported nothing. */
export function partToken(parts: PropertyParts | undefined, key: string): string {
    const value = parts?.[key];
    if (typeof value === 'string') { return value.trim(); }
    return typeof value === 'number' ? String(value) : '';
}

export function isCursorLocaleKind(kind: string | undefined): kind is CursorLocaleKind {
    return kind === CURSOR_SHAPE_KIND || kind === LOCALE_KIND;
}

/** Attribute-safe form of a path or token (uiXml keeps its own version private). */
export function escapeAttributeValue(value: string): string {
    return escapeXml(value).replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// ------------------------------------------------------------------ native catalog

/**
 * `locales` member of the helper's `--property-catalogs` output. Every key and
 * every list entry is a `QLocale` enum token (the string that goes into the
 * .ui); the `*Labels` maps hold the human-readable text of the combos.
 */
export interface LocaleCatalog {
    languages: string[];
    countries: string[];
    /** default country of a language, i.e. `QLocale(lang).country()` */
    countryDefaults: Record<string, string>;
    /** dependent choices: the countries `QLocale` associates with a language */
    countriesFor: Record<string, string[]>;
    languageLabels: Record<string, string>;
    countryLabels: Record<string, string>;
}

export const EMPTY_LOCALE_CATALOG: LocaleCatalog = {
    languages: [], countries: [], countryDefaults: {}, countriesFor: {}, languageLabels: {}, countryLabels: {},
};

const asStrings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item) : [];

const asRecord = (value: unknown): Record<string, string> => {
    const out: Record<string, string> = {};
    if (value && typeof value === 'object') {
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            if (typeof item === 'string' && item) { out[key] = item; }
        }
    }
    return out;
};

/**
 * Read the helper output (or a cached copy of it) and drop everything the
 * catalog itself does not know, so a half-written cache can never offer a token
 * the installed Qt would reject. `undefined` = unusable, caller keeps the
 * previous catalog / offline behaviour.
 */
export function localeCatalogFrom(json: unknown): LocaleCatalog | undefined {
    if (!json || typeof json !== 'object') { return undefined; }
    const source = json as Record<string, unknown>;
    // the helper nests it: { ok, locales: { ... }, fonts: [ ... ] }
    const nested = source.locales && typeof source.locales === 'object' ? source.locales : source;
    const catalog = nested as Record<string, unknown>;
    const languages = asStrings(catalog.languages);
    const countries = asStrings(catalog.countries);
    if (!languages.length || !countries.length) { return undefined; }

    const countriesFor: Record<string, string[]> = {};
    if (catalog.countriesFor && typeof catalog.countriesFor === 'object') {
        for (const [language, list] of Object.entries(catalog.countriesFor as Record<string, unknown>)) {
            if (!languages.includes(language)) { continue; }
            // the helper may send one comma separated string per language to keep the payload small
            const items = typeof list === 'string' ? list.split(',') : asStrings(list);
            const known = items.map((item) => item.trim()).filter((item) => countries.includes(item));
            if (known.length) { countriesFor[language] = known; }
        }
    }
    const countryDefaults: Record<string, string> = {};
    for (const [language, country] of Object.entries(asRecord(catalog.countryDefaults))) {
        if (languages.includes(language) && countries.includes(country)) { countryDefaults[language] = country; }
    }
    const pick = (labels: Record<string, string>, keys: string[]) => Object.fromEntries(
        keys.filter((key) => labels[key]).map((key) => [key, labels[key]] as [string, string]));

    return {
        languages,
        countries,
        countryDefaults,
        countriesFor,
        languageLabels: pick(asRecord(catalog.languageLabels), languages),
        countryLabels: pick(asRecord(catalog.countryLabels), countries),
    };
}

// -------------------------------------------------------------------- cursor shapes

/**
 * The standard shapes of the installed Qt, as `<cursorShape>` tokens. `value` is
 * the numeric `Qt::CursorShape` code (Qt 5.15.14 qnamespace.h), which is how old
 * .ui files stored the property. `designer` marks the shapes QtCursorDatabase
 * offers in Designer's combo and `label` is that combo's text: the panel shows
 * what Designer shows while the option *value* stays the stable token that goes
 * into the file.
 */
export interface CursorShape {
    token: string;
    label: string;
    value: number;
    /** offered by Designer's cursor combo box */
    designer: boolean;
}

export const CURSOR_SHAPES: readonly CursorShape[] = [
    { token: 'ArrowCursor', label: 'Arrow', value: 0, designer: true },
    { token: 'UpArrowCursor', label: 'Up Arrow', value: 1, designer: true },
    { token: 'CrossCursor', label: 'Cross', value: 2, designer: true },
    { token: 'WaitCursor', label: 'Wait', value: 3, designer: true },
    { token: 'IBeamCursor', label: 'IBeam', value: 4, designer: true },
    { token: 'SizeVerCursor', label: 'Size Vertical', value: 5, designer: true },
    { token: 'SizeHorCursor', label: 'Size Horizontal', value: 6, designer: true },
    { token: 'SizeFDiagCursor', label: 'Size Backslash', value: 8, designer: true },
    { token: 'SizeBDiagCursor', label: 'Size Slash', value: 7, designer: true },
    { token: 'SizeAllCursor', label: 'Size All', value: 9, designer: true },
    { token: 'BlankCursor', label: 'Blank', value: 10, designer: true },
    { token: 'SplitVCursor', label: 'Split Vertical', value: 11, designer: true },
    { token: 'SplitHCursor', label: 'Split Horizontal', value: 12, designer: true },
    { token: 'PointingHandCursor', label: 'Pointing Hand', value: 13, designer: true },
    { token: 'ForbiddenCursor', label: 'Forbidden', value: 14, designer: true },
    { token: 'OpenHandCursor', label: 'Open Hand', value: 17, designer: true },
    { token: 'ClosedHandCursor', label: 'Closed Hand', value: 18, designer: true },
    { token: 'WhatsThisCursor', label: "What's This", value: 15, designer: true },
    { token: 'BusyCursor', label: 'Busy', value: 16, designer: true },
    // In Qt's enum but not in QtCursorDatabase: kept so an imported form stays readable.
    { token: 'DragCopyCursor', label: 'Drag Copy', value: 19, designer: false },
    { token: 'DragMoveCursor', label: 'Drag Move', value: 20, designer: false },
    { token: 'DragLinkCursor', label: 'Drag Link', value: 21, designer: false },
];

export function cursorShapeEntry(token: string): CursorShape | undefined {
    return CURSOR_SHAPES.find((shape) => shape.token === token);
}

export function cursorShapeByValue(value: number): CursorShape | undefined {
    return CURSOR_SHAPES.find((shape) => shape.value === value);
}

export function cursorShapeLabel(token: string): string {
    return cursorShapeEntry(token)?.label ?? token;
}

/** Option list of the shape combo: Designer's shapes, plus whatever value is in the file. */
export function cursorShapeOptions(options: { all?: boolean; current?: string } = {}): string[] {
    const shapes = options.all ? CURSOR_SHAPES : CURSOR_SHAPES.filter((shape) => shape.designer);
    const out = shapes.map((shape) => shape.token);
    const current = options.current ?? '';
    if (current && !out.includes(current)) { out.push(current); }
    return out;
}

export function cursorShapeLabels(): Record<string, string> {
    return Object.fromEntries(CURSOR_SHAPES.map((shape) => [shape.token, shape.label]));
}

/** The writable cursor values: a `<cursorShape>` in a .ui is a standard shape and nothing else. */
export function cursorShapeWrite(token: string): string | undefined {
    return cursorShapeEntry(token) ? token : undefined;
}

/** What a `<cursorShape>` (or a legacy cursor element) in the .ui really says. */
export interface CursorValue {
    /** `<cursorShape>` token; empty when nothing is known about the cursor */
    shape: string;
    /** image of a legacy custom cursor - shown, never written back: a .ui has no such form */
    resource: string;
    /** the stored form when it is not a canonical token (numeric code, legacy tag, unknown name) */
    legacy: string;
    /** nothing was stored in the .ui: the value comes from the runtime or is inherited */
    inherited: boolean;
}

const looksLikeResource = (text: string): boolean =>
    text.startsWith(':') || /[/\\]/.test(text) || /\.(cur|png|svg|xpm|bmp|jpg|jpeg|gif)$/i.test(text);

/** Element names a cursor property has been stored in; only `cursorShape` is written back. */
const CURSOR_TAGS = ['cursorShape', 'cursor', 'cursorshape'];

export function parseCursor(property?: UiProp, parts?: PropertyParts): CursorValue {
    const node = property?.node.children[0];
    if (!node || !CURSOR_TAGS.includes(node.tag)) {
        // Not stored: Designer shows the inherited runtime shape, never a made-up Arrow.
        const shape = partToken(parts, 'shape');
        const resource = partToken(parts, 'resource');
        return { shape, resource, legacy: '', inherited: true };
    }
    const raw = (node.text || property?.value || '').trim();
    const resource = (node.attrs.resource ?? '').trim();
    const legacyTag = node.tag === 'cursorShape' ? '' : node.tag;
    if (resource) {
        return { shape: cursorShapeWrite(raw) ?? '', resource, legacy: legacyTag || raw, inherited: false };
    }
    if (NUMERIC.test(raw)) {
        // old forms stored the numeric Qt::CursorShape code
        return { shape: cursorShapeByValue(Number(raw))?.token ?? '', resource: '', legacy: raw, inherited: false };
    }
    if (cursorShapeEntry(raw)) {
        return { shape: raw, resource: '', legacy: legacyTag, inherited: false };
    }
    if (looksLikeResource(raw)) { return { shape: '', resource: raw, legacy: raw, inherited: false }; }
    // an unknown name is kept as it is: a shape this table does not know must not vanish
    return { shape: XML_TOKEN.test(raw) && !legacyTag ? raw : '', resource: '', legacy: raw, inherited: false };
}

export function cursorDisplay(value: CursorValue): string {
    if (!value.shape && !value.resource) { return value.inherited ? localize(INHERITED_LABEL) : value.legacy; }
    const shape = value.shape ? cursorShapeLabel(value.shape) : '';
    return value.resource ? `${shape ? shape + ' ' : ''}(${value.resource})` : shape;
}

// ---------------------------------------------------------------------- locale

/**
 * `<locale>` in a .ui. `attribute` remembers whether the file used Qt 5's
 * `country` or Qt 6's `territory` spelling, so editing one attribute never
 * silently rewrites the spelling of the other.
 */
export interface LocaleValue {
    language: string;
    /** `''` means "no country" (`AnyCountry`), which Designer does not write */
    country: string;
    attribute: 'country' | 'territory';
    /** nothing was stored in the .ui: the value comes from the runtime or is inherited */
    inherited: boolean;
}

export function parseLocale(property?: UiProp, parts?: PropertyParts): LocaleValue {
    const node = property?.node.children.find((child) => child.tag === 'locale')
        ?? property?.node.children[0];
    if (!node || node.tag !== 'locale') {
        // Not stored: Designer shows the inherited runtime locale, never a made-up C.
        const language = partToken(parts, 'language');
        const country = partToken(parts, 'country');
        return {
            language: language === DEFAULT_LANGUAGE ? '' : language,
            country: country === ANY_COUNTRY ? '' : country,
            attribute: 'country', inherited: true,
        };
    }
    const territory = (node.attrs.territory ?? '').trim();
    const country = (node.attrs.country ?? '').trim();
    return {
        language: (node.attrs.language ?? '').trim(),
        country: country || territory,
        attribute: country ? 'country' : territory ? 'territory' : 'country',
        inherited: false,
    };
}

/**
 * The `<locale>` element Designer would write: `language` always, the country
 * attribute only when a country is set. `attribute` overrides the spelling found
 * in the file (pass `territory` to write a Qt 6 form).
 */
export function formatLocale(value: LocaleValue, attribute?: 'country' | 'territory'): string {
    const language = value.language && XML_TOKEN.test(value.language) ? value.language : DEFAULT_LANGUAGE;
    const name = attribute ?? value.attribute ?? 'country';
    const country = value.country && value.country !== ANY_COUNTRY && XML_TOKEN.test(value.country)
        ? value.country : '';
    return country
        ? `<locale language="${language}" ${name}="${country}"/>`
        : `<locale language="${language}"/>`;
}

export function localeDisplay(value: LocaleValue, catalog: LocaleCatalog = EMPTY_LOCALE_CATALOG): string {
    if (!value.language && !value.country) { return value.inherited ? localize(INHERITED_LABEL) : ''; }
    const language = value.language && value.language !== DEFAULT_LANGUAGE
        ? catalog.languageLabels[value.language] ?? value.language : 'C';
    // a concrete language without a country silently uses its native default: show that, not "any"
    const country = value.country
        || (value.language && value.language !== DEFAULT_LANGUAGE ? catalog.countryDefaults[value.language] ?? '' : '');
    if (!country || country === ANY_COUNTRY) { return language; }
    return `${language}, ${catalog.countryLabels[country] ?? country}`;
}

/** The language combo: the languages of the installed Qt, `C` first, plus the value in the file. */
export function languageOptions(catalog: LocaleCatalog = EMPTY_LOCALE_CATALOG, current = ''): string[] {
    // `C` is the QLocale default and the fallback write: it is offered even when the
    // installed Qt's languages() does not list it.
    const rest = catalog.languages.filter((language) => language !== DEFAULT_LANGUAGE);
    const out = [DEFAULT_LANGUAGE, ...rest];
    if (current && !out.includes(current)) { out.push(current); }
    return out;
}

/**
 * The dependent country list of a language: `QLocale`'s countries for that
 * language with the language's default country first. `AnyCountry` is only
 * offered for `C` (where it is the real state); a concrete language never
 * gets a fabricated "any" - Qt silently uses that language's default country.
 */
export function countryOptions(catalog: LocaleCatalog, language: string, current = ''): string[] {
    const out: string[] = [];
    const push = (country: string) => {
        if (country && country !== ANY_COUNTRY && !out.includes(country)) { out.push(country); }
    };
    if (!language || language === DEFAULT_LANGUAGE) {
        out.push(ANY_COUNTRY);
        push(current);
        return out;
    }
    push(catalog.countryDefaults[language] ?? '');
    for (const country of catalog.countriesFor[language] ?? []) { push(country); }
    push(current);
    return out;
}

/** Combo labels of the language list; only tokens that read nicer than themselves are mapped. */
export function languageLabels(catalog: LocaleCatalog = EMPTY_LOCALE_CATALOG): Record<string, string> {
    const labels: Record<string, string> = { [DEFAULT_LANGUAGE]: 'C (default)' };
    for (const language of catalog.languages) {
        const label = catalog.languageLabels[language];
        if (label && label !== language) { labels[language] = label; }
    }
    return labels;
}

export function countryLabels(catalog: LocaleCatalog = EMPTY_LOCALE_CATALOG, language = ''): Record<string, string> {
    const labels: Record<string, string> = {};
    for (const country of countryOptions(catalog, language)) {
        const label = country === ANY_COUNTRY ? 'Any country' : catalog.countryLabels[country];
        if (label && label !== country) { labels[country] = label; }
    }
    return labels;
}

// -------------------------------------------------------------------------- rows

export interface RowContext {
    /** native catalog; without it the combos offer only the value that is in the file */
    catalog?: LocaleCatalog;
    /** runtime `parts`, used when the .ui has no such property (inherited value) */
    parts?: PropertyParts;
    /** attach the full option lists (default). Pass `false` when the client got the catalog once. */
    attachOptions?: boolean;
    /** offer the shapes Designer's combo does not list (the drag cursors) */
    allCursorShapes?: boolean;
    /** write Qt 6's `territory` attribute instead of `country` for new locale values */
    localeAttribute?: 'country' | 'territory';
    disabled?: boolean;
}

const SUB_FIELDS: readonly CursorLocaleField[] = ['shape', 'resource', 'language', 'country'];

/**
 * Parent + sub-rows of a cursor / locale row, in the shape `buildPropRows()`
 * already produces for `alignment` and the compound properties. Any other row is
 * returned unchanged so the caller can use this for every row.
 */
export function buildRows(row: PropRow, property?: UiProp, context: RowContext = {}): PropRow[] {
    const catalog = context.catalog ?? EMPTY_LOCALE_CATALOG;
    const attach = context.attachOptions !== false;
    const disabled = !!row.disabled || !!context.disabled;
    const base = {
        prop: row.name, parent: row.name, declaringClass: row.declaringClass, section: row.section,
        modified: row.modified, disabled,
    };

    if (row.kind === CURSOR_SHAPE_KIND) {
        const value = parseCursor(property, context.parts);
        const options = cursorShapeOptions({ all: context.allCursorShapes, current: value.shape });
        if (!value.resource) {
            // Designer shows one combo box for the shape, so the property row itself is the editor.
            return [{
                ...row,
                value: value.shape || value.legacy,
                editable: !disabled,
                options: attach ? options : undefined,
                optionLabels: cursorShapeLabels(),
                multiline: false,
            }];
        }
        // A legacy custom cursor: the image is shown for information, picking a shape replaces
        // the whole property with a canonical <cursorShape> (a .ui cannot store the image).
        const children: PropRow[] = [{
            ...base, name: `${row.name}.shape`, label: localize('shape'), field: 'shape', indent: 1,
            type: 'QString', kind: 'string', value: value.shape, options, optionLabels: cursorShapeLabels(),
            editable: !disabled, resettable: false,
        }, {
            ...base, name: `${row.name}.resource`, label: localize('image'), field: 'resource', indent: 1,
            type: 'QString', kind: 'string', value: value.resource, resourcePath: value.resource,
            editable: false, resettable: false,
        }];
        return [{ ...row, value: cursorDisplay(value), editable: false, expandable: true, multiline: false }, ...children];
    }

    if (row.kind === LOCALE_KIND) {
        const value = parseLocale(property, context.parts);
        const language = value.language || DEFAULT_LANGUAGE;
        // Qt uses the language's native default when the .ui stores no country - show that
        // actual country, not a fabricated "any".
        const country = value.country
            || (language !== DEFAULT_LANGUAGE ? catalog.countryDefaults[language] ?? '' : '')
            || ANY_COUNTRY;
        const children: PropRow[] = [{
            ...base, name: `${row.name}.language`, label: localize('language'), field: 'language', indent: 1,
            type: 'QLocale', kind: 'string', value: language,
            options: attach ? languageOptions(catalog, value.language) : [language],
            optionLabels: languageLabels(catalog),
            editable: !disabled, resettable: false,
        }, {
            ...base, name: `${row.name}.country`, label: localize('country'), field: 'country', indent: 1,
            type: 'QLocale', kind: 'string', value: country,
            // the dependent list is short and is what changes with the language: always attach it
            options: countryOptions(catalog, language, country),
            optionLabels: countryLabels(catalog, language),
            editable: !disabled, resettable: false,
        }];
        return [{
            ...row, value: localeDisplay(value, catalog), editable: false, expandable: true, multiline: false,
        }, ...children];
    }

    return [row];
}

/**
 * Sub-row of a cursor / locale property. `resetProperty()` only removes `<font>`
 * children, so the panel has to reset the whole property for these rows.
 */
export function isSubFieldRow(row: Pick<PropRow, 'field' | 'kind'>): boolean {
    if (!row.field || !SUB_FIELDS.includes(row.field as CursorLocaleField)) { return false; }
    if (isCursorLocaleKind(row.kind)) { return true; }
    return row.kind === 'string' || row.kind === 'QLocale' || row.kind === 'QCursor';
}

// ----------------------------------------------------------------------- writing

export interface FieldEdit {
    /** `.ui` type tag for `setWidgetProperty()` / `applyPropEdits()` */
    kind: CursorLocaleKind;
    /** bare shape token or a complete `<locale>` element */
    value: string;
}

export interface FieldEditInput {
    /** the real .ui property (`cursor`, `locale`, or a custom QCursor / QLocale property name) */
    prop: string;
    kind: string;
    field: string;
    /** what the panel picked: a shape token, a language or a country */
    value: string;
    /** the current property, so a field edit can rewrite the whole element */
    property?: UiProp;
    /** runtime `parts` of an inherited property; the base of an edit when the .ui stores nothing */
    parts?: PropertyParts;
    catalog?: LocaleCatalog;
    localeAttribute?: 'country' | 'territory';
}

/**
 * Turn one sub-field edit into the complete property value. The picked value is
 * checked against the XML identifier rule, the shape table and the catalog: a
 * value with XML syntax could otherwise end up as an attribute or as markup
 * inside the element.
 */
export function editField(input: FieldEditInput): FieldEdit | { error: string } {
    const catalog = input.catalog ?? EMPTY_LOCALE_CATALOG;
    const value = String(input.value ?? '').trim();
    const fail = (error: string) => ({ error });

    if (input.kind === CURSOR_SHAPE_KIND) {
        if (input.field === 'resource') { return fail('A .ui stores a cursor shape, not a cursor image'); }
        if (input.field !== 'shape') { return fail('Unknown cursor field'); }
        // A <cursorShape> only ever holds a standard shape: that also rewrites a legacy element.
        const shape = cursorShapeWrite(value);
        if (!shape) { return fail('Pick a standard cursor shape'); }
        return { kind: CURSOR_SHAPE_KIND, value: shape };
    }

    if (input.kind === LOCALE_KIND) {
        // An inherited locale is the base of the edit: the other field is written with it.
        const current = parseLocale(input.property, input.parts);
        const attribute = input.localeAttribute ?? current.attribute;
        if (input.field === 'language') {
            if (!XML_TOKEN.test(value)) { return fail('Pick a language'); }
            if (value !== DEFAULT_LANGUAGE && catalog.languages.length && !catalog.languages.includes(value)) {
                return fail('This language is not available in the installed Qt');
            }
            // Designer's slotEnumChanged: QLocale(newLanguage, oldCountry), falling back to the
            // new language's native default country when it does not have the old one. Never
            // "any" for a concrete language: that would show as no country while the language
            // silently uses its actual default.
            let country = '';
            if (value !== DEFAULT_LANGUAGE) {
                const dependent = catalog.countriesFor[value] ?? [];
                const native = catalog.countryDefaults[value] ?? '';
                const usable = current.country && current.country !== ANY_COUNTRY
                    && (!dependent.length || dependent.includes(current.country) || current.country === native);
                country = usable ? current.country : native;
            }
            return {
                kind: LOCALE_KIND,
                value: formatLocale({ language: value, country, attribute, inherited: false }, attribute),
            };
        }
        if (input.field === 'country') {
            const language = current.language || DEFAULT_LANGUAGE;
            if (language === DEFAULT_LANGUAGE && value !== ANY_COUNTRY && !catalog.countriesFor[language]?.includes(value)) {
                return fail('That country does not belong to the selected language');
            }
            if (value === ANY_COUNTRY) {
                // AnyCountry belongs to `C` only; a concrete language always has a real country.
                if (language !== DEFAULT_LANGUAGE) { return fail('That country does not belong to the selected language'); }
                return {
                    kind: LOCALE_KIND,
                    value: formatLocale({ language, country: '', attribute, inherited: false }, attribute),
                };
            }
            if (!XML_TOKEN.test(value)) { return fail('Pick a country'); }
            if (catalog.countries.length && !catalog.countries.includes(value)) {
                return fail('This country is not available in the installed Qt');
            }
            const dependent = catalog.countriesFor[language] ?? [];
            if (language !== DEFAULT_LANGUAGE && dependent.length
                && !dependent.includes(value) && catalog.countryDefaults[language] !== value) {
                return fail('That country does not belong to the selected language');
            }
            return {
                kind: LOCALE_KIND,
                value: formatLocale({ language, country: value, attribute, inherited: false }, attribute),
            };
        }
        return fail('Unknown locale field');
    }

    return fail('Not a cursor or locale property');
}

/**
 * `parts` of a cursor / locale property with the same keys the helper uses for
 * compound properties (`shape`, `language`, `country`): native token strings
 * only, no display text, so the panel can compare them with a widget's runtime
 * value. The .ui wins over the runtime value; an inherited `country` is reported
 * as `AnyCountry` (QLocale's "no country"), never as an empty string.
 */
export function propertyParts(kind: string, property?: UiProp, parts?: PropertyParts): Record<string, string> | undefined {
    if (kind === CURSOR_SHAPE_KIND) {
        const value = parseCursor(property, parts);
        if (!value.shape) { return undefined; }
        return value.resource ? { shape: value.shape, resource: value.resource } : { shape: value.shape };
    }
    if (kind === LOCALE_KIND) {
        const value = parseLocale(property, parts);
        if (!value.language && !value.country) { return undefined; }
        return { language: value.language || DEFAULT_LANGUAGE, country: value.country || ANY_COUNTRY };
    }
    return undefined;
}

/** True when `editField()` produced something uiXml will accept for `kind`. */
export function isStructuredEditValue(kind: string, value: string): boolean {
    if (!isCursorLocaleKind(kind)) { return false; }
    const text = value.trim();
    if (!text.startsWith('<')) { return kind === 'cursorShape' && !!cursorShapeWrite(text); }
    const root = parseXml(text, true);
    if (!root || root.tag !== kind || root.start !== 0 || root.end !== text.length || root.children.length || /<[!?&]/.test(text)) { return false; }
    if (kind === 'cursorShape') { return !Object.keys(root.attrs).length && !!cursorShapeWrite(root.text.trim()); }
    return !root.text.trim() && XML_TOKEN.test(root.attrs.language ?? '') && Object.values(root.attrs).every(a => XML_TOKEN.test(a));
}
