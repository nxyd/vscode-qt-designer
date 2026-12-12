import * as vscode from 'vscode';

import { QtUiEditorProvider } from './editor';
import { PreviewManager } from './panel';
import { Renderer } from './render';
import { Toolchain } from './toolchain';
import { createForm } from './newForm';
import { registerStyleSheetSettingDiagnostics } from './styleSheetSettings';

let manager: PreviewManager | undefined;

export function activate(context: vscode.ExtensionContext): void {
    const log = vscode.window.createOutputChannel('Qt Designer');
    context.subscriptions.push(log);

    const toolchain = new Toolchain(context, log);
    const renderer = new Renderer(toolchain, context.globalStorageUri.fsPath, log);
    manager = new PreviewManager(context, renderer, log);
    // The resident renderer process has to die together with the extension
    context.subscriptions.push({ dispose: () => renderer.dispose() });
    context.subscriptions.push(manager);
    // settings.json: a broken qtDesigner.styleSheet value is marked while typing (the preview
    // itself still renders; the Qt parser messages stay in its warning strip)
    const settingsDiagnostics = registerStyleSheetSettingDiagnostics();
    if (settingsDiagnostics) { context.subscriptions.push(settingsDiagnostics); }
    // Custom editor: .ui files open in their own tab
    context.subscriptions.push(vscode.window.registerCustomEditorProvider(
        QtUiEditorProvider.viewType,
        new QtUiEditorProvider(manager),
        {
            webviewOptions: {
                retainContextWhenHidden: true,
            },
            supportsMultipleEditorsPerDocument: false,
        },
    ));
    /** Build the renderer on first use; on failure show an actionable message */
    const prepareToolchain = async (): Promise<boolean> => {
        try {
            await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Window,
                    title: vscode.l10n.t('Qt Designer: Preparing the renderer…'),
                },
                async () => { await toolchain.ensure(); });
            return true;
        } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            log.appendLine(`[activate] ${msg}`);
            const details = vscode.l10n.t('Show Details');
            const settings = vscode.l10n.t('Open Settings');
            const pick = await vscode.window.showErrorMessage(
                vscode.l10n.t('Qt Designer: {0}', msg.split('\n')[0]), details, settings);
            if (pick === details) { log.show(true); }
            if (pick === settings) {
                void vscode.commands.executeCommand('workbench.action.openSettings', 'qtDesigner.qmakePath');
            }
            return false;
        }
    };

    const targetUri = (arg?: vscode.Uri): vscode.Uri | undefined => {
        const uri = arg ?? vscode.window.activeTextEditor?.document.uri;
        if (!uri || !uri.fsPath.toLowerCase().endsWith('.ui')) {
            void vscode.window.showWarningMessage(
                vscode.l10n.t('Qt Designer: Open a .ui file first'));
            return undefined;
        }
        return uri;
    };

    const openPreview = async (arg?: vscode.Uri): Promise<void> => {
        const uri = targetUri(arg);
        if (!uri) { return; }
        if (!(await prepareToolchain())) { return; }
        await vscode.commands.executeCommand('vscode.openWith', uri, QtUiEditorProvider.viewType);
    };

    context.subscriptions.push(
        vscode.commands.registerCommand('qtui.createForm', (uri?: vscode.Uri) =>
            createForm(uri, QtUiEditorProvider.viewType)),
        vscode.commands.registerCommand('qtui.previewToSide', (uri?: vscode.Uri) => openPreview(uri)),
        vscode.commands.registerCommand('qtui.openText', async (arg?: vscode.Uri) => {
            const uri = targetUri(arg);
            if (!uri) { return; }
            // 'default' is the viewType of the built-in text editor
            await vscode.commands.executeCommand('vscode.openWith', uri, 'default');
        }),
        vscode.commands.registerCommand('qtui.refresh', () => manager?.refreshActive()),
        vscode.commands.registerCommand('qtui.openResources', (uri?: vscode.Uri) =>
            manager?.openResources(uri ?? (/\.qrc$/i.test(vscode.window.activeTextEditor?.document.uri.fsPath ?? '')
                ? vscode.window.activeTextEditor?.document.uri : undefined))),
        vscode.commands.registerCommand('qtui.selectAll', () => manager?.selectAllActive()),
        vscode.commands.registerCommand('qtui.undo', () => manager?.undoActive()),
        vscode.commands.registerCommand('qtui.redo', () => manager?.redoActive()),
        // Arrow-key nudge: called by a keybinding with args, no webview focus needed
        vscode.commands.registerCommand('qtui.nudge', (arg?: { dx?: number; dy?: number }) => {
            const dx = Number(arg?.dx ?? 0);
            const dy = Number(arg?.dy ?? 0);
            if (!dx && !dy) { return undefined; }
            return manager?.nudgeActive(dx, dy);
        }),
        vscode.commands.registerCommand('qtui.rebuildHelper', async () => {
            try {
                await vscode.window.withProgress(
                    {
                        location: vscode.ProgressLocation.Notification,
                        title: vscode.l10n.t('Qt Designer: Rebuilding the renderer…'),
                    },
                    async () => {
                        renderer.reset();
                        await toolchain.ensure(true);
                        renderer.reset();
                    });
                await manager?.refreshActive();
                void vscode.window.showInformationMessage(
                    vscode.l10n.t('Qt Designer: Renderer rebuilt'));
            } catch (e) {
                const msg = e instanceof Error ? e.message : String(e);
                log.appendLine(`[rebuild] ${msg}`);
                log.show(true);
                void vscode.window.showErrorMessage(
                    vscode.l10n.t('Qt Designer: Rebuild failed — {0}', msg.split('\n')[0]));
            }
        }),
    );
}

export function deactivate(): void {
    manager = undefined;
}
