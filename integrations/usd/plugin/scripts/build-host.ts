// Packs the USD host manifest + embedded PsychoScript panel into host/usd/opencode_link-<version>.zip.
// Usage: node scripts/build-host.ts [--check]

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { writeStoredZip } from "../../../../packages/integration-kit/src/zip.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const hostDir = join(root, "..", "host")
const panelDir = join(root, "panel")
const pkgPath = join(root, "package.json")
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
const manifest = JSON.parse(readFileSync(join(hostDir, "manifest.json"), "utf8")) as { version?: string }
if (manifest.version !== pkg.version) throw new Error("Host and plugin versions differ")
const check = process.argv.includes("--check")

const walk = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
      )
    : []

const entries = [
  ...walk(hostDir).map((file) => ({
    name: `usd/${relative(hostDir, file).replaceAll("\\", "/")}`,
    data: Buffer.from(readFileSync(file, "utf8").replaceAll("\r\n", "\n")),
  })),
  ...walk(panelDir).map((file) => ({
    name: `panel/${relative(panelDir, file).replaceAll("\\", "/")}`,
    data: Buffer.from(readFileSync(file, "utf8").replaceAll("\r\n", "\n")),
  })),
]

const payload = writeStoredZip(entries.sort((a, b) => (a.name < b.name ? -1 : 1)))
const name = `host/usd/opencode_link-${pkg.version}.zip`
const digest = createHash("sha256").update(payload).digest("hex")
const file = join(root, name)
if (check) {
  if (
    !existsSync(file) ||
    !readFileSync(file).equals(payload) ||
    pkg.opencodeIntegration.host.sha256 !== digest ||
    pkg.opencodeIntegration.host.payload !== name
  ) {
    throw new Error("USD host payload is stale: run npm run build:host --workspace @neuralnomads/opencode-usd")
  }
} else {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, payload)
  pkg.opencodeIntegration.host.payload = name
  pkg.opencodeIntegration.host.sha256 = digest
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
}
console.log(`USD host ${check ? "verified" : "built"}: ${pkg.version}`)
