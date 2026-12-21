# 第三方代码与授权边界

SuperAgent for DSH 的项目代码按 [Apache License 2.0](LICENSE) 分发，项目署名见 [NOTICE](NOTICE)。以下第三方代码保留原许可与版权声明。

## 随插件分发的代码

esbuild 会把以下包中的部分代码编入 lib/index.js，它们的 LICENSE 均为 MIT，署名均为 Shigma。下方按各包附上原文。打包脚本会检查实际输入和许可文本。

## 项目沿革

- 策略规则与测试源自早期 Python SuperAgent 的 core/policy.py、tests/test_policy.py，目录检查参考 tools/base.py。涉及 policy 目录和 policy.test.ts。
- redact.ts、watchdog.ts 的源码注释分别指向 SuperAgent0 的 superagent/core/redact.py 和 superagent/agents/watchdog.py，另有相应测试。
- 这些实现源自项目作者此前借助 AI 工具编写的 Python 项目。此处列出沿革，发行物仅包含本项目的实现和测试，不附带早期 Python 文件。

## 开发依赖与素材

- 源码根目录的 DEPENDENCIES.tsv 列出锁文件中所有外部依赖、版本与声明许可，含可选平台包。它是清单，不代表所有依赖都编入插件。TypeScript、Vitest、esbuild 和测试所用 DSH 包等不以完整安装目录分发。
- DSH 客户端、模型、CLI 及运行时由用户另行取得。运行时使用宿主提供的会话接口。产品名称只用于说明兼容性，本项目与 DeepSeek 无官方隶属关系。
- 示例为虚构文本和 JSON。未附第三方图片、商标图、字体、音频、录屏或桌面配置。

## @deepseek-ai/cosmokit@1.9.0

MIT License

Copyright (c) 2021-present Shigma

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

## @deepseek-ai/schemastery@3.19.0

MIT License

Copyright (c) 2021-present Shigma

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
