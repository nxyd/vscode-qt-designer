/**
 * Custom editor: shows a .ui file in its own tab (a live preview)
 * instead of opening a separate WebviewPanel.
 *
 * Registered with priority: "default", so a .ui file opens here by default;
 * use "Qt Designer: Open in Text Editor" to edit the raw XML.
 */
import * as vscode from 'vscode';

import { PreviewManager } from './panel';

export class QtUiEditorProvider implements vscode.CustomTextEditorProvider {
    public static readonly viewType = 'qtui.editor';

    constructor(private readonly manager: PreviewManager) { }

    resolveCustomTextEditor(
        document: vscode.TextDocument,
        panel: vscode.WebviewPanel,
        _token: vscode.CancellationToken,
    ): void {
        // Return immediately: VS Code keeps the "loading" state until this promise
        // resolves, and rendering is async - awaiting it would block the tab.
        //
        // Any error must be caught here: if it escapes (or leaves an unhandled
        // rejection) VS Code only shows "Unable to open 'xxx.ui' / Assertion Failed"
        // and the real cause stays invisible. Report a readable error instead.
        const fail = (e: unknown): void => {
            const msg = e instanceof Error ? e.message : String(e);
            void vscode.window.showErrorMessage(
                vscode.l10n.t('Qt Designer: Failed to open the designer — {0}', msg));
        };
        try {
            this.manager.attach(panel, document).catch(fail);
        } catch (e) {
            fail(e);
        }
    }
}
