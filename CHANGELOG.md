# CHANGELOG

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
