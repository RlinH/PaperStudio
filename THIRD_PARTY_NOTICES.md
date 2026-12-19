# 第三方组件

依赖版本由 `package-lock.json` 固定。随 Windows 程序分发的依赖保留各自的许可声明，可在程序解包目录的 `node_modules` 下查看。Node.js 自身及其第三方声明见发布包内 `runtime/LICENSE`。

| 组件 | 许可与声明 |
| --- | --- |
| PDF.js | Apache-2.0，字体、CMap 与 WASM 授权见各资源目录 |
| @napi-rs/canvas 的 geometry.js | MIT，仅使用 JavaScript 几何计算模块 |
| Monaco Editor | MIT，另见 ThirdPartyNotices.txt |
| Lucide | ISC，含 Feather 图标的 MIT 声明 |
| adm-zip、Undici | MIT |
| diff | BSD-3-Clause |
| node-forge | BSD-3-Clause |
| Tailwind CSS、QR Code Generator | MIT，见下文 |
| Playwright Core | Apache-2.0，仅用于开发测试 |

## Tailwind CSS / QR Code Generator for JavaScript

MIT License

Copyright (c) Tailwind Labs, Inc.

Copyright (c) 2009 Kazuhiko Arase

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
