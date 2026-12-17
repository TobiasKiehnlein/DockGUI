// Webhooks around what DockGUI does to a stack: one before the commands, one after them. DockGUI
// waits for each answer, so the other side (a Node-RED flow that takes snapshots, say) can finish
// its work before the stack changes.
import type { Stack } from '../schema.ts'
import type { Action } from './commands.ts'
import type { Container } from './model.ts'
import type { Meta, Runner } from './runner.ts'

/** The actions that have hooks. Starting and restarting change no image and no data, so they have none. */
export const HOOK_ACTIONS = ['deploy', 'update', 'stop', 'delete'] as const satisfies Action[]
export type HookAction = (typeof HOOK_ACTIONS)[number]
export type HookEvent = `${'pre' | 'post'}_${HookAction}`
export const HOOK_EVENTS = HOOK_ACTIONS.flatMap((action) => [`pre_${action}`, `post_${action}`] as HookEvent[])
export type Hooks = { urls: Partial<Record<HookEvent, string>>; timeoutMs: number }

export const isHookAction = (action: string): action is HookAction => (HOOK_ACTIONS as readonly string[]).includes(action)

/**
 * What a hook is told, as JSON. `stack` is the stack as it was when the action was asked for, and
 * `containers` are the ones of this stack on this host: their mounts say what to snapshot.
 */
export function hookBody(event: HookEvent, stack: Stack, containers: Container[], by: string, host: string) {
  const mounts = containers.flatMap((c) => c.Mounts ?? [])
  const unique = (values: (string | undefined)[]) => [...new Set(values.filter((v): v is string => !!v))].sort()
  return {
    event,
    action: event.slice(event.indexOf('_') + 1) as HookAction,
    phase: event.startsWith('pre') ? ('pre' as const) : ('post' as const),
    stack: stack.name,
    dir: stack.dir, // the stack's folder, with its compose file
    mode: stack.mode,
    status: stack.status, // before the action
    by, // who or what asked for it: a user name, "auto-update" or "Home Assistant"
    host,
    services: stack.services.map((s) => ({ name: s.name, image: s.image, update: s.update?.status ?? null })),
    volumes: unique(mounts.map((m) => (m.Type === 'volume' ? m.Name : undefined))), // Docker volumes in use
    binds: unique(mounts.map((m) => (m.Type === 'bind' ? m.Source : undefined))), // host paths mounted into containers
    time: new Date().toISOString(),
  }
}
export type HookBody = ReturnType<typeof hookBody> & { ok?: boolean; exit_code?: number } // the last two: after the action only

/**
 * POST the event and wait for the answer. It is listed with the commands, as the curl that does the
 * same, with the status and the answer as its output. Exit code 0 means the hook said yes (2xx);
 * the others are curl's: 22 for another status, 28 for no answer in time, 7 for no connection.
 */
export function callHook(runner: Runner, url: string, body: HookBody, timeoutMs: number, meta: Meta) {
  const json = JSON.stringify(body)
  const argv = ['curl', '-fsS', '-m', String(timeoutMs / 1000), '-H', 'Content-Type: application/json', '-d', json, url]
  return runner.record({ argv, cwd: body.dir ?? '/' }, { stack: meta.stack, user: meta.user }, async (output) => {
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: json, signal: AbortSignal.timeout(timeoutMs) })
      const answer = (await res.text()).trim().slice(0, 2000)
      output(`HTTP ${res.status}${answer ? `\n${answer}` : ''}\n`)
      return res.ok ? 0 : 22
    } catch (e) {
      const late = (e as Error).name === 'TimeoutError'
      output(late ? `No answer within ${timeoutMs / 1000} seconds\n` : `${((e as Error).cause as Error | undefined)?.message || (e as Error).message}\n`)
      return late ? 28 : 7
    }
  })
}
