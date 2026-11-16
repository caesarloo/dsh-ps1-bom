# dsh-ps1-bom

DSH（DeepSeek Harness）的 **PowerShell 脚本 BOM 补齐**插件。

DSH 的 `write` / `edit` 工具统一落 **UTF-8 无 BOM**。Windows PowerShell 5.1 读无 BOM 的
UTF-8 时会按系统代码页（中文 Windows = GBK）解码，后果分两种：

- **多数情况只是乱码**：脚本能跑，但字符串全错。实测探针输出
  「涓枃鎺㈤拡锛氭祴璇?BOM」，退出码仍是 0。
- **个别字节组合直接解析失败**：汉字的尾字节落在 `0x5C` 反斜杠或引号/括号位上时，
  语法被打断，脚本跑不起来。

本插件监听 `tools/post-execute`，在 `write` / `edit` 成功落盘 `.ps1` / `.psm1` 之后
补上三个字节 `EF BB BF`，并在工具结果里追加一行提示。

## 它如何工作

```
模型调用 write / edit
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
     读文件 → 已是 BOM？非 UTF-8？读写失败？
        │
        ├─ 是 ──► 原样返回（跳过）
        │
        ▼
  前置三个字节 EF BB BF → 在展示内容末尾追加一行提示
```

判定与写盘是**两件独立的事**：补 BOM 的成败不影响工具本身的成败。任何异常都降级为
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
        tools: [write, edit]
        exclude: ['(^|[\\\\/])node_modules([\\\\/]|$)', '(^|[\\\\/])\\.git([\\\\/]|$)']
```

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；`false` 时完全不参与 |
| `extensions` | `['.ps1', '.psm1']` | 处理的扩展名（小写比对）；要覆盖 `.psd1` 之类就加进来 |
| `tools` | `['write', 'edit']` | 触发处理的工具名 |
| `exclude` | `node_modules`、`.git` | 排除路径的正则，不区分大小写 |

## 边界（明确不做的事）

- **不改编码**：只加三个字节。检测到非合法 UTF-8（例如 GBK 文件）就跳过，绝不转码。
- **纯 ASCII 的 `.ps1` 也会加 BOM**：按扩展名判定，不看内容。若某个仓库明文要求无 BOM，
  把该目录加进 `exclude`，或把 `extensions` 收窄。
- **只覆盖 `write` / `edit`**：经 `pwsh` 等 shell 直接写的文件不经过本插件，那条通道要自己写 BOM。
- **不改文件内容**：除前置 BOM 外一个字节不动。

## 依赖约定

- 运行时只依赖 Node 内置模块（`node:fs`、`node:path`），零第三方运行时依赖。
- `@deepseek-ai/cordis` 作为 peer 依赖，只提供插件类型。

## License

MIT
