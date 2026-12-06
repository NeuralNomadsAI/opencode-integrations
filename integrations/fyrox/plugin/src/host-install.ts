// The installed part: the crates opencode/fyrox (the editor plugin) and opencode/link in a Fyrox game
// project, a dependency of the project's editor crate, and one line in editor/src/main.rs that registers
// the plugin. The project's own Fyrox builds it, so the plugin always matches the engine.

import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { readStoredZip } from "../../../../packages/integration-kit/src/zip.ts"
import type { HostInspection, InstallHostOutput, IntegrationMarker } from "./kit.ts"
import { packageRoot } from "./paths.ts"

const CRATE = "opencode_link_fyrox"
const DEPENDENCY = `${CRATE} = { path = "../opencode/fyrox" }`
const REGISTER = `editor.add_editor_plugin(${CRATE}::OpenCodeLink::new(&event_loop));`

function readText(file: string) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

// The game project: the folder (or its nearest parent) whose editor crate depends on fyroxed_base.
export function fyroxProject(start?: string): string | undefined {
  if (!start) return undefined
  let folder = resolve(start)
  for (;;) {
    if (/fyroxed_base/.test(readText(join(folder, "editor", "Cargo.toml")) ?? "")) return folder
    const parent = dirname(folder)
    if (parent === folder) return undefined
    folder = parent
  }
}

// editor/Cargo.toml with the plugin's dependency, keeping every other line.
export function addDependency(cargoToml: string): string {
  if (cargoToml.includes(`${CRATE} =`)) return cargoToml
  const eol = cargoToml.includes("\r\n") ? "\r\n" : "\n"
  const header = /^\[dependencies\][^\n]*\n/m.exec(cargoToml)
  if (!header) return `${cargoToml.trimEnd()}${eol}${eol}[dependencies]${eol}${DEPENDENCY}${eol}`
  const at = header.index + header[0].length
  return `${cargoToml.slice(0, at)}${DEPENDENCY}${eol}${cargoToml.slice(at)}`
}

// editor/src/main.rs with the plugin registered just before the editor runs.
export function registerPlugin(main: string): string | undefined {
  if (main.includes(REGISTER)) return main
  const run = /^([ \t]*)editor\.run\(event_loop\)/m.exec(main)
  if (!run) return undefined
  const eol = main.includes("\r\n") ? "\r\n" : "\n"
  return `${main.slice(0, run.index)}${run[1]}${REGISTER}${eol}${main.slice(run.index)}`
}

export function inspectHost(project?: string): HostInspection {
  const folder = fyroxProject(project)
  if (!folder) return { kind: "not-inspected" }
  const crate = readText(join(folder, "opencode", "fyrox", "Cargo.toml")) ?? ""
  const version = new RegExp(`^name = "${CRATE}"`, "m").test(crate)
    ? /^version = "([^"]+)"/m.exec(crate)?.[1]
    : undefined
  const main = readText(join(folder, "editor", "src", "main.rs")) ?? ""
  if (!version || !main.includes(REGISTER)) return { kind: "not-found" }
  return { kind: "found", version }
}

export function installHost(marker: IntegrationMarker, project?: string): InstallHostOutput {
  const folder = fyroxProject(project)
  if (!folder)
    return {
      outcome: "refused",
      detail: "Name a Fyrox game project (the folder with editor/Cargo.toml): fyrox_install_host project.",
    }
  const host = marker.host
  if (!host) return { outcome: "refused" }
  const archive = readFileSync(join(packageRoot, host.payload))
  if (createHash("sha256").update(archive).digest("hex") !== host.sha256)
    return { outcome: "failed", detail: "Host payload checksum mismatch." }

  const existing = readText(join(folder, "opencode", "fyrox", "Cargo.toml"))
  if (existing !== undefined && !existing.includes(`name = "${CRATE}"`))
    return { outcome: "refused", detail: "opencode/fyrox in this project is not OpenCode Link: move it away first." }
  const mainPath = join(folder, "editor", "src", "main.rs")
  const main = registerPlugin(readText(mainPath) ?? "")
  if (main === undefined)
    return {
      outcome: "refused",
      detail: "editor/src/main.rs has no editor.run(event_loop) to register the plugin before.",
    }
  const before = inspectHost(folder)

  for (const dir of ["fyrox", "link"]) rmSync(join(folder, "opencode", dir), { recursive: true, force: true })
  for (const entry of readStoredZip(archive)) {
    const target = join(folder, entry.name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, entry.data)
  }
  const cargoPath = join(folder, "editor", "Cargo.toml")
  writeFileSync(cargoPath, addDependency(readFileSync(cargoPath, "utf8")))
  writeFileSync(mainPath, main)

  const after = inspectHost(folder)
  const rebuild = "Rebuild and restart the editor (cargo run --package editor --release) to load it."
  if (before.kind !== "found") return { outcome: "installed", detail: rebuild }
  if (after.kind === "found" && before.version === after.version) return { outcome: "unchanged" }
  return { outcome: "updated", detail: rebuild }
}
