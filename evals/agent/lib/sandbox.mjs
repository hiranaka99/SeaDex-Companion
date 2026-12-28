import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const HOME = homedir()
export const CACHE = process.env.AGENT_EVAL_CACHE || join(HOME, '.cache', 'seadex-agent-eval')
/** Where the checkout sits inside the sandbox, as in real sessions. */
export const REPO = join(HOME, 'SeaDex-Companion')

const TOOLCHAINS = ['.local/bin', '.local/share/claude', '.local/share/vite-plus', '.vite-plus'].map(path =>
  join(HOME, path),
)

/**
 * The access token only, and only in the environment: a copied refresh token would sign the real session out. Waits
 * while the token is about to expire, as any open Claude Code session renews it.
 */
export async function accessToken() {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return process.env.CLAUDE_CODE_OAUTH_TOKEN
  for (let minute = 0; minute < 60; minute++) {
    const { accessToken, expiresAt } = JSON.parse(
      readFileSync(join(HOME, '.claude', '.credentials.json'), 'utf8'),
    ).claudeAiOauth
    if (expiresAt - Date.now() > 15 * 60_000) return accessToken
    if (!minute) console.log('The Claude sign-in expires soon. Waiting for an open Claude Code session to renew it…')
    await new Promise(resolve => setTimeout(resolve, 60_000))
  }
  throw new Error('The Claude sign-in was not renewed. Open Claude Code once, then run again.')
}

/**
 * Runs a command that sees the machine read-only, `home` as the home folder and nothing of the real one: no GitHub
 * sign-in, no real checkout, no T3 Code. Only the network is shared, which Claude Code needs.
 */
export function sandboxed(home, command, { env = {}, cwd = REPO, shims, timeoutMs = 600_000, input = '' } = {}) {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/run']
  args.push('--ro-bind-try', '/run/systemd/resolve', '/run/systemd/resolve', '--bind', home, HOME)
  for (const path of TOOLCHAINS) if (existsSync(path)) args.push('--ro-bind', realpathSync(path), path)
  if (shims) args.push('--ro-bind', join(shims, 'gh'), '/usr/bin/gh')
  args.push('--unshare-pid', '--unshare-ipc', '--die-with-parent', '--new-session', '--clearenv')
  const settings = {
    HOME,
    PATH: process.env.PATH,
    USER: 'dev',
    LANG: 'C.UTF-8',
    TERM: 'dumb',
    SHELL: '/bin/bash',
    ...env,
  }
  for (const [name, value] of Object.entries(settings)) args.push('--setenv', name, value)
  args.push('--chdir', cwd, ...command)
  return new Promise(resolve => {
    const child = spawn('bwrap', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    child.stdout.on('data', chunk => (stdout += chunk))
    child.stderr.on('data', chunk => (stderr += chunk))
    child.on('close', code => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
    child.stdin.end(input)
  })
}
