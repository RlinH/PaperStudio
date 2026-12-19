# 构建与验证

## 准备环境

- Windows x64 和 Node.js 24，使用 npm 安装锁文件中的依赖。桌面窗口使用 Edge 或 Chrome，可用 `PAPERSTUDIO_BROWSER` 指向浏览器程序。
- 导入文字版 PDF 和同行文献无需另装工具。程序优先使用系统中的 `pdftotext`，找不到时自动使用随包的 PDF.js 和本地字符映射。纯图片扫描件需先做 OCR。
- 编译和端到端测试使用 TeX Live、latexmk 和 SyncTeX。重新生成示例的预置页文本还需 Poppler。样例用到 TikZ、Source Sans Pro、Charter、microtype 等宏包和字体。
- 在仓库根目录运行下列命令。PowerShell 若拦截 npm.ps1，可使用 npm.cmd。

```powershell
npm ci --ignore-scripts
npm run check
npm run build
npm test
npm run desktop
```

`npm test` 会在临时工作区读写样例、运行本地编译器并启动回环测试服务。提供商请求使用测试替身或本机模拟服务。可选的本地语义嵌入测试需要用 `PAPERSTUDIO_EMBEDDING_MODEL` 指向可用的本机模型，其余功能不依赖该模型。

## 复现示例和图文

- `node examples/showcase/reproduce.mjs` 复算单步与五步冲击，并写回合成数据。
- `node examples/showcase/reproduce.mjs --pdf` 在上述基础上编译主论文和两篇对照短文，更新离线 PDF 提取文本。译文以原文内容为键，改动原文后还需同步更新译文和引文。
- `node --test test/showcase.test.mjs` 检查新建副本、跨项目隔离、缓存、候选、核查依据、同行引文、授权和重启后的历史。
- `node --test test/pdf-offline.test.mjs` 在 PATH 中排除 Poppler，检查中英文 PDF、表格基线识别和同行文献按页检索。
- `npm run capture` 使用隔离工作目录重录 README 的 GIF 和截图。需本地 Edge 或 Chrome 及 FFmpeg。可设置 `BROWSER_CHANNEL=chrome` 和 `FFMPEG_PATH`。脚本只使用示例和本机页面，不读取个人工作区。运行前检查工作区内是否有尚未保存的同名素材。

## Windows 发布包

1. 在干净的检出目录运行 `npm ci --ignore-scripts` 和 `npm run package`。打包脚本调用 Windows 的 tar.exe 与 .NET Framework C# 编译器生成 `dist/PaperStudio.exe`，另生成不含 Node 运行时的便携目录压缩包。
2. 将官方 Windows x64 Node.js 24 发行版里的 `node.exe` 和同版本的 `LICENSE` 放入 `dist/runtime`。安装包和便携包都会带上这两个文件。
3. 运行 `powershell -NoProfile -File scripts/exe-smoke.ps1`。测试使用隔离的数据目录、浏览器配置和端口，检查初次启动、重开、编译、资源加载及与已打开浏览器的交接。
4. 将 NSIS 3 的 `makensis.exe` 加入 PATH。用 Python 3.10+ 运行 `python -m pip install markdown-it-py` 和 `python scripts/release.py`。脚本在 `dist/releases` 生成安装包、便携 ZIP、Git 源码包和校验文件。发布时保留 `PaperStudio-Setup-x64.exe` 文件名，首页按钮会下载最新 Release 中的这个文件。

安装包为当前用户安装到 `%LOCALAPPDATA%\Programs\PaperStudio`，在桌面和开始菜单创建快捷方式，完成后打开程序。桌面版首次启动时，如果没有项目和上次打开的记录，自动载入离线示例。已有项目时优先打开上次使用的项目。卸载保留用户项目和历史。

维护者发布前应检查 `git status` 和压缩包清单。请勿打包工作区数据库、测试工作目录、个人材料、日志、二维码或 API 密钥。程序首次启动会在本地建立数据目录。正式使用前可设置 `PAPERSTUDIO_DATA_DIR` 为单独目录进行试用。

## 本版验证范围

已在 Windows x64 上验证全新依赖安装、构建、EXE 首次启动与重开。将 PATH 限制为 Windows 系统目录后，实际运行打包版，验证离线样例、新导入 PDF 的表格方法识别、同行文献绑定、91 项核查流程和证据定位。核查使用本机模拟模型，未调用云服务。恢复编译工具后可应用教学候选、编译、恢复原始版本并复核修订号。iPad 阅读端只做过桌面浏览器触摸模拟，尚未在实体 iPad 上验收。
