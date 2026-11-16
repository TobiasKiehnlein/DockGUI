// The version the pipeline gives a build: major.minor from the VERSION file, patch from the release tags.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.ts'

const script = path.resolve(import.meta.dirname, '../../.github/next-version.sh')

describe('next version', () => {
  let repo: string
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: repo })
  /** Run the script in a repository whose VERSION file holds `base`, with itself as the remote. */
  const next = (base: string) => {
    fs.writeFileSync(path.join(repo, 'VERSION'), base)
    return execFileSync('bash', [script, '.'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  }

  beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dockgui-version-'))
    git('init', '--quiet')
    git('commit', '--quiet', '--allow-empty', '-m', 'first')
    for (const tag of ['v0.1.0', 'v0.1.1', 'v0.1.10', 'v0.2.5', 'v0.10.3', 'v0.1.99-rc1', 'not-a-version']) git('tag', tag)
    git('tag', '-a', 'v0.1.2', '-m', 'annotated') // the remote lists these twice, the second time as v0.1.2^{}
  })
  afterAll(() => fs.rmSync(repo, { recursive: true, force: true }))

  it('starts a new major.minor at patch 0', () => {
    expect(next('0.3\n')).toBe('0.3.0')
  })

  it('goes one above the highest patch released for this major.minor, compared as numbers', () => {
    expect(next('0.1\n')).toBe('0.1.11')
    expect(next('0.2')).toBe('0.2.6')
    expect(next('0.10')).toBe('0.10.4')
  })

  it('refuses a VERSION file that is not major.minor', () => {
    for (const bad of ['1', '1.2.3', 'v1.2', '']) expect(() => next(bad)).toThrow(/must hold major\.minor/)
  })
})

describe('running version', () => {
  it('is "dev" unless the image was built with one', () => {
    expect(loadConfig({}).version).toBe('dev')
    expect(loadConfig({ DOCKGUI_VERSION: '0.1.11' }).version).toBe('0.1.11')
  })
})
