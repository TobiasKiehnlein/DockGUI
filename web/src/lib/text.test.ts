import { describe, expect, it } from 'vitest'
import { ago, bytes, duration, parseAnsi, plainText, searchPattern, shellQuote, tag, tagLevels } from './text.ts'

describe('ANSI colours', () => {
  it('keeps colours and weight as styled runs', () => {
    expect(parseAnsi('plain \x1b[31mred \x1b[1mbold red\x1b[0m back')).toEqual([
      { text: 'plain ' },
      { text: 'red ', color: 'var(--ansi-1)' },
      { text: 'bold red', color: 'var(--ansi-1)', bold: true },
      { text: ' back' },
    ])
  })
  it('understands bright, 256-colour and true-colour codes, and ignores backgrounds', () => {
    expect(parseAnsi('\x1b[92mok\x1b[39m \x1b[38;5;196mx\x1b[38;2;1;2;3my\x1b[48;5;21;4mz')).toEqual([
      { text: 'ok', color: 'var(--ansi-2)' },
      { text: ' ', color: undefined },
      { text: 'x', color: 'rgb(255,0,0)' },
      { text: 'y', color: 'rgb(1,2,3)' },
      { text: 'z', color: 'rgb(1,2,3)', underline: true },
    ])
  })
  it('drops cursor movement and other sequences that are not colours', () => {
    expect(plainText(parseAnsi('a\x1b[2K\x1b[1Gb\x1b]0;title\x07c\x1b[?25ld'))).toBe('abcd')
  })
  it('leaves ordinary text alone', () => {
    expect(parseAnsi('[INFO] 100% done')).toEqual([{ text: '[INFO] 100% done' }])
    expect(parseAnsi('')).toEqual([])
  })
})

describe('highlighting', () => {
  it('marks every hit, case-insensitively, without losing the colour', () => {
    const hits = tag(parseAnsi('\x1b[32mConsuming\x1b[0m consumption'), searchPattern('consum')!, { mark: true })
    expect(hits).toEqual([
      { text: 'Consum', color: 'var(--ansi-2)', mark: true },
      { text: 'ing', color: 'var(--ansi-2)' },
      { text: ' ' },
      { text: 'consum', mark: true },
      { text: 'ption' },
    ])
  })
  it('treats the search text literally', () => {
    expect(searchPattern('')).toBe(null)
    expect(tag([{ text: 'a.b a+b (x)' }], searchPattern('a.b')!, { mark: true }).filter((s) => s.mark).map((s) => s.text)).toEqual(['a.b'])
    expect(tag([{ text: '(x)' }], searchPattern('(x')!, { mark: true })[0]).toEqual({ text: '(x', mark: true })
  })
  it('picks out the level word', () => {
    expect(tagLevels([{ text: '[WARN] Mail account: login took 4.8 s' }])[0]).toEqual({ text: '[WARN]', level: 'warn' })
    expect(tagLevels([{ text: 'ts ERROR boom' }])[1]).toEqual({ text: 'ERROR', level: 'error' })
    expect(tagLevels([{ text: 'forewarned, no errors' }])).toEqual([{ text: 'forewarned, no errors' }])
  })
})

describe('formatting', () => {
  it('quotes a command only where a shell needs it', () => {
    expect(shellQuote(['docker', 'compose', 'up', '-d', '--remove-orphans'])).toBe('docker compose up -d --remove-orphans')
    expect(shellQuote(['rm', '-r', '/opt/stacks/my stack'])).toBe("rm -r '/opt/stacks/my stack'")
    expect(shellQuote(['echo', "it's"])).toBe("echo 'it'\\''s'")
  })
  it('shows durations and ages the way the mockup does', () => {
    expect(duration(420)).toBe('420 ms')
    expect(duration(4200)).toBe('4.2 s')
    expect(duration(125_000)).toBe('2 min 5 s')
    expect(ago(0, 5000)).toBe('just now')
    expect(ago(0, 120_000)).toBe('2 minutes ago')
    expect(ago(0, 3 * 3600_000)).toBe('3 hours ago')
  })
  it('shows sizes in Docker’s units, to three digits', () => {
    expect([0, 512, 999, 1000, 9_003, 94_089_416, 373_556_240, 999_600_000, 6_381_029_239, 26_965_149_769].map(bytes)).toEqual([
      '0 B', '512 B', '999 B', '1.00 kB', '9.00 kB', '94.1 MB', '374 MB', '1.00 GB', '6.38 GB', '27.0 GB',
    ])
    expect(bytes(5e15)).toBe('5000 TB')
  })
})
