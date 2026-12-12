# Changelog

## Unreleased

- Group the context-menu commands into one flat list with self-describing titles (`New Qt Form…`, `Edit Qt Resources…`); every other command gets its `Qt Designer:` prefix from the command category instead of the title.
- Rename `qtui.previewToSide` to `qtui.openDesigner` and `qtui.rebuildHelper` to `qtui.rebuildRenderer`.
- Drop the `Ctrl+Shift+V` keybinding and the custom editor title-bar buttons; switch editors with the built-in editor picker.
- Make undo and redo keyboard-only (`Ctrl+Z`, `Ctrl+Shift+Z`, `Ctrl+Y`); the canvas and title-bar buttons are gone.
- Show the canvas Fit and Refresh buttons as icons.

## 0.2.43

- Create and edit `.qrc` collections: manage prefix and language groups, add or remove files in batches, edit aliases, and preview image entries.
- Attach or detach a collection from a form, and refresh affected open previews after saving a collection.
- Paste widgets at the grid-snapped pointer without shifting them to avoid overlaps, then select the copies.
- Change compatible widget classes, promote widgets to custom classes, and restore their base classes.
- Keep grid visibility and QSS diagnostics in sync, and resolve extra Qt resources in the form's workspace folder.
- Use the `Qt Designer:` prefix on VS Code context-menu commands.

## 0.2.42

- Report QSS parse warnings in the preview instead of failing silently.
- Refresh the preview live when `qtDesigner.*` settings change.
- Surface preview diagnostics directly in `settings.json`.
- Explain Qt kit, style, and palette fallbacks in the preview status.
- Tolerate malformed preview settings instead of breaking the preview.

## 0.2.41

- Add typed widget property editors and a Qt-style QSS color picker.
- Group the context menu and add clipboard actions.
- Condense the alignment toolbar and let the inspector be pinned or auto-hidden.
- Restore the stable default sizes for widget boxes.
- Make workspace QSS resource discovery opt-in.

## 0.2.40

- Introduce the original Qt Designer for VS Code extension icon.

## 0.2.39

First public release.

- Edit Qt Widgets forms in VS Code with native Qt previews, a widget tree, and a grouped property editor.
- Drag widgets into layouts, edit container pages, and align widgets using edge, centre, and matching-margin guides.
- Configure preview defaults through `qtDesigner.*` settings. Toolbar changes apply to the current editor.
