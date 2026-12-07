/**
 * Exercise the plugin's real apply() against a mock Cordis context, following
 * the Host's real ordering: `turn/start` is appended before `agent/pre-step`
 * fires (`dsh-agent-loop/src/agent.ts:342` precedes `:353`), so a snapshot
 * taken in pre-step always belongs to the Turn the log currently ends on.
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'

const pluginUrl = 'file:///E:/deepseekharness/dshlocal/one-step-rewind/index.js'
const work = path.join(os.tmpdir(), 'osr-mock-work')
const stateDir = path.join(os.tmpdir(), 'one-step-rewind')

let failures = 0
function check(label, condition, detail = '') {
  const mark = condition ? 'PASS' : 'FAIL'
  if (!condition) failures += 1
  console.log(`  [${mark}] ${label}${detail ? ` :: ${detail}` : ''}`)
}

/** Minimal subprocess service that spawns git the way the plugin expects. */
const subprocess = {
  spawn(spec) {
    const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env: spec.env })
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stderr.on('data', (chunk) => { err += chunk })
    const done = new Promise((resolve) => { child.on('close', (code) => resolve({ exitCode: code, signal: null })) })
    return {
      collected: {
        stdout: { readFrom: () => ({ text: out, nextOffset: out.length, lossy: false }) },
        stderr: { readFrom: () => ({ text: err, nextOffset: err.length, lossy: false }) },
      },
      done,
      terminate() { child.kill() },
      waitForExit: async () => true,
    }
  },
}

/** The Session log the plugin will observe; mutated as turns run. */
const events = []
let seq = 0
function push(type, data, extra = {}) {
  events.push({ type, seq: seq++, time: 1000 + seq, data, ...extra })
}

/** Append one completed Turn to the log. */
function completeTurn(turn, text) {
  push('turn/start', { turn })
  push('user/message', {
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
    id: `m${turn}`,
  }, { surfaceOp: 'append' })
  push('assistant/message', {
    turn,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    stream: [],
  }, { surfaceOp: 'append' })
  push('turn/end', { turn, reason: { kind: 'completed' } })
}

const sessionId = 'mock-session-1'
const registered = { commands: [], listeners: {} }

const ctx = {
  logger: { warn: (msg) => { console.log('   (plugin warn) ' + msg) } },
  subprocess,
  sessions: {
    get: (id) => (id === sessionId ? { id, header: { cwd: work, isSeeded: false }, firstLiveSeq: 0 } : undefined),
  },
  commands: {
    register(definition) {
      registered.commands.push(definition)
      return () => {}
    },
  },
  sessionQuery: {
    async observeSession() {
      return {
        header: { id: sessionId, cwd: work, isSeeded: false },
        inheritedEventCount: 0,
        events: events.slice(),
        [Symbol.dispose]() {},
      }
    },
  },
  sessionController: {
    async fork(request) {
      registered.forked = request
      return { sessionId: 'mock-child-session' }
    },
    async create(request) {
      registered.created = request
      return { sessionId: 'mock-child-session' }
    },
  },
  workspaceRegistry: {
    async archiveSession(id) { registered.archived = id },
  },
  effect(factory) {
    const generator = factory()
    let step = generator.next()
    while (!step.done) step = generator.next()
    return () => {}
  },
  on(name, listener) {
    registered.listeners[name] = listener
    return () => {}
  },
}

async function main() {
  await fsp.rm(work, { recursive: true, force: true })
  await fsp.mkdir(work, { recursive: true })
  await fsp.writeFile(path.join(work, 'keep.txt'), 'original content')
  await fsp.writeFile(path.join(work, 'doomed.txt'), 'delete me')
  await fsp.writeFile(path.join(work, '.gitignore'), 'ignored-dir/\n')

  const mod = await import(pluginUrl)
  console.log('\n1. apply() wiring')
  mod.apply(ctx)
  check('agent/pre-step listener registered', typeof registered.listeners['agent/pre-step'] === 'function')
  check('agent/disposed listener registered', typeof registered.listeners['agent/disposed'] === 'function')
  check('/rewind command registered', registered.commands.some((c) => c.name === 'rewind'))

  const preStep = registered.listeners['agent/pre-step']
  const command = registered.commands.find((c) => c.name === 'rewind')
  const agent = { id: sessionId }
  const invocation = { agent, rawInput: '', signal: undefined, commandId: 'c1', attachments: [] }
  const next = async () => ({ kind: 'enter', messages: [] })

  console.log('\n2. turn 1 runs to completion with no rewind point yet')
  completeTurn(1, 'first message')
  const noPoint = await command.handler(invocation)
  check('refuses before any snapshot', noPoint.kind === 'error', noPoint.text.slice(0, 30))

  console.log('\n3. turn 2 opens: Host appends turn/start, then pre-step snapshots')
  push('turn/start', { turn: 2 })
  // turn/start exists in the log now, but turn 2 has no turn/end yet.
  const running = await command.handler(invocation)
  check('refuses while the turn runs', running.kind === 'error' && running.text.includes('Esc'), running.text.slice(0, 30))

  const decision = await preStep({ agent, turn: 2, step: 1, signal: undefined }, next)
  check('waterfall still reaches next()', decision.kind === 'enter')
  check('shadow repo created', await fsp.access(stateDir).then(() => true, () => false))

  console.log('\n4. turn 2 does work: edit, create, delete, and a gitignored file')
  await fsp.writeFile(path.join(work, 'keep.txt'), 'CHANGED BY TURN')
  await fsp.writeFile(path.join(work, 'created.txt'), 'new')
  await fsp.rm(path.join(work, 'doomed.txt'))
  await fsp.mkdir(path.join(work, 'ignored-dir'), { recursive: true })
  await fsp.writeFile(path.join(work, 'ignored-dir', 'x.txt'), 'ignored content')

  console.log('\n5. turn 2 closes, then the preview lists what will be restored')
  push('user/message', {
    role: 'user',
    content: [{ type: 'text', text: 'second message' }],
    source: { kind: 'user' },
    id: 'm2',
  }, { surfaceOp: 'append' })
  push('turn/end', { turn: 2, reason: { kind: 'completed' } })

  const preview = await command.handler(invocation)
  check('preview succeeds', preview.kind === 'success', preview.text.split('\n')[0])
  check('preview names turn 2', preview.text.includes('第 2 轮'))
  check('preview lists the modified file', preview.text.includes('keep.txt'))
  check('preview lists the deleted file', preview.text.includes('doomed.txt'))
  check('preview lists the created file', preview.text.includes('created.txt'))
  check('preview warns about external edits', preview.text.includes('⚠️'), 'files touched after the turn closed')
  check('preview asks for confirm', preview.text.includes('/rewind confirm'))

  console.log('\n6. confirm performs the rewind')
  const confirmed = await command.handler({ ...invocation, rawInput: 'confirm' })
  check('confirm succeeds', confirmed.kind === 'success', confirmed.text.split('\n')[0])
  check('modified file restored', (await fsp.readFile(path.join(work, 'keep.txt'), 'utf8')) === 'original content')
  check('deleted file restored', await fsp.access(path.join(work, 'doomed.txt')).then(() => true, () => false))
  check('created file removed', !(await fsp.access(path.join(work, 'created.txt')).then(() => true, () => false)))
  check('gitignored content untouched', await fsp.access(path.join(work, 'ignored-dir', 'x.txt')).then(() => true, () => false))
  check('fork used a boundary', registered.forked !== undefined, JSON.stringify(registered.forked))
  check('source session archived', registered.archived === sessionId)
  check('result returns the original text', confirmed.text.includes('second message'))
  check('result states the one-step rule', confirmed.text.includes('重新发消息'))

  console.log('\n7. state is cleared after a rewind')
  const cleared = !(await fsp.access(path.join(stateDir, 'mock-session-1')).then(() => true, () => false))
  check('shadow repo removed', cleared)

  await fsp.rm(work, { recursive: true, force: true }).catch(() => {})
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exitCode = failures === 0 ? 0 : 1
}

await main()
