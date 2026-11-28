/**
 * dsh-ps1-bom — write/edit 落盘后为 .ps1/.psm1 自动补 UTF-8 BOM。
 *
 * 背景（2026-11-16 实测）：DSH 的 write/edit 工具统一写 UTF-8 无 BOM；Windows
 * PowerShell 5.1（本机 5.1.26100.9818 实测）读无 BOM 的 UTF-8 时按系统代码页
 * （中文 Windows = GBK）解码：
 *   - 多数情况不报错，只是字符串被解成乱码——8:45 的探针 probe.ps1 输出
 *     「涓枃鎺㈤拡锛氭祴璇?BOM」而退出码仍是 0；
 *   - 只有个别字节组合（例如汉字的尾字节落在 0x5C 反斜杠、或落在引号/括号位上）
 *     才会真把语法打断、解析失败。
 *
 * 本插件监听 tools/post-execute（waterfall 契约：exec, result, next），在工具执行成功
 * 之后做两件事：
 *   ① 补 BOM：给 `.ps1`/`.psm1` 前置三个字节 EF BB BF；
 *   ② 降级 native 调用（0.2.0 新增，`config.guardNativeErrors: false` 可关）：脚本里出现
 *      `$ErrorActionPreference = 'Stop'` 时，把裸 `& 命令 ... 2>&1` 调用就地包上
 *      try/finally 局部降级。原因＝`2>&1` 把 native 的 stderr 变成 ErrorRecord，Stop 下
 *      会被当终止错误抛出，脚本中途退出（2026-11-28 实测：`& git ... 2>&1` 在 Stop
 *      脚本里直接炸，退出码 1、断在那一行）。
 *
 * 设计边界（都按"宁可不动，绝不改坏"处理）：
 *   - 降级只改 `$ErrorActionPreference` 的生效范围：命令、参数、重定向、输出对象类型、
 *     `$LASTEXITCODE` 的读取点全部原样；判据不满足即不改（注释行、行内带 `#`、已包过、
 *     续行、花括号不配平、`&` 之前出现引号）
 *   - 已带 BOM            → 跳过
 *   - 不是合法 UTF-8 文本  → 跳过（不转码、不猜编码，避免把 GBK 文件改成乱码）
 *   - 读/写失败            → 跳过，只记日志（fail-open，绝不影响工具结果本身）
 *   - node_modules / .git → 默认排除（不去改依赖与仓库内部文件）
 *   - 纯 ASCII 的 .ps1     → 也会加 BOM：按扩展名判、不看内容。仓库若明文要求无 BOM，
 *                           把该目录加进 config.exclude，或把 config.extensions 收窄。
 *   - 只处理 write/edit 工具；经 pwsh 等 shell 写的文件不在本插件范围（那条通道应自行写 BOM）
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { extname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

export const name = 'ps1-bom'

const BOM = Buffer.from([0xef, 0xbb, 0xbf])
export const DEFAULT_EXTS = ['.ps1', '.psm1']
export const DEFAULT_TOOLS = ['write', 'edit']
export const DEFAULT_EXCLUDE = ['(^|[\\\\/])node_modules([\\\\/]|$)', '(^|[\\\\/])\\.git([\\\\/]|$)']

/** 配置 schema（宿主会按它校验并填入默认值）。 */
export const Config = z.object({
  enabled: z.boolean().default(true).description('总开关；false 时不做任何处理。'),
  extensions: z.array(z.string()).default(DEFAULT_EXTS).description('要处理的扩展名（小写比对）。'),
  tools: z.array(z.string()).default(DEFAULT_TOOLS).description('触发处理的工具名。'),
  exclude: z.array(z.string()).default(DEFAULT_EXCLUDE).description('排除路径的正则（不区分大小写）。'),
  guardNativeErrors: z
    .boolean()
    .default(true)
    .description(
      '在 $ErrorActionPreference=\'Stop\' 的脚本里，把裸 `& 命令 ... 2>` 重定向调用就地包上 try/finally 局部降级；false 时完全不改内容。',
    ),
})

export interface Ps1BomConfig {
  enabled?: boolean
  extensions?: string[]
  tools?: string[]
  exclude?: string[]
  guardNativeErrors?: boolean
}

export interface NormalizedConfig {
  enabled: boolean
  extensions: Set<string>
  toolNames: Set<string>
  exclude: RegExp[]
  guardNativeErrors: boolean
}

/** 把可能缺项的 config 归一成可用的形态（单测与宿主两边都走这里）。 */
export function normalizeConfig(config: Ps1BomConfig = {}): NormalizedConfig {
  return {
    enabled: config.enabled !== false,
    extensions: new Set(
      (config.extensions?.length ? config.extensions : DEFAULT_EXTS).map((e) => String(e).toLowerCase()),
    ),
    toolNames: new Set(config.tools?.length ? config.tools.map(String) : DEFAULT_TOOLS),
    exclude: (config.exclude?.length ? config.exclude : DEFAULT_EXCLUDE)
      .map((p) => {
        try {
          return new RegExp(String(p), 'i')
        } catch {
          return null
        }
      })
      .filter((re): re is RegExp => re !== null),
    guardNativeErrors: config.guardNativeErrors !== false,
  }
}

/** 从工具入参里取文件路径（write/edit 的字段名在不同宿主版本里可能不同）。 */
export function getFileArg(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null
  const record = args as Record<string, unknown>
  for (const key of ['file_path', 'filePath', 'path']) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return null
}

export type BomOutcome = 'added' | 'already' | 'not-utf8' | 'skip'

/** 给一个文件补 BOM。只做三字节加码，绝不转码；失败一律返回 skip。 */
export function ensureBom(file: string): BomOutcome {
  let buf: Buffer
  try {
    buf = readFileSync(file)
  } catch {
    return 'skip'
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return 'already'
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    return 'not-utf8'
  }
  try {
    writeFileSync(file, Buffer.concat([BOM, buf]))
    return 'added'
  } catch {
    return 'skip'
  }
}

export type GuardStatus = 'fixed' | 'none' | 'not-utf8' | 'skip'

export interface GuardResult {
  status: GuardStatus
  /** 被改写的行号（1 基，对应改写前的文件行号）。 */
  lines: number[]
}

/** `$ErrorActionPreference` 被赋成 Stop —— native stderr 会变成终止错误的前提。 */
const STOP_PREF_RE = /\$ErrorActionPreference\s*=\s*['"]Stop['"]/i
/** 已经包过 try/finally 的行不再动（幂等）。 */
const ALREADY_WRAPPED_RE = /try\s*\{[\s\S]*\}\s*finally\s*\{/i
/** `&` 之前只允许这些边界，避免把字符串里的 `&` 当成命令调用。 */
const AMP_BEFORE_RE = /(?:^|[(){};=|])\s*$/

/**
 * 一行是否需要降级。判据全是"必须同时成立"，宁可漏改也不误改：
 * 注释行、行内带 `#`、无 `2>` 重定向、已包过、续行、花括号不配平、`&` 前面出现引号 —— 全部跳过。
 */
export function isUnguardedNativeLine(line: string): boolean {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed.startsWith('#')) return false
  // 行内任何位置出现 # 都不碰：包进 try 之后，行尾注释会把 `} finally {` 一起注释掉
  if (trimmed.includes('#')) return false
  // 必须是 stderr 重定向：2>&1 / 2>$null / 2>file 都会把 native stderr 变成 ErrorRecord
  if (!/2>/.test(trimmed)) return false
  if (ALREADY_WRAPPED_RE.test(line)) return false
  // 以管道或逗号续行的语句不碰，包起来会把后续行截断
  if (/[|,]\s*$/.test(trimmed)) return false
  // 花括号不配平说明是跨行块结构（如 `... | ForEach-Object {`）
  if ((line.match(/\{/g) ?? []).length !== (line.match(/\}/g) ?? []).length) return false
  const idx = line.indexOf('&')
  if (idx < 0) return false
  const before = line.slice(0, idx)
  if (/["']/.test(before)) return false
  return AMP_BEFORE_RE.test(before)
}

interface LinePiece {
  body: string
  eol: string
}

/** 按行切分并保留每行原始行尾（CRLF / LF 混排都原样写回）。 */
function splitKeepEol(text: string): LinePiece[] {
  const pieces: LinePiece[] = []
  let start = 0
  while (start < text.length) {
    const nl = text.indexOf('\n', start)
    if (nl < 0) {
      pieces.push({ body: text.slice(start), eol: '' })
      break
    }
    let body = text.slice(start, nl)
    let eol = '\n'
    if (body.endsWith('\r')) {
      body = body.slice(0, -1)
      eol = '\r\n'
    }
    pieces.push({ body, eol })
    start = nl + 1
  }
  return pieces
}

/**
 * 给 `$ErrorActionPreference='Stop'` 脚本里的裸 `& 命令 ... 2>&1` 调用做局部降级。
 *
 * 为什么是这种改法：`2>&1` 把 native 的 stderr 变成 ErrorRecord，Stop 下直接抛终止错误把
 * 脚本打断。就地包 try/finally 只改 `$ErrorActionPreference` 的生效范围——命令、参数、
 * 重定向、输出对象类型、`$LASTEXITCODE` 的读取点全部原样，是能做到的最忠实改法。
 * （改成调用 helper 函数会改变返回类型：string[] -> string，不算等价，故不采用。）
 *
 * 降级值用 `'Continue'`（= PowerShell 默认值）而不是 `'SilentlyContinue'`：2026-11-28 在
 * PS 5.1 上实测，前者 `$out = & git ... 2>&1` 仍能把 stderr 文本收进变量（`@($out).Count=1`），
 * 后者会把它丢掉（`Count=0`）——脚本写 `2>&1` 本就是为了捕获 stderr，丢内容等于改了行为。
 */
export function fixNativeErrors(file: string, enabled = true): GuardResult {
  if (!enabled) return { status: 'skip', lines: [] }
  let buf: Buffer
  try {
    buf = readFileSync(file)
  } catch {
    return { status: 'skip', lines: [] }
  }
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
  const content = hasBom ? buf.subarray(3) : buf
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content)
  } catch {
    return { status: 'not-utf8', lines: [] }
  }
  if (!STOP_PREF_RE.test(text)) return { status: 'none', lines: [] }

  const pieces = splitKeepEol(text)
  const hits: number[] = []
  const out: string[] = []
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]
    const line = piece.body
    if (!isUnguardedNativeLine(line)) {
      out.push(line + piece.eol)
      continue
    }
    const indent = line.match(/^\s*/)?.[0] ?? ''
    const code = line.slice(indent.length).replace(/\s+$/, '')
    hits.push(i + 1)
    out.push(`${indent}$__ps1bomPrevEap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'${piece.eol}`)
    out.push(`${indent}try { ${code} } finally { $ErrorActionPreference = $__ps1bomPrevEap }${piece.eol}`)
  }
  if (hits.length === 0) return { status: 'none', lines: [] }

  const next = out.join('')
  try {
    writeFileSync(file, hasBom ? Buffer.concat([BOM, Buffer.from(next, 'utf8')]) : Buffer.from(next, 'utf8'))
  } catch {
    return { status: 'skip', lines: [] }
  }
  return { status: 'fixed', lines: hits }
}

export function apply(ctx: Context, config: Ps1BomConfig = {}): void {
  const settings = normalizeConfig(config)
  if (!settings.enabled) return
  if (typeof ctx?.on !== 'function') return

  const log = (msg: string): void => {
    try {
      ctx.logger?.info?.(msg)
    } catch {
      /* 日志失败不影响工具调用 */
    }
  }

  ctx.on('tools/post-execute', async (exec, result, next) => {
    // 1) 纯判定阶段：不调用 next，任何异常都降级为"不处理"
    let file: string | null = null
    try {
      const toolName = typeof exec?.name === 'string' ? exec.name : ''
      if (settings.toolNames.has(toolName)) {
        const candidate = getFileArg(exec?.arguments)
        if (candidate && settings.extensions.has(extname(candidate).toLowerCase())) {
          if (!settings.exclude.some((re) => re.test(candidate))) file = candidate
        }
      }
    } catch {
      file = null
    }

    // 2) 下游只调用一次；它的错误照常向上传播（next 不能在 catch 里二次调用）
    const downstream = await next()

    // 3) 补 BOM：独立 try＋独立结论，失败静默
    if (!file) return downstream
    let bomOutcome: BomOutcome = 'skip'
    try {
      bomOutcome = ensureBom(file)
    } catch {
      bomOutcome = 'skip'
    }

    // 4) 降级 native 调用：同样独立 try＋独立结论，失败静默
    let guard: GuardResult = { status: 'skip', lines: [] }
    try {
      guard = fixNativeErrors(file, settings.guardNativeErrors)
    } catch {
      guard = { status: 'skip', lines: [] }
    }

    const notes: string[] = []
    if (bomOutcome === 'added') {
      log(`[ps1-bom] 已补 UTF-8 BOM: ${file}`)
      notes.push(
        '\n[ps1-bom] ' +
          file +
          ' 已自动补上 UTF-8 BOM（Windows PowerShell 5.1 解析中文脚本需要它）。' +
          '如果紧接着的 edit 报“文件自读取后已被修改”，先 read 一次再改。',
      )
    }
    if (guard.status === 'fixed') {
      const list = guard.lines.join('、')
      log(`[ps1-bom] 已降级 ${guard.lines.length} 处 native 调用: ${file} 第 ${list} 行`)
      notes.push(
        '\n[ps1-bom] ' +
          file +
          ' 第 ' +
          list +
          ' 行（共 ' +
          String(guard.lines.length) +
          ' 处）在 `$ErrorActionPreference=\'Stop\'` 下用 `2>` 重定向调外部命令：' +
          'PowerShell 5.1 会把 stderr 当终止错误抛出、脚本中途退出。' +
          '已就地包上 try/finally 局部降级（命令、参数、重定向与 $LASTEXITCODE 读取点均未改动）。' +
          '不需要就设 config.guardNativeErrors=false。',
      )
    }
    if (notes.length === 0) return downstream

    // 提示走「展示内容追加」，不走 additionalContexts —— 后者类型是 UserMessage[]，
    // 塞字符串会让宿主读 entry.source.kind 时抛 TypeError，整轮 turn 失败
    // （2026-11-16 实测：write/edit 落 .ps1 后 turn/end 报
    //  Cannot read properties of undefined (reading 'kind')）。
    //
    // content 的基础块必须取 `downstream.content ?? result.content`：
    // waterfall 的兜底 decision 是 { kind: 'accept' }（dsh-tools/lib/pipeline.js:668），
    // 根本没有 content 字段；只认 downstream.content 的话提示永远不会出现。
    // 官方 dsh-spill-policy 同用此写法（lib/index.js:240）。
    // 另：带 value 字段的 accept 分支不能同时给 content——pipeline.js:682 会抛 TypeError，
    // 那种情况一律原样透传。这里用运行时判断 value === undefined（TS 的联合类型靠它收窄，
    // Object.hasOwn 拿不到收窄），最后回写时用断言绕开"联合类型 + spread"的类型噪音。
    const acceptLike = downstream as { value?: unknown; content?: readonly unknown[] }
    if (downstream.kind === 'accept' && acceptLike.value === undefined) {
      const base = acceptLike.content ?? result.content
      if (Array.isArray(base)) {
        const extra = notes.map((text) => ({ type: 'text' as const, text }))
        return { ...downstream, content: [...base, ...extra] } as typeof downstream
      }
    }
    return downstream
  })
}
