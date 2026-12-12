import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { qrcEntries } from './uiXml';

const imageExtensions = ['png', 'svg', 'svgz', 'jpg', 'jpeg', 'ico', 'bmp', 'gif', 'webp', 'xpm', 'pbm', 'pgm', 'ppm', 'tif', 'tiff'];

export function isResourceImage(file: string): boolean {
    return imageExtensions.includes(path.extname(file).slice(1).toLowerCase());
}

export type ImageChoice = { image: string; qrc?: string };

export function relativeAssetPath(directory: string, file: string): string {
    return path.relative(directory, file).split(path.sep).join('/');
}

type ResourceItem = vscode.QuickPickItem & { choice: ImageChoice };

async function resourceItems(directory: string, manifest: string): Promise<ResourceItem[]> {
    const source = await fs.promises.readFile(manifest, 'utf8').catch(() => '');
    return qrcEntries(source)
        .filter(({ file }) => isResourceImage(file))
        .map(({ file, resource }) => ({
            label: resource,
            description: relativeAssetPath(directory, manifest),
            detail: file,
            iconPath: vscode.Uri.file(path.resolve(path.dirname(manifest), file)),
            choice: { image: resource, qrc: manifest },
        }));
}

export async function pickResource(uri: vscode.Uri, includes: string[], manage?: () => Promise<void>): Promise<ImageChoice | undefined> {
    const directory = path.dirname(uri.fsPath);
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    const linked = includes.map((include) => path.resolve(directory, include));
    const configured = folder ? (vscode.workspace.getConfiguration('qtDesigner', uri).get<string[]>('extraRcc') ?? [])
        .filter((file) => path.extname(file).toLowerCase() === '.qrc')
        .map((file) => path.resolve(folder.uri.fsPath, file)) : [];
    type Option = vscode.QuickPickItem & { choice?: ImageChoice; action?: 'search' | 'browse' | 'manage' };
    const seen = new Set<string>();
    const group = async (files: string[], label: string): Promise<Option[]> => {
        const manifests = files.filter((file) => {
            const key = process.platform === 'win32' ? file.toLowerCase() : file;
            if (seen.has(key)) { return false; }
            seen.add(key);
            return true;
        });
        const items: Option[] = [];
        for (let i = 0; i < manifests.length; i += 24) {
            const entries = await Promise.all(manifests.slice(i, i + 24).map((file) => resourceItems(directory, file)));
            for (const list of entries) { for (const item of list) { items.push(item); } }
        }
        return items.length ? [{ label, kind: vscode.QuickPickItemKind.Separator }, ...items] : [];
    };
    const options: Option[] = [
        ...await group(linked, vscode.l10n.t('Referenced by this form')),
        ...await group(configured, vscode.l10n.t('Configured preview resources')),
        { label: '', kind: vscode.QuickPickItemKind.Separator },
    ];
    if (folder) { options.push({ label: vscode.l10n.t('Search other workspace resources…'), action: 'search' }); }
    options.push({ label: vscode.l10n.t('Browse for a resource file…'), action: 'browse' });
    if (manage) { options.push({ label: vscode.l10n.t('Resource Editor…'), action: 'manage' }); }
    const picked = await vscode.window.showQuickPick(options, {
        title: vscode.l10n.t('Choose Resource'),
        matchOnDescription: true,
        matchOnDetail: true,
    });
    if (!picked) { return undefined; }
    if (picked.choice) { return picked.choice; }
    if (picked.action === 'manage') { await manage?.(); return; }
    if (picked.action === 'search' && folder) {
        const discovered = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*.qrc'));
        const label = vscode.l10n.t('Other workspace resources');
        const items = await group(discovered.map((file) => file.fsPath).sort(), label);
        if (!items.length) {
            void vscode.window.showInformationMessage(vscode.l10n.t('No additional workspace images were found.'));
            return undefined;
        }
        const selected = await vscode.window.showQuickPick(items, { title: label, matchOnDescription: true, matchOnDetail: true });
        return selected?.choice;
    }

    const [manifest] = await vscode.window.showOpenDialog({
        title: vscode.l10n.t('Choose Resource File'),
        defaultUri: vscode.Uri.file(directory),
        filters: { 'Qt resources': ['qrc'] },
    }) ?? [];
    if (!manifest) { return undefined; }
    const entries = await resourceItems(directory, manifest.fsPath);
    if (!entries.length) {
        void vscode.window.showInformationMessage(vscode.l10n.t('No images were found in this resource file.'));
        return undefined;
    }
    const entry = await vscode.window.showQuickPick(entries, { title: vscode.l10n.t('Choose Resource'), matchOnDetail: true });
    return entry?.choice;
}

export async function pickImage(uri: vscode.Uri, includes: string[], manage?: () => Promise<void>): Promise<ImageChoice | undefined> {
    const directory = path.dirname(uri.fsPath);
    const sources = [
        { label: vscode.l10n.t('Choose Resource…'), source: 'resource' },
        { label: vscode.l10n.t('Choose File…'), source: 'file' },
    ] as const;
    const picked = await vscode.window.showQuickPick(sources, { title: vscode.l10n.t('Choose Image') });
    if (picked?.source === 'resource') {
        return pickResource(uri, includes, manage);
    }
    if (picked?.source !== 'file') { return undefined; }
    const [file] = await vscode.window.showOpenDialog({
        title: vscode.l10n.t('Choose Image File'),
        defaultUri: vscode.Uri.file(directory),
        filters: { [vscode.l10n.t('Images')]: imageExtensions, [vscode.l10n.t('All Files')]: ['*'] },
    }) ?? [];
    return file && { image: relativeAssetPath(directory, file.fsPath) };
}
