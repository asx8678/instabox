// The enclosing test service stages ONLY the focused files, read-only. `files`
// designates the Python tests, not all the importable modules in that tree.
import { spawn } from 'node:child_process'
import { constants as fs, lstatSync, readFileSync, readdirSync, realpathSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const entry = fileURLToPath(import.meta.url)
const limit = 256 * 1024
const receipt = 'unittest:pass\n'
const testName = /^(?:test_.*|.*_test)\.py$/

function sources(root, files) {
  if (!Array.isArray(files) || !files.length || files.length > 12 ||
      !Array.from(files).every(file => typeof file === 'string') || new Set(files).size !== files.length) throw Error()
  const paths = []
  let count = 0, bytes = 0
  function walk(prefix) {
    for (const name of readdirSync(join(root, prefix))) {
      const path = prefix + name
      if (path.length > 1024 || name.length > 80 || !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*$/.test(name) ||
          /^(?:node_modules|__pycache__|venv)$/i.test(name)) throw Error()
      const stat = lstatSync(join(root, path))
      if (stat.isDirectory()) walk(path + '/')
      else {
        if (!stat.isFile() || stat.nlink !== 1 || ++count > 128 || stat.size > 49152 ||
            (bytes += stat.size) > 131072) throw Error()
        if (name.endsWith('.py')) paths.push(path)
      }
    }
  }
  walk('')
  const tests = paths.filter(path => testName.test(basename(path)))
  if (tests.length !== files.length || tests.some(path => !files.includes(path))) throw Error()
  return paths.sort()
}

export async function runPython(root, files) {
  try {
    if (typeof root !== 'string' || !lstatSync(root).isDirectory()) return false
    const repo = realpathSync(root)
    sources(repo, files)
    const loader = fileURLToPath(import.meta.resolve('pyodide'))
    const assets = dirname(loader)
    const reads = [entry, assets, join(dirname(assets), 'ws'), repo]
    if (reads.some(path => /[*,\r\n]/.test(path))) return false
    return await new Promise(resolve => {
      const child = spawn(process.execPath, [
        '--permission', ...reads.map(path => `--allow-fs-read=${path}`),
        entry, loader, JSON.stringify(files),
      ], { cwd: repo, env: {}, shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
      let failed = false, bytes = 0, output = ''
      function abort() {
        if (failed) return
        failed = true
        child.kill('SIGKILL')
      }
      const timer = setTimeout(abort, 15_000)
      child.once('error', abort)
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('error', abort)
        stream.on('data', chunk => {
          bytes += chunk.length
          if (bytes > limit) abort()
          else if (stream === child.stdout) output += chunk.toString('latin1')
        })
      }
      child.once('close', (code, signal) => {
        clearTimeout(timer)
        resolve(!failed && code === 0 && signal === null && output === receipt)
      })
    })
  } catch {
    return false
  }
}

// Never parse a test's output or treat an early zero exit as evidence. Validate
// each module separately, including actual successes, not just wasSuccessful().
const suite = `
import importlib.util, json, sys, unittest

def check_modules(names):
    sys.path.insert(0, '/project')
    for path in json.loads(names):
        name = path[:-3].replace('/', '.')
        spec = importlib.util.spec_from_file_location(name, '/project/' + path)
        if not spec or name in sys.modules:
            return False
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        spec.loader.exec_module(module)
        loader = unittest.TestLoader()
        tests = loader.loadTestsFromModule(module)
        expected = tests.countTestCases()
        if loader.errors or not expected:
            return False
        result = unittest.TestResult()
        successes = []
        result.addSuccess = successes.append
        tests.run(result)
        if (not result.wasSuccessful() or result.skipped or result.expectedFailures or
            result.unexpectedSuccesses or result.testsRun != expected or len(successes) != expected or
            not all(type(case).__module__ == name for case in successes)):
            return False
    return True

check_modules(_selection)
`

async function childMain(loader, selection) {
  const repo = process.cwd()
  const paths = sources(repo, JSON.parse(selection))
  const assets = dirname(loader)
  if (JSON.parse(readFileSync(join(assets, 'package.json'), 'utf8')).version !== '0.29.3') return
  const { loadPyodide } = await import(pathToFileURL(loader).href)
  // Local stdlib only. Do not expose the distributor's package catalog, CDN
  // fallback, or Node's globals to Python. The service denies network access.
  const { info } = JSON.parse(readFileSync(join(assets, 'pyodide-lock.json'), 'utf8'))
  // Emscripten NODEFS requests the numeric open flags via a private API
  // disabled by --permission. Supply only public fs.constants in this
  // single-use child during trusted loader initialization, never a binding.
  const binding = process.binding
  process.binding = name => {
    if (name !== 'constants') throw Error('Unsupported runtime binding.')
    return { fs }
  }
  let py
  try {
    py = await loadPyodide({
      indexURL: assets + '/', packageBaseUrl: assets + '/', lockFileContents: { info, packages: {} },
      packages: [], fullStdLib: false, jsglobals: Object.create(null), stdin: () => null,
    })
  } finally { process.binding = binding }
  let bytes = 0
  const discard = { raw() { if (++bytes > limit) process.exit(1) } }
  py.setStdout(discard)
  py.setStderr(discard)
  py.FS.mkdir('/project')
  for (const path of paths) {
    const target = '/project/' + path
    py.FS.mkdirTree(dirname(target))
    py.FS.writeFile(target, readFileSync(join(repo, path)))
  }
  py.FS.chdir('/project')
  py.globals.set('_selection', selection)
  if (py.runPython(suite) === true) {
    writeSync(1, receipt)
    process.exitCode = 0
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = 1
  try { await childMain(process.argv[2], process.argv[3]) } catch { process.exitCode = 1 }
}
