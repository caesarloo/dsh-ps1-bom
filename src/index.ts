/**
 * dsh-ps1-bom — write/edit/apply_patch 落盘后为 .ps1/.psm1 自动补 UTF-8 BOM。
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
 *   - 跨行上下文一律不碰（发布前修复）：here-string（`@"…"@`）内容行、进入时 `(`/`[` 尚未闭合的
 *     表达式续行、不在 `$ErrorActionPreference='Stop'` 作用域内的行——后者按花括号块判定，
 *     不再「文件里出现过 Stop 就全改」
 *   - 已带 BOM            → 跳过
 *   - 不是合法 UTF-8 文本  → 跳过（不转码、不猜编码，避免把 GBK 文件改成乱码）
 *   - 读/写失败            → 跳过，只记日志（fail-open，绝不影响工具结果本身）
 *   - node_modules / .git → 默认排除（不去改依赖与仓库内部文件）
 *   - 纯 ASCII 的 .ps1     → 也会加 BOM：按扩展名判、不看内容。仓库若明文要求无 BOM，
 *                           把该目录加进 config.exclude，或把 config.extensions 收窄。
 *   - 只处理 write/edit/apply_patch 工具；经 pwsh 等 shell 写的文件不在本插件范围（那条通道应自行写 BOM）
 */

import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { extname, isAbsolute, resolve as resolvePath } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

export const name = 'ps1-bom'

const BOM = Buffer.from([0xef, 0xbb, 0xbf])
export const DEFAULT_EXTS = ['.ps1', '.psm1']
export const DEFAULT_TOOLS = ['write', 'edit', 'apply_patch']
export const DEFAULT_EXCLUDE = ['(^|[\\\\/])node_modules([\\\\/]|$)', '(^|[\\\\/])\\.git([\\\\/]|$)']

/** 配置 schema（宿主会按它校验并填入默认值）。 */
export const Config = z.object({
  enabled: z.boolean().default(true).description('总开关；false 时不做任何处理。'),
  extensions: z.array(z.string()).default(DEFAULT_EXTS).description('要处理的扩展名（小写比对）。'),
  tools: z.array(z.string()).default(DEFAULT_TOOLS).description('触发处理的工具名（默认 write、edit、apply_patch）。'),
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

/**
 * 从 apply_patch 的补丁文本里取要处理的文件路径：`*** Add File:`、`*** Update File:`
 * 与移动目标 `*** Move to:`。删除（`*** Delete File:`）后文件不存在；带 `*** Move to:`
 * 的 Update 旧路径成功后会消失——两者都不算处理对象（旧路径只读失败会自然跳过）。
 */
export function getApplyPatchFiles(input: unknown): string[] {
  if (typeof input !== 'string' || input.length === 0) return []
  const lines = input.split(/\r?\n/)
  const files: string[] = []
  const seen = new Set<string>()
  const push = (raw: string): void => {
    const path = raw.trim()
    if (path === '' || seen.has(path)) return
    seen.add(path)
    files.push(path)
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('*** Add File: ')) {
      push(line.slice('*** Add File: '.length))
    } else if (line.startsWith('*** Update File: ')) {
      const next = i + 1 < lines.length ? lines[i + 1] : ''
      if (!next.startsWith('*** Move to: ')) push(line.slice('*** Update File: '.length))
    } else if (line.startsWith('*** Move to: ')) {
      push(line.slice('*** Move to: '.length))
    }
  }
  return files
}

/** 按工具名从入参里取要处理的文件：apply_patch 解析补丁文本，其余取 write/edit 的路径字段。 */
export function getCandidateFiles(toolName: string, args: unknown): string[] {
  if (toolName === 'apply_patch') {
    if (!args || typeof args !== 'object') return []
    return getApplyPatchFiles((args as Record<string, unknown>).input)
  }
  const file = getFileArg(args)
  return file === null ? [] : [file]
}

/**
 * 原子写：先写同目录临时文件再 rename 覆盖。进程中途被杀也不会留下半截文件；
 * rename 在 Windows 上可覆盖已存在文件，被占用时回落为直接覆盖写。
 */
function writeFileAtomic(file: string, data: Buffer): boolean {
  const tmp = `${file}.ps1bom-${process.pid}-${Date.now()}.tmp`
  try {
    writeFileSync(tmp, data)
    renameSync(tmp, file)
    return true
  } catch {
    try {
      unlinkSync(tmp)
    } catch {
      /* 临时文件可能根本没建出来 */
    }
    try {
      writeFileSync(file, data)
      return true
    } catch {
      return false
    }
  }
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
    return writeFileAtomic(file, Buffer.concat([BOM, buf])) ? 'added' : 'skip'
  } catch {
    return 'skip'
  }
}

export type GuardStatus = 'fixed' | 'none' | 'not-utf8' | 'skip'

export interface GuardResult {
  status: GuardStatus
  /** 被改写的行号（1 基，对应**改写前**的文件行号）。 */
  lines: number[]
  /** 改写后 `try {` 所在的行号（1 基），用来在当前文件里直接定位。 */
  linesAfter: number[]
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

/** 一次逐行扫描的结果。 */
interface LineScan {
  /** 去掉字符串与注释后的代码字符，只用于括号计数。 */
  code: string
  /** 去掉注释但保留字符串文本，用于识别 `$ErrorActionPreference = 'Stop'`。 */
  noComment: string
}

/**
 * 逐字符扫描一行：剥离单/双引号字符串（PowerShell 里单引号用 `''` 转义、双引号用反引号与 `""` 转义），
 * 并在字符串外的 `#` 处截断注释。括号计数只认 `code`；Stop 赋值只认 `noComment`（注释里提到 Stop 不算）。
 */
function scanLine(line: string): LineScan {
  let code = ''
  let noComment = ''
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    if (ch === "'" || ch === '"') {
      const quote = ch
      const start = i
      i += 1
      while (i < line.length) {
        if (quote === '"' && line[i] === '`') {
          i += 2
          continue
        }
        if (line[i] === quote) {
          if (line[i + 1] === quote) {
            i += 2
            continue
          }
          i += 1
          break
        }
        i += 1
      }
      noComment += line.slice(start, i)
      continue
    }
    if (ch === '#') break
    code += ch
    noComment += ch
    i += 1
  }
  return { code, noComment }
}

interface BlockFrame {
  id: number
  /** 该块内**第一次**出现 `$ErrorActionPreference='Stop'` 的行号（1 基）；0 表示没出现。 */
  firstStop: number
}

export interface LineContext {
  /** 进入该行时已在 here-string 内部：本行是字符串内容，绝不能当代码改。 */
  inHereString: boolean
  /** 本行是 here-string 的起始行（`@"` / `@'`），其后内容同样不参与代码分析。 */
  hereStringStart: boolean
  /** 进入该行时未闭合的 `(` / `[` 深度；>0 表示本行是上一条语句的续行。 */
  parenDepth: number
  /**
   * 本行是否处在 `$ErrorActionPreference='Stop'` 的生效范围内：所在块链上有块在**本行之前**
   * （或本行）赋过 Stop。函数内的 Stop 不波及函数外。
   */
  inStopScope: boolean
}

/**
 * 跨行上下文分析。有三件事单行判据看不出来，但决定改写会不会坏事：
 *   ① here-string（`@"…"@` / `@'…'@`）内部的行是字符串内容，改了就改坏字符串；
 *   ② 上一行以未闭合的 `(` / `[` 结尾时，本行是表达式续行，插语句会直接把语法写坏；
 *   ③ `$ErrorActionPreference='Stop'` 是变量作用域，只影响它所在的块（及其子块）、且只影响
 *      赋值**之后**执行到的语句。
 *
 * 花括号块只用来判 Stop 作用域，不用来禁止改写——块内是独立语句，插入 try/finally 合法。
 * 顺序判据按行号近似（函数体在调用时才执行，但函数体内的调用仍排在其 Stop 之后）；
 * 解析不清的形态一律按「不处理」收口（宁可漏改）。
 */
export function analyzeContext(pieces: LinePiece[]): LineContext[] {
  const root: BlockFrame = { id: 0, firstStop: 0 }
  const stack: BlockFrame[] = [root]
  const blocks = new Map<number, BlockFrame>([[0, root]])
  const rows: {
    lineNo: number
    path: number[]
    parenDepth: number
    inHereString: boolean
    hereStringStart: boolean
  }[] = []
  let parenDepth = 0
  let nextId = 1
  let here: '"' | "'" | null = null

  for (let idx = 0; idx < pieces.length; idx++) {
    const lineNo = idx + 1
    const line = pieces[idx].body
    const path = stack.map((b) => b.id)

    if (here !== null) {
      // 结束符必须与起始引号同种；PS 5.1 要求顶格，这里按 trim 后比对，容忍缩进写法
      const t = line.trim()
      if ((here === '"' && t === '"@') || (here === "'" && t === "'@")) here = null
      rows.push({ lineNo, path, parenDepth, inHereString: true, hereStringStart: false })
      continue
    }

    // 起始标记要求 `@` 前面是行首或空白（`$x = @"` 合法；行尾的 `"abc@"` 不算），
    // 避免把以 `@"` 结尾的普通字符串误判成 here-string 起点
    const start = /(?:^|\s)@(["'])\s*$/.exec(line)
    if (start) {
      here = start[1] as '"' | "'"
      rows.push({ lineNo, path, parenDepth, inHereString: false, hereStringStart: true })
      continue
    }

    const depthBefore = parenDepth
    const { code, noComment } = scanLine(line)
    // 单行内既开/闭块又出现 Stop 时作用域归属算不准：跳过标记（保守漏改，不让它扩散到别的块）
    if (STOP_PREF_RE.test(noComment) && !/[{}]/.test(code)) {
      const top = stack[stack.length - 1]
      if (top.firstStop === 0) top.firstStop = lineNo
    }
    for (const ch of code) {
      if (ch === '(' || ch === '[') parenDepth += 1
      else if (ch === ')' || ch === ']') parenDepth = parenDepth > 0 ? parenDepth - 1 : 0
      else if (ch === '{') {
        const frame: BlockFrame = { id: nextId++, firstStop: 0 }
        blocks.set(frame.id, frame)
        stack.push(frame)
      } else if (ch === '}') {
        if (stack.length > 1) stack.pop()
      }
    }
    rows.push({ lineNo, path, parenDepth: depthBefore, inHereString: false, hereStringStart: false })
  }

  // 第二遍：块链上是否有 Stop（且 Stop 必须在执行到本行之前）要等整个文件扫完才知道
  return rows.map((row) => ({
    inHereString: row.inHereString,
    hereStringStart: row.hereStringStart,
    parenDepth: row.parenDepth,
    inStopScope: row.path.some((id) => {
      const frame = blocks.get(id)
      return frame !== undefined && frame.firstStop > 0 && frame.firstStop <= row.lineNo
    }),
  }))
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
  if (!enabled) return { status: 'skip', lines: [], linesAfter: [] }
  let buf: Buffer
  try {
    buf = readFileSync(file)
  } catch {
    return { status: 'skip', lines: [], linesAfter: [] }
  }
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
  const content = hasBom ? buf.subarray(3) : buf
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content)
  } catch {
    return { status: 'not-utf8', lines: [], linesAfter: [] }
  }
  if (!STOP_PREF_RE.test(text)) return { status: 'none', lines: [], linesAfter: [] }

  const pieces = splitKeepEol(text)
  const contexts = analyzeContext(pieces)
  const hits: number[] = []
  const hitsAfter: number[] = []
  const out: string[] = []
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]
    const line = piece.body
    const ctx = contexts[i]
    // 跨行上下文先挡：here-string 内容与表达式续行插语句必坏；不在 Stop 作用域也不该改
    if (ctx.inHereString || ctx.hereStringStart || ctx.parenDepth > 0 || !ctx.inStopScope || !isUnguardedNativeLine(line)) {
      out.push(line + piece.eol)
      continue
    }
    const indent = line.match(/^\s*/)?.[0] ?? ''
    const code = line.slice(indent.length).replace(/\s+$/, '')
    hits.push(i + 1)
    hitsAfter.push(out.length + 2)
    out.push(`${indent}$__ps1bomPrevEap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'${piece.eol}`)
    out.push(`${indent}try { ${code} } finally { $ErrorActionPreference = $__ps1bomPrevEap }${piece.eol}`)
  }
  if (hits.length === 0) return { status: 'none', lines: [], linesAfter: [] }

  const next = out.join('')
  try {
    if (!writeFileAtomic(file, hasBom ? Buffer.concat([BOM, Buffer.from(next, 'utf8')]) : Buffer.from(next, 'utf8'))) {
      return { status: 'skip', lines: [], linesAfter: [] }
    }
  } catch {
    return { status: 'skip', lines: [], linesAfter: [] }
  }
  return { status: 'fixed', lines: hits, linesAfter: hitsAfter }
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
    let files: string[] = []
    try {
      const toolName = typeof exec?.name === 'string' ? exec.name : ''
      if (settings.toolNames.has(toolName)) {
        const execWithCwd = exec as unknown as {
          agent?: { session?: { header?: { cwd?: string } } }
        }
        const cwdRaw = execWithCwd.agent?.session?.header?.cwd
        const cwd = typeof cwdRaw === 'string' && cwdRaw.length > 0 ? cwdRaw : undefined
        for (const candidate of getCandidateFiles(toolName, exec?.arguments)) {
          if (!settings.extensions.has(extname(candidate).toLowerCase())) continue
          const file = isAbsolute(candidate) ? candidate : resolvePath(cwd ?? process.cwd(), candidate)
          if (settings.exclude.some((re) => re.test(file))) continue
          if (!files.includes(file)) files.push(file)
        }
      }
    } catch {
      files = []
    }

    // 2) 先处理文件，再让下游跑（2026-12-02 修）：
    //    下游处理器（如 skill-audit）会在 next() 里审核同一个文件；把补 BOM / 降级放在 next() 之后，
    //    下游看到的永远是没有 BOM 的中间态。2026-12-02 实测：skill-audit 的首次审核与重审都报
    //    「缺少 UTF-8 BOM」，而 BOM 是在它返回之后才被补上的。处理必须在 next() 之前完成，
    //    这样无论两个插件谁排在前面，下游拿到的都是最终内容。
    //    apply_patch 可一次改多个文件，逐件处理（相对路径按 Agent 会话的工作目录解析，
    //    与应用补丁的基准一致）。
    const outcomes: Array<{ file: string; bomOutcome: BomOutcome; guard: GuardResult }> = []
    for (const file of files) {
      let bomOutcome: BomOutcome = 'skip'
      let guard: GuardResult = { status: 'skip', lines: [], linesAfter: [] }
      try {
        bomOutcome = ensureBom(file)
      } catch {
        bomOutcome = 'skip'
      }
      try {
        guard = fixNativeErrors(file, settings.guardNativeErrors)
      } catch {
        guard = { status: 'skip', lines: [], linesAfter: [] }
      }
      outcomes.push({ file, bomOutcome, guard })
    }

    // 3) 下游只调用一次；它的错误照常向上传播（next 不能在 catch 里二次调用）
    const downstream = await next()

    if (outcomes.length === 0) return downstream

    const notes: string[] = []
    for (const { file, bomOutcome, guard } of outcomes) {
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
        const list = (guard.linesAfter.length ? guard.linesAfter : guard.lines).join('、')
        log(`[ps1-bom] 已降级 ${guard.lines.length} 处 native 调用: ${file} 第 ${list} 行`)
        notes.push(
          '\n[ps1-bom] ' +
            file +
            ' 第 ' +
            list +
            ' 行（共 ' +
            String(guard.lines.length) +
            ' 处，行号按改写后的文件计）在 `$ErrorActionPreference=\'Stop\'` 下用 `2>` 重定向调外部命令：' +
            'PowerShell 5.1 会把 stderr 当终止错误抛出、脚本中途退出。' +
            '已就地包上 try/finally 局部降级（命令、参数、重定向与 $LASTEXITCODE 读取点均未改动）。' +
            '不需要就设 config.guardNativeErrors=false。',
        )
      }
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
