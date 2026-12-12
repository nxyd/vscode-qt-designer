import * as path from 'path';
import * as vscode from 'vscode';
import { editQrc, findResourceReferences, QrcChange, readQrc, removedQrcPaths } from './qrcXml';
import { diffRange } from './uiXml';
import { isResourceImage } from './imagePicker';

export function resourceFileKey(file: string): string {
    const normalized = path.resolve(file);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function configuredResourceFiles(uri: vscode.Uri): string[] {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const scope = vscode.workspace.getWorkspaceFolder?.(uri)?.uri;
    const base = scope ?? (folders.length === 1 ? folders[0].uri : undefined);
    const value = vscode.workspace.getConfiguration('qtDesigner', scope).get<unknown>('extraRcc');
    return (Array.isArray(value) ? value : [value]).flatMap((entry) => {
        if (typeof entry !== 'string' || !entry.trim()) { return []; }
        const file = entry.trim();
        return path.isAbsolute(file) ? [file] : base ? [path.resolve(base.fsPath, file)] : [];
    });
}

export interface ResourceForm {
    uri: vscode.Uri;
    linked(): Promise<string[]>;
    setLinked(file: string, linked: boolean, paths: readonly string[]): Promise<void>;
}

type Choice<T> = vscode.QuickPickItem & { value: T };
const choice = <T>(label: string, value: T, description?: string, detail?: string): Choice<T> =>
    ({ label, value, description, detail });
async function pick<T>(title: string, items: Choice<T>[]): Promise<T | undefined> {
    return (await vscode.window.showQuickPick(items, { title, matchOnDescription: true, matchOnDetail: true }))?.value;
}
const t = (message: string, ...args: (string | number)[]) => vscode.l10n.t(message, ...args);
const PACKAGE_FILTER = { 'Qt Resource Collection': ['qrc'] };
const isQrc = (file: string) => /\.qrc$/i.test(file);
const openPackage = (uri: vscode.Uri) => vscode.workspace.openTextDocument(uri);

async function createPackage(directory?: vscode.Uri): Promise<vscode.Uri | undefined> {
    const selected = await vscode.window.showSaveDialog({ title: t('New Resource Collection'),
        defaultUri: directory && vscode.Uri.joinPath(directory, 'resources.qrc'), filters: PACKAGE_FILTER });
    if (!selected) { return; }
    const uri = isQrc(selected.fsPath) ? selected : selected.with({ path: selected.path + '.qrc' });
    const edit = new vscode.WorkspaceEdit();
    edit.createFile(uri, { overwrite: false, ignoreIfExists: false,
        contents: Buffer.from('<!DOCTYPE RCC>\n<RCC>\n    <qresource prefix="/"/>\n</RCC>\n') });
    if (!await vscode.workspace.applyEdit(edit)) { throw new Error(t('Could not create the resource collection. Choose a new file name.')); }
    return uri;
}

async function choosePackage(form?: ResourceForm): Promise<vscode.Uri | undefined> {
    const directory = form ? vscode.Uri.joinPath(form.uri, '..') : vscode.workspace.workspaceFolders?.[0]?.uri;
    const linked = await form?.linked() ?? [];
    const configured = form ? configuredResourceFiles(form.uri) : [];
    const seen = new Set<string>();
    const items: Choice<vscode.Uri | 'new' | 'browse'>[] = [];
    for (const [files, label] of [[linked, t('Referenced by this form')], [configured, t('Configured preview resources')]] as const) {
        for (const file of files) {
            const key = resourceFileKey(file);
            if (!isQrc(file) || seen.has(key)) { continue; }
            seen.add(key);
            items.push(choice(path.basename(file), vscode.Uri.file(file), label, file));
        }
    }
    items.push(choice(t('Open Resource Collection…'), 'browse'), choice(t('New Resource Collection…'), 'new'));
    const selected = await pick(t('Qt Resource Editor'), items);
    if (selected === 'new') { return createPackage(directory); }
    if (selected !== 'browse') { return selected; }
    return (await vscode.window.showOpenDialog({ title: t('Choose Resource File'), defaultUri: directory,
        filters: PACKAGE_FILTER }))?.[0];
}

export async function confirmResourceChange(paths: readonly string[], form?: Pick<ResourceForm, 'uri'>): Promise<boolean> {
    const lines: string[] = [];
    for (const doc of vscode.workspace.textDocuments) {
        if (!/\.(ui|qss)$/i.test(doc.uri.fsPath) || (form && resourceFileKey(doc.uri.fsPath) !== resourceFileKey(form.uri.fsPath))) { continue; }
        const hits = findResourceReferences(doc.getText(), paths);
        if (hits.length) { lines.push(`${doc.uri.fsPath}: ${hits.slice(0, 5).join(', ')}${hits.length > 5 ? ' …' : ''}`); }
    }
    const details = [paths.slice(0, 10).join('\n') + (paths.length > 10 ? '\n…' : ''),
        ...lines.slice(0, 10), t('Other files or code may reference these paths. Source files on disk will not be deleted.')]
        .filter(Boolean).join('\n\n');
    const proceed = t('Continue');
    return await vscode.window.showWarningMessage(t('This change may break Qt resource references.'),
        { modal: true, detail: details }, proceed) === proceed;
}

async function commitChange(doc: vscode.TextDocument, base: string, version: number, change: QrcChange): Promise<void> {
    const result = editQrc(base, change);
    if (result.text === undefined) {
        if (result.error) { void vscode.window.showWarningMessage(result.error); }
        return;
    }
    if (result.text === base) { return; }
    const removed = removedQrcPaths(base, result.text);
    if ((removed.length || change.kind === 'removeGroup' || change.kind === 'removeFiles' || change.kind === 'editGroup')
        && !await confirmResourceChange(removed)) { return; }
    if (doc.isClosed || doc.version !== version || doc.getText() !== base) {
        void vscode.window.showWarningMessage(t('The resource collection changed. Choose the operation again.'));
        return;
    }
    const alreadyDirty = doc.isDirty;
    const diff = diffRange(base, result.text);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(diff.start), doc.positionAt(diff.end)), diff.insert);
    if (!await vscode.workspace.applyEdit(edit)) { throw new Error(t('Could not edit the resource collection.')); }
    // Never save changes made by another editor or before the resource editor opened.
    if (alreadyDirty || doc.version !== version + 1 || doc.getText() !== result.text || !await doc.save()) {
        await vscode.window.showTextDocument(doc, { preview: false });
        void vscode.window.showInformationMessage(t('Save the resource collection to update the previews.'));
    }
}

async function groupValues(current?: { prefix: string; lang: string }): Promise<{ prefix: string; lang: string } | undefined> {
    const prefix = await vscode.window.showInputBox({ title: t('Resource Prefix'), value: current?.prefix ?? '/',
        prompt: t('The prefix forms the start of the resource path, for example /icons.') });
    if (prefix === undefined) { return; }
    const lang = await vscode.window.showInputBox({ title: t('Resource Language'), value: current?.lang ?? '',
        prompt: t('Leave blank for the default language, or enter a locale such as zh_CN.') });
    if (lang !== undefined) { return { prefix, lang }; }
}

async function groupAction(doc: vscode.TextDocument, group: number, data: NonNullable<ReturnType<typeof readQrc>>['groups'][number]): Promise<QrcChange | undefined> {
    const title = `${data.prefix} — ${data.lang || t('Default language')}`;
    const action = await pick(title, [
        choice(t('Add Files…'), 'add'), choice(t('Edit Prefix and Language…'), 'prefix'),
        ...(data.files.length ? [choice(t('Edit File Alias…'), 'alias'), choice(t('Remove Files…'), 'remove'),
            choice(t('Copy Resource Path…'), 'copy')] : []),
        choice(t('Remove Prefix Group…'), 'removeGroup'),
    ]);
    if (action === 'add') {
        const directory = path.dirname(doc.uri.fsPath);
        const files = (await vscode.window.showOpenDialog({ title: t('Add Files to Resource Collection'),
            defaultUri: vscode.Uri.joinPath(doc.uri, '..'), canSelectMany: true }))?.map((file) => path.relative(directory, file.fsPath));
        if (!files?.length) { return; }
        if (files.some((file) => path.isAbsolute(file))) {
            throw new Error(t('Choose files on the same drive as the resource collection.'));
        }
        return { kind: 'addFiles', group, files: files.map((file) => file.split(path.sep).join('/')) };
    }
    if (action === 'prefix') {
        const values = await groupValues(data);
        if (values) { return { kind: 'editGroup', group, ...values }; }
    }
    if (action === 'removeGroup') { return { kind: 'removeGroup', group }; }
    const entries = data.files.map((file, i) => ({
        ...choice(file.resource, i, file.file),
        iconPath: isResourceImage(file.file)
            ? vscode.Uri.file(path.resolve(path.dirname(doc.uri.fsPath), file.file)) : undefined,
    }));
    if (action === 'remove') {
        const files = await vscode.window.showQuickPick(entries, { title: t('Remove Resource Entries'),
            canPickMany: true, matchOnDescription: true });
        if (files?.length) { return { kind: 'removeFiles', group, files: files.map((file) => file.value) }; }
    }
    if (action === 'alias' || action === 'copy') {
        const file = await pick(action === 'alias' ? t('Choose a File to Edit') : t('Copy Resource Path'), entries);
        if (file === undefined) { return; }
        if (action === 'copy') { await vscode.env.clipboard.writeText(data.files[file].resource); return; }
        const alias = await vscode.window.showInputBox({ title: t('Resource Alias'),
            value: data.files[file].alias === data.files[file].file ? '' : data.files[file].alias,
            prompt: t('Leave blank to use the original file path.') });
        if (alias !== undefined) { return { kind: 'editAlias', group, file, alias }; }
    }
}

export async function showResourceEditor(form?: ResourceForm, target?: vscode.Uri): Promise<void> {
    try {
        const uri = target ?? await choosePackage(form);
        if (!uri || !isQrc(uri.fsPath)) { return; }
        const isLinked = async () => !!form && (await form.linked())
            .some((file) => resourceFileKey(file) === resourceFileKey(uri.fsPath));
        let doc: vscode.TextDocument;
        try { doc = await openPackage(uri); }
        catch (error) {
            if (!form || !await isLinked()) { throw error; }
            const remove = t('Remove Form Reference…');
            if (await vscode.window.showWarningMessage(t('Cannot open the resource collection: {0}', uri.fsPath),
                { modal: true }, remove) === remove) { await form.setLinked(uri.fsPath, false, []); }
            return;
        }
        while (!doc.isClosed) {
            const base = doc.getText();
            const version = doc.version;
            const data = readQrc(base);
            const linked = await isLinked();
            if (!data) { void vscode.window.showWarningMessage(t('This file is not a Qt resource file')); }
            type Action = number | 'newGroup' | 'mount' | 'unmount' | 'source';
            const items: Choice<Action>[] = [
                ...(data?.groups.map((group, i) => choice<Action>(group.prefix || '/', i,
                    group.lang || t('Default language'), t('{0} resource entries', group.files.length))) ?? []),
                ...(data ? [choice<Action>(t('Add Prefix Group…'), 'newGroup')] : []),
                ...(form && (data || linked) ? [linked ? choice<Action>(t('Remove Form Reference…'), 'unmount')
                    : choice<Action>(t('Add Form Reference'), 'mount')] : []),
                choice<Action>(t('Open Resource XML'), 'source'),
            ];
            const action = await pick(path.basename(uri.fsPath), items);
            if (action === undefined) { return; }
            if (action === 'source') { await vscode.window.showTextDocument(doc, { preview: false }); return; }
            if (action === 'mount' || action === 'unmount') {
                if (doc.version !== version || doc.isClosed) { continue; }
                await form?.setLinked(uri.fsPath, action === 'mount',
                    data?.groups.flatMap((group) => group.files.map((file) => file.resource)) ?? []);
                continue;
            }
            if (!data) { continue; }
            const values = action === 'newGroup' ? await groupValues() : undefined;
            const change = typeof action === 'number' ? await groupAction(doc, action, data.groups[action])
                : values ? { kind: 'addGroup' as const, ...values } : undefined;
            if (change) { await commitChange(doc, base, version, change); }
            if (doc.isClosed) { doc = await openPackage(uri); }
        }
    } catch (error) {
        void vscode.window.showErrorMessage(t('Qt Designer: {0}', error instanceof Error ? error.message : String(error)));
    }
}
