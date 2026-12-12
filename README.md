# Qt Designer for VS Code

English | [简体中文](README.zh-CN.md)

Design and edit Qt Widgets forms directly in VS Code. The preview uses your Qt installation to render `.ui` files with its native widget styles, fonts, and resources. Design changes are saved to the original Qt Designer XML, so you can open the same form in either editor.

![The Widget Box, canvas, and Widget Tree with a sample tabbed form](media/screenshots/designer-canvas.png)

## What you can do

- **Design on the canvas.** Drag controls from the Widget Box, move and resize them, and select multiple controls with a rectangle.
- **Snap and align.** Use live guides to line up edges, centres, rows of controls, and matching margins. Use the alignment toolbar to arrange multiple controls.
- **Edit widget properties.** Use the Widget Tree to find controls and the grouped Properties panel to edit or reset values. Double-click supported controls to edit their text or value in place.
- **Build layouts and pages.** Use horizontal, vertical, grid, and form layouts with spacers. Drag controls to reorder layout items or insert grid rows and columns. Add, reorder, or remove pages in tab, stacked, and toolbox widgets.
- **Right-click to edit a widget.** Rename it, edit its tooltip or What’s This help, or use its current dimensions to set a minimum or maximum width, height, or size. Common actions also work on multiple selected widgets.
- **Edit Qt property types.** Compute palette colours or edit the Active, Inactive and Disabled groups separately. Select a cursor shape or a locale’s language and country. Flags, fonts, shortcuts, colours, brushes and string lists can be edited without writing XML.
- **Edit a widget’s style sheet.** Right-click a widget and choose **Edit Style Sheet…**, or use the `…` beside its `styleSheet` property. Edit multiline QSS and insert resources, colours, gradients, and fonts. Apply writes the widget property and refreshes the Qt preview without changing application-wide settings.
- **Preview application styling.** Switch between the styles available in your Qt kit. Load `.qrc` resources and application-wide Qt style sheets to preview your form with its intended appearance.

![The selected label and its expanded font properties](media/screenshots/designer-properties.png)

## Snapping and alignment

- **Drag to snap.** When adding or moving freely positioned controls, guides appear near sibling edges, sibling centres, and the edges or centre of the container. Resize handles can snap the dragged edge. Hold `Alt` while dragging to temporarily bypass the alignment and margin guides.
- **Align to a row or column.** A straight run of equally spaced controls of the same type and size can serve as a single centre target. For example, drag a label beneath an LED row to line it up with the centre of the whole row.
- **Match opposite margins.** Move a control or selection toward the opposite side of its container to match the spacing on the other side. The guides show the matching gaps without changing the spacing within the selection.
- **Align several controls at once.** Select two or more freely positioned controls in the same parent to align their edges or centres, match their sizes, or space them evenly across the container, including the outer gaps. With three or more controls, you can also distribute them within the current span.

## Getting started

Use VS Code 1.75 or later with a trusted workspace. Install a Qt 5 or Qt 6 desktop development kit with Qt Widgets, Qt UI Tools (including the `QUiLoader` header and library), and `qmake`. The extension builds and caches the renderer on first use, using the compiler and make tool that match the kit.

### Windows

Install a desktop kit with the Qt Online Installer or Maintenance Tool. Choose the same compiler family and architecture as your Qt kit. [Qt for Windows](https://doc.qt.io/qt-6/windows.html)

- **MinGW**. Install the matching MinGW toolchain from the installer's developer tools. Add the compiler's `bin` directory under `Qt\Tools\mingw...\bin` to `PATH` so VS Code can find `g++` and `mingw32-make`. Restart VS Code after changing `PATH`.
- **MSVC**. Install Visual Studio or Build Tools for Visual Studio with the **Desktop development with C++** workload and the Windows SDK. Open the Developer Command Prompt for the kit's architecture and launch VS Code from that prompt with `code .` so the extension can find `cl` and `nmake`. [Microsoft C++ command-line setup](https://learn.microsoft.com/en-us/cpp/build/building-on-the-command-line)

### Linux

Use the development packages for the Qt version you want.

**Ubuntu and Debian**

```sh
# Qt 6
sudo apt update
sudo apt install build-essential qt6-base-dev qt6-tools-dev qmake6

# Qt 5
sudo apt update
sudo apt install build-essential qtbase5-dev qttools5-dev qt5-qmake
```

Use `/usr/bin/qmake6` for Qt 6. For Qt 5, use `/usr/lib/qt5/bin/qmake` when present, or run `/usr/bin/qmake -query QT_VERSION` to check the system default. On Ubuntu, the Qt development packages are available in Universe. [Qt 6 Tools packages](https://packages.ubuntu.com/noble/qt6-tools-dev) · [Qt 5 Tools packages](https://packages.ubuntu.com/noble/amd64/libdevel/qttools5-dev)

**Fedora (Qt 6)**

```sh
sudo dnf install gcc-c++ make qt6-qtbase-devel qt6-qttools-devel
rpm -ql qt6-qtbase-devel | grep -E '/qmake(6|-qt6)?$'
```

Use the installed Qt 6 `qmake` path printed by the second command. [Fedora Qt Base packages](https://packages.fedoraproject.org/pkgs/qt6-qtbase/qt6-qtbase-devel/) · [Fedora Qt Tools packages](https://packages.fedoraproject.org/pkgs/qt6-qttools/qt6-qttools-devel/)

### macOS

Install Xcode and select it with `xcode-select` so Apple Clang and `make` are available. Install the **macOS Desktop** kit through the Qt Online Installer, choosing a Qt version that supports your macOS version and architecture. Find `qmake` in the kit's `bin` directory, usually under `macos` for Qt 6 or `clang_64` for Qt 5. [Qt for macOS](https://doc.qt.io/qt-6/macos.html)

### Select the Qt kit

The extension checks `qtDesigner.qmakePath` first, then looks on `PATH` and in common Qt installation directories. To select a specific kit, open **Preferences: Open Workspace Settings (JSON)** and set the absolute path to its executable. Use one of these values as a starting point and replace it with your installed path.

| Host | Example `qtDesigner.qmakePath` |
| --- | --- |
| Windows (MinGW) | `C:/Qt/6.8.3/mingw_64/bin/qmake.exe` |
| Windows (MSVC) | `C:/Qt/6.8.3/msvc2022_64/bin/qmake.exe` |
| Linux (Qt 6) | `/usr/bin/qmake6` |
| Linux (Qt 5) | `/usr/lib/qt5/bin/qmake` |
| macOS | `/Users/alex/Qt/6.8.3/macos/bin/qmake` |

```json
{
  "qtDesigner.qmakePath": "/usr/bin/qmake6"
}
```

With **Remote SSH**, install Qt and the build tools on the remote host and set `qtDesigner.qmakePath` to a path on that host. The Linux renderer runs offscreen, so this workflow does not require X11 forwarding. To verify a kit, run its `qmake -query QT_VERSION`. If the renderer fails to build, check the **Qt Designer** channel in **Output** for the selected `qmake` and build errors, then run **Qt Designer: Rebuild Renderer** after correcting the setup.

### Open or create a form

Open a `.ui` file with **Open With… → UI Editor**. To start from scratch, right-click a folder in Explorer, choose **New Qt Form…**, then pick a main window, dialog, or widget and set its dimensions.

Use the editor picker in the title bar (**UI Editor ⌄**) or **Qt Designer: Open in Text Editor** in the command palette to edit the XML directly. On the canvas, use the arrow keys to move free-positioned controls by the grid step, hold `Shift` for one-pixel steps, and use `Ctrl+A` or `Cmd+A` to select visible controls.

## Preview settings

The preview toolbar changes the style, grid visibility, and grid spacing for the open designer only. Set the defaults in VS Code user or workspace settings. Closing and reopening the designer loads those defaults again.

| Setting | Purpose |
| --- | --- |
| `qtDesigner.qmakePath` | Path to the Qt kit's `qmake`. |
| `qtDesigner.style`, `qtDesigner.paletteFrom`, `qtDesigner.font` | Preview style, standard palette, and font (`family,pointSize`). |
| `qtDesigner.styleSheet` | Application-wide style sheet, supplied as a `.qss` path or inline QSS. |
| `qtDesigner.autoDiscoverStyleResources` | Off by default. Enable to search the form’s workspace folder for resources referenced by the global QSS. Otherwise, declare the bundles in the form or `qtDesigner.extraRcc`. |
| `qtDesigner.extraRcc` | Additional `.qrc` or compiled `.rcc` resources, relative to the workspace root. |
| `qtDesigner.showGrid`, `qtDesigner.gridSize`, `qtDesigner.canvasColor` | Grid visibility, grid spacing, and canvas background. |
| `qtDesigner.liveUpdate` | Update the preview as you edit the XML. |

**Choose Resource…** first lists images from the form's `.qrc` includes and configured preview resources. Select **Search other workspace resources…** to scan the workspace folder. Identical resource paths show their source `.qrc`; choosing an image adds its bundle to the form if needed. Browsing or cancelling does not edit the form.

Choose **Edit Qt Resources…** from the form toolbar, the command palette, or a `.qrc` file's context menu. Create or open a collection, manage prefix and language groups, add or remove files in batches, edit aliases, and copy `:/…` paths. Use **Add Form Reference** or **Remove Form Reference…** to change only the current form. Removing entries does not delete files on disk. Renaming or removing paths can break references in other files; the editor reports matches in open `.ui` and `.qss` documents, but does not rewrite them. Saving the `.qrc` refreshes affected previews.

VS Code checks setting types and ranges. Qt Designer also marks invalid setting values in `settings.json` and shows Qt-dependent problems in the preview, such as an unavailable style or a configured `qmake` that could not be used. Leave `qtDesigner.qmakePath` empty to detect Qt automatically.

Open previews update when you save changes to the style sheet and other preview appearance settings. Use **Qt Designer: Refresh** to reload the form and its resources manually.

## Preview scope

The preview renders the form from its `.ui` definition. Promoted widgets use their declared Qt base class when available. Other custom widgets use placeholders. Application code, including runtime signal handlers and custom widget painting, runs in your application.

## License

An independent extension released under the [MIT License](LICENSE). The renderer uses your Qt installation.
