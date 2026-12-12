# Qt Designer for VS Code

[English](README.md) | 简体中文

在 VS Code 中设计和编辑 Qt Widgets 窗体。预览使用你安装的 Qt 按原生控件样式、字体和项目资源渲染。设计修改保存到原有的 `.ui` 文件，可以继续用 Qt Designer 打开。

![示例标签页窗体的控件箱、设计画布和控件树](media/screenshots/designer-canvas.png)

## 主要功能

- **在画布上设计。** 从控件箱拖入控件，移动、缩放和框选控件。
- **吸附与对齐。** 拖动时实时显示边缘、中心和等边距参考线，也可以用工具栏批量对齐控件。
- **编辑控件属性。** 通过控件树定位控件，在分组折叠的属性面板中编辑或复位属性。双击支持的控件可就地编辑文本或数值。
- **管理布局和页面。** 支持水平、垂直、网格和表单布局，也可以添加弹簧。拖动控件可调整布局顺序或插入网格行列。标签页、堆叠页和工具箱页面支持增删及换序。
- **右键编辑控件。** 可更改对象名、编辑工具提示和“这是什么”帮助文本，或按控件当前尺寸设置最小／最大宽度、高度或尺寸。多选时只显示共同可用的操作。
- **编辑 Qt 类型。** `palette` 可计算颜色，也可切到详细模式分别编辑活动、非活动和禁用色；`cursor` 直接选择光标形状，`locale` 先选语言再选适用的国家或地区。标志位、字体、快捷键、颜色、画刷和字符串列表无需手写 XML。
- **编辑控件样式表。** 右键控件选“编辑样式表…”，或点击 `styleSheet` 属性旁的 `…`。可以输入多行 QSS，插入资源、颜色、渐变和字体。“应用”会将样式写入当前控件并刷新 Qt 预览，不会更改全局样式设置。
- **预览应用样式。** 可切换当前 Qt 套件提供的样式，并加载 `.qrc` 资源和全局 Qt 样式表。

![选中示例标签后展开字体属性](media/screenshots/designer-properties.png)

## 吸附与对齐

- **拖动时吸附。** 拖入或移动自由定位的控件时，可以吸附到同层控件的边缘、中心，以及容器的边缘或中心。拖动缩放手柄时，当前调整的边也能吸附。按住 `Alt` 可暂时跳过对齐和等边距参考线。
- **对齐到整排或整列的中心。** 同类型、同尺寸且等间距排列的控件可以作为一个整体。例如把标签拖到一排 LED 下方，可以对齐到整排 LED 的中心。
- **匹配相对两侧的边距。** 将单个控件或多个选中控件移到容器另一侧，可以匹配相对边的空白距离。参考线会标出两边的距离，所选控件保持原有相对间距。
- **批量对齐和分布。** 同一容器内选中两个或更多自由定位的控件后，可以用工具栏对齐边缘和中心、统一尺寸，或让控件之间及容器两端的空隙相等。选中三个或更多控件时，还可以在原有范围内均匀分布。

## 开始使用

使用 VS Code 1.75 或更新版本并信任工作区。安装 Qt 5 或 Qt 6 桌面开发套件，包含 Qt Widgets、Qt UI Tools（`QUiLoader` 头文件和库）以及 `qmake`。扩展首次打开窗体时，会用与套件匹配的编译器和构建工具编译并缓存渲染器。

### Windows

通过 Qt Online Installer 或 Maintenance Tool 安装桌面套件。编译器类型和架构应与所选 Qt 套件一致。 [Qt for Windows](https://doc.qt.io/qt-6/windows.html)

- **MinGW**。在安装器的开发工具中选装匹配的 MinGW，将 `Qt\Tools\mingw...\bin` 加入 `PATH`，让 VS Code 能找到 `g++` 和 `mingw32-make`。修改后重启 VS Code。
- **MSVC**。安装 Visual Studio 或 Build Tools for Visual Studio，勾选 **使用 C++ 的桌面开发** 和 Windows SDK。打开与 Qt 套件架构匹配的 Developer Command Prompt，运行 `code .` 启动 VS Code，使扩展能找到 `cl` 和 `nmake`。 [Microsoft C++ 命令行环境](https://learn.microsoft.com/en-us/cpp/build/building-on-the-command-line)

### Linux

按所需 Qt 版本安装开发包。

**Ubuntu 和 Debian**

```sh
# Qt 6
sudo apt update
sudo apt install build-essential qt6-base-dev qt6-tools-dev qmake6

# Qt 5
sudo apt update
sudo apt install build-essential qtbase5-dev qttools5-dev qt5-qmake
```

Qt 6 使用 `/usr/bin/qmake6`。Qt 5 可使用 `/usr/lib/qt5/bin/qmake`（若存在），也可执行 `/usr/bin/qmake -query QT_VERSION` 核对系统默认版本。在 Ubuntu 上，这些 Qt 开发包位于 Universe 软件源。 [Qt 6 Tools 软件包](https://packages.ubuntu.com/noble/qt6-tools-dev) · [Qt 5 Tools 软件包](https://packages.ubuntu.com/noble/amd64/libdevel/qttools5-dev)

**Fedora（Qt 6）**

```sh
sudo dnf install gcc-c++ make qt6-qtbase-devel qt6-qttools-devel
rpm -ql qt6-qtbase-devel | grep -E '/qmake(6|-qt6)?$'
```

第二条命令会列出 Qt 6 套件中的 `qmake` 路径。 [Fedora Qt Base 软件包](https://packages.fedoraproject.org/pkgs/qt6-qtbase/qt6-qtbase-devel/) · [Fedora Qt Tools 软件包](https://packages.fedoraproject.org/pkgs/qt6-qttools/qt6-qttools-devel/)

### macOS

安装 Xcode，并用 `xcode-select` 选中该安装，让系统能使用 Apple Clang 和 `make`。通过 Qt Online Installer 安装 **macOS Desktop** 套件，选择与系统版本及架构兼容的 Qt。在套件的 `bin` 目录查找 `qmake`，Qt 6 通常位于 `macos`，Qt 5 通常位于 `clang_64`。 [Qt for macOS](https://doc.qt.io/qt-6/macos.html)

### 指定 qmake

扩展会先尝试 `qtDesigner.qmakePath`，再从 `PATH` 和常见 Qt 安装目录探测。安装了多个 Qt 版本时，可运行 **首选项：打开工作区设置 (JSON)**，填写所需套件中 `qmake` 的绝对路径。下表是常见示例，请替换为实际路径。

| 主机 | `qtDesigner.qmakePath` 示例 |
| --- | --- |
| Windows（MinGW） | `C:/Qt/6.8.3/mingw_64/bin/qmake.exe` |
| Windows（MSVC） | `C:/Qt/6.8.3/msvc2022_64/bin/qmake.exe` |
| Linux（Qt 6） | `/usr/bin/qmake6` |
| Linux（Qt 5） | `/usr/lib/qt5/bin/qmake` |
| macOS | `/Users/alex/Qt/6.8.3/macos/bin/qmake` |

```json
{
  "qtDesigner.qmakePath": "/usr/bin/qmake6"
}
```

使用 **Remote SSH** 时，Qt 和构建工具装在远程主机，`qtDesigner.qmakePath` 也填写远程主机上的路径。Linux 渲染器采用离屏渲染，可直接在没有 X11 转发的 SSH 环境使用。可用该套件的 `qmake -query QT_VERSION` 核对版本。如果构建失败，打开 **输出** 面板，查看 **Qt Designer** 通道里的实际 `qmake` 路径和编译错误。修正后运行 **Qt Designer: 重建渲染器**。

### 打开或新建窗体

在 `.ui` 文件上选择 **打开方式… → UI Editor**。如需新建窗体，右键点击文件浏览器中的文件夹，选择 **新建 Qt 窗体…**，再选择主窗口、对话框或普通窗口并设置尺寸。

用标题栏的编辑器下拉（**UI Editor ⌄**）或命令面板里的 **Qt Designer: 在文本编辑器中打开** 切换到文本编辑器直接编辑 XML。在画布上，方向键按栅格步长移动自由定位的控件，按住 `Shift` 时每步移动 1 px。`Ctrl+A` 或 `Cmd+A` 可全选可见控件。

## 预览设置

顶部工具栏中的样式、栅格显隐和间距只作用于当前打开的设计器。长期默认值可在 VS Code 用户或工作区设置中配置。关闭并重新打开设计器后，会重新读取这些默认值。

| 设置 | 用途 |
| --- | --- |
| `qtDesigner.qmakePath` | 指定 Qt 套件中的 `qmake`。 |
| `qtDesigner.style`、`qtDesigner.paletteFrom`、`qtDesigner.font` | 设置预览样式、标准调色板和字体（`字体名,点大小`）。 |
| `qtDesigner.styleSheet` | 全局样式表，支持 `.qss` 文件路径或直接填写 QSS。 |
| `qtDesigner.autoDiscoverStyleResources` | 默认关闭。开启后，预览会在窗体所属工作区中查找全局 QSS 引用的资源。原先依赖自动搜索的项目，可开启此项或将资源包加入 `qtDesigner.extraRcc`。 |
| `qtDesigner.extraRcc` | 额外的 `.qrc` 或已编译的 `.rcc` 资源，路径相对工作区根目录。 |
| `qtDesigner.showGrid`、`qtDesigner.gridSize`、`qtDesigner.canvasColor` | 设置栅格显隐、间距和画布底色。 |
| `qtDesigner.liveUpdate` | 编辑 XML 时同步更新预览。 |

**从资源选择…** 会先分组列出当前窗体已引用和 `extraRcc` 配置的 `.qrc` 图像。只有点 **搜索工作区其他资源…** 才会扫描目录。同名资源会显示各自的 `.qrc` 路径；选中图片后才会按需将对应资源包加入窗体，浏览或取消不会修改 `.ui`。

从窗体工具栏、命令面板或 `.qrc` 文件的右键菜单选择 **编辑 Qt 资源…**。可以新建或打开资源文件，管理前缀和语言组，批量添加或移除文件，编辑别名并复制 `:/…` 路径。用 **添加窗体资源引用** 或 **解除窗体资源引用…** 只修改当前窗体。移除条目不会删除磁盘文件。改名或移除资源路径可能影响其他文件；编辑器会列出已打开的 `.ui` 和 `.qss` 中匹配的引用，但不会自动改写。保存 `.qrc` 后，受影响的预览会刷新。

VS Code 检查设置的类型和范围。Qt Designer 也会在 `settings.json` 中标记有问题的设置值；必须用实际 Qt 套件判断的问题（例如样式不可用或指定的 `qmake` 无法使用）会在预览中提示。将 `qtDesigner.qmakePath` 留空可自动探测 Qt。

保存样式表等预览外观设置后，已打开的预览会自动更新。也可以通过 **Qt Designer: 刷新** 手动重新加载窗体及其资源。

## 预览范围

扩展根据 `.ui` 定义渲染窗体。提升后的控件按可用的 Qt 基类显示，其他自定义控件以占位形式显示。运行时信号处理与自定义绘制等代码由应用程序执行。

## 许可

这是一个独立扩展，采用 [MIT 许可证](LICENSE)。渲染器使用你安装的 Qt。
