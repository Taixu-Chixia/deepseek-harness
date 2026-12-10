/**
 * Checkout launcher for `dsh web`: wait until the HTTP server answers, print
 * only the canonical local URL to stdout, then detach so callers can treat
 * stdout as the listen address.
 *
 * Usage: `tsx scripts/start-web.ts` | `pnpm start` | `.\start.ps1`
 * Requires `pnpm install` and `pnpm run build`. `--foreground` keeps this
 * process attached and forwards `dsh web` logs to stderr.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { loadDeployment, supervise, updateDirectory } from './dsh-upgrade/supervisor.mjs'
import type { Deployment, StartMode, Worker } from './dsh-upgrade/supervisor.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const cacheDir = process.env.DSH_LOCAL_UPGRADE_DIR
  ? join(resolve(process.env.DSH_LOCAL_UPGRADE_DIR), 'launcher')
  : join(repoRoot, '.cache')
const pidFile = join(cacheDir, 'dsh-web.pid')
const urlFile = join(cacheDir, 'dsh-web.url')
const logFile = join(cacheDir, 'dsh-web.log')
const readyTimeoutMs = 90_000
const pollMs = 200
const bindHost = '127.0.0.1'
const READY_LINE = /dsh web: (http:\/\/[^\s]+)/

interface StartOptions {
  help: boolean
  foreground: boolean
  upgrade: boolean
  port?: number
  extra: string[]
}

interface SpawnWebOptions {
  deployment: Deployment
  managed?: boolean
  port: number
  extra: readonly string[]
  foreground: boolean
  logFd?: number
}

/**
 * Take the canonical local URL from a `dsh web:` ready line.
 * @param text - stdout/stderr snapshot that may contain the ready line.
 * @returns the local `http://` URL, or undefined when the line is absent.
 */
export function parseReadyUrl(text: string): string | undefined {
  return READY_LINE.exec(text)?.[1]
}

/**
 * Whether the frontend dist this launcher serves is present.
 * @param root - repository root containing `apps/web/dist`.
 * @returns true when `apps/web/dist/index.html` exists.
 */
export function distIsBuilt(root = repoRoot): boolean {
  return existsSync(join(root, 'apps/web/dist/index.html'))
}

/**
 * @param pid - candidate process id from `.cache/dsh-web.pid`.
 * @returns true when the process still exists.
 */
export function isLivePid(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return errorCode(error) === 'EPERM'
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined
}

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (error: unknown) {
    if (errorCode(error) === 'ENOENT') return ''
    throw error
  }
}

function parseArgs(argv: readonly string[]): StartOptions {
  let foreground = false
  let upgrade = true
  let port: number | undefined
  const extra: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === undefined) continue
    if (token === '--foreground') {
      foreground = true
      continue
    }
    if (token === '--no-upgrade-check') {
      upgrade = false
      continue
    }
    if (token === '--help' || token === '-h') {
      return { help: true, foreground: false, upgrade: false, extra: [] }
    }
    if (token === '--port') {
      const value = argv[i + 1]
      if (value === undefined || !/^\d+$/.test(value)) fail('error: --port must be a number')
      port = Number(value)
      i += 1
      continue
    }
    if (token === '--host') {
      fail('error: --host is not accepted by this launcher; dsh web rejects 0.0.0.0 and this script always binds 127.0.0.1')
    }
    if (token === '--') {
      extra.push(...argv.slice(i + 1))
      break
    }
    extra.push(token)
  }
  return port === undefined
    ? { help: false, foreground, upgrade, extra }
    : { help: false, foreground, upgrade, port, extra }
}

function probeFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, bindHost, () => {
      const address = probe.address()
      if (address === null || typeof address === 'string') {
        probe.close(() => { reject(new Error('port probe returned no address')) })
        return
      }
      const { port } = address
      probe.close((error) => {
        if (error !== undefined) reject(error)
        else resolvePort(port)
      })
    })
  })
}

async function waitUntilReady(
  child: ChildProcess,
  url: string,
  detachedLog?: string,
  requireReadyLine = false,
): Promise<string> {
  let streamText = ''
  const capture = (chunk: Buffer | string): void => {
    streamText = (streamText + String(chunk)).slice(-16_384)
  }
  child.stdout?.on('data', capture)
  child.stderr?.on('data', capture)
  try {
    const deadline = Date.now() + readyTimeoutMs
    while (Date.now() < deadline) {
      const output = detachedLog === undefined ? streamText : readText(detachedLog)
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`dsh web exited before listen (${child.exitCode ?? child.signalCode}); log:\n${output.slice(-4_096)}`)
      }
      const fromOutput = parseReadyUrl(output)
      if (fromOutput !== undefined) {
        if (new URL(fromOutput).origin === new URL(url).origin) return fromOutput
        throw new Error('dsh web reported an unexpected listener address')
      }
      if (!requireReadyLine) {
        try {
          const response = await fetch(url, { signal: AbortSignal.timeout(1_000) })
          await response.body?.cancel()
          if (response.ok) return url
        } catch {
          // The process has not bound yet.
        }
      }
      await delay(pollMs)
    }
    throw new Error(`dsh web not ready at ${url} within ${readyTimeoutMs}ms`)
  } finally {
    child.stdout?.off('data', capture)
    child.stderr?.off('data', capture)
  }
}

function recordListen(pid: number, url: string): void {
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(pidFile, `${String(pid)}\n`)
  writeFileSync(urlFile, `${url}\n`)
}

function existingListenUrl(): string | undefined {
  const pid = Number.parseInt(readText(pidFile).trim(), 10)
  const url = readText(urlFile).trim()
  if (!Number.isInteger(pid) || pid <= 0 || url === '' || !isLivePid(pid)) return undefined
  return url
}

function spawnWeb(options: SpawnWebOptions): ChildProcess {
  const { checkout, home } = options.deployment
  const require = createRequire(join(checkout, 'package.json'))
  try {
    require.resolve('tsx')
  } catch {
    throw new Error('dependencies not installed — run `corepack pnpm install` from the repository root')
  }
  const args = [
    '--import',
    'tsx/esm',
    join(checkout, 'apps/cli/src/bin.ts'),
    'web',
    ...options.managed ? ['--patch', join(repoRoot, 'scripts/dsh-upgrade/web.overlay.yml')] : [],
    '--port',
    String(options.port),
    ...options.extra,
  ]
  const logStdio = options.logFd ?? 'ignore'
  return spawn(process.execPath, args, {
    cwd: checkout,
    detached: !options.foreground,
    stdio: options.managed ? ['ignore', 'pipe', 'pipe', 'ipc'] : options.foreground ? ['ignore', 'pipe', 'pipe'] : ['ignore', logStdio, logStdio],
    env: {
      ...process.env,
      ...home === undefined ? {} : { DSH_HOME: home },
      TSX_TSCONFIG_PATH: join(checkout, 'tsconfig.json'),
    },
    windowsHide: true,
  })
}

async function reuseIfLive(): Promise<string | undefined> {
  const url = existingListenUrl()
  if (url === undefined) return undefined
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) })
    await response.body?.cancel()
    if (response.ok || response.status === 401 || response.status === 403) return url
  } catch {
    // Stale pid/url files; start a new process.
  }
  return undefined
}

async function launch(options: SpawnWebOptions, mode: StartMode = {}): Promise<Worker> {
  const child = spawnWeb(options)
  const spawnFailure = new Promise<never>((_, reject) => { child.once('error', reject) })
  const closed = new Promise<number>((resolveExit) => {
    child.once('close', (code, signal) => resolveExit(signal === null ? code ?? 1 : 1))
  })
  const forward = (chunk: Buffer | string): void => { process.stderr.write(chunk) }
  if (options.foreground && !mode.smoke) {
    child.stdout?.on('data', forward)
    child.stderr?.on('data', forward)
  }
  let notifyReady: (bundles: unknown) => void = () => {}
  const ready = new Promise<unknown>((resolveReady) => { notifyReady = resolveReady })
  const receive = (message: unknown): void => {
    if (typeof message !== 'object' || message === null) return
    if ('channel' in message && message.channel === 'local-dsh-upgrade' && 'type' in message && message.type === 'ready') {
      notifyReady('bundles' in message ? message.bundles : undefined)
    }
  }
  if (options.managed) child.on('message', receive)
  try {
    const address = `http://${bindHost}:${String(options.port)}`
    const url = await Promise.race([
      waitUntilReady(child, address, options.foreground ? undefined : logFile, options.managed),
      spawnFailure,
    ])
    if (options.managed) {
      const bundles = await Promise.race([ready, delay(4_000, undefined, { ref: false }), closed.then(() => undefined)])
      if (!Array.isArray(bundles)) throw new Error('dsh Web 未加载本地更新面板')
      if (mode.bundles?.some(name => !bundles.includes(name))) throw new Error('新版 Web 未加载全部已选插件')
    }
    return { child, url, closed }
  } catch (error) {
    child.kill()
    await closed
    throw error
  } finally {
    child.off('message', receive)
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.error(`Usage: tsx scripts/start-web.ts [--foreground] [--port <n>] [-- <dsh web args>]

Starts the DeepSeek Harness Web UI, prints its listen URL to stdout, and
exits 0 after detaching (default) so callers can capture the URL.

  --foreground   keep this process attached and check for release updates
  --no-upgrade-check   start without contacting GitHub for updates
  --port <n>     listen port; default is an OS-assigned free port
`)
    process.exit(0)
  }
  const reused = await reuseIfLive()
  if (reused !== undefined) {
    process.stdout.write(`${reused}\n`)
    return
  }
  const directory = updateDirectory(repoRoot)
  const deployment = await loadDeployment(repoRoot, directory)
  if (!distIsBuilt(deployment.checkout)) {
    fail('web app dist not built — run `corepack pnpm run build` from the selected checkout')
  }
  const port = options.port ?? await probeFreePort()
  mkdirSync(cacheDir, { recursive: true })
  const logFd = options.foreground ? undefined : openSync(logFile, 'w')
  let managed = options.foreground && options.upgrade
  let active: Worker
  const start = async (target: Deployment, mode: StartMode = {}): Promise<Worker> => {
    const instance = await launch({
      deployment: target, managed, foreground: options.foreground,
      port: mode.smoke ? await probeFreePort() : port,
      extra: mode.smoke ? ['--no-open'] : options.extra,
      ...logFd === undefined ? {} : { logFd },
    }, mode)
    if (!mode.smoke && instance.child.pid !== undefined) recordListen(instance.child.pid, instance.url)
    return instance
  }
  try {
    active = await start(deployment)
  } catch (error: unknown) {
    if (!managed) throw error
    console.error(`dsh: 更新面板启动失败，本次直接打开 Web。${String(error)}`)
    managed = false
    active = await start(deployment)
  } finally {
    if (logFd !== undefined) closeSync(logFd)
  }
  process.stdout.write(`${active.url}\n`)
  if (managed) {
    process.exit(await supervise({ source: repoRoot, directory, deployment, initial: active, start,
      report: (message) => { process.stderr.write(`dsh: ${message}\n`) },
    }))
  }
  if (options.foreground) {
    const shutdown = (): void => {
      if (active.child.exitCode === null) active.child.kill('SIGTERM')
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
    process.exit(await active.closed)
  }
  active.child.unref()
}

function isMainModule(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  return fileURLToPath(import.meta.url).toLowerCase() === resolve(entry).toLowerCase()
}

if (isMainModule()) {
  main().catch((error: unknown) => {
    fail(error instanceof Error ? error.message : String(error))
  })
}
