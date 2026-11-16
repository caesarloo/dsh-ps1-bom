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
 * 本插件监听 tools/post-execute（waterfall 契约：exec, result, next），只在工具执行
 * 成功之后补三个字节 EF BB BF。
 *
 * 设计边界（都按"宁可不动，绝不改坏"处理）：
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
})

export interface Ps1BomConfig {
  enabled?: boolean
  extensions?: string[]
  tools?: string[]
  exclude?: string[]
}

export interface NormalizedConfig {
  enabled: boolean
  extensions: Set<string>
  toolNames: Set<string>
  exclude: RegExp[]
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
    let outcome: BomOutcome = 'skip'
    try {
      outcome = ensureBom(file)
    } catch {
      outcome = 'skip'
    }
    if (outcome !== 'added') return downstream

    log(`[ps1-bom] 已补 UTF-8 BOM: ${file}`)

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
        const note = {
          type: 'text' as const,
          text:
            `\n[ps1-bom] ${file} 已自动补上 UTF-8 BOM（Windows PowerShell 5.1 解析中文脚本需要它）。` +
            `如果紧接着的 edit 报“文件自读取后已被修改”，先 read 一次再改。`,
        }
        return { ...downstream, content: [...base, note] } as typeof downstream
      }
    }
    return downstream
  })
}
