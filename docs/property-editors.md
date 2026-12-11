# Qt Designer 属性编辑核验

基线：Qt Widgets Designer 5.15，Windows 原生测试套件 5.15.14。核验对象是 `.ui` 属性的**值编辑器**；控件是否出现在控件箱、XML 能否解析，都不构成编辑器已实现的证据。

## 官方对照

- [PropertyEditor::setObject](https://github.com/qt/qttools/blob/5.15/src/designer/src/components/propertyeditor/propertyeditor.cpp)：从 property sheet 选择可见属性、获取类型、可写状态、修改标记及复位能力。
- [DesignerPropertyManager / DesignerEditorFactory](https://github.com/qt/qttools/blob/5.15/src/designer/src/components/propertyeditor/designerpropertymanager.cpp)：Designer 专用的 flags、alignment、palette、icon、pixmap、字符串与快捷键编辑器。
- [QtPropertyBrowser](https://github.com/qt/qttools/blob/5.15/src/shared/qtpropertybrowser/qtpropertymanager.cpp)、[QtCursorDatabase](https://github.com/qt/qttools/blob/5.15/src/shared/qtpropertybrowser/qtpropertybrowserutils.cpp)：基础类型的复合字段、枚举顺序和语言／地区联动。
- [PaletteEditor](https://github.com/qt/qttools/blob/5.15/src/designer/src/components/propertyeditor/paletteeditor.cpp)、[BrushPropertyManager](https://github.com/qt/qttools/blob/5.15/src/designer/src/components/propertyeditor/brushpropertymanager.cpp)、[FontPropertyManager](https://github.com/qt/qttools/blob/5.15/src/designer/src/components/propertyeditor/fontpropertymanager.cpp)：颜色组、画刷和字体子属性的专门规则。

## 类型清单与验收标准

清单来自 Qt 5.15.14 `ui4_p.h` 中 `DomProperty::Kind`（不含 `Unknown`）。许多控件名称不同，但复用同一编辑器；个别属性由 Designer property sheet 单独处理。

| `.ui` 类型 | 要核对的行为 |
| --- | --- |
| `bool`, `enum`, `set` | 布尔复选、枚举键；普通标志按位切换，不能覆盖未编辑的其他位；alignment 保留水平和垂直两个轴。 |
| `number`, `uint`, `longlong`, `ulonglong`, `float`, `double` | 数值与实际 Qt 类型匹配，校验范围；64 位整数写回不能经过 JS 浮点数舍入。 |
| `point`, `size`, `rect`, `pointf`, `sizef`, `rectf`, `sizepolicy` | 复合字段独立编辑；浮点几何不截为整数；保留布局对几何属性施加的约束。 |
| `date`, `time`, `datetime` | 使用日期／时间组件，不允许无效日历值；组合日期时间写合法 Qt 子元素。 |
| `char`, `cstring`, `string`, `stringlist`, `url` | 区分单字符、字节串、字符串、列表和 URL；列表项（含空项）、XML 转义、翻译属性不混为同一个文本框。`buddy`、快捷键、样式表等按属性语义处理。 |
| `font` | 字体来自渲染端而非 Webview；只写显式字段，不将继承的字号、粗体等全部固化；复位恢复继承。 |
| `cursor`, `cursorShape` | 旧版数字和新版形状可读；选择标准形状并写回，未声明时显示 Qt 实际生效的光标。 |
| `locale` | 语言／地区分别可选，地区依赖语言；界面标签和 `.ui` 枚举键分离；修改继承地区不能丢失语言。 |
| `color`, `brush`, `palette` | 保留 alpha、画刷样式和颜色组；调色板不能把父控件的所有角色都固化进子控件。改变一个角色不能破坏未修改的渐变或纹理。 |
| `pixmap`, `iconset` | 路径和资源选择，图标主题及八种状态独立设置／复位；不把 XML 展示为普通路径。 |

## 实测范围：Qt 5.15.14 Designer SDK

独立探针通过官方 `QDesignerWidgetFactoryInterface` 创建控件，用 `QDesignerPropertySheetExtension` 读取属性。控件箱含 54 个标准条目和本机插件注入的 2 个条目；56 项都取得了属性表。剔除两种 Line、两种 Spacer 和两个外部插件后，有 50 个条目（44 个不同的类）可与原生渲染器模板直接对比。对比的 3,832 行 Qt 元属性中，没有发现缺失的属性名称或元类型。这是**元属性覆盖率**，不是编辑器交互覆盖率。

可见性要在真实窗体上下文解释。探针的未管理控件曾显示 Dock 窗口属性差异；[WidgetFactory 初始化](https://github.com/qt/qttools/blob/5.15/src/designer/src/lib/shared/widgetfactory.cpp#L641) 实际会开启 Dock 的 `windowTitle`、`windowIcon`。`QCommandLinkButton.flat` 有两个同名元属性，官方属性编辑器按 `indexOf(name)` 去重，不能按重复行数量推断漏项。已排除普通 QWidget 只读 `modal` 被 helper 错标为可见的问题。表单根节点的正式属性表未由此探针成功构造；根节点、布局和页面伪属性另由行为回归检查。

## 如何复验

运行 `npm test`。`test/fixtures/PropertyEditors.ui` 是独立的父子继承样例；原生回归读取安装套件的真实选项，面板回归经选中、编辑、重载和复位消息检查保存后的 `.ui`。Qt 版本、平台、字体及语言数据随套件而变，测试不把本机数量当成固定产品规格。

不能由这些检查推导出官方所有弹窗像素相同，或第三方 Designer 插件的自定义 task menu、容器扩展和 property sheet 已被复刻。
