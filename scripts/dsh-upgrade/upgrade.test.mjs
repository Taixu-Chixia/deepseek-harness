import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { applyBundleSelection, candidateMerge, copyDeploymentHome, stageCandidate, verifyCandidate } from './candidate.mjs'
import { readOptionalBundles, selectRelease } from './releases.mjs'
import { loadDeployment, supervise } from './supervisor.mjs'

const release = (version, metadata = {}) => ({
  tag_name: `dsh-v${version}`,
  body: `Changes for ${version}`,
  ...metadata,
})

test('promotes a newer numeric version and ignores drafts and same-version prereleases', () => {
  const entries = [release('0.2.2-rc.5'), release('0.2.3-alpha.10'), release('0.2.3-alpha.2'),
    release('0.2.3-rc.1'), release('0.2.3'), release('0.3.0', { draft: true }), { tag_name: 'vendor-v3.0.0' }]
  assert.equal(selectRelease('0.2.2-alpha.2', entries)?.tag, 'dsh-v0.2.3')
  assert.equal(selectRelease('0.2.2-alpha.2', entries)?.description, 'Changes for 0.2.3')
  assert.equal(selectRelease('0.2.2', [release('0.2.3-alpha.10'), release('0.2.3-alpha.2')])?.tag, 'dsh-v0.2.3-alpha.10')
  assert.equal(selectRelease('0.2.3-alpha.1', entries), undefined)
})

test('only offers declared bundled options and applies only selected additions', () => {
  const previous = { dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } }, private: true }
  const options = readOptionalBundles(`export const OPTIONAL_BUNDLES: readonly string[] = [
    '@deepseek-ai/dsh-optional', // comment
    '@elsewhere/untrusted',
  ]\nexport const ON_DEMAND_BUNDLES = ['@deepseek-ai/dsh-other']`)
  assert.deepEqual(options, ['@deepseek-ai/dsh-optional'])
  assert.deepEqual(applyBundleSelection(previous, options), {
    ...previous, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-optional'] } },
  })
  assert.deepEqual(applyBundleSelection(previous, []), previous)
})

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

async function fixture(t, changeUpstreamConfig = false) {
  const fixtureRoot = resolve(process.env.DSH_UPGRADE_TEST_TMP ?? '.cache/launch-upgrade-dev')
  await mkdir(fixtureRoot, { recursive: true })
  const directory = await mkdtemp(join(fixtureRoot, 'fixture-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const source = join(directory, 'source')
  await mkdir(source)
  git(source, 'init', '-q', '-b', 'personal')
  git(source, 'config', 'user.name', 'Test')
  git(source, 'config', 'user.email', 'test@example.invalid')
  git(source, 'config', 'core.autocrlf', 'false')
  await writeFile(join(source, 'package.json'), '{"version":"0.2.2-alpha.2"}\n')
  await writeFile(join(source, 'config.txt'), 'version one\n')
  git(source, 'add', '.')
  git(source, 'commit', '-qm', 'base')
  git(source, 'switch', '-qc', 'upstream')
  await writeFile(join(source, 'package.json'), '{"version":"0.2.3-rc.1"}\n')
  if (changeUpstreamConfig) await writeFile(join(source, 'config.txt'), 'upstream edit\n')
  await writeFile(join(source, 'new.txt'), 'upstream\n')
  git(source, 'add', '.')
  git(source, 'commit', '-qm', 'release')
  const target = git(source, 'rev-parse', 'HEAD')
  git(source, 'switch', '-q', 'personal')
  await writeFile(join(source, 'local.txt'), 'committed\n')
  git(source, 'add', '.')
  git(source, 'commit', '-qm', 'personal change')
  await writeFile(join(source, 'config.txt'), 'local edit\n')
  await writeFile(join(source, 'launch.ps1'), 'untracked\n')
  return { source, target, destination: join(directory, 'candidate') }
}

test('prepares a candidate with the upstream commit and committed, dirty, and untracked local changes', async t => {
  const { source, target, destination } = await fixture(t)
  const before = git(source, 'status', '--porcelain')
  const job = await stageCandidate(source, target, destination)
  await candidateMerge(job, { action: 'merge' })
  await candidateMerge(job, { action: 'finish' })
  assert.equal(await readFile(join(destination, 'new.txt'), 'utf8'), 'upstream\n')
  assert.equal(await readFile(join(destination, 'config.txt'), 'utf8'), 'local edit\n')
  assert.equal(await readFile(join(destination, 'local.txt'), 'utf8'), 'committed\n')
  assert.equal(await readFile(join(destination, 'launch.ps1'), 'utf8'), 'untracked\n')
  assert.equal(git(source, 'status', '--porcelain'), before)
  assert.equal(git(source, 'branch', '--show-current'), 'personal')
})

test('rejects overwriting a local untracked path introduced by the release', async t => {
  const { source, target, destination } = await fixture(t)
  await writeFile(join(source, 'new.txt'), 'personal untracked\n')
  const job = await stageCandidate(source, target, destination)
  assert.match(await candidateMerge(job, { action: 'merge' }), /new\.txt/)
  await assert.rejects(candidateMerge(job, { action: 'finish' }), /未解决/)
  assert.equal(await readFile(join(source, 'new.txt'), 'utf8'), 'personal untracked\n')
})

test('reports tracked merge conflicts from the isolated checkout and preserves the original edit', async t => {
  const { source, target, destination } = await fixture(t, true)
  const job = await stageCandidate(source, target, destination)
  assert.match(await candidateMerge(job, { action: 'merge' }), /config\.txt/)
  await assert.rejects(candidateMerge(job, { action: 'finish' }), /未解决/)
  assert.equal(await readFile(join(source, 'config.txt'), 'utf8'), 'local edit\n')
})

function worker(onMessage = () => {}) {
  const child = new EventEmitter()
  child.connected = true
  child.exitCode = null
  child.signalCode = null
  let close
  const closed = new Promise(resolveClose => { close = resolveClose })
  const finish = () => {
    child.connected = false
    child.exitCode = 0
    close(0)
  }
  child.send = (message, sent) => {
    sent()
    queueMicrotask(() => {
      if (message.type === 'stop') finish()
      onMessage(message, child, finish)
    })
  }
  child.kill = finish
  return { child, closed, url: 'http://127.0.0.1:3080', finish }
}

async function exerciseUpgrade(t, failReplacement, requestSummary = false, mutateAfterReview = false) {
  const { source, target, destination } = await fixture(t)
  const directory = `${destination}-versions`
  const production = `${destination}-home`
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = production
  t.after(() => {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
  })
  const defaultManifest = { dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } }
  const profile = join('profiles', 'web', 'package.json')
  await mkdir(join(production, 'profiles', 'web'), { recursive: true })
  await writeFile(join(production, profile), JSON.stringify(defaultManifest))
  await writeFile(join(production, 'persistent-state'), 'previous data')
  const optional = '@deepseek-ai/dsh-optional'
  let summaryRequests = 0
  let summaryRequested = false
  let secondConfirmation = false
  let upgradeError
  const initial = worker((message, child, finish) => {
    if (message.state?.phase === 'error') {
      upgradeError = message.state.detail
      finish()
    }
    if (message.type === 'merge') {
      void (async () => {
        await candidateMerge(message.job, { action: 'merge' })
        await candidateMerge(message.job, { action: 'finish' })
        child.emit('message', { ...message, type: 'merged', summary: 'Agent merged both histories.' })
      })().catch(error => child.emit('message', { ...message, type: 'merged', error: error.message }))
    }
    if (message.state?.phase === 'cutover-review') {
      assert.equal(initial.child.exitCode, null)
      assert.equal(secondConfirmation, false)
      assert.match(message.state.files, /launch\.ps1/)
      assert.match(message.state.mergeSummary, /Agent merged/)
      secondConfirmation = true
      const approve = () => child.emit('message', { ...message, id: message.state.id, type: 'cutover' })
      if (mutateAfterReview) void writeFile(join(message.state.checkout, 'launch.ps1'), 'changed after verification\n').then(approve)
      else approve()
    }
    if (message.type === 'analyze') {
      assert.equal(summaryRequested, true, 'Review must wait for an explicit summary request')
      summaryRequests += 1
      child.emit('message', { ...message, id: message.state.id, attempt: message.attempt, type: 'summary', summary: 'Release summary' })
    }
    if (message.state?.phase === 'review') {
      assert.equal(message.state.description, 'Official release description')
      assert.equal(message.state.notes, undefined, 'Intermediate notes stay on the launcher side')
      if (requestSummary && message.state.summaryStatus === 'idle' && !summaryRequested) {
        summaryRequested = true
        child.emit('message', { ...message, id: message.state.id, type: 'summarize' })
      }
      if (message.state.approvalReady && (!requestSummary || message.state.summary === 'Release summary')) {
        child.emit('message', { ...message, id: message.state.id, type: 'approve', selected: [optional] })
      }
    }
  })
  const events = []
  const deployment = await loadDeployment(source, directory)
  const result = await supervise({
    source, directory, deployment, initial,
    start: async (targetDeployment, mode) => {
      assert.equal(await readFile(join(targetDeployment.checkout, 'launch.ps1'), 'utf8'), 'untracked\n')
      if (mode.smoke) {
        events.push('smoke')
        assert.equal(initial.child.exitCode, null)
        return worker()
      }
      assert.equal(initial.child.exitCode, 0)
      if (targetDeployment.checkout === source) {
        events.push('rollback')
        assert.equal(await readFile(join(targetDeployment.home, 'persistent-state'), 'utf8'), 'previous data')
        return worker((message, _child, finish) => { if (message.state?.phase === 'error') finish() })
      }
      events.push('replacement')
      assert.equal(await readFile(join(targetDeployment.home, 'persistent-state'), 'utf8'), 'previous data')
      const candidate = JSON.parse(await readFile(join(targetDeployment.home, profile), 'utf8'))
      assert.deepEqual(candidate.dsh.profile.bundles, [...defaultManifest.dsh.profile.bundles, optional])
      if (failReplacement) throw new Error('test replacement failed')
      return worker((message, _child, finish) => { if (message.state?.phase === 'done') finish() })
    },
    report: () => {},
    services: {
      detect: async () => ({ tag: 'dsh-v0.2.3-rc.1', version: '0.2.3-rc.1', description: 'Official release description', notes: 'Intermediate release notes' }),
      inspect: async () => ({ target, bundles: [optional] }),
      compile: async () => { events.push('built') },
      verifyWeb: async () => { events.push('verified') },
    },
  })
  assert.equal(result, 0)
  if (mutateAfterReview) assert.match(upgradeError, /在审阅期间发生变化/)
  else assert.equal(upgradeError, undefined)
  assert.equal(secondConfirmation, true)
  assert.equal(summaryRequests, requestSummary ? 1 : 0)
  const active = await loadDeployment(source, directory)
  assert.deepEqual(JSON.parse(await readFile(join(production, profile), 'utf8')), defaultManifest)
  if (mutateAfterReview) {
    assert.equal(active.checkout, source)
    assert.deepEqual(events, ['built', 'smoke', 'verified'])
  } else if (failReplacement) {
    assert.equal(active.checkout, source)
    assert.deepEqual(events, ['built', 'smoke', 'verified', 'replacement', 'rollback'])
  } else {
    assert.notEqual(active.checkout, source)
    assert.match(active.fingerprint, /^[a-f0-9]{64}$/)
    assert.deepEqual(events, ['built', 'smoke', 'verified', 'replacement', 'verified'])
  }
}

test('switches only after confirmation, checks, and copying the prior runtime data', t => exerciseUpgrade(t, false))
test('restarts the prior checkout and keeps its runtime data when the replacement fails', t => exerciseUpgrade(t, true))
test('shows official notes before requesting an optional Agent summary', t => exerciseUpgrade(t, false, true))
test('rejects switching if the candidate changes after the review was displayed', t => exerciseUpgrade(t, false, false, true))

test('lets the Agent inspect and resolve a real conflict without modifying the source checkout', async t => {
  const { source, target, destination } = await fixture(t, true)
  const job = await stageCandidate(source, target, destination)
  await assert.rejects(verifyCandidate(job), /目标提交/)
  assert.match(await candidateMerge(job, { action: 'merge' }), /config\.txt/)
  const sides = JSON.parse(await candidateMerge(job, { action: 'inspect', file: 'config.txt' }))
  assert.equal(sides.local, 'local edit\n')
  assert.equal(sides.upstream, 'upstream edit\n')
  await assert.rejects(candidateMerge(job, { action: 'resolve', file: '../config.txt', choice: 'local' }), /冲突/)
  await candidateMerge(job, { action: 'resolve', file: 'config.txt', choice: 'edit', content: 'combined behavior\n' })
  await candidateMerge(job, { action: 'finish' })
  assert.match((await verifyCandidate(job)).files, /config\.txt/)
  assert.equal(await readFile(join(destination, 'config.txt'), 'utf8'), 'combined behavior\n')
  assert.equal(await readFile(join(source, 'config.txt'), 'utf8'), 'local edit\n')
})

test('copies Windows profile junctions without linking to the old copy of internal data', { skip: process.platform !== 'win32' }, async t => {
  const { destination } = await fixture(t)
  const home = destination + '-old'
  const next = destination + '-new'
  await mkdir(join(home, 'packages'), { recursive: true })
  await writeFile(join(home, 'packages', 'value'), 'old')
  await symlink(join(home, 'packages'), join(home, 'dependency'), 'junction')
  await copyDeploymentHome(home, next)
  await writeFile(join(next, 'dependency', 'value'), 'copied')
  assert.equal(await readFile(join(home, 'packages', 'value'), 'utf8'), 'old')
  assert.equal(await readFile(join(next, 'packages', 'value'), 'utf8'), 'copied')
})

test('preserves an earlier Agent resolution while merging new development edits and the next release', async t => {
  const { source, target, destination } = await fixture(t, true)
  const first = await stageCandidate(source, target, destination)
  await candidateMerge(first, { action: 'merge' })
  await candidateMerge(first, { action: 'resolve', file: 'config.txt', choice: 'edit', content: 'previous Agent resolution\n' })
  await candidateMerge(first, { action: 'finish' })
  git(source, 'switch', '-fq', 'upstream')
  await writeFile(join(source, 'later.txt'), 'new upstream feature\n')
  git(source, 'add', 'later.txt')
  git(source, 'commit', '-qm', 'next release')
  const nextRelease = git(source, 'rev-parse', 'HEAD')
  git(source, 'switch', '-q', 'personal')
  await writeFile(join(source, 'config.txt'), 'local edit\n')
  await writeFile(join(source, 'extra.txt'), 'new personal feature\n')
  const next = await stageCandidate(source, nextRelease, destination + '-next', source, first)
  await candidateMerge(next, { action: 'merge' })
  await candidateMerge(next, { action: 'finish' })
  assert.equal(await readFile(join(next.checkout, 'config.txt'), 'utf8'), 'previous Agent resolution\n')
  assert.equal(await readFile(join(next.checkout, 'extra.txt'), 'utf8'), 'new personal feature\n')
  assert.equal(await readFile(join(next.checkout, 'later.txt'), 'utf8'), 'new upstream feature\n')
})
