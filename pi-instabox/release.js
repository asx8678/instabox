import { readFileSync } from 'node:fs'
import { digest } from './storage.js'

// Intentional allowlist. The privileged service never evaluates uploaded code,
// loads project modules, or runs a command selected by the job envelope.
const app = ['storage.js', 'policy.js', 'jobs.js', 'workspace.js', 'transfer.js', 'protocol.js',
  ...['autonomous', 'deepseek', 'role-prompts', 'checkpoint', 'coding-contract', 'coding-control', 'containment', 'entry', 'guard', 'main', 'managed', 'project', 'project-tests', 'retry', 'rpc', 'test-receipt']
    .map(name => `remote/${name}.mjs`)]
const runtime = ['runner.mjs', 'pause.mjs', 'loopback.mjs', 'coding.mjs', 'coding-contract.mjs', 'project.mjs', 'retry.mjs', 'node-tests.mjs', 'python-tests.mjs', 'test-runner.mjs']
export function releaseFiles() {
  const read = file => readFileSync(new URL(file, import.meta.url))
  return [
    ['app/package.json', Buffer.from('{"type":"module"}')],
    ...app.map(file => [`app/${file}`, read(file)]),
    ...runtime.map(file => [`runtime/${file}`, read('remote/' + file)]),
  ]
}
export const checksumList = files => files.map(([path, bytes]) => `${digest(bytes)}  ${path}\n`).join('')
export const releaseDigest = () => digest(checksumList(releaseFiles()))

// Part of the recipe digest, not an extra install step at run time. Run only
// on a fresh, credential-free builder. Use base64 so bytes are deterministic
// and neither bash nor the CLI parses module source as shell input.
export function releaseInstall() {
  const files = releaseFiles()
  files.push(['SHA256SUMS', Buffer.from(checksumList(files))])
  return `(
  test "$HOME" = /data/home
  test -d /run/systemd/system && test -f /sys/fs/cgroup/cgroup.controllers
  command -v flock systemctl systemd-run sha256sum >/dev/null
  stage=$(mktemp -d)
  trap 'rm -rf -- "$stage"' EXIT
  cd "$stage"
  mkdir -p app/remote runtime
  ${files.map(([path, bytes]) => `printf '%s' '${bytes.toString('base64')}' | base64 -d > ${path}`).join('\n  ')}
  sha256sum --check --strict --quiet SHA256SUMS
  cp -R -P "$root/node_modules" runtime/node_modules
  mkdir runtime/fabric
  cp -R -P "$HOME/.pi/agent/npm/node_modules" runtime/fabric/node_modules
  test -f runtime/fabric/node_modules/pi-fabric/dist/extension-bootstrap.js
  test -f runtime/node_modules/pyodide/pyodide.asm.wasm
  test -f runtime/node_modules/pyodide/python_stdlib.zip
  test -x runtime/node_modules/.bin/node && test -x runtime/node_modules/.bin/pi
  test "$(realpath runtime/node_modules/.bin/node)" = "$(pwd -P)/runtime/node_modules/node-linux-x64/bin/node"
  test "$(realpath runtime/node_modules/.bin/pi)" = "$(pwd -P)/runtime/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"
  chmod -R u=rwX,go=rX app runtime
  chmod 644 SHA256SUMS
  sudo -n -- mkdir -m 0755 /opt/pi-instabox
  sudo -n -- cp -R -P app runtime SHA256SUMS /opt/pi-instabox/
  sudo -n -- chown -hR root:root /opt/pi-instabox
  sudo -n -- chmod -R u=rwX,go=rX /opt/pi-instabox
  sudo -n -- install -d -o root -g root -m 0700 /var/lib/pi-instabox
  cd /opt/pi-instabox
  test "$(realpath runtime/node_modules/.bin/node)" = /opt/pi-instabox/runtime/node_modules/node-linux-x64/bin/node
  test "$(stat -c %u runtime/node_modules/node-linux-x64/bin/node)" = 0
  sha256sum --check --strict --quiet SHA256SUMS
  sudo -n -- /opt/pi-instabox/runtime/node_modules/.bin/node /opt/pi-instabox/app/remote/entry.mjs check
)`
}
