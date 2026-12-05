import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import type { HostInspection, InstallHostOutput, IntegrationMarker } from "./kit.ts"

export function defaultRuntimeDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.USD_PREVIS_RUNTIME_DIR) return env.USD_PREVIS_RUNTIME_DIR
  if (env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "usd-previs", "runtime")
  return join(homedir(), ".local", "share", "usd-previs", "runtime")
}

export function inspectHost(env: NodeJS.ProcessEnv = process.env): HostInspection {
  const dir = defaultRuntimeDir(env)
  const manifest = join(dir, "manifest.json")
  if (existsSync(manifest)) {
    try {
      const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { version?: unknown }
      if (typeof parsed.version === "string" && parsed.version) {
        return { kind: "found", version: parsed.version }
      }
    } catch {
      return { kind: "not-inspected" }
    }
  }
  if (existsSync(join(dir, "ovrtx", "bin")) && existsSync(join(dir, "ovstage", "bin"))) {
    return { kind: "found", version: "0.1.0" }
  }
  return { kind: "not-found" }
}

export function installHost(_marker: IntegrationMarker): InstallHostOutput {
  return {
    outcome: "refused",
    detail:
      "Run `usd-previs install-runtime` to download NVIDIA ovstage + ovrtx directly from NVIDIA GitHub Releases, then start `usd-previs --scene <file.usda>`.",
  }
}
