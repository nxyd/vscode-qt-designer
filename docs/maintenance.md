# 开发与维护

## 本地开发

准备 Node.js 24、Qt 桌面开发套件、`qmake`、QtUiTools 和编译工具。在扩展目录运行以下命令：

```sh
npm ci
npm test
npm run package:vsix
```

按 `F5` 可以在 VS Code 中启动扩展开发宿主。测试使用 `test/fixtures` 中的独立窗体，覆盖 XML 写回、画布交互和原生 Qt 渲染。通过 `QTUI_QMAKE` 可为测试指定 Qt 套件。若要批量渲染另一个工程的窗体，先执行 `npm run compile`，再执行 `node test/render-all.js <窗体目录>`。

## 市场发布

### 手动上传

将源码和截图推送到公开 GitHub 仓库后，用实际的仓库名以及公开分支或标签替换下面的占位符，生成市场用的 VSIX。图片和中英文 README 的链接会在打包时转成 GitHub 地址。

```sh
npm exec -- vsce package --no-dependencies --allow-missing-repository \
  --baseContentUrl "https://github.com/<owner>/<repo>/blob/<ref>" \
  --baseImagesUrl "https://raw.githubusercontent.com/<owner>/<repo>/<ref>" \
  --out qt-designer.vsix
```

进入发布者 `xiaoyongdong` 的 Marketplace 管理页。首次发布上传 `qt-designer.vsix` 创建扩展，后续在同一扩展下上传新版本。[Marketplace 管理页](https://marketplace.visualstudio.com/manage/publishers/xiaoyongdong)

### GitHub Actions

在发布者 `xiaoyongdong` 下为实际 GitHub 仓库和 `release.yml` 配置 Trusted Publishing。推送 `v*` 版本标签会自动触发工作流。工作流先分别用 Qt 5 和 Qt 6 测试，再核对标签与 `package.json` 的版本，生成 VSIX 并通过 OIDC 发布。市场页面的截图和文档链接固定在该版本标签。[VS Code 发布文档](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing)

例如，版本为 `0.2.42` 时，先推送对应提交，再创建并推送标签：

```sh
git tag v0.2.42
git push origin v0.2.42
```
