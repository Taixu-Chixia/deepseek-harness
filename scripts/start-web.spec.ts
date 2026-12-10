import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { distIsBuilt, isLivePid, parseReadyUrl } from './start-web.ts'

it('takes the canonical local URL from the dsh web ready line', () => {
  expect(parseReadyUrl('dsh web: http://127.0.0.1:3080\n')).toBe('http://127.0.0.1:3080')
  expect(parseReadyUrl('boot\ndsh web: http://127.0.0.1:4567 (LAN: http://192.168.1.5:4567)\n')).toBe(
    'http://127.0.0.1:4567',
  )
  expect(parseReadyUrl('dsh web: http://127.0.0.1:3080/?token=abc\n')).toBe(
    'http://127.0.0.1:3080/?token=abc',
  )
  expect(parseReadyUrl('still starting\n')).toBeUndefined()
})

it('reports a missing frontend dist and a live pid', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-start-web-'))
  try {
    expect(distIsBuilt(root)).toBe(false)
    await mkdir(join(root, 'apps/web/dist'), { recursive: true })
    await writeFile(join(root, 'apps/web/dist/index.html'), '<!doctype html>\n')
    expect(distIsBuilt(root)).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
  expect(isLivePid(process.pid)).toBe(true)
  expect(isLivePid(2_147_483_647)).toBe(false)
})
