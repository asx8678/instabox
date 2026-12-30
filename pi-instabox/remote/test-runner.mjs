// Unprivileged post-gate entry. Never forward test output to the host.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { projectLimits, readProject, testPaths, testRunner } from './project.mjs'
import { runPython } from './python-tests.mjs'

const bootstrap = fileURLToPath(new URL('./node-tests.mjs', import.meta.url))

function runNode(repo, file, budget) {
  return new Promise(resolve => {
    const marker = randomBytes(32).toString('hex')
    const child = spawn(process.execPath, [
      '--permission', `--allow-fs-read=${repo}`, '--experimental-strip-types',
      `--allow-fs-read=${bootstrap}`, bootstrap, file,
    ], { cwd: repo, env: { LANG: 'C' }, shell: false, stdio: ['pipe', 'pipe', 'pipe'] })
    let failed = false, output = ''
    function abort() {
      if (failed) return
      failed = true
      child.kill('SIGKILL')
    }
    const timer = setTimeout(abort, Math.max(1, budget.deadline - Date.now()))
    child.once('error', abort)
    child.stdin.on('error', abort)
    child.stdin.end(marker)
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('error', abort)
      stream.on('data', chunk => {
        budget.bytes -= chunk.length
        if (budget.bytes < 0) abort()
        else if (stream === child.stdout) output += chunk.toString('latin1')
      })
    }
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolve(!failed && code === 0 && !signal && output.endsWith(marker))
    })
  })
}

// root contains only the read-only focused project staged by the service.
export async function runTests(root, files) {
  try {
    if (typeof root !== 'string' || !lstatSync(root).isDirectory() || !Array.isArray(files) ||
        !files.length || files.length > projectLimits.tests) return false
    const repo = realpathSync(root)
    if (/[*,\r\n]/.test(repo)) return false
    const selected = testPaths(files)
    if (selected.length !== files.length || selected.some((path, i) => path !== files[i])) return false
    const runner = testRunner(selected)
    readProject(repo, selected)
    const budget = { bytes: 256 * 1024, deadline: Date.now() + 15_000 }
    // Separate processes ensure an empty file cannot hide behind another pass.
    for (const file of selected) {
      if (!file.endsWith('.py') && !await runNode(repo, file, budget)) return false
    }
    return runner === 'node-test' || await runPython(repo, selected.filter(file => file.endsWith('.py')))
  } catch {
    return false
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = 1
  try {
    const selection = JSON.parse(readFileSync('/work/project-tests.json', 'utf8'))
    if (Object.keys(selection).length === 1 && await runTests('/work/repo', selection.files)) process.exitCode = 0
  } catch {
    // Missing or malformed staging data is a silent failure.
  }
}
