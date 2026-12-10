const releaseUrl = 'https://api.github.com/repos/deepseek-ai/deepseek-harness/releases?per_page=100'
export const upstream = 'https://github.com/deepseek-ai/deepseek-harness.git'

function parseVersion(version) {
  if (typeof version !== 'string') return undefined
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|beta|rc)(?:\.(0|[1-9]\d*))?)?$/.exec(version)
  if (!match) return undefined
  const [, major, minor, patch, channel, iteration] = match
  const numbers = [Number(major), Number(minor), Number(patch)]
  if (!numbers.every(Number.isSafeInteger) || (iteration && !Number.isSafeInteger(Number(iteration)))) return undefined
  return { numbers, suffix: channel ? ['alpha', 'beta', 'rc'].indexOf(channel) : 3, iteration: Number(iteration ?? 0) }
}

function compareNumbers(left, right) {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2]
}

function compareVersions(left, right) {
  return compareNumbers(left.numbers, right.numbers) || left.suffix - right.suffix || left.iteration - right.iteration
}

/** Select a published dsh release by numeric triplet, using suffixes only to rank builds of a new triplet. */
export function selectRelease(current, entries) {
  const installed = parseVersion(current)
  if (!installed || !Array.isArray(entries)) return undefined
  const candidates = []
  for (const entry of entries) {
    const tag = entry?.tag_name
    if (entry?.draft || typeof tag !== 'string' || !tag.startsWith('dsh-v')) continue
    const version = tag.slice('dsh-v'.length)
    const parsed = parseVersion(version)
    if (parsed && compareVersions(parsed, installed) > 0) {
      candidates.push({ tag, version, parsed, notes: typeof entry.body === 'string' ? entry.body : '' })
    }
  }
  candidates.sort((left, right) => compareVersions(right.parsed, left.parsed))
  const latest = candidates[0]
  if (!latest || compareNumbers(latest.parsed.numbers, installed.numbers) <= 0) return undefined
  const notes = candidates.filter(item => compareVersions(item.parsed, latest.parsed) <= 0)
    .map(item => `${item.tag}\n${item.notes.slice(0, 9_000)}`).join('\n\n').slice(0, 32_000)
  return { tag: latest.tag, version: latest.version, description: latest.notes.slice(0, 32_000), notes }
}

export async function checkRelease(current, request = fetch) {
  const response = await request(releaseUrl, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-local-launcher' },
    signal: AbortSignal.timeout(8_000),
  })
  if (!response.ok) throw new Error(`GitHub Releases HTTP ${response.status}`)
  return selectRelease(current, await response.json())
}

/** Read the target's static list as data. The target code has not been approved to run yet. */
export function readOptionalBundles(source) {
  const declaration = /^export const OPTIONAL_BUNDLES(?:\s*:[^=\r\n]+)?\s*=\s*\[([\s\S]*?)^\s*\]/m.exec(source)
  if (!declaration) return []
  const names = [...declaration[1].matchAll(/^\s*(['"])(@deepseek-ai\/dsh-[a-z0-9-]+)\1\s*,?\s*(?:\/\/[^\r\n]*)?$/gm)]
  return [...new Set(names.map(match => match[2]))]
}
