# CHANGELOG

## [0.3.0] — 2026-12-28

**支持 `apply_patch` 补丁落盘后的补 BOM / 降级；放宽 DSH 兼容上界（minor）。**

- 新增：`tools/post-execute` 在 `apply_patch` 成功后也处理受影响的 `.ps1`/`.psm1` 文件。`apply_patch` 一次可改多个文件，插件从补丁头解析目标路径：`*** Add File:`、`*** Update File:`、`*** Move to:`；`*** Delete File:` 与带 `*** Move to:` 的 Update 旧路径跳过。相对路径按 `exec.agent.session.header.cwd` 解析（拿不到时回落进程 cwd），与补丁的执行基准一致；多个文件逐个补 BOM / 降级，提示逐条追加到结果。
- `DEFAULT_TOOLS` 改为 `['write', 'edit', 'apply_patch']`；`config.tools` 显式只列 `write`/`edit` 时 `apply_patch` 不受处理。
- 兼容声明：`engines.dsh` 由 `^0.3.0-rc.4` 放宽为 `>=0.3.0-rc.4 <0.5.0`，覆盖 0.4.x。依据（2026-12-28，DSH 0.4.0-rc.1）：`tools/post-execute` 仍是 `(exec, result, next)` waterfall，`PostToolDecision` 的 `accept` / `content` 结构未变；0.4.0 的破坏性变更未命中本插件。
- 测试：`test/contract.test.mjs` 新增补丁解析与 `apply_patch` 链路用例（相对路径、多文件、`tools` 配置排除）。
- 版本号 0.2.2 → 0.3.0（新增对 `apply_patch` 的支持 = 功能演进，取 minor；含 patch 级兼容声明修正）。

## [0.2.2] — 2026-12-21

补 DSH 版本兼容范围声明，并补插件目录的中英文显示元数据。

- 新增 `locale/zh.json` 与 `locale/en.json` 的 `meta.title`、`meta.description`，并在 `package.json` 的 `exports` 与 `files` 中导出、打包：DSH 插件目录在中文界面显示「PowerShell 脚本 BOM」，英文界面显示 "PowerShell script BOM"，不再显示包名。
- 仅影响插件目录与设置里的显示名称和说明；补 BOM 与降级 native 调用的行为、配置项与提示文案不变。
- 补 DSH 版本兼容范围声明：`engines.dsh` = `^0.3.0-rc.4`。
- 起因：此前未声明 `engines.dsh`，也没有 `@deepseek-ai/dsh-*` 的 peer 依赖，DSH 的版本检查对本插件不设限制，任何版本都会放行。本次在运行中的 DSH 0.3.0-rc.4 上实测：用 `write` 写一个 `.ps1` 后，插件正常补上 UTF-8 BOM 并在结果末尾追加提示。
- 现在 `package.json` 的 `engines.dsh` 声明支持的 DSH 范围：`^0.3.0-rc.4`（下界取本次实测的运行版本，预发布后缀写全）；不满足该范围的 DSH 不会加载本插件。以后要放宽范围，先在对应的 DSH 版本上实测。
- DSH 版本声明这项改动不涉及插件行为、配置项、提示文案与运行时源码。本 0.2.2 一并包含显示元数据补充（patch）；0.2.3 未发布，已撤销。

## [0.2.1] — 2026-12-02

修「补 BOM 与降级在 `next()` 之后做，导致下游处理器看到无 BOM 的中间态」。

- 起因（2026-12-02 实测）：`skill-audit` 插件与本事都挂在 `tools/post-execute`，审核时反复报
  「脚本缺少 UTF-8 BOM」，而文件事后明明已被补上 BOM；它的「重审」也仍然报同样错误。
  查审核档案确认：首次审核与重审看到的内容一致，BOM 是在它们**返回之后**才写进去的。
- 根因：本插件在 handler 里先 `await next()`（让下游——包括 skill-audit 的审核——先跑），
  之后才 `ensureBom` / `fixNativeErrors`。谁先谁后取决于插件注册顺序，一旦下游排在后面，
  它看到的就永远是无 BOM 的文件。
- 修法：把「补 BOM + 降级 native」移到 `next()` **之前**。这样两种顺序都成立：
  本事先跑 → 下游拿到已处理文件；本事后跑 → 下游返回后本事补完，下游若重审也能看到。
  判定逻辑、写盘行为、提示文案与配置项均未改动。

## [0.2.0] — 2026-12-01

新增「降级 native 调用」能力。

- 起因：`$ErrorActionPreference = 'Stop'` 的脚本里写 `& git ... 2>&1` 时，PowerShell 5.1
  会把 native 的 stderr 当终止错误抛出、脚本断在该行（2026-11-28 实测 exit 1，后续语句
  一行都不执行）。这类写法在脚本写好的当时不会暴露，要等真跑到那一行才炸。
- 新能力：检测到「文件里有 `$ErrorActionPreference = 'Stop'`」且「该行是裸 `&` 调用且带
  `2>` 重定向（`2>&1` / `2>$null` / `2>file` 都算）」时，就地包上
  `try { ... } finally { $ErrorActionPreference = <原值> }`，把这一段
  的 EAP 临时降成 `'Continue'`（= PowerShell 默认值）。命令、参数、重定向、输出对象类型、
  `$LASTEXITCODE` 的读取点全部原样。
- 为什么是 `'Continue'` 而不是 `'SilentlyContinue'`：PS 5.1 实测，前者
  `$out = & git ... 2>&1` 仍能把 stderr 收进变量（`@($out).Count = 1`），后者会丢掉
  （`Count = 0`）——脚本写 `2>&1` 本来就是为了捕获它。
- 保守判据（全部满足才改，宁可漏不可误）：注释行、行内任何位置出现 `#`、已包过
  `try/finally`、以 `|` 或 `,` 续行、花括号不配平（跨行块）、`&` 之前出现引号——一律跳过。
  幂等：重复触发不会重复包。
- 配置：`guardNativeErrors`（默认 `true`）；`false` 时一个字节都不改脚本内容（只补 BOM）。
- 提示：工具结果里追加一行，含**被改的行号**与关闭开关的写法；与 BOM 提示各自独立。
- 端到端实测（PS 5.1）：`2>&1` 与 `2>$null` 两种重定向各跑一遍——改前均 `exit=1`、断在第 2
  行；改后均 `exit=0`、`REACHED-AFTER-CALL` 打印、`LASTEXITCODE=128`，`2>&1` 那份还捕获到
  stderr 原文、`2>$null` 那份仍静默丢弃（语义不变）；再处理一次返回 `status: none`（幂等）。
- 契约测试 14 → 31 例：新增 G0–G15，覆盖判据边界、命中与未命中、幂等、CRLF 保留、BOM
  保留、非 UTF-8、缩进保留、关闭开关、插件链路提示。

### 发布前修复（2026-12-01，按独立代码审核结论；本版未发布，随 0.2.0 一起首发）

- 修 here-string（`@"…"@` / `@'…'@`）内部的行被当成代码改写：字符串内容会被替换成两行代码
  （PS 5.1 实测输出 `STR=[ = Stop; … ]`）。新增跨行上下文分析，here-string 内的行一律跳过。
- 修「上一行以未闭合 `(` / `[` 结尾、本行是裸 `&` 调用」被改写后语法错误
  （PS 5.1 实测 `Missing closing ')' in expression`）。进入某行时 `(`/`[` 深度 > 0 一律跳过，
  即 `@( … )`、`if ( … )`、方法参数跨行等续行上下文不再改写（宁可漏改）。
- `$ErrorActionPreference='Stop'` 作用域从「全文任一位置出现」收紧为「按花括号块链判定、且必须在
  执行到本行之前」：函数内的 Stop 不再波及函数外、Stop 之前的调用也不再被改（实测全局
  `SilentlyContinue` 的文件曾被误改成 `Continue`）。单行内既开块又出现 Stop 时不算数，保守漏改。
- 写盘改为原子写（同目录临时文件 + rename，失败回落直接覆盖），进程中途被杀不留半截文件。
- 结果对象新增 `linesAfter`（改写后 `try {` 所在行号）；工具提示改用它，并注明「行号按改写后的
  文件计」，避免按改写前行号去定位时偏移。
- 契约测试 31 → 42 例：新增 G16–G26（here-string 内/外、未闭合括号续行、`@(` 续行、Stop 作用域
  两个方向 + 执行顺序、注释里的 Stop、行尾 `"abc@"` 误判、原子写无临时文件残留、单行 if 与
  分号多语句回归基线）。

## [0.1.0] — 2026-11-16

首次发布。

- `tools/post-execute` 拦截缝：`write` / `edit` 落盘 `.ps1` / `.psm1` 后检测并补
  UTF-8 BOM（`EF BB BF`）。
- 保守边界：已带 BOM 跳过、非合法 UTF-8 跳过（不转码、不猜编码）、读写失败只记日志
  （fail-open，绝不影响工具结果本身）、`node_modules` 与 `.git` 默认排除。
- 提示走 `PostToolDecision.content`（在原有展示块之后追加一行），**不走**
  `additionalContexts`——后者类型是 `UserMessage[]`，塞字符串会让宿主读
  `source.kind` 时抛 `TypeError`，整轮 turn 以 error 结束。
- 兜底 decision（`{ kind: 'accept' }`，没有 `content`）用 `result.content` 作基础块，
  这是提示能真正出现的关键；带 `value` 的 accept 分支一律原样透传（宿主禁止
  `content` 与 `value` 并存）。
- 契约测试：宿主四种决策形态（兜底无 content / 自带 content / `value` / `block`）
  + 已带 BOM、非 UTF-8、`node_modules`、非 write-edit、文件不存在、配置项，共 14 例。
