/**
 * One-step rewind: roll a Session's last turn — both its conversation history
 * and the workspace files that turn changed — back to the moment before that
 * turn started.
 *
 * The conversation half rides the shipped session controller's fork (an exact
 * inclusive event prefix becomes an independent Session). The file half rides a
 * shadow git repository that lives outside the project: `GIT_DIR` points into
 * the temporary directory and `GIT_WORK_TREE` at the Session's working
 * directory, so the project's own repository — or its absence — is never
 * touched.
 *
 * The one-step limit needs no bookkeeping. A Session may rewind only a Turn it
 * started itself, meaning a `turn/start` at or beyond its `inheritedEventCount`.
 * A forked child inherits every earlier Turn, so immediately after a rewind it
 * has no own Turn and cannot rewind again. Sending a new message starts a new
 * own Turn and restores the ability.
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

/** Services this bundle needs; without them the plugin stays inactive. */
export const inject = [
  'sessions',
  'agentLoop',
  'commands',
  'subprocess',
  'sessionQuery',
  'sessionController',
  'workspaceRegistry',
  'userQuestions',
]

/** A snapshot slower than this is abandoned, and that Turn becomes non-rewindable. */
const SNAPSHOT_TIMEOUT_MS = 20_000
/** How long a rewind may wait for the user's confirmation. */
const CONFIRM_TIMEOUT_MS = 300_000
/** Archived rewind sources older than this are deleted automatically. */
const ARCHIVE_RETENTION_MS = 3 * 24 * 60 * 60 * 1000
/** How often the retention sweep runs. */
const RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000
/** Paths never snapshotted: dependencies, build output, and VCS data. */
const BUILTIN_EXCLUDES = [
  '.git/',
  'node_modules/',
  'bower_components/',
  '.venv/',
  'venv/',
  '__pycache__/',
  'dist/',
  'build/',
  'target/',
  'out/',
  '.next/',
  '.nuxt/',
  '.svelte-kit/',
  '.cache/',
  '.turbo/',
  '.parcel-cache/',
  'coverage/',
  '.pytest_cache/',
  '.mypy_cache/',
  '.DS_Store',
]

/**
 * Root for every shadow repository and the retention register.
 * @returns {string} an absolute temporary directory.
 */
function stateRoot() {
  return path.join(os.tmpdir(), 'one-step-rewind')
}

/**
 * Registry of Sessions archived by a rewind, with the time they were archived.
 * @returns {string} the register's absolute path.
 */
function retentionFile() {
  return path.join(stateRoot(), 'rewound.json')
}

/**
 * Escape a Session id for use as a directory name.
 * @param {string} sessionId - Session identity.
 * @returns {string} a filesystem-safe segment.
 */
function sidSegment(sessionId) {
  return String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')
}

/**
 * Run one git command for a shadow repository.
 * @param {object} ctx - plugin context carrying `subprocess`.
 * @param {readonly string[]} args - git arguments, without the program name.
 * @param {{ gitDir: string, workTree: string, signal?: AbortSignal }} wiring - repository wiring.
 * @returns {Promise<{ code: number|null, out: string, err: string }>} the exit facts.
 */
async function git(ctx, args, wiring) {
  const handle = ctx.subprocess.spawn({
    argv: ['git', ...args],
    cwd: wiring.workTree,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: 8 * 1024 * 1024 },
      stderr: { maxBytes: 1024 * 1024 },
    },
    graceMs: 2_000,
    signal: wiring.signal,
    env: {
      ...process.env,
      GIT_DIR: wiring.gitDir,
      GIT_WORK_TREE: wiring.workTree,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'one-step-rewind',
      GIT_AUTHOR_EMAIL: 'rewind@localhost',
      GIT_COMMITTER_NAME: 'one-step-rewind',
      GIT_COMMITTER_EMAIL: 'rewind@localhost',
    },
  })
  const outcome = await handle.done
  return {
    code: outcome.exitCode,
    out: handle.collected.stdout?.readFrom(0).text ?? '',
    err: handle.collected.stderr?.readFrom(0).text ?? '',
  }
}

/**
 * Read one Session's durable events without resuming or mutating it.
 * @param {object} ctx - plugin context.
 * @param {string} sessionId - Session identity.
 * @returns {Promise<{ header: object, inheritedEventCount: number, events: readonly object[] }>} the log.
 */
async function readLog(ctx, sessionId) {
  const observation = await ctx.sessionQuery.observeSession(sessionId, { projectionMode: 'none' })
  try {
    return {
      header: observation.header,
      inheritedEventCount: Number(observation.inheritedEventCount),
      events: observation.events,
    }
  } finally {
    try {
      if (typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
    } catch {
      // An already released observation needs no recovery.
    }
  }
}

/**
 * Locate the last Turn this Session started itself.
 * @param {{ inheritedEventCount: number, events: readonly object[] }} log - the Session log.
 * @returns {{ startSeq: number, endSeq: number|null, turn: number, endTime?: number }|null} the Turn.
 */
function lastOwnTurn(log) {
  const inherited = log.inheritedEventCount
  let found = null
  for (const event of log.events) {
    if (event.type === 'turn/start' && event.seq >= inherited) {
      found = { startSeq: event.seq, endSeq: null, turn: event.data?.turn ?? 0 }
    } else if (found !== null && event.type === 'turn/end' && found.endSeq === null) {
      found.endSeq = event.seq
      found.endTime = event.time
    }
  }
  return found
}

/**
 * Create the shadow repository for one working directory when it is absent.
 * @param {object} ctx - plugin context.
 * @param {string} sessionId - Session identity.
 * @param {string} cwd - the Session's working directory.
 * @param {AbortSignal|undefined} signal - cancellation.
 * @returns {Promise<{ gitDir: string, workTree: string, signal?: AbortSignal }>} repository wiring.
 */
async function ensureRepo(ctx, sessionId, cwd, signal) {
  const gitDir = path.join(stateRoot(), sidSegment(sessionId), 'git')
  const wiring = { gitDir, workTree: cwd, signal }
  await fsp.mkdir(path.join(gitDir, 'info'), { recursive: true })

  const excludes = [...BUILTIN_EXCLUDES]
  try {
    const raw = await fsp.readFile(path.join(cwd, '.gitignore'), 'utf8')
    excludes.push(...raw.split(/\r?\n/).filter(line => line.length > 0 && !line.startsWith('#')))
  } catch {
    // A project without its own ignore file is a normal case.
  }
  await fsp.writeFile(path.join(gitDir, 'info', 'exclude'), `${excludes.join('\n')}\n`, 'utf8')

  let initialized = true
  try {
    await fsp.access(path.join(gitDir, 'HEAD'))
  } catch {
    initialized = false
  }
  if (!initialized) {
    const init = await git(ctx, ['init', '--quiet'], wiring)
    if (init.code !== 0) throw new Error(`git init failed: ${init.err.trim()}`)
    // Line-ending rewriting would corrupt byte fidelity on restore.
    await git(ctx, ['config', 'core.autocrlf', 'false'], wiring)
    await git(ctx, ['config', 'core.safecrlf', 'false'], wiring)
  }
  return wiring
}

/**
 * Commit the current working tree and return the commit identity.
 * @param {object} ctx - plugin context.
 * @param {{ gitDir: string, workTree: string, signal?: AbortSignal }} wiring - repository wiring.
 * @param {string} message - commit message.
 * @returns {Promise<string>} the created commit hash.
 */
async function commitTree(ctx, wiring, message) {
  const add = await git(ctx, ['add', '-A'], wiring)
  if (add.code !== 0) throw new Error(`git add failed: ${add.err.trim()}`)
  const commit = await git(ctx, ['commit', '--quiet', '--allow-empty', '-m', message], wiring)
  if (commit.code !== 0) throw new Error(`git commit failed: ${commit.err.trim()}`)
  const rev = await git(ctx, ['rev-parse', 'HEAD'], wiring)
  if (rev.code !== 0) throw new Error(`git rev-parse failed: ${rev.err.trim()}`)
  return rev.out.trim()
}

/**
 * List the paths and statuses that differ between two commits.
 * @param {object} ctx - plugin context.
 * @param {{ gitDir: string, workTree: string, signal?: AbortSignal }} wiring - repository wiring.
 * @param {string} from - the earlier commit.
 * @param {string} to - the later commit.
 * @returns {Promise<Array<{ code: string, path: string }>>} changed entries.
 */
async function diffEntries(ctx, wiring, from, to) {
  const diff = await git(ctx, ['diff', '--name-status', '-z', '--find-renames', from, to], wiring)
  if (diff.code !== 0) throw new Error(`git diff failed: ${diff.err.trim()}`)
  const parts = diff.out.split('\0').filter(part => part.length > 0)
  const entries = []
  for (let index = 0; index < parts.length; index += 1) {
    const code = parts[index]
    const first = parts[index + 1]
    if (first === undefined) break
    if (code.startsWith('R') || code.startsWith('C')) {
      const second = parts[index + 2]
      entries.push({ code: code.slice(0, 1), path: `${first} -> ${second ?? '?'}` })
      index += 2
      continue
    }
    entries.push({ code: code.slice(0, 1), path: first })
    index += 1
  }
  return entries
}

/**
 * Forget one Session's shadow repository.
 * @param {string} sessionId - Session identity.
 * @returns {Promise<void>} resolution after best-effort removal.
 */
async function dropSessionState(sessionId) {
  await fsp.rm(path.join(stateRoot(), sidSegment(sessionId)), { recursive: true, force: true })
}

/**
 * Read the retention register.
 * @returns {Promise<Record<string, number>>} archived Session ids mapped to archive time.
 */
async function readRetention() {
  try {
    const raw = await fsp.readFile(retentionFile(), 'utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Write the retention register.
 * @param {Record<string, number>} register - archived Session ids mapped to archive time.
 * @returns {Promise<void>} resolution after the write.
 */
async function writeRetention(register) {
  await fsp.mkdir(stateRoot(), { recursive: true })
  await fsp.writeFile(retentionFile(), JSON.stringify(register), 'utf8')
}

/**
 * Render one Turn's user text for the manual re-send hand-off.
 * @param {readonly object[]} events - the Session log.
 * @param {number} startSeq - the Turn's `turn/start` sequence.
 * @returns {string} the plain text the user sent.
 */
function turnUserText(events, startSeq) {
  const parts = []
  for (const event of events) {
    if (event.seq < startSeq) continue
    if (event.type !== 'user/message') continue
    if (event.surfaceOp !== undefined && event.surfaceOp !== 'append') continue
    const text = (event.data?.content ?? [])
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('\n')
      .trim()
    if (text.length > 0) parts.push(text)
  }
  return parts.join('\n\n').trim()
}

/**
 * Build the host half of the one-step rewind bundle.
 * @param {object} ctx - the Cordis context.
 */
export function apply(ctx) {
  /** sessionId -> the snapshot taken before that Session's current Turn. */
  const snapshots = new Map()

  /**
   * Snapshot the working tree before a Turn first touches it.
   *
   * A Session can open and discard a Turn without spending a model call, so
   * one user message may produce several `turn/start` events before the real
   * work begins. The snapshot must therefore be the state at the FIRST step of
   * the exchange: once a Turn has closed, the next `turn/start` refreshes it.
   * @param {object} payload - the pre-step payload.
   * @returns {Promise<void>} resolution once recorded or deliberately skipped.
   */
  async function recordSnapshot(payload) {
    const { agent, turn, step, signal } = payload
    if (step > 1) return

    // A snapshot taken after the exchange began already contains that
    // exchange's work. A snapshot whose Turn has since closed describes the
    // next exchange's starting point, so a new pre-step replaces it.
    const held = snapshots.get(agent.id)
    if (held !== undefined && held.closed !== true) return

    const session = ctx.sessions.get(agent.id)
    if (session === undefined) return
    const header = session.header
    if (header.origin === 'subagent') return
    const cwd = header.cwd
    if (cwd === undefined) return

    const deadline = AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS)
    const budget = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
    try {
      const wiring = await ensureRepo(ctx, agent.id, cwd, budget)
      const commit = await commitTree(ctx, wiring, `before turn ${turn}`)
      snapshots.set(agent.id, { turn, commit, gitDir: wiring.gitDir, workTree: cwd, closed: false })
    } catch {
      // A refused snapshot only makes this Turn non-rewindable; it must never
      // delay or fail the model request.
    }
  }

  /**
   * Work out everything a rewind of the Session's last Turn would need.
   * @param {string} sessionId - Session identity.
   * @returns {Promise<object>} the plan, or a refusal carrying a reason.
   */
  async function buildPlan(sessionId) {
    const log = await readLog(ctx, sessionId)
    const turn = lastOwnTurn(log)
    if (turn === null) return { ok: false, reason: 'no-own-turn' }
    if (turn.endSeq === null) return { ok: false, reason: 'turn-running' }

    const snapshot = snapshots.get(sessionId)
    // The newest snapshot is the state just before the Turn now being closed.
    // A Session may open and discard a Turn without spending a model call (the
    // loop closes an empty first step), so Turn numbers are not comparable
    // across snapshots; only recency is.
    if (snapshot === undefined) {
      return { ok: false, reason: 'no-snapshot' }
    }

    const wiring = { gitDir: snapshot.gitDir, workTree: snapshot.workTree }
    // Commit the present so the tree can be restored to it if any later step fails.
    const rewindCommit = await commitTree(ctx, wiring, `rewind point for turn ${turn.turn}`)
    const entries = await diffEntries(ctx, wiring, snapshot.commit, rewindCommit)

    // A file touched after the Turn closed was changed by someone else: the
    // rewind will overwrite that work, so it must be called out first.
    const endedAt = turn.endTime ?? 0
    const conflicts = []
    for (const entry of entries) {
      const target = entry.path.includes(' -> ') ? entry.path.split(' -> ')[1] : entry.path
      try {
        const stat = await fsp.stat(path.join(snapshot.workTree, target))
        if (stat.mtimeMs > endedAt) conflicts.push(entry.path)
      } catch {
        // A path that no longer exists cannot be an external edit.
      }
    }

    return {
      ok: true,
      turn: turn.turn,
      boundary: turn.startSeq - 1,
      cwd: snapshot.workTree,
      gitDir: snapshot.gitDir,
      beforeCommit: snapshot.commit,
      rewindCommit,
      entries,
      conflicts,
      userText: turnUserText(log.events, turn.startSeq),
      createdAt: Date.now(),
    }
  }

  /**
   * Put the working tree back exactly as the failed rewind found it.
   * @param {object} plan - the plan being abandoned.
   * @returns {Promise<void>} resolution after restoration.
   */
  async function abandon(plan) {
    const wiring = { gitDir: plan.gitDir, workTree: plan.cwd }
    await git(ctx, ['reset', '--hard', plan.rewindCommit], wiring)
    await git(ctx, ['clean', '-fd'], wiring)
  }

  /**
   * Execute one approved plan: files first, conversation last.
   *
   * The child Session is opened before the source is archived, so the archive
   * never clears the window the user is looking at.
   * @param {string} sessionId - Session identity.
   * @param {object} plan - the plan built by {@link buildPlan}.
   * @returns {Promise<{ ok: boolean, text: string }>} the command result.
   */
  async function execute(sessionId, plan) {
    const wiring = { gitDir: plan.gitDir, workTree: plan.cwd }

    const restore = await git(ctx, ['reset', '--hard', plan.beforeCommit], wiring)
    if (restore.code !== 0) {
      await abandon(plan)
      return { ok: false, text: `撤回失败：还原文件出错，已把文件恢复到撤回前状态。\n${restore.err.trim()}` }
    }
    const clean = await git(ctx, ['clean', '-fd'], wiring)
    if (clean.code !== 0) {
      await abandon(plan)
      return { ok: false, text: `撤回失败：清理新增文件出错，已把文件恢复到撤回前状态。\n${clean.err.trim()}` }
    }

    let childId
    try {
      if (plan.boundary < 0) {
        const created = await ctx.sessionController.create({ cwd: plan.cwd })
        childId = String(created.sessionId)
      } else {
        const forked = await ctx.sessionController.fork({ sessionId, atSeq: plan.boundary })
        childId = String(forked.sessionId)
      }
    } catch (error) {
      await abandon(plan)
      return {
        ok: false,
        text: `撤回失败：新会话创建失败，已把文件恢复到撤回前状态，对话没有改动。\n${String(error)}`,
      }
    }

    // Archiving the open Session clears the conversation view, so the window
    // must already be showing the child when it lands. The command result
    // reaches the Client first; the archive follows on a later tick.
    let archived = true
    const archiveSource = async () => {
      try {
        await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
        const register = await readRetention()
        register[String(sessionId)] = Date.now()
        await writeRetention(register)
      } catch {
        archived = false
      }
      snapshots.delete(sessionId)
      await dropSessionState(sessionId).catch(() => {})
    }
    setTimeout(() => { void archiveSource().catch(() => {}) }, 750)

    return {
      ok: true,
      childId,
      text: [
        `已撤回第 ${plan.turn} 轮：对话与 ${plan.entries.length} 个文件回到该轮之前。`,
        archived
          ? '原来的对话已从侧栏隐藏，3 天后自动删除。'
          : '原来的对话归档失败，它仍保留在工作区中。',
        '',
        '撤回需要重新发消息才会再次可用。',
        '未覆盖：已调度任务、已建目标、子代理产出、已发出的外部请求。',
        '',
        '该轮的原始内容：',
        '-----',
        plan.userText.length > 0 ? plan.userText : '（该轮没有文本内容）',
        '-----',
        '',
        `rewind-child:${childId}`,
      ].join('\n'),
    }
  }

  /**
   * Report why a rewind is refused, in the user's language.
   * @param {string} reason - the refusal code.
   * @returns {string} the explanation.
   */
  function refusalText(reason) {
    switch (reason) {
      case 'no-own-turn':
        return '这个对话没有可撤回的回合：它只剩从上一段继承来的历史。发一条新消息后即可再次撤回。'
      case 'turn-running':
        return '最后一轮还在运行。请先按 Esc 打断，再撤回。'
      case 'no-snapshot':
        return '这一轮没有可用的文件快照（超时或创建失败），无法保证文件也随之回滚，因此不提供撤回。'
      default:
        return '当前无法撤回。'
    }
  }

  /**
   * Ask the user to confirm a plan in a native question dialog.
   * @param {object} agent - the invoking agent.
   * @param {object} plan - the plan to confirm.
   * @param {AbortSignal|undefined} signal - caller cancellation.
   * @returns {Promise<boolean>} whether the user approved.
   */
  async function confirmPlan(agent, plan, signal) {
    // The dialog renders `question` as one line and `detail` as the body, so
    // the file list belongs in the body or it is invisible.
    const files = plan.entries.length === 0
      ? '这一轮没有改动工作区文件。'
      : [
        '将要还原的文件：',
        ...plan.entries.map(entry => `${entry.code}  ${entry.path}`),
      ].join('\n')
    const conflicts = plan.conflicts.length === 0
      ? ''
      : `\n\n⚠️ 这些文件在该轮结束后又被改过，撤回会覆盖后来的修改：\n${plan.conflicts.map(item => `!  ${item}`).join('\n')}`

    let answer
    try {
      answer = await ctx.userQuestions.ask({
        agent,
        signal,
        questions: [{
          id: 'confirm',
          header: '撤回确认',
          question: `撤回第 ${plan.turn} 轮并还原它改动的文件？`,
          detail: `${files}${conflicts}\n\n未覆盖：已调度任务、已建目标、子代理产出、已发出的外部请求。`,
          options: [
            { label: '确认撤回', description: '还原文件并回到这一轮之前' },
            { label: '取消', description: '不做任何改动' },
          ],
          intent: {
            kind: 'approval',
            approve: '确认撤回',
            reject: '取消',
          },
        }],
      })
    } catch {
      return false
    }

    const chosen = answer?.answers?.[0]?.selected?.[0]
    return chosen === '确认撤回'
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      await recordSnapshot(payload)
    } catch {
      // Never block the request on snapshot bookkeeping.
    }
    return next()
  }, { global: true })

  // A closed Turn ends the exchange the held snapshot describes. The snapshot
  // stays available for a rewind of that Turn, and the next exchange replaces
  // it: `awaitingSnapshot` marks that the next pre-step must take a new one.
  ctx.on('session/event', (session, event) => {
    if (event === undefined || event.type !== 'turn/end') return
    const key = String(session.id)
    const held = snapshots.get(key)
    if (held !== undefined) held.closed = true
  }, { global: true })

  ctx.on('agent/disposed', ({ agent }) => {
    snapshots.delete(agent.id)
    void dropSessionState(agent.id).catch(() => {})
  }, { global: true })

  // Retention sweep: archived rewind sources are removed once their window
  // elapses. DSH ships no delete API for a stored Session, so this removes the
  // Session's own log directory — the only durable artifact it owns — and
  // leaves the search index to reconcile on its next pass.
  ctx.effect(() => {
    let running = false

    /**
     * Locate one archived Session's log directory under the storage root.
     * @param {string} sessionId - Session identity.
     * @param {string} cwd - the Session's recorded working directory.
     * @returns {Promise<string|undefined>} the directory to remove.
     */
    const locate = async (sessionId, cwd) => {
      const roots = [
        process.env.DSH_HOME === undefined ? undefined : path.join(process.env.DSH_HOME, 'sessions'),
        path.join(os.homedir(), '.dsh', 'sessions'),
      ].filter(root => root !== undefined)
      for (const root of roots) {
        let projects
        try {
          projects = await fsp.readdir(root, { withFileTypes: true })
        } catch {
          continue
        }
        for (const project of projects) {
          if (!project.isDirectory()) continue
          const candidate = path.join(root, project.name, sidSegment(sessionId))
          try {
            await fsp.access(candidate)
            return candidate
          } catch {
            // Not this project's directory.
          }
        }
      }
      return undefined
    }

    const sweep = async () => {
      if (running) return
      running = true
      try {
        const register = await readRetention()
        const now = Date.now()
        let changed = false
        for (const [sessionId, archivedAt] of Object.entries(register)) {
          if (typeof archivedAt !== 'number' || now - archivedAt < ARCHIVE_RETENTION_MS) continue
          // A live Session still owns its log; never remove it underneath one.
          if (ctx.sessions.get(sessionId) !== undefined) continue
          try {
            const directory = await locate(sessionId)
            if (directory !== undefined) await fsp.rm(directory, { recursive: true, force: true })
            delete register[sessionId]
            changed = true
          } catch {
            // A refused deletion is retried on the next sweep.
          }
        }
        if (changed) await writeRetention(register)
      } catch {
        // Retention is best effort; a failure must never surface to a user.
      } finally {
        running = false
      }
    }
    void sweep()
    const timer = setInterval(() => { void sweep() }, RETENTION_INTERVAL_MS)
    if (typeof timer.unref === 'function') timer.unref()
    return () => { clearInterval(timer) }
  }, 'one-step-rewind retention')

  ctx.commands.register({
    name: 'rewind',
    description: '撤回最后一轮：对话与该轮改动的文件一起回到该轮之前（每次仅一步）',
    handler: async (invocation) => {
      const sessionId = String(invocation.agent.id)

      let plan
      try {
        plan = await buildPlan(sessionId)
      } catch (error) {
        return { kind: 'error', text: `撤回预检失败：${String(error)}` }
      }
      if (!plan.ok) return { kind: 'error', text: refusalText(plan.reason) }

      const approved = await confirmPlan(invocation.agent, plan, invocation.signal)
      if (!approved) return { kind: 'success', text: '已取消撤回，未做任何改动。' }

      const result = await execute(sessionId, plan)
      return result.ok ? { kind: 'success', text: result.text } : { kind: 'error', text: result.text }
    },
  })
}
