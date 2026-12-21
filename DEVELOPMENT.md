# 构建、复测与贡献

## 从源码开始

建议在空目录解压 `dsh-superagent-0.0.3-rc.1-source.zip`，从含 `package.json` 的根目录运行。准备 Windows x64、PowerShell、Git、系统自带的 bsdtar（命令为 tar，支持 -a 自动创建 ZIP）、Node.js 24.22.3 和 npm 11.19.1。测试会在系统临时目录内建立短期 Git 仓库，不要在工作区根目录初始化或提交测试历史。不要把真实配置、密钥和会话复制进来。

```powershell
node --version
npm --version
git --version
tar --version
npm ci --ignore-scripts
npm test
npm run release
```

首次安装依赖需要访问 npm，已有完整的本机 npm 缓存时可给 ci 加 `--offline`。请保留当前平台的可选依赖，构建和测试需要它们的二进制文件。单独编译可用 `npm run build`。首发副本只构建插件，根包为私有包，未附带配套管理 CLI。构建脚本使用 tsc 检查类型、esbuild 生成入口。开发依赖中的 DSH 类型/工具包锁定在 0.2.2-rc.5，独立的集成验证另用 0.3.0-rc.4 运行时。

`npm run release` 在本地 dist 生成源码 ZIP、供 DSH 安装的 tgz 和 SHA256SUMS.txt，不创建仓库或上传文件。重复运行会替换同版本输出，请先保存想保留的结果。源码清单为 release-files.txt，新增源码和测试后手动更新。安装包只允许 package.json、cordis.patch.yml、lib/index.js、LICENSE、NOTICE、THIRD_PARTY_NOTICES.md 六项。检查依赖归属、隐私和版本后再考虑发布。校验值用于识别当次产物，ZIP 的时间戳可能改变。

```powershell
tar -tf .\dist\dsh-superagent-0.0.3-rc.1-source.zip
tar -tf .\dist\superdsh-bundle-0.0.3-rc.1.tgz
Get-FileHash -Algorithm SHA256 .\dist\*.zip, .\dist\*.tgz
```

## 隔离复测

以下命令给已有 DSH CLI 包目录的开发者。这里的 CLI 指 `@deepseek-ai/dsh@0.3.0-rc.4`，其目录下应有 package.json 和 lib/bin.js。不要指定正在使用的 desktop 配置。测试仅设计并验证于 Windows，模型响应和答卡由测试脚本提供。子进程使用新的用户目录、DSH_HOME 和占位字符串，限制 TCP 连接。**不用真实密钥。** 无网络模拟不等于通用安全隔离。

从上一步的源码根目录打开一个新 PowerShell 窗口，先解开刚打的插件包。下面只设置本窗口的变量，结束后关闭窗口即可。

```powershell
$lab = Join-Path ([IO.Path]::GetTempPath()) ('dsh-qa-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $lab | Out-Null
$env:DSH_QA_CLI = (Resolve-Path (Read-Host '输入 DSH CLI 包目录')).Path
$env:DSH_QA_VERSION = '0.3.0-rc.4'
$env:DSH_QA_ROOT = Join-Path $lab 'runs'
$env:DSH_QA_BUNDLE = Join-Path $lab 'package'
$env:DSH_QA_RESUME = $null
tar -xf .\dist\superdsh-bundle-0.0.3-rc.1.tgz -C $lab
npm run qa
npm run qa -- --history
npm run qa -- --files
```

每组都应以 0 退出，控制台输出 PASS，并在独立的 run 目录得到 `results.json`，其中 `ok` 为 true。常规 16 步包含直接命中和用户选择，历史 9 步检查已有会话、时间插件首次和到期注入，文件 6 步读取 examples/region-check 中的虚构配置并在临时工作区生成 reports/check.md。测试包含准备和复用会话的步骤。检查报告第二行为 `staging.json MISSING region`，两次重开后回执没有变化。普通用例预置报告且最终回复为脚本指定，只有文件用例实际读写。本地生成的日志、会话、路径和运行结果禁止随包分发。

### 可选的 CLI 装卸检查

需要可用的 DSH 0.3.0-rc.4、pnpm 11.28.5，且 PATH 中有 dsh 和 pnpm。以下命令**只在新的临时配置里运行**，不要改用 desktop。CLI 安装检查和桌面点击验收分开记录。

```powershell
$env:DSH_HOME = Join-Path ([IO.Path]::GetTempPath()) ('dsh-profile-' + [guid]::NewGuid())
$env:DSH_TELEMETRY_DISABLED = '1'
$pkg = (Resolve-Path .\dist\superdsh-bundle-0.0.3-rc.1.tgz).Path
dsh plugin --profile reviewlab add $pkg --offline --ignore-scripts
dsh --profile reviewlab --dump-config | Select-String 'superdsh'
dsh plugin --profile reviewlab remove superdsh-bundle
dsh --profile reviewlab --dump-config | Select-String 'superdsh'
```

安装后应出现相关配置，移除后应消失。还要检查安装目录、package.json 的依赖和 bundles 列表。若需验证回退，只装已校验过的旧包，核对版本后再移除。初次安装需要可用的包管理器环境。使用纯 CLI 模块时，也可用 `node <CLI包目录>/lib/bin.js` 替代上面的 dsh 命令。

## 分发前核对

源码根目录和 packages/bundle 目录各保存一份相同的 LICENSE 和 NOTICE，便于安装包独立分发。打包时检查 Apache-2.0 标识、标准许可文本、项目署名、内联依赖和各自的 MIT 声明。修改项目署名时请同时更新这两份 NOTICE 和元数据，保留第三方声明。private 字段用于防止意外发布到 npm。

## 代码导航和贡献

- packages/bundle/src/index.ts 是入口。scope/route.ts 决定候选，scope/route-gate.ts 负责问答和转交，scope/delivery.ts 关联回合并写入回执。运行时默认值见 packages/bundle/cordis.patch.yml。
- examples/region-check 只放虚构的任务输入。不要把个人设置当作配置示例。策略、脱敏、巡检、分叉和引用默认随入口加载，修改这些行为需分别更新测试。
- 提交问题时提供系统与版本、最小虚构输入、选择的选项、预期与实际结果。去掉原话、令牌、会话 ID、绝对路径和日志中的个人信息。
- 请确认有权提交相应内容。除非另有明确声明或单独协议，有意提交给项目并拟纳入的贡献按 [Apache License 2.0 第 5 条](LICENSE) 处理。建议从能复现问题的测试开始，小范围修改后运行单测、构建、相关隔离用例，说明未测场景和第三方来源。不要提交依赖目录、运行日志、个人配置、原始会话或构建输出。首发审查期间不接收未经授权的代码。
