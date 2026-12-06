// Packs the editor plugin crate and the shared OpenCode Link crate into host/fyrox/opencode_link-<version>.zip.
// The install copies them into the game project as opencode/fyrox and opencode/link.
// Usage: node scripts/build-host.ts [--check]

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { writeStoredZip } from "../../../../packages/integration-kit/src/zip.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const repo = join(root, "..", "..", "..")
const sources = {
  "opencode/fyrox": join(root, "..", "host", "opencode", "fyrox"),
  "opencode/link": join(repo, "packages", "link-rs"),
}
const pkgPath = join(root, "package.json")
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
const crate = readFileSync(join(sources["opencode/fyrox"], "Cargo.toml"), "utf8")
if (/^version = "([^"]+)"/m.exec(crate)?.[1] !== pkg.version) throw new Error("Host crate and plugin versions differ")
const check = process.argv.includes("--check")

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.name === "target" || entry.name === "Cargo.lock"
      ? []
      : entry.isDirectory()
        ? walk(join(dir, entry.name))
        : [join(dir, entry.name)],
  )

const entries = Object.entries(sources).flatMap(([prefix, dir]) =>
  walk(dir).map((file) => ({
    name: `${prefix}/${relative(dir, file).replaceAll("\\", "/")}`,
    data: Buffer.from(readFileSync(file, "utf8").replaceAll("\r\n", "\n")),
  })),
)

const payload = writeStoredZip(entries.sort((a, b) => (a.name < b.name ? -1 : 1)))
const name = `host/fyrox/opencode_link-${pkg.version}.zip`
const digest = createHash("sha256").update(payload).digest("hex")
const file = join(root, name)
if (check) {
  if (
    !existsSync(file) ||
    !readFileSync(file).equals(payload) ||
    pkg.opencodeIntegration.host.sha256 !== digest ||
    pkg.opencodeIntegration.host.payload !== name
  ) {
    throw new Error("Fyrox host payload is stale: run npm run build:host --workspace @neuralnomads/opencode-fyrox")
  }
} else {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, payload)
  pkg.opencodeIntegration.host.payload = name
  pkg.opencodeIntegration.host.sha256 = digest
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
}
console.log(`Fyrox host ${check ? "verified" : "built"}: ${pkg.version}`)
