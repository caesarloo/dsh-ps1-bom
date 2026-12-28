// 契约测试：假 ctx 捕获 `tools/post-execute` 监听器，直接喂宿主会用到的四种决策形态。
// 关键用例外：兜底 decision 是 `{ kind: 'accept' }`（无 content），提示必须能基于
// `result.content` 发出去——上一版只认 `downstream.content`，提示被静默吞掉。
// 运行：node test/contract.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { apply, ensureBom, fixNativeErrors, getApplyPatchFiles, getCandidateFiles, getFileArg, isUnguardedNativeLine, name as pluginName, normalizeConfig } from '../dist/index.js'

const BOM = Buffer.from([0xef, 0xbb, 0xbf])
const ROOT = join(tmpdir(), 'dsh-ps1-bom-test-' + process.pid)

function staging(...parts) {
  const dir = join(ROOT, ...parts)
  mkdirSync(dir, { recursive: true })
  return dir
}

function fakeCtx() {
  const listeners = new Map()
  const logs = []
  const ctx = {
    on: (event, handler) => {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    logger: {
      info: (message) => logs.push(['info', message]),
      warn: (message) => logs.push(['warn', message]),
      debug: (message) => logs.push(['debug', message]),
    },
  }
  return { ctx, listeners, logs }
}

function makeHandler(config = {}) {
  const listeners = new Map()
  const logs = []
  const ctx = {
    on: (event, handler) => {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    logger: {
      info: (message) => logs.push(['info', message]),
      warn: (message) => logs.push(['warn', message]),
      debug: (message) => logs.push(['debug', message]),
    },
  }
  apply(ctx, config)
  const handler = listeners.get('tools/post-execute')
  assert.equal(typeof handler, 'function', '插件应注册 tools/post-execute')
  return { handler, logs }
}

const isBom = (file) => {
  const buf = readFileSync(file)
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf
}

const OK_RESULT = { content: [{ type: 'text', text: 'Created file' }], isError: false }

test('导出契约：name 与 apply', () => {
  assert.equal(pluginName, 'ps1-bom')
  assert.equal(typeof apply, 'function')
})

test('getFileArg 支持三种字段名，非法输入返回 null', () => {
  assert.equal(getFileArg({ file_path: 'a.ps1' }), 'a.ps1')
  assert.equal(getFileArg({ filePath: 'b.ps1' }), 'b.ps1')
  assert.equal(getFileArg({ path: 'c.ps1' }), 'c.ps1')
  assert.equal(getFileArg(null), null)
  assert.equal(getFileArg({}), null)
  assert.equal(getFileArg({ file_path: '' }), null)
})

test('normalizeConfig 缺省值与排除规则', () => {
  const c = normalizeConfig({})
  assert.equal(c.enabled, true)
  assert.ok(c.extensions.has('.ps1'))
  assert.ok(c.toolNames.has('edit'))
  assert.equal(c.exclude.length, 2)
  assert.ok(c.exclude.some((re) => re.test('a\\node_modules\\x.ps1')))
  assert.equal(normalizeConfig({ enabled: false }).enabled, false)
})

test('ensureBom：无 BOM 加、已带跳过、非 UTF-8 不动', () => {
  const dir = staging('ensure')
  const fresh = join(dir, 'fresh.ps1')
  writeFileSync(fresh, '# 中文\n', 'utf8')
  assert.equal(ensureBom(fresh), 'added')
  assert.ok(isBom(fresh))
  assert.equal(ensureBom(fresh), 'already')

  const gbk = join(dir, 'gbk.ps1')
  const raw = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a])
  writeFileSync(gbk, raw)
  assert.equal(ensureBom(gbk), 'not-utf8')
  assert.deepEqual(readFileSync(gbk), raw)

  assert.equal(ensureBom(join(dir, 'missing.ps1')), 'skip')
})

test('T1 宿主兜底形态（无 content）→ 用 result.content 追加提示', async () => {
  const dir = staging('t1')
  const file = join(dir, 'a.ps1')
  writeFileSync(file, "# 中文注释\nWrite-Output '中文'\n", 'utf8')
  const { handler } = makeHandler()

  const decision = await handler(
    { name: 'write', arguments: { file_path: file } },
    OK_RESULT,
    async () => ({ kind: 'accept' }),
  )
  assert.equal(decision.kind, 'accept')
  assert.equal(decision.content.length, 2)
  assert.match(decision.content[1].text, /\[ps1-bom\]/)
  assert.ok(isBom(file), '文件应已补 BOM')
})

test('T2 下游自带 content → 保留原块再追加', async () => {
  const dir = staging('t2')
  const file = join(dir, 'b.ps1')
  writeFileSync(file, '# 中文\n', 'utf8')
  const { handler } = makeHandler()

  const decision = await handler(
    { name: 'edit', arguments: { file_path: file } },
    { content: [{ type: 'text', text: 'raw' }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: 'edited' }] }),
  )
  assert.equal(decision.content.length, 2)
  assert.equal(decision.content[0].text, 'edited')
  assert.match(decision.content[1].text, /\[ps1-bom\]/)
})

test('T3 value 分支 → 原样透传（不能塞 content），但仍补 BOM', async () => {
  const dir = staging('t3')
  const file = join(dir, 'c.ps1')
  writeFileSync(file, '# 中文\n', 'utf8')
  const { handler } = makeHandler()

  const upstream = { kind: 'accept', value: { ok: true } }
  const decision = await handler(
    { name: 'write', arguments: { file_path: file } },
    OK_RESULT,
    async () => upstream,
  )
  assert.equal(decision, upstream)
  assert.equal(Object.hasOwn(decision, 'content'), false)
  assert.ok(isBom(file))
})

test('T4 block → 原样透传', async () => {
  const dir = staging('t4')
  const file = join(dir, 'd.ps1')
  writeFileSync(file, '# 中文\n', 'utf8')
  const { handler } = makeHandler()

  const upstream = { kind: 'block', feedback: [{ type: 'text', text: 'no' }] }
  const decision = await handler(
    { name: 'write', arguments: { file_path: file } },
    OK_RESULT,
    async () => upstream,
  )
  assert.equal(decision, upstream)
})

test('T5 非 .ps1 → 不处理', async () => {
  const dir = staging('t5')
  const file = join(dir, 'e.txt')
  writeFileSync(file, '中文', 'utf8')
  const { handler } = makeHandler()

  const upstream = { kind: 'accept' }
  const decision = await handler(
    { name: 'write', arguments: { file_path: file } },
    OK_RESULT,
    async () => upstream,
  )
  assert.equal(decision, upstream)
  assert.equal(isBom(file), false)
})

test('T6 已带 BOM → 不重复加、不加提示', async () => {
  const dir = staging('t6')
  const file = join(dir, 'f.ps1')
  const body = Buffer.concat([BOM, Buffer.from('# 中文\n', 'utf8')])
  writeFileSync(file, body)
  const { handler } = makeHandler()

  const decision = await handler(
    { name: 'write', arguments: { file_path: file } },
    OK_RESULT,
    async () => ({ kind: 'accept' }),
  )
  assert.equal(decision.content, undefined)
  assert.deepEqual(readFileSync(file), body)
})

test('T7 非 UTF-8 → 不动文件、不加提示', async () => {
  const dir = staging('t7')
  const file = join(dir, 'g.ps1')
  const raw = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a])
  writeFileSync(file, raw)
  const { handler } = makeHandler()

  const decision = await handler(
    { name: 'write', arguments: { file_path: file } },
    OK_RESULT,
    async () => ({ kind: 'accept' }),
  )
  assert.equal(decision.content, undefined)
  assert.deepEqual(readFileSync(file), raw)
})

test('T8 node_modules / .git 排除', async () => {
  const { handler } = makeHandler()
  for (const rel of ['node_modules/x/h.ps1', '.git/i.ps1']) {
    const dir = staging('t8', ...rel.split('/').slice(0, -1))
    const file = join(dir, rel.split('/').at(-1))
    writeFileSync(file, '# 中文\n', 'utf8')
    const decision = await handler(
      { name: 'write', arguments: { file_path: file } },
      OK_RESULT,
      async () => ({ kind: 'accept' }),
    )
    assert.equal(decision.content, undefined, rel + ' 应被排除')
    assert.equal(isBom(file), false, rel + ' 不应被改')
  }
})

test('T9 非 write/edit 工具 → 不参与', async () => {
  const dir = staging('t9')
  const file = join(dir, 'j.ps1')
  writeFileSync(file, '# 中文\n', 'utf8')
  const { handler } = makeHandler()

  await handler({ name: 'pwsh', arguments: { file_path: file } }, OK_RESULT, async () => ({ kind: 'accept' }))
  assert.equal(isBom(file), false)
})

test('T10 文件不存在 → 静默跳过', async () => {
  const { handler } = makeHandler()
  const decision = await handler(
    { name: 'edit', arguments: { file_path: join(ROOT, 'ghost.ps1') } },
    OK_RESULT,
    async () => ({ kind: 'accept' }),
  )
  assert.equal(decision.content, undefined)
})

test('可配置：extensions / tools / exclude / enabled', async () => {
  const dir = staging('cfg')
  const psd = join(dir, 'config.psd1')
  writeFileSync(psd, '# 中文\n', 'utf8')

  const { handler: h1 } = makeHandler({ extensions: ['.psd1'] })
  const d1 = await h1({ name: 'write', arguments: { file_path: psd } }, OK_RESULT, async () => ({ kind: 'accept' }))
  assert.match(d1.content[1].text, /\[ps1-bom\]/)

  const file2 = join(dir, 'k.ps1')
  writeFileSync(file2, '# 中文\n', 'utf8')
  const listeners2 = new Map()
  apply(
    {
      on: (event, handler) => {
        listeners2.set(event, handler)
      },
      logger: { info() {}, warn() {}, debug() {} },
    },
    { enabled: false },
  )
  assert.equal(listeners2.has('tools/post-execute'), false, 'enabled: false 时不应注册监听器')
  assert.equal(isBom(file2), false)

  const { handler: h3 } = makeHandler({ exclude: ['cfg'] })
  const file3 = join(dir, 'l.ps1')
  writeFileSync(file3, '# 中文\n', 'utf8')
  const d3 = await h3({ name: 'write', arguments: { file_path: file3 } }, OK_RESULT, async () => ({ kind: 'accept' }))
  assert.equal(d3.content, undefined)
  assert.equal(isBom(file3), false)
})

// ================================================================
// guardNativeErrors（0.2.0）：$ErrorActionPreference='Stop' 下的裸 & 调用
// ================================================================

const STOP_HEAD = "$ErrorActionPreference = 'Stop'\n"

function writePs1(dir, fileName, body) {
  const file = join(dir, fileName)
  writeFileSync(file, body, 'utf8')
  return file
}

const stripBom = (text) => text.replace(/^\uFEFF/, '')

test('G0 isUnguardedNativeLine 判据边界', () => {
  assert.equal(isUnguardedNativeLine('$x = & git status 2>&1'), true)
  assert.equal(isUnguardedNativeLine('  & git status 2>&1'), true)
  assert.equal(isUnguardedNativeLine('@(...) | & git status 2>&1'), true)
  assert.equal(isUnguardedNativeLine('# & git status 2>&1'), false, '注释行')
  assert.equal(isUnguardedNativeLine('$x = & git status'), false, '无 2> 重定向')
  assert.equal(isUnguardedNativeLine('$x = & git status 2>$null'), true, '2>$null 同样会抛，必须命中')
  assert.equal(isUnguardedNativeLine('Write-Output "& git 2>&1"'), false, '& 在引号里')
  assert.equal(isUnguardedNativeLine('$x = & git status 2>&1 # note'), false, '行内带 #')
  assert.equal(isUnguardedNativeLine('$x = & git status 2>&1 |'), false, '续行')
  assert.equal(isUnguardedNativeLine('$x = & git status 2>&1 | ForEach-Object {'), false, '花括号不配平')
  assert.equal(isUnguardedNativeLine('Get-ChildItem 2>&1'), false, '非 & 调用')
})

test('G1 命中：Stop + 裸 `& git ... 2>&1` → 就地包 try/finally 并报行号', () => {
  const dir = staging('g1')
  const file = writePs1(dir, 'a.ps1', STOP_HEAD + '$x = & git -C $repo status 2>&1\nWrite-Output done\n')
  const r = fixNativeErrors(file)
  assert.equal(r.status, 'fixed')
  assert.deepEqual(r.lines, [2])
  assert.deepEqual(r.linesAfter, [3], '改写后 try 在第 3 行')
  const text = readFileSync(file, 'utf8')
  assert.ok(text.startsWith(STOP_HEAD), '原有头部不变')
  assert.match(text, /\$__ps1bomPrevEap = \$ErrorActionPreference; \$ErrorActionPreference = 'Continue'/)
  assert.match(text, /try \{ \$x = & git -C \$repo status 2>&1 \} finally \{ \$ErrorActionPreference = \$__ps1bomPrevEap \}/)
  assert.match(text, /Write-Output done/)
})

test('G2 无 $ErrorActionPreference=Stop → 不改（这个坑只在 Stop 下成立）', () => {
  const dir = staging('g2')
  const file = writePs1(dir, 'b.ps1', '$x = & git status 2>&1\n')
  const before = readFileSync(file, 'utf8')
  assert.equal(fixNativeErrors(file).status, 'none')
  assert.equal(readFileSync(file, 'utf8'), before)
})

test('G3 有 Stop 但调用不带 2>&1 → 不改', () => {
  const file = writePs1(staging('g3'), 'c.ps1', STOP_HEAD + '$x = & git status\n')
  assert.equal(fixNativeErrors(file).status, 'none')
})

test('G4 已包过 try/finally → 幂等，不重复包', () => {
  const body =
    STOP_HEAD +
    "$__prev = $ErrorActionPreference; $ErrorActionPreference = 'Continue'\n" +
    'try { $x = & git status 2>&1 } finally { $ErrorActionPreference = $__prev }\n'
  const file = writePs1(staging('g4'), 'd.ps1', body)
  assert.equal(fixNativeErrors(file).status, 'none')
  assert.equal(readFileSync(file, 'utf8'), body)
})

test('G5 注释行里的示例 → 不改', () => {
  const file = writePs1(staging('g5'), 'e.ps1', STOP_HEAD + '# $x = & git status 2>&1\n')
  assert.equal(fixNativeErrors(file).status, 'none')
})

test('G6 行尾带 # 注释 → 不改（包进去会把 } finally 一起注释掉）', () => {
  const file = writePs1(staging('g6'), 'f.ps1', STOP_HEAD + '$x = & git status 2>&1  # 取状态\n')
  assert.equal(fixNativeErrors(file).status, 'none')
})

test('G7 花括号不配平（跨行块）→ 不改', () => {
  const file = writePs1(staging('g7'), 'g.ps1', STOP_HEAD + '$x = & git status 2>&1 | ForEach-Object {\n  $_\n}\n')
  assert.equal(fixNativeErrors(file).status, 'none')
})

test('G8 非 & 调用（cmdlet）→ 不改', () => {
  const file = writePs1(staging('g8'), 'h.ps1', STOP_HEAD + 'Get-ChildItem 2>&1\n')
  assert.equal(fixNativeErrors(file).status, 'none')
})

test('G9 guardNativeErrors:false → 插件链路完全不动内容', async () => {
  const dir = staging('g9')
  const file = writePs1(dir, 'i.ps1', STOP_HEAD + '$x = & git status 2>&1\n')
  assert.equal(fixNativeErrors(file, false).status, 'skip')

  const { handler } = makeHandler({ guardNativeErrors: false })
  await handler({ name: 'write', arguments: { file_path: file } }, OK_RESULT, async () => ({ kind: 'accept' }))
  assert.equal(stripBom(readFileSync(file, 'utf8')), STOP_HEAD + '$x = & git status 2>&1\n')
})

test('G10 write 落盘后自动降级，并在结果里给出带行号的提示', async () => {
  const dir = staging('g10')
  const file = writePs1(dir, 'j.ps1', STOP_HEAD + '$x = & git status 2>&1\n')
  const { handler } = makeHandler()

  const decision = await handler(
    { name: 'write', arguments: { file_path: file } },
    OK_RESULT,
    async () => ({ kind: 'accept' }),
  )
  assert.equal(decision.kind, 'accept')
  const texts = decision.content.map((c) => c.text).join('\n')
  assert.match(texts, /\[ps1-bom\]/)
  // 行号按改写后的文件计：原第 2 行被拆成「赋值行 + try 行」，try 在改写后的第 3 行
  assert.match(texts, /第 3 行/)
  assert.match(texts, /guardNativeErrors=false/)
  assert.match(stripBom(readFileSync(file, 'utf8')), /try \{ \$x = & git status 2>&1 \} finally/)
})

test('G11 原文件的 CRLF 行尾被保留', () => {
  const dir = staging('g11')
  const file = join(dir, 'k.ps1')
  writeFileSync(file, "$ErrorActionPreference = 'Stop'\r\n$x = & git status 2>&1\r\n", 'utf8')
  assert.equal(fixNativeErrors(file).status, 'fixed')
  const text = readFileSync(file, 'utf8')
  assert.equal((text.match(/\r\n/g) || []).length, (text.match(/\n/g) || []).length, '不应混入裸 LF')
})

test('G12 已带 BOM 的文件改写后 BOM 仍在', () => {
  const dir = staging('g12')
  const file = join(dir, 'l.ps1')
  writeFileSync(file, Buffer.concat([BOM, Buffer.from(STOP_HEAD + '$x = & git status 2>&1\n', 'utf8')]))
  assert.equal(fixNativeErrors(file).status, 'fixed')
  assert.ok(isBom(file))
})

test('G13 多处命中 → 行号全部报出', () => {
  const dir = staging('g13')
  const file = writePs1(dir, 'm.ps1', STOP_HEAD + '$a = & git status 2>&1\n$b = & git log 2>&1\n')
  const r = fixNativeErrors(file)
  assert.equal(r.status, 'fixed')
  assert.deepEqual(r.lines, [2, 3])
  assert.deepEqual(r.linesAfter, [3, 5], '第二处改写后位于第 5 行')
})

test('G14 非 UTF-8 → 不动文件', () => {
  const dir = staging('g14')
  const file = join(dir, 'n.ps1')
  const raw = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a])
  writeFileSync(file, raw)
  assert.equal(fixNativeErrors(file).status, 'not-utf8')
  assert.deepEqual(readFileSync(file), raw)
})

test('G15 缩进保留：块内的调用包裹后缩进不变', () => {
  const dir = staging('g15')
  const body = STOP_HEAD + 'if ($x) {\n    $r = & git status 2>&1\n}\n'
  const file = writePs1(dir, 'o.ps1', body)
  assert.equal(fixNativeErrors(file).status, 'fixed')
  const text = readFileSync(file, 'utf8')
  assert.match(text, /\n {4}\$__ps1bomPrevEap = \$ErrorActionPreference/)
  assert.match(text, /\n {4}try \{ \$r = & git status 2>&1 \} finally/)
})

// ================================================================
// 跨行上下文（发布前修复）：here-string / 未闭合括号续行 / Stop 作用域
// ================================================================

test('G16 here-string 内容行不被当成代码改写', () => {
  const dir = staging('g16')
  const body = STOP_HEAD + '$s = @"\n& git status 2>&1\n"@\nWrite-Output ("STR=" + $s)\n'
  const file = writePs1(dir, 'q.ps1', body)
  assert.equal(fixNativeErrors(file).status, 'none')
  assert.equal(stripBom(readFileSync(file, 'utf8')), body, '文件逐字节不变')
})

test('G17 here-string 结束后的真实调用仍然改写', () => {
  const dir = staging('g17')
  const body = STOP_HEAD + '$s = @"\n& git status 2>&1\n"@\n$x = & git log -1 2>&1\n'
  const file = writePs1(dir, 'r.ps1', body)
  const r = fixNativeErrors(file)
  assert.equal(r.status, 'fixed')
  assert.deepEqual(r.lines, [5], '只改 here-string 之后那一行')
  assert.ok(readFileSync(file, 'utf8').includes('& git status 2>&1'), 'here-string 内容原样保留')
})

test('G18 上一行未闭合 ( 时，续行里的裸调用不改（否则把语法写坏）', () => {
  const dir = staging('g18')
  const body = STOP_HEAD + 'Write-Output -InputObject (\n& git status 2>&1\n)\n'
  const file = writePs1(dir, 's.ps1', body)
  assert.equal(fixNativeErrors(file).status, 'none')
  assert.equal(stripBom(readFileSync(file, 'utf8')), body)
})

test('G19 数组子表达式 @( 跨行时不改（续行上下文一律不碰）', () => {
  const dir = staging('g19')
  const body = STOP_HEAD + '$x = @(\n& git status 2>&1\n)\n'
  const file = writePs1(dir, 't.ps1', body)
  assert.equal(fixNativeErrors(file).status, 'none')
})

test('G20 Stop 作用域按块判定：函数外、函数内 Stop 之前的调用都不改', () => {
  const dir = staging('g20')
  const body =
    "$ErrorActionPreference = 'SilentlyContinue'\n" +
    '& git status 2>&1\n' +
    'function F {\n' +
    "  $ErrorActionPreference = 'Stop'\n" +
    '  & git log -1 2>&1\n' +
    '}\n'
  const file = writePs1(dir, 'u.ps1', body)
  const r = fixNativeErrors(file)
  assert.equal(r.status, 'fixed')
  assert.deepEqual(r.lines, [5], '只改函数 F 内、Stop 之后那一行')
  const text = readFileSync(file, 'utf8')
  assert.ok(text.startsWith("$ErrorActionPreference = 'SilentlyContinue'\n& git status 2>&1\n"), '顶层调用保持原样')
})

test('G21 顶层 Stop 仍覆盖函数定义内部的调用', () => {
  const dir = staging('g21')
  const body = STOP_HEAD + 'function F {\n  & git log -1 2>&1\n}\n'
  const file = writePs1(dir, 'v.ps1', body)
  const r = fixNativeErrors(file)
  assert.equal(r.status, 'fixed')
  assert.deepEqual(r.lines, [3])
})

test('G22 注释里提到 $ErrorActionPreference=Stop 不算（不会触发全文改写）', () => {
  const dir = staging('g22')
  const body = "# $ErrorActionPreference = 'Stop' 是前提\n$x = & git status 2>&1\n"
  const file = writePs1(dir, 'w.ps1', body)
  assert.equal(fixNativeErrors(file).status, 'none')
})

test('G23 原子写：改写后目录里没有临时文件残留', () => {
  const dir = staging('g23')
  const file = writePs1(dir, 'x.ps1', STOP_HEAD + '$x = & git status 2>&1\n')
  assert.equal(fixNativeErrors(file).status, 'fixed')
  const leftovers = readdirSync(dir).filter((name) => name.includes('.ps1bom-'))
  assert.deepEqual(leftovers, [])
})

test('G24 单行 if 与分号多语句仍然正常改写（回归基线）', () => {
  const dir = staging('g24')
  const body = STOP_HEAD + 'if ($true) { & git status 2>&1 }\n& git log -1 2>&1; Write-Output "x"\n'
  const file = writePs1(dir, 'y.ps1', body)
  const r = fixNativeErrors(file)
  assert.equal(r.status, 'fixed')
  assert.deepEqual(r.lines, [2, 3])
})

test('G25 行尾恰为 `"abc@"` 的普通字符串不会被误判成 here-string 起点', () => {
  const dir = staging('g25')
  const body = STOP_HEAD + 'Write-Output "abc@"\n$x = & git status 2>&1\n'
  const file = writePs1(dir, 'z.ps1', body)
  const r = fixNativeErrors(file)
  assert.equal(r.status, 'fixed')
  assert.deepEqual(r.lines, [3], '后续真实调用仍要处理')
})

test('G26 Stop 赋值之前的调用不改（按执行顺序）', () => {
  const dir = staging('g26')
  const body =
    "$ErrorActionPreference = 'SilentlyContinue'\n" +
    '& git status 2>&1\n' +
    "$ErrorActionPreference = 'Stop'\n" +
    '& git log -1 2>&1\n'
  const file = writePs1(dir, 'zz.ps1', body)
  const r = fixNativeErrors(file)
  assert.equal(r.status, 'fixed')
  assert.deepEqual(r.lines, [4], '只改 Stop 之后那一行')
})

test('apply_patch 补丁解析：Add / Update / Move 的目标路径，跳过删除与带 Move 的旧路径', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: new.ps1',
    '+Write-Output 1',
    '*** Update File: old.ps1',
    '*** Move to: moved.ps1',
    '@@',
    '-x',
    '+y',
    '*** Update File: plain.ps1',
    '@@',
    '-a',
    '+b',
    '*** Delete File: gone.ps1',
    '*** End Patch',
  ].join('\n')
  assert.deepEqual(getApplyPatchFiles(patch), ['new.ps1', 'moved.ps1', 'plain.ps1'])
  assert.deepEqual(getCandidateFiles('apply_patch', { input: patch }), ['new.ps1', 'moved.ps1', 'plain.ps1'])
  assert.deepEqual(getApplyPatchFiles(''), [])
  assert.deepEqual(getApplyPatchFiles(undefined), [])
  assert.deepEqual(getCandidateFiles('write', { file_path: 'x.ps1' }), ['x.ps1'])
})

test('normalizeConfig 缺省：apply_patch 也在默认工具里', () => {
  assert.ok(normalizeConfig({}).toolNames.has('apply_patch'))
})

test('P1 apply_patch（相对路径）→ 按会话工作目录解析并补 BOM，提示写进结果', async () => {
  const dir = staging('p1')
  const file = join(dir, 'a.ps1')
  writeFileSync(file, '# 中文\n', 'utf8')
  const { handler } = makeHandler()
  const patch = '*** Begin Patch\n*** Update File: a.ps1\n@@\n-# 中文\n+# 中文\n*** End Patch'
  const decision = await handler(
    { name: 'apply_patch', arguments: { input: patch }, agent: { session: { header: { cwd: dir } } } },
    OK_RESULT,
    async () => ({ kind: 'accept' }),
  )
  assert.equal(decision.kind, 'accept')
  assert.ok(isBom(file), 'apply_patch 的目标 .ps1 应已补 BOM')
  assert.ok(decision.content.some((block) => typeof block.text === 'string' && block.text.includes('[ps1-bom]') && block.text.includes('a.ps1')))
})

test('P2 apply_patch 一次改多个文件：只处理 .ps1，非匹配扩展名不动，next 只调一次', async () => {
  const dir = staging('p2')
  const ps1 = join(dir, 'b.ps1')
  const txt = join(dir, 'c.txt')
  writeFileSync(ps1, '# 中文\n', 'utf8')
  writeFileSync(txt, '中文\n', 'utf8')
  const { handler } = makeHandler()
  const patch = [
    '*** Begin Patch',
    '*** Update File: b.ps1',
    '@@',
    '-# 中文',
    '+# 中文',
    '*** Update File: c.txt',
    '@@',
    '-中文',
    '+中文',
    '*** End Patch',
  ].join('\n')
  let nextCalls = 0
  const decision = await handler(
    { name: 'apply_patch', arguments: { input: patch }, agent: { session: { header: { cwd: dir } } } },
    OK_RESULT,
    async () => {
      nextCalls++
      return { kind: 'accept' }
    },
  )
  assert.equal(nextCalls, 1)
  assert.ok(isBom(ps1))
  assert.equal(isBom(txt), false)
  assert.match(decision.content.at(-1).text, /b\.ps1/)
})

test('P3 tools 配置不含 apply_patch → 不改', async () => {
  const dir = staging('p3')
  const file = join(dir, 'd.ps1')
  writeFileSync(file, '# 中文\n', 'utf8')
  const { handler } = makeHandler({ tools: ['write', 'edit'] })
  const upstream = { kind: 'accept' }
  const decision = await handler(
    {
      name: 'apply_patch',
      arguments: { input: '*** Begin Patch\n*** Update File: d.ps1\n@@\n-x\n+y\n*** End Patch' },
      agent: { session: { header: { cwd: dir } } },
    },
    OK_RESULT,
    async () => upstream,
  )
  assert.equal(decision, upstream)
  assert.equal(isBom(file), false)
})
