import * as vscode from 'vscode';
import { FormClass, newFormUi } from './uiXml';

function fileStem(value: string): string | undefined {
    const name = value.trim().replace(/\.ui$/i, '');
    return name && !/[<>:"/\\|?*\u0000-\u001f]|[. ]$/.test(name)
        && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name) ? name : undefined;
}

function parseSize(value: string): [number, number] | undefined {
    const match = /^\s*(\d{1,4})\s*[x×,]\s*(\d{1,4})\s*$/i.exec(value);
    const width = Number(match?.[1]);
    const height = Number(match?.[2]);
    return width > 0 && height > 0 ? [width, height] : undefined;
}

async function formFolder(resource?: vscode.Uri): Promise<vscode.Uri | undefined> {
    if (resource?.scheme) {
        const stat = await vscode.workspace.fs.stat(resource);
        return (stat.type & vscode.FileType.Directory) ? resource : vscode.Uri.joinPath(resource, '..');
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 1) { return folders[0].uri; }
    if (folders.length > 1) { return (await vscode.window.showWorkspaceFolderPick())?.uri; }
    const picked = await vscode.window.showOpenDialog({
        canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
        openLabel: vscode.l10n.t('Choose folder for the UI file'),
    });
    return picked?.[0];
}

export async function createForm(resource: vscode.Uri | undefined, viewType: string): Promise<void> {
    try {
        const folder = await formFolder(resource);
        if (!folder) { return; }
        const templates: Array<vscode.QuickPickItem & { cls: FormClass; size: string; name: string }> = [
            { label: vscode.l10n.t('Main window'), description: 'QMainWindow', cls: 'QMainWindow', size: '800 × 600', name: 'MainWindow.ui' },
            { label: vscode.l10n.t('Dialog'), description: 'QDialog', cls: 'QDialog', size: '480 × 320', name: 'Dialog.ui' },
            { label: vscode.l10n.t('Widget'), description: 'QWidget', cls: 'QWidget', size: '640 × 480', name: 'Form.ui' },
        ];
        const template = await vscode.window.showQuickPick(templates, {
            title: vscode.l10n.t('New Qt UI file'), placeHolder: vscode.l10n.t('Choose the window type'),
        });
        if (!template) { return; }
        const input = await vscode.window.showInputBox({
            title: vscode.l10n.t('Window size in pixels'), value: template.size,
            validateInput: (value) => parseSize(value) ? undefined : vscode.l10n.t('Enter width × height, from 1 to 9999 pixels per side'),
        });
        const size = parseSize(input ?? '');
        if (!size) { return; }
        const name = await vscode.window.showInputBox({
            title: vscode.l10n.t('UI file name'), value: template.name,
            validateInput: (value) => fileStem(value) ? undefined : vscode.l10n.t('Enter a valid file name without a folder path'),
        });
        const stem = fileStem(name ?? '');
        if (!stem) { return; }
        const identifier = stem.replace(/[^a-zA-Z0-9_]/g, '_').replace(/^_+|_+$/g, '');
        const className = /^[a-zA-Z]/.test(identifier) ? identifier : identifier ? 'Form_' + identifier : 'Form';
        const uri = vscode.Uri.joinPath(folder, stem + '.ui');
        const edit = new vscode.WorkspaceEdit();
        edit.createFile(uri, { overwrite: false, contents: Buffer.from(newFormUi(template.cls, className, ...size)) });
        if (!(await vscode.workspace.applyEdit(edit))) {
            void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: Could not create the UI file. Check whether the name is already in use.'));
            return;
        }
        await vscode.commands.executeCommand('vscode.openWith', uri, viewType);
    } catch (error) {
        void vscode.window.showErrorMessage(vscode.l10n.t('Qt Designer: {0}', String(error)));
    }
}
