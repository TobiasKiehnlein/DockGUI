// Pure text helpers: ANSI colours for log lines, highlighting, and small formatters.

export type Segment = {
  text: string
  color?: string
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  mark?: boolean // a search hit
  level?: 'warn' | 'error'
}
type Style = Omit<Segment, 'text'>

/** xterm's 256-colour table. The first 16 follow the theme. */
function colour256(n: number): string {
  if (n < 16) return `var(--ansi-${n % 8})`
  if (n < 232) {
    const level = (v: number) => (v ? v * 40 + 55 : 0)
    const i = n - 16
    return `rgb(${level(Math.floor(i / 36))},${level(Math.floor(i / 6) % 6)},${level(i % 6)})`
  }
  const grey = (n - 232) * 10 + 8
  return `rgb(${grey},${grey},${grey})`
}

// SGR colour sequences are kept; every other escape sequence is dropped.
const ESCAPES = /\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g

/** Split text into runs of one style. Foreground colours and weight are kept; backgrounds are not. */
export function parseAnsi(input: string): Segment[] {
  const out: Segment[] = []
  let style: Style = {}
  let last = 0
  for (const m of input.matchAll(ESCAPES)) {
    if (m.index > last) out.push({ text: input.slice(last, m.index), ...style })
    last = m.index + m[0].length
    if (m[1] === undefined) continue
    const codes = m[1] === '' ? [0] : m[1].split(';').map(Number)
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]!
      // 38 and 48 take arguments: "5;n" or "2;r;g;b"
      const extended = (): string | undefined => {
        if (codes[i + 1] === 5) return colour256(codes[(i += 2)] ?? 0)
        if (codes[i + 1] === 2) return `rgb(${codes[i + 2] ?? 0},${codes[i + 3] ?? 0},${codes[(i += 4)] ?? 0})`
      }
      if (c === 0) style = {}
      else if (c === 1) style = { ...style, bold: true }
      else if (c === 2) style = { ...style, dim: true }
      else if (c === 3) style = { ...style, italic: true }
      else if (c === 4) style = { ...style, underline: true }
      else if (c === 22) style = { ...style, bold: undefined, dim: undefined }
      else if (c === 23) style = { ...style, italic: undefined }
      else if (c === 24) style = { ...style, underline: undefined }
      else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) style = { ...style, color: `var(--ansi-${c % 10})` }
      else if (c === 38) style = { ...style, color: extended() }
      else if (c === 39) style = { ...style, color: undefined }
      else if (c === 48) extended()
    }
  }
  if (last < input.length) out.push({ text: input.slice(last), ...style })
  return out
}

export const plainText = (segments: Segment[]) => segments.map((s) => s.text).join('')

/** Give every match of `pattern` (a global RegExp) the extra properties, keeping its style. */
export function tag(segments: Segment[], pattern: RegExp, extra: Partial<Segment>): Segment[] {
  const out: Segment[] = []
  for (const s of segments) {
    let last = 0
    for (const m of s.text.matchAll(pattern)) {
      if (!m[0]) continue
      if (m.index > last) out.push({ ...s, text: s.text.slice(last, m.index) })
      out.push({ ...s, ...extra, text: m[0] })
      last = m.index + m[0].length
    }
    if (last < s.text.length) out.push({ ...s, text: s.text.slice(last) })
  }
  return out
}

const WARN = /\[?\bWARN(?:ING)?\b\]?/g
const ERROR = /\[?\b(?:ERROR|FATAL|CRITICAL|PANIC)\b\]?/g
/** Make the level word of a log line stand out, as in the mockup. */
export const tagLevels = (segments: Segment[]) => tag(tag(segments, WARN, { level: 'warn' }), ERROR, { level: 'error' })

// ponytail: a search hit that straddles a colour change is not highlighted, because each coloured
// run is searched on its own. Matching across runs needs offsets into the joined text.
export function searchPattern(query: string): RegExp | null {
  return query ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi') : null
}

/** A command the way a person would type it. */
export const shellQuote = (argv: string[]) =>
  argv.map((a) => (/^[\w@%+=:,./{}-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`)).join(' ')

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`
}

/** A size in bytes, in the units Docker uses (powers of 1000), to three digits. */
export function bytes(n: number): string {
  const units = ['B', 'kB', 'MB', 'GB', 'TB']
  let i = 0
  for (; n >= 999.5 && i < units.length - 1; i++) n /= 1000
  return `${i === 0 || n >= 99.95 ? Math.round(n) : n >= 9.995 ? n.toFixed(1) : n.toFixed(2)} ${units[i]}`
}

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'always' })
export function ago(then: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - then) / 1000))
  if (seconds < 10) return 'just now'
  if (seconds < 60) return relative.format(-seconds, 'second')
  if (seconds < 3600) return relative.format(-Math.floor(seconds / 60), 'minute')
  if (seconds < 86_400) return relative.format(-Math.floor(seconds / 3600), 'hour')
  return relative.format(-Math.floor(seconds / 86_400), 'day')
}
