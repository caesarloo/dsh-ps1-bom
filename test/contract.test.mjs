// 契约测试：假 ctx 捕获 `tools/post-execute` 监听器，直接喂宿主会用到的四种决策形态。
// 关键用例外：兜底 decision 是 `{ kind: 'accept' }`（无 content），提示必须能基于
// `result.content` 发出去——上一版只认 `downstream.content`，提示被静默吞掉。
// 运行：node test/contract.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { apply, ensureBom, getFileArg, name as pluginName, normalizeConfig } from '../dist/index.js'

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
