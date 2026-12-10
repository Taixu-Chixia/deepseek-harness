import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, cp, lstat, mkdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { readOptionalBundles, upstream } from './releases.mjs'

const exec = promisify(execFile)
const bundleCatalog = 'packages/util/official-bundles/src/bundles.ts'

export async function run(command, args, cwd, options = {}) {
  return (await exec(command, args, {
    cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 60_000,
    ...options,
  })).stdout
}

export function git(cwd, ...args) {
  return run('git', ['--no-optional-locks', ...args], cwd, {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
}

function present(path) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
}

function staysInside(root, path) {
  const descendant = relative(root, path)
  return descendant !== '..' && !descendant.startsWith(`..${sep}`) && !isAbsolute(descendant)
}

async function copyLocalFile(source, destination, file) {
  const input = resolve(source, file)
  const output = resolve(destination, file)
  if (!staysInside(source, input) || !staysInside(destination, output)) throw new Error(`本地路径超出工作目录：${file}`)
  const meta = await lstat(input)
  if (!meta.isFile() || !staysInside(await realpath(source), await realpath(input))) {
    throw new Error(`本地路径需要手动迁移：${file}`)
  }
  for (let dir = dirname(output); dir !== destination; dir = dirname(dir)) {
    const entry = await present(dir)
    if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) throw new Error(`上游与本地路径冲突：${file}`)
  }
  if (await present(output)) throw new Error(`上游与本地文件同名：${file}`)
  await mkdir(dirname(output), { recursive: true })
  await copyFile(input, output, constants.COPYFILE_EXCL)
}

export async function inspectCandidate(source, release) {
  if (!/^dsh-v\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)(?:\.\d+)?)?$/.test(release.tag)) throw new Error('发布标签无效')
  const ref = `refs/dsh-upgrade/tags/${release.tag}`
  await git(source, 'fetch', '--no-tags', upstream, `refs/tags/${release.tag}:${ref}`)
  const target = (await git(source, 'rev-parse', '--verify', `${ref}^{commit}`)).trim()
  const manifest = JSON.parse(await git(source, 'show', `${target}:package.json`))
  if (manifest.name !== '@deepseek-ai/dsh-root' || manifest.version !== release.version) throw new Error('官方标签与源码版本不一致')
  const catalog = await git(source, 'show', `${target}:${bundleCatalog}`).catch(() => '')
  return { target, manifest, bundles: readOptionalBundles(catalog) }
}

async function sourceChanges(source) {
  const head = (await git(source, 'rev-parse', 'HEAD')).trim()
  const patch = await run('git', ['--no-optional-locks', 'diff', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD', '--'], source, { encoding: 'buffer' })
  const untracked = (await git(source, 'ls-files', '-z', '--others', '--exclude-standard')).split('\0').filter(Boolean)
  // Keep ignored per-checkout settings local, without committing them.
  if (!untracked.includes('.env') && await present(join(source, '.env'))
    && !(await git(source, 'ls-files', '--', '.env')).trim()) untracked.push('.env')
  return { head, patch, untracked }
}

export async function sourceFingerprint(source, changes = undefined) {
  const { head, patch, untracked } = changes ?? await sourceChanges(source)
  const root = await realpath(source)
  const hash = createHash('sha256').update(head).update(patch)
  for (const file of untracked) {
    const path = resolve(source, file)
    if (!staysInside(source, path) || !(await lstat(path)).isFile() || !staysInside(root, await realpath(path))) {
      throw new Error(`本地路径需要手动迁移：${file}`)
    }
    const contents = createHash('sha256')
    for await (const chunk of createReadStream(path)) contents.update(chunk)
    hash.update(JSON.stringify(file)).update(contents.digest())
  }
  return hash.digest('hex')
}

export async function stageCandidate(source, target, checkout, authority = source, prior = undefined) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(target)) throw new Error('候选提交无效')
  const changes = await sourceChanges(source)
  const fingerprint = await sourceFingerprint(source, changes)
  await mkdir(dirname(checkout), { recursive: true })
  await git(source, 'clone', '--local', '--no-checkout', '--', source, checkout)
  const hooks = join(checkout, '.git', 'upgrade-hooks')
  await mkdir(hooks)
  for (const [key, value] of Object.entries({
    'core.hooksPath': hooks, 'commit.gpgSign': 'false', 'user.name': 'DSH Local Upgrade',
    'user.email': 'dsh-local-upgrade@localhost', 'core.longpaths': 'true',
  })) await git(checkout, 'config', '--local', key, value)
  const eol = (await git(source, 'config', '--get', 'core.autocrlf').catch(() => '')).trim()
  if (eol) await git(checkout, 'config', '--local', 'core.autocrlf', eol)
  await git(checkout, 'switch', '--detach', changes.head)
  await git(checkout, 'cat-file', '-e', target + '^{commit}').catch(
    () => git(checkout, 'fetch', '--no-tags', '--', authority, target),
  )
  if (changes.patch.length) {
    const patchFile = join(checkout, '.git', 'personal.patch')
    await writeFile(patchFile, changes.patch, { flag: 'wx' })
    try { await git(checkout, 'apply', '--index', '--whitespace=nowarn', '--', patchFile) }
    finally { await rm(patchFile, { force: true }) }
  }
  for (const file of changes.untracked.filter(name => name !== '.env')) {
    await copyLocalFile(source, checkout, file)
    await git(checkout, '--literal-pathspecs', 'add', '-f', '--', file)
  }
  if ((await git(checkout, 'diff', '--cached', '--name-only')).trim()) {
    await git(checkout, 'commit', '-m', 'Snapshot local source changes for the upgrade')
  }
  let baseline = (await git(checkout, 'rev-parse', 'HEAD')).trim()
  let developmentSnapshot = baseline
  const inputs = [target]
  if (prior) {
    const active = (await git(prior.checkout, 'rev-parse', 'HEAD')).trim()
    await git(checkout, 'fetch', '--no-tags', '--', prior.checkout, active)
    const tree = (await git(checkout, 'rev-parse', 'HEAD^{tree}')).trim()
    developmentSnapshot = (await git(checkout, 'commit-tree', tree, '-p', prior.developmentSnapshot,
      '-m', 'Capture changes since the last development snapshot')).trim()
    inputs.unshift(developmentSnapshot)
    await git(checkout, 'switch', '--detach', active)
    baseline = active
  }
  return { checkout, target, baseline, inputs, developmentSnapshot, fingerprint, localEnv: changes.untracked.includes('.env') }
}

async function conflicts(checkout) {
  return (await git(checkout, 'diff', '--name-only', '--diff-filter=U', '-z')).split('\0').filter(Boolean)
}

async function includesCommit(checkout, commit) {
  return git(checkout, 'merge-base', '--is-ancestor', commit, 'HEAD').then(() => true, error => {
    if (error.code === 1) return false
    throw error
  })
}

async function advanceMerge(job) {
  const { checkout } = job
  const unresolved = await conflicts(checkout)
  if (unresolved.length) return unresolved
  if (await present(join(checkout, '.git', 'MERGE_HEAD'))) await git(checkout, 'commit', '--no-edit')
  for (const commit of job.inputs) {
    if (await includesCommit(checkout, commit)) continue
    try { await git(checkout, 'merge', '--no-edit', '--no-ff', commit) }
    catch (error) {
      const pending = await conflicts(checkout)
      if (!pending.length) throw error
      return pending
    }
  }
  return []
}

export async function candidateMerge(job, args) {
  const { checkout, target } = job
  if (args.action === 'overview') {
    const base = (await git(checkout, 'merge-base', job.baseline, target)).trim()
    const local = await git(checkout, 'diff', '--stat', base, job.baseline)
    const upstream = await git(checkout, 'diff', '--stat', base, target)
    return JSON.stringify({ local: local.slice(0, 12000), upstream: upstream.slice(0, 16000) })
  }
  if (args.action === 'review') {
    const file = args.file
    if (!file || !staysInside(checkout, resolve(checkout, file)) || /(?:^|[\\/])(?:\.git|\.env(?:\.|$)|\.credentials(?:\.|$))/i.test(file)) {
      throw new Error('无法审阅该路径')
    }
    const base = (await git(checkout, 'merge-base', job.baseline, target)).trim()
    const changed = await Promise.all([job.baseline, target].map(tip => git(checkout, 'diff', '--name-only', '-z', base, tip)))
    if (!changed.some(list => list.split('\0').includes(file))) throw new Error('只可审阅本次改动中的具体文件')
    const diff = tip => git(checkout, '--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', base, tip, '--', file)
    const [local, upstream] = await Promise.all([diff(job.baseline), diff(target)])
    return JSON.stringify({ local: local.slice(0, 12000), upstream: upstream.slice(0, 12000) })
  }
  const incoming = async () => {
    const head = await git(checkout, 'rev-parse', '--verify', 'MERGE_HEAD').catch(() => '')
    return head.trim() === target ? 'official release' : head ? 'new personal changes' : undefined
  }
  if (args.action === 'merge') return JSON.stringify({ conflicts: await advanceMerge(job), incoming: await incoming() })
  if (args.action === 'finish') {
    const pending = await advanceMerge(job)
    if (pending.length) throw new Error('仍有未解决的冲突：' + pending.join('、'))
    return (await verifyCandidate(job)).commit
  }
  const state = await conflicts(checkout)
  const file = args.file
  if (!state.includes(file) || /(?:^|[\\/])(?:\.env|\.credentials)(?:\.|$)/i.test(file)) throw new Error('文件不属于可处理的冲突')
  if (args.action === 'inspect') {
    const stages = await Promise.all([1, 2, 3].map(async stage => {
      const value = await git(checkout, 'show', ':' + stage + ':' + file).catch(() => null)
      return value?.includes('\0') ? '[binary]' : value?.slice(0, 12000) ?? null
    }))
    return JSON.stringify({ base: stages[0], local: stages[1], upstream: stages[2], incoming: await incoming() })
  }
  if (args.action !== 'resolve') throw new Error('未知合并操作')
  if (args.choice === 'delete') {
    await git(checkout, '--literal-pathspecs', 'rm', '-f', '--', file)
  } else {
    if (args.choice === 'edit') {
      if (typeof args.content !== 'string' || args.content.length > 200000) throw new Error('合并文件内容无效')
      if (/^(?:<{7}|>{7})(?: |$)/m.test(args.content)) throw new Error('合并文件仍含冲突标记')
      const path = resolve(checkout, file)
      if (!staysInside(checkout, path) || !staysInside(await realpath(checkout), await realpath(dirname(path)))
        || (await present(path))?.isSymbolicLink()) throw new Error('冲突文件路径不安全')
      await writeFile(path, args.content)
    } else {
      if (!['local', 'upstream'].includes(args.choice)) throw new Error('未知冲突解决选项')
      await git(checkout, '--literal-pathspecs', 'checkout', args.choice === 'local' ? '--ours' : '--theirs', '--', file)
    }
    await git(checkout, '--literal-pathspecs', 'add', '--', file)
  }
  return JSON.stringify({ conflicts: await conflicts(checkout) })
}

export async function verifyCandidate({ checkout, target, baseline, inputs }) {
  for (const required of [baseline, ...inputs]) {
    if (!await includesCommit(checkout, required)) throw new Error('候选未包含目标提交或个人快照')
  }
  if (await present(join(checkout, '.git', 'MERGE_HEAD')) || (await git(checkout, 'status', '--porcelain')).trim()) {
    throw new Error('候选仍有未提交或未解决的合并内容')
  }
  const commit = (await git(checkout, 'rev-parse', 'HEAD')).trim()
  const delta = await git(checkout, 'diff', '--name-status', '--no-renames', target, commit)
  const patch = await git(checkout, 'diff', '--no-ext-diff', '--no-textconv', target, commit, '--', '.', ':(exclude,glob)**/.env*')
  return { commit, files: delta.slice(0, 16000), patch: patch.slice(0, 40000), truncated: delta.length > 16000 || patch.length > 40000 }
}

export async function carryLocalSettings(source, job) {
  await git(job.checkout, 'config', '--local', '--unset', 'core.hooksPath')
  if (job.localEnv) await copyLocalFile(source, job.checkout, '.env')
}

export async function copyDeploymentHome(source, destination) {
  if (process.platform !== 'win32') return cp(source, destination, { recursive: true, verbatimSymlinks: true })
  const root = await realpath(source)
  const links = []
  await cp(root, destination, {
    recursive: true,
    async filter(path, target) {
      if (!(await lstat(path)).isSymbolicLink()) return true
      links.push({ path, target })
      return false
    },
  })
  for (const { path, target } of links) {
    const referent = await realpath(path).catch(error => {
      // Obsolete generated dependency links can be recreated by the profile loader.
      if (error.code === 'ENOENT' && relative(root, path).split(sep).includes('node_modules')) return undefined
      throw error
    })
    if (!referent) continue
    const meta = await stat(referent)
    if (meta.isDirectory()) {
      await symlink(staysInside(root, referent) ? join(destination, relative(root, referent)) : referent, target, 'junction')
    } else if (meta.isFile()) {
      await copyFile(referent, target, constants.COPYFILE_EXCL)
    } else {
      throw new Error('无法迁移链接：' + path)
    }
  }
}

export function applyBundleSelection(manifest, selected) {
  return {
    ...manifest,
    dsh: {
      ...manifest.dsh,
      profile: { ...manifest.dsh?.profile, bundles: [...new Set([...manifest.dsh.profile.bundles, ...selected])] },
    },
  }
}

export async function enableBundles(home, selected) {
  if (!selected.length) return
  const profile = join(home, 'profiles', 'web', 'package.json')
  const manifest = JSON.parse(await readFile(profile, 'utf8'))
  await writeFile(profile, JSON.stringify(applyBundleSelection(manifest, selected), null, 2) + '\n')
}
