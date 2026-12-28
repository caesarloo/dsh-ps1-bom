# dsh-ps1-bom

DSH（DeepSeek Harness）的 **PowerShell 脚本落盘整形**插件：补 UTF-8 BOM + 降级 native 调用。

DSH 的 `write` / `edit` 工具统一落 **UTF-8 无 BOM**。Windows PowerShell 5.1 读无 BOM 的
UTF-8 时会按系统代码页（中文 Windows = GBK）解码，后果分两种：

- **多数情况只是乱码**：脚本能跑，但字符串全错。实测探针输出
  「涓枃鎺㈤拡锛氭祴璇?BOM」，退出码仍是 0。
- **个别字节组合直接解析失败**：汉字的尾字节落在 `0x5C` 反斜杠或引号/括号位上时，
  语法被打断，脚本跑不起来。

另一个坑不在编码上：脚本里写了 `$ErrorActionPreference = 'Stop'` 时，`& 命令 ... 2>&1`
（或 `2>$null`、`2>file` 等任何 `2>` 重定向）会把 native 的 stderr 变成 `ErrorRecord`，
PowerShell 5.1 随即把它当**终止错误**抛出，脚本断在这一行（2026-11-28 实测：`& git ... 2>&1`
与 `& git ... 2>$null` 都直接 exit 1，后续语句一行都不执行）。

本插件监听 `tools/post-execute`，在 `write` / `edit` / `apply_patch` 成功落盘 `.ps1` / `.psm1` 之后做两件事（`apply_patch` 0.3.0 起支持：从补丁头解析目标路径，相对路径按会话工作目录解析，多文件逐个处理）：

1. **补 BOM**：前置三个字节 `EF BB BF`（已有则跳过）；
2. **降级 native 调用**（0.2.0 新增，`guardNativeErrors` 可关）：把上面那种裸 `&` 调用就地
   包上 `try { ... } finally { $ErrorActionPreference = <原值> }`，只改这一段的生效范围。
   实测同一脚本改前 exit 1、改后 exit 0，且 `$LASTEXITCODE` 与 `2>&1` 捕获到的 stderr 文本
   都保持原样。

两件事的成败互不影响，也不影响工具本身的成败；任何异常都降级为「不处理」，只记日志
（fail-open）。工具结果里各追加一行提示（含被改的行号）。

## 它如何工作

```
模型调用 write / edit / apply_patch
        │
        ▼
工具执行、文件落盘（UTF-8 无 BOM）
        │
        ▼
tools/post-execute ──► 判定：工具名 / 扩展名 / 排除规则
        │
        ├─ 不匹配 ──► 原样返回，什么都不做
        │
        ▼
   ① 补 BOM：已是 BOM？非 UTF-8？读写失败？
        │
        ├─ 是 ──► 跳过这一步
        │
        ▼
      前置三个字节 EF BB BF
        │
        ▼
   ② 降级 native 调用（guardNativeErrors）
        │
        ├─ 不在 `$ErrorActionPreference='Stop'` 作用域 ──► 不动
        │  （按花括号块链判定：函数内的 Stop 不波及函数外）
        ├─ 该行不带 `2>` 重定向 / 不是 `&` 调用 ───► 不动
        ├─ here-string（`@"…"@`）内部的行 ───────► 不动（那是字符串内容）
        ├─ 进入本行时 `(` / `[` 还没闭合 ────────► 不动（表达式续行，插语句会写坏语法）
        ├─ 注释行、行内带 #、已包过、续行、
        │  花括号不配平、`&` 前有引号 ─────────► 不动（宁可漏，不可错）
        │
        ▼
   就地包 try / finally，只改 $ErrorActionPreference 的生效范围
        │
        ▼
   在展示内容末尾追加提示（BOM 一条、降级一条，各自独立）
```

判定与写盘是**两件独立的事**：任何一步的成败都不影响工具本身的成败。任何异常都降级为
「不处理」，只记日志（fail-open）。

## 安装

### A. 从 npm 安装（推荐）

```powershell
# 桌面端形态（Electron 应用）用自带 CLI
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" `
  plugin --profile desktop add @caesarloo/dsh-ps1-bom

# CLI 形态（dsh web）
dsh plugin --profile web add @caesarloo/dsh-ps1-bom
```

装完**重启应用**（bundle 层没有 HMR）。

### B. 本地源码安装（开发调试用）

```powershell
pnpm install
pnpm run build
dsh plugin --profile <活动 profile> add .
```

### C. profile patch 直接 insert

在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 里加：

```yaml
- insert:
    - id: ps1-bom
      name: '@caesarloo/dsh-ps1-bom'
```

> `id` 必须唯一。若之前手写过同 id 的条目（例如指向 `./plugins/ps1-bom/index.js`），
> 要先删掉，否则 id 冲突、插件装载失败。

## 配置

全都有默认值，不配也能用：

```yaml
- insert:
    - id: ps1-bom
      name: '@caesarloo/dsh-ps1-bom'
      config:
        enabled: true
        extensions: ['.ps1', '.psm1']
        tools: [write, edit, apply_patch]
        exclude: ['(^|[\\\\/])node_modules([\\\\/]|$)', '(^|[\\\\/])\\.git([\\\\/]|$)']
        guardNativeErrors: true
```

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；`false` 时完全不参与 |
| `extensions` | `['.ps1', '.psm1']` | 处理的扩展名（小写比对）；要覆盖 `.psd1` 之类就加进来 |
| `tools` | `['write', 'edit', 'apply_patch']` | 触发处理的工具名 |
| `exclude` | `node_modules`、`.git` | 排除路径的正则，不区分大小写 |
| `guardNativeErrors` | `true` | 是否自动降级 native 调用；`false` 时一个字节都不改脚本内容（只补 BOM） |

## 边界（明确不做的事）

- **不改编码**：只加三个字节。检测到非合法 UTF-8（例如 GBK 文件）就跳过，绝不转码。
- **纯 ASCII 的 `.ps1` 也会加 BOM**：按扩展名判定，不看内容。若某个仓库明文要求无 BOM，
  把该目录加进 `exclude`，或把 `extensions` 收窄。
- **只覆盖 `write` / `edit` / `apply_patch`**：经 `pwsh` 等 shell 直接写的文件不经过本插件，那条通道要自己写 BOM。`apply_patch` 只按补丁头（`*** Add File:` / `*** Update File:` / `*** Move to:`）取目标路径；删除的文件不处理。
- **降级不改调用语义**：只改 `$ErrorActionPreference` 的生效范围——命令、参数、重定向、
  输出对象类型、`$LASTEXITCODE` 的读取点全部原样。**判据不满足即不改**：注释行、行内任何
  位置出现 `#`、已包过 `try/finally`、以 `|` 或 `,` 续行、花括号不配平（跨行块）、`&` 之前
  出现引号。宁可漏改，不可误改。
- **跨行上下文一律不碰**：`@"…"@` / `@'…'@` 内部的行是字符串内容；进入某行时 `(` / `[`
  尚未闭合的（`@( … )`、`if ( … )`、方法参数跨行）是上一条语句的续行，插语句会把语法写坏。
  这两类直接跳过。
- **Stop 作用域按花括号块判定**：只改「所在块链上有块在本行之前赋过 `$ErrorActionPreference='Stop'`」
  的行；函数内的 Stop 不影响函数外的调用，Stop 赋值之前的调用也不改。单行内既开块又出现 Stop 时
  归属算不准，保守不标记。
- **原子写**：先写同目录临时文件再 rename 覆盖，进程中途被杀不会留下半截脚本。
- **不处理 cmdlet 抛错**：只针对 native 命令的 stderr 这一种情形；`Get-ChildItem 2>&1` 之类不动。

## 依赖约定

- 运行时只依赖 Node 内置模块（`node:fs`、`node:path`），零第三方运行时依赖。
- `@deepseek-ai/cordis` 作为 peer 依赖，只提供插件类型。
- DSH 版本：`package.json` 的 `engines.dsh` 声明为 `>=0.3.0-rc.4 <0.5.0`（下界为 2026-12-21 实测的运行版本；2026-12-28 对照 DSH `0.4.0-rc.1` 的运行契约复核后把上界放宽到不含 0.5.0 为止，覆盖 0.4.x）；只有满足该范围的 DSH 版本才会加载本插件，要再放宽范围须先在目标版本实测。

## License

MIT
