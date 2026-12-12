# Changelog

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
