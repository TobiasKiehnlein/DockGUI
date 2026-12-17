// Runs CLI commands and remembers them for the activity drawer.
// One job at a time per stack; every listener sees the same live output.
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { ActivityEvent, Command } from '../schema.ts'
import type { Step } from './commands.ts'

export type Meta = {
  stack: string | null
  user: string
  envNames?: string[]
  env?: Record<string, string> // given to steps that ask for it with `exportEnv`; never recorded
}
export type Runner = ReturnType<typeof createRunner>

const MAX_OUTPUT = 200_000 // characters kept per command

export function createRunner(keep = 200) {
  const events = new EventEmitter<{ activity: [ActivityEvent] }>()
  events.setMaxListeners(0)
  const commands: Command[] = []
  const tails = new Map<string, Promise<unknown>>()
  let nextId = 1

  /**
   * List something as a command and run it: `run` writes its output and resolves with its exit
   * code. Resolves when it is through; never rejects.
   */
  async function record(shown: Pick<Step, 'argv' | 'cwd'>, meta: Meta, run: (output: (data: string) => void) => Promise<number>): Promise<Command> {
    const command: Command = {
      id: nextId++,
      stack: meta.stack,
      cwd: shown.cwd,
      argv: shown.argv,
      envNames: meta.envNames ?? [],
      user: meta.user,
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      output: '',
    }
    commands.push(command)
    if (commands.length > keep) commands.splice(0, commands.length - keep)
    events.emit('activity', { type: 'start', command: { ...command } })

    const output = (data: string) => {
      command.output = (command.output + data).slice(-MAX_OUTPUT)
      events.emit('activity', { type: 'output', id: command.id, data })
    }
    command.exitCode = await run(output).catch((e) => (output(`${(e as Error).message}\n`), 1))
    command.endedAt = Date.now()
    events.emit('activity', { type: 'end', id: command.id, exitCode: command.exitCode, endedAt: command.endedAt })
    return command
  }

  /** Run one command now. Resolves when it has exited; never rejects. */
  const exec = (step: Step, meta: Meta): Promise<Command> =>
    record(
      step,
      meta,
      (output) =>
        new Promise((end) => {
          const env = step.exportEnv ? { ...process.env, ...meta.env } : process.env
          const child = spawn(step.argv[0]!, step.argv.slice(1), { cwd: step.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
          if (step.quiet) child.stdout.resume()
          else child.stdout.setEncoding('utf8').on('data', output)
          child.stderr.setEncoding('utf8').on('data', output)
          child.on('error', (e) => {
            output(`${e.message}\n`)
            end(127)
          })
          child.on('close', (code) => end(code ?? 1))
        }),
    )

  /** Run steps in order, stopping at the first that fails. Returns the last command that ran. */
  async function execAll(steps: Step[], meta: Meta): Promise<Command | undefined> {
    let last: Command | undefined
    for (const step of steps) {
      last = await exec(step, meta)
      if (last.exitCode !== 0) break
    }
    return last
  }

  /** Queue a job behind whatever the stack is already doing. */
  function enqueue<T>(stack: string, job: () => Promise<T>): Promise<T> {
    const run = (tails.get(stack) ?? Promise.resolve()).then(job)
    const tail: Promise<unknown> = run.catch(() => {}).finally(() => {
      if (tails.get(stack) === tail) tails.delete(stack)
    })
    tails.set(stack, tail)
    return run
  }

  return { events, record, exec, execAll, enqueue, list: (): Command[] => commands.map((c) => ({ ...c })) }
}
