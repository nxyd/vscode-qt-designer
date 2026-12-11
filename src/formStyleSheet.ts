import * as path from 'path';
import { UiWidget, EditResult, includeUiResource, parseXml, setWidgetProperty } from './uiXml';

/** Snapshots are scoped to one panel; resource browsing alone never modifies a form. */
export interface StyleSheetDraft {
    token: string; base: string; path: number[]; name: string; bundles: Map<string, string>;
}

export function writeFormStyleSheet(text: string, widget: UiWidget, value: string, directory: string,
    includes: string[], bundles: Map<string, string>): EditResult {
    const current = widget.props.get('styleSheet')?.value ?? '';
    const edit = current.replace(/\r\n/g, '\n') === value.replace(/\r\n/g, '\n')
        ? { text } : setWidgetProperty(text, widget, 'styleSheet', 'string', value);
    if (edit.text === undefined) { return edit; }
    let updated = edit.text;
    const linked = includes.map((inc) => path.resolve(directory, inc));
    // Include only picker results still used by a url(), not images removed from the draft.
    const urls = /\/\*[\s\S]*?\*\/|\burl\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s)]+))\s*\)/gi;
    for (const m of value.matchAll(urls)) {
        const url = (m[1] ?? m[2] ?? m[3])?.replace(/\\([\\"'])/g, '$1');
        const file = url && bundles.get(url);
        if (!file || linked.some((p) => !path.relative(p, file))) { continue; }
        const root = parseXml(updated);
        if (!root) { return { error: 'Invalid .ui XML' }; }
        updated = includeUiResource(updated, root, path.relative(directory, file).split(path.sep).join('/'));
        linked.push(file);
    }
    return { text: updated };
}
