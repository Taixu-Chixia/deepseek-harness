import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import semver from 'semver'
import { withFileLock, writeFileAtomic } from '../../packages/util/atomic-write/src/index.ts'
import { carryLocalSettings, copyDeploymentHome, enableBundles, inspectCandidate, run, sourceFingerprint, stageCandidate, verifyCandidate } from './candidate.mjs'
import { checkRelease, readOptionalBundles } from './releases.mjs'

const channel = 'local-dsh-upgrade'
const manifestPath = 'packages/util/official-bundles/src/bundles.ts'
const defaultBundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']

export function updateDirectory(source) {
  if (process.env.DSH_LOCAL_UPGRADE_DIR) return resolve(process.env.DSH_LOCAL_UPGRADE_DIR)
  if (process.platform !== 'win32') return join(source, '.cache', 'launch-upgrade')
  const key = createHash('sha256').update(source.toLowerCase()).digest('hex').slice(0, 12)
  return join(parse(source).root, 'env', 'deepseek-harness', 'upgrade', key)
}

export async function loadDeployment(source, directory) {
  const initial = { checkout: resolve(source), home: resolve(process.env.DSH_HOME || join(homedir(), '.dsh')) }
  try {
    const state = JSON.parse(await readFile(join(directory, 'active.json'), 'utf8'))
    const entries = await Promise.all([realpath(state.checkout), realpath(state.home), realpath(directory)])
    for (const entry of entries.slice(0, 2)) {
      const path = relative(entries[2], entry)
      if (!path || isAbsolute(path) || path.split(/[\\/]/)[0] !== 'releases') throw new Error('升级目录中的启动记录无效')
    }
    return { checkout: entries[0], home: entries[1], fingerprint: state.fingerprint,
      developmentFingerprint: state.developmentFingerprint, developmentSnapshot: state.developmentSnapshot }
  } catch (error) {
    if (error.code === 'ENOENT') return initial
    throw error
  }
}

function send(worker, type, data = {}) {
  if (worker.child.connected) worker.child.send({ channel, type, ...data }, () => {})
}

function waitForMessage(worker, state, publish, onMessage) {
  return new Promise(resolveResult => {
    const done = result => {
      worker.child.off('message', receive)
      resolveResult(result)
    }
    const receive = message => {
      if (message?.channel === channel && message.id === state.id) onMessage(message, done)
    }
    worker.child.on('message', receive)
    void worker.closed.then(() => done(undefined))
    publish(state)
  })
}

function mergeWithAgent(worker, job, tag, publish) {
  const state = { phase: 'merging', tag, id: randomUUID() }
  const result = waitForMessage(worker, state, publish, (message, done) => {
    if (message.type === 'merge-question') {
      state.question = message.question
      publish(state)
    }
    if (message.type === 'merge-answer' && state.question?.id === message.questionId && typeof message.answer === 'string') {
      send(worker, 'merge-answer', { id: state.id, questionId: message.questionId, answer: message.answer })
      state.question = undefined
      publish(state)
    }
    if (message.type === 'merged') done(message)
  })
  send(worker, 'merge', { id: state.id, job, tag })
  return result
}

function waitForApproval(worker, request, getDetails, publish) {
  const state = { ...request, phase: 'review', options: [], preparing: true, approvalReady: false, summaryStatus: 'idle' }
  publish(state)
  return new Promise(resolveApproval => {
    let details
    let attempt
    let timer
    let finished = false
    const finishSummary = summary => {
      clearTimeout(timer)
      attempt = undefined
      state.summary = summary
      state.summaryStatus = summary ? 'ready' : 'error'
      publish(state)
    }
    const receive = message => {
      if (message?.channel !== channel || message.id !== request.id) return
      if (message.type === 'summarize' && !attempt && request.notes) {
        attempt = randomUUID()
        state.summaryStatus = 'running'
        publish(state)
        timer = setTimeout(() => finishSummary(''), 100_000)
        timer.unref()
        send(worker, 'analyze', { attempt, state: { ...request, options: state.options } })
      }
      if (message.type === 'summary' && attempt && message.attempt === attempt) {
        finishSummary(typeof message.summary === 'string' ? message.summary.trim().slice(0, 8_000) : '')
      }
      if (message.type === 'approve' && state.approvalReady && Array.isArray(message.selected)
        && message.selected.every(item => state.options.includes(item))) {
        dispose()
        resolveApproval({ ...details, selected: [...new Set(message.selected)] })
      }
    }
    const dispose = () => {
      finished = true
      clearTimeout(timer)
      worker.child.off('message', receive)
    }
    worker.child.on('message', receive)
    void worker.closed.then(() => {
      dispose()
      resolveApproval(undefined)
    })
    void getDetails().then(result => {
      if (finished) return
      details = result
      Object.assign(state, { options: result.options, preparing: false, detail: result.detail, approvalReady: !result.detail })
      publish(state)
    }, error => {
      if (finished) return
      state.preparing = false
      state.detail = `候选版本暂不可用：${String(error.message ?? error).slice(0, 700)}`
      publish(state)
    })
  })
}

async function checkWeb(url) {
  const first = new URL(url)
  const request = { redirect: 'manual', signal: AbortSignal.timeout(5_000) }
  let response = await fetch(first, request)
  let cookie = ''
  for (let count = 0; count < 2 && response.status === 303; count += 1) {
    const target = new URL(response.headers.get('location'), first)
    if (target.origin !== first.origin) throw new Error('Web 健康检查重定向了本机以外的地址')
    cookie = response.headers.getSetCookie().map(item => item.split(';')[0]).join('; ') || cookie
    await response.body?.cancel()
    response = await fetch(target, { ...request, headers: { Cookie: cookie } })
  }
  const html = response.headers.get('content-type')?.includes('text/html')
  const healthy = response.ok && html && (await response.text()).includes('/_local-dsh-upgrade/panel.mjs')
  if (!healthy) throw new Error(`新版 Web 检查未通过（HTTP ${response.status}）`)
  const panel = await fetch(new URL('/_local-dsh-upgrade', first), { ...request, headers: { Cookie: cookie } })
  if (!panel.ok || typeof (await panel.json()).phase !== 'string') {
    throw new Error(`新版更新面板检查未通过（HTTP ${panel.status}）`)
  }
}

function nodeRequirement(manifest) {
  const requirement = manifest.engines?.node
  if (typeof requirement === 'string' && !semver.satisfies(process.versions.node, requirement)) {
    return `目标版本需要 Node.js ${requirement}，当前为 ${process.versions.node}。更新 Node 后重新启动即可重试。`
  }
}

async function build(checkout, transaction, manifest, signal) {
  const issue = nodeRequirement(manifest)
  if (issue) throw new Error(issue)
  const corepack = join(dirname(process.execPath), 'node_modules', 'corepack', 'dist', 'corepack.js')
  const temporary = join(transaction, 'tmp')
  const cache = join(parse(transaction).root, 'env', 'cache', 'corepack')
  await mkdir(temporary, { recursive: true })
  const env = { ...process.env, COREPACK_ENABLE_AUTO_PIN: '0', TEMP: temporary, TMP: temporary, TMPDIR: temporary,
    ...(process.platform === 'win32' && !process.env.COREPACK_HOME ? { COREPACK_HOME: cache } : {}) }
  const install = ['install', '--frozen-lockfile']
  if (process.platform === 'win32') install.push('--store-dir', join(parse(transaction).root, '.pnpm-store'))
  const log = join(transaction, 'build.log')
  const commands = [install, ['run', 'build']]
  try {
    await readFile(join(checkout, 'scripts', 'start-web.spec.ts'))
    commands.push(['exec', 'vitest', 'run', 'scripts/start-web.spec.ts'])
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  for (const args of commands) {
    try {
      const output = await run(process.execPath, [corepack, 'pnpm', ...args], checkout, { env, signal, timeout: 20 * 60_000 })
      await writeFile(log, output, { flag: 'a' })
    } catch (error) {
      await writeFile(log, `${error.stdout ?? ''}\n${error.stderr ?? error.message}\n`, { flag: 'a' })
      throw new Error(`${args.join(' ')} 未通过。日志位于 ${log}`)
    }
  }
}

async function makeSmokeHome(home, bundles) {
  const profile = join(home, 'profiles', 'web')
  await mkdir(profile, { recursive: true })
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dependencies: {}, dsh: { profile: { bundles: [...defaultBundles, ...bundles] } },
  }))
}

async function stop(worker, limit = undefined) {
  send(worker, 'stop')
  if (limit === undefined) return worker.closed
  const finished = await Promise.race([worker.closed.then(() => true), delay(limit, false, { ref: false })])
  if (!finished) {
    worker.child.kill()
    await worker.closed
  }
}

async function saveDeployment(directory, deployment, previous) {
  await writeFileAtomic(join(directory, 'active.json'), JSON.stringify({ ...deployment, previous }, null, 2) + '\n', { mode: 0o600 })
}

export async function supervise({ source, directory, deployment, initial, start, report, services = {} }) {
  const { detect = checkRelease, inspect = inspectCandidate, compile = build, verifyWeb = checkWeb } = services
  let worker = initial
  let candidateWorker
  let stopped = false
  let stopping = false
  let targetLabel = ''
  const buildAbort = new AbortController()
  void initial.closed.then(() => buildAbort.abort())
  const hasExited = () => worker.child.exitCode !== null || worker.child.signalCode !== null
  const interrupt = () => {
    stopping = true
    buildAbort.abort()
    void stop(worker, 5_000)
    if (candidateWorker) void stop(candidateWorker, 5_000)
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  const publish = ({ notes: _notes, ...state }) => send(worker, 'state', { state })
  try {
    const manifest = JSON.parse(await readFile(join(deployment.checkout, 'package.json'), 'utf8'))
    const release = await detect(manifest.version).catch(error => {
      report(`版本检查暂不可用：${error.message}`)
    })
    if (!release || stopping || hasExited()) {
      publish({ phase: 'idle' })
      return await worker.closed
    }
    targetLabel = release.tag
    const approval = await waitForApproval(worker, { ...release, current: manifest.version, id: randomUUID() }, async () => {
      const inspected = await inspect(source, release)
      const activeCatalog = await readFile(join(deployment.checkout, manifestPath), 'utf8').catch(() => '')
      const existing = new Set(readOptionalBundles(activeCatalog))
      return { target: inspected.target, options: inspected.bundles.filter(name => !existing.has(name)), detail: nodeRequirement(inspected.manifest ?? {}) }
    }, publish)
    if (!approval || stopping) return await worker.closed
    const { selected, target } = approval

    await mkdir(directory, { recursive: true })
    await withFileLock(join(directory, 'active.json'), async () => {
      const latest = await loadDeployment(source, directory)
      if (latest.checkout !== deployment.checkout || latest.home !== deployment.home) throw new Error('另一个启动器已切换版本，请重新启动。')
      if (deployment.fingerprint && await sourceFingerprint(deployment.checkout) !== deployment.fingerprint) {
        throw new Error(`运行目录含有新源码改动。请先把改动同步到开发目录 ${source}。`)
      }
      const developmentFingerprint = await sourceFingerprint(source)
      const prior = deployment.developmentSnapshot && deployment.developmentFingerprint !== developmentFingerprint ? deployment : undefined
      const mergeSource = prior ? source : deployment.checkout
      const transaction = join(directory, 'releases', `${release.version}-${randomUUID().slice(0, 8)}`)
      const next = { checkout: join(transaction, 'source'), home: join(transaction, 'home') }
      const smokeHome = join(transaction, 'smoke-home')
      publish({ phase: 'merging', tag: release.tag, detail: '正在为 dsh Agent 准备独立的候选仓库。' })
      const job = await stageCandidate(mergeSource, target, next.checkout, source, prior)
      const sourceStillCurrent = async () => (await sourceFingerprint(source)) === developmentFingerprint
        && (mergeSource === source || await sourceFingerprint(mergeSource) === job.fingerprint)
      const merge = await mergeWithAgent(worker, job, release.tag, publish)
      if (!merge || stopping || hasExited()) return
      if (merge.error) throw new Error(`Agent 合并未完成：${merge.error}`)
      await verifyCandidate(job)
      await carryLocalSettings(mergeSource, job)
      publish({ phase: 'building', tag: release.tag })
      const mergedManifest = JSON.parse(await readFile(join(next.checkout, 'package.json'), 'utf8'))
      if (mergedManifest.version !== release.version) throw new Error('合并后的版本与已确认的官方标签不一致')
      await compile(next.checkout, transaction, mergedManifest, buildAbort.signal)
      if (stopping || hasExited()) return
      await makeSmokeHome(smokeHome, selected)
      candidateWorker = await start({ checkout: next.checkout, home: smokeHome }, { smoke: true, bundles: selected })
      await verifyWeb(candidateWorker.url)
      await stop(candidateWorker, 10_000)
      candidateWorker = undefined
      if (stopping || hasExited()) return
      const merged = await verifyCandidate(job)
      if (!await sourceStillCurrent()) throw new Error('验证过程中源目录有新改动，请重新启动后再次确认升级。')
      const tested = await sourceFingerprint(next.checkout)
      const confirmed = await waitForMessage(worker, {
        phase: 'cutover-review', tag: release.tag, id: randomUUID(), ...merged, selected, checkout: next.checkout, mergeSummary: merge.summary,
      }, publish, (message, done) => {
        if (message.type === 'cutover') done(true)
        if (message.type === 'defer') done(false)
      })
      if (!confirmed || stopping || hasExited()) {
        if (!hasExited()) publish({ phase: 'idle' })
        return
      }
      if (tested !== await sourceFingerprint(next.checkout) || !await sourceStillCurrent()) {
        throw new Error('候选或开发目录在审阅期间发生变化，需要重新验证。')
      }

      publish({ phase: 'waiting', tag: release.tag, detail: '新版已通过验证，当前会话空闲后将自动重启。' })
      const exitCode = await stop(worker)
      stopped = true
      if (stopping) return
      if (exitCode !== 0) throw new Error(`旧版未正常退出（${exitCode}）`)
      if (tested !== await sourceFingerprint(next.checkout) || !await sourceStillCurrent()) {
        throw new Error('切换前候选或开发目录有新改动，需要重新构建。')
      }
      const hasHome = await access(deployment.home).then(() => true, error => {
        if (error.code !== 'ENOENT') throw error
        return false
      })
      if (hasHome) await copyDeploymentHome(deployment.home, next.home)
      await mkdir(next.home, { recursive: true })
      await enableBundles(next.home, selected)
      candidateWorker = await start(next, { replacement: true, bundles: selected })
      await verifyWeb(candidateWorker.url)
      if (stopping) {
        await stop(candidateWorker, 5_000)
        return
      }
      const developmentSnapshot = prior ? job.developmentSnapshot : deployment.developmentSnapshot ?? job.developmentSnapshot
      await saveDeployment(directory, { ...next, fingerprint: await sourceFingerprint(next.checkout), developmentFingerprint, developmentSnapshot }, deployment)
      worker = candidateWorker
      candidateWorker = undefined
      report(`已启用 ${release.tag}。原版本和数据保留于 ${deployment.checkout}、${deployment.home}`)
      publish({ phase: 'done', tag: release.tag, detail: '已切换到新版。' })
    }, { waitMs: 0 })
    return await worker.closed
  } catch (error) {
    if (candidateWorker) await stop(candidateWorker, 5_000)
    const detail = String(error.message ?? error).slice(0, 2_000)
    report(`更新未完成：${detail}`)
    if (stopped && !stopping) worker = await start(deployment, { replacement: true })
    publish({ phase: 'error', tag: targetLabel, detail })
    return await worker.closed
  } finally {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}
