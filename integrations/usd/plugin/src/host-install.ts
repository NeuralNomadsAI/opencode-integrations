import { type ChildProcess, spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join } from "node:path"

import { boundedDetail, type HostInspection, type InstallHostOutput, type IntegrationMarker } from "./kit.ts"

const DEFAULT_RELEASE_BASE = "https://github.com/NeuralNomadsAI/opencode-integrations/releases/download"
const BINARY_DOWNLOAD_TIMEOUT_MS = 120_000
const RUNTIME_INSTALL_TIMEOUT_MS = 15 * 60_000

export type InstallDeps = {
  platform?: NodeJS.Platform
  arch?: string
  fetch?: typeof globalThis.fetch
  runInstallRuntime?: (binaryPath: string, runtimeDir: string, env: NodeJS.ProcessEnv) => Promise<void>
  runtimeTimeoutMs?: number
}

export function defaultDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.USD_PREVIS_DATA_DIR?.trim()) return env.USD_PREVIS_DATA_DIR.trim()
  if (platform === "win32") {
    const base = env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local")
    return join(base, "usd-previs")
  }
  const xdg = env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share")
  return join(xdg, "usd-previs")
}

export function defaultRuntimeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (env.USD_PREVIS_RUNTIME_DIR?.trim()) return env.USD_PREVIS_RUNTIME_DIR.trim()
  return join(defaultDataDir(env, platform), "runtime")
}

export function defaultBinaryPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const exe = platform === "win32" ? "usd-previs.exe" : "usd-previs"
  return join(defaultDataDir(env, platform), "bin", exe)
}

export function releaseAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (arch !== "x64") return null
  if (platform === "win32") return "usd-previs-windows-x86_64.exe"
  if (platform === "linux") return "usd-previs-linux-x86_64"
  return null
}

export function resolveUsdPrevisBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const explicit = env.USD_PREVIS_BIN?.trim()
  if (explicit && existsSync(explicit)) return explicit

  const installed = defaultBinaryPath(env, platform)
  if (existsSync(installed)) return installed

  const exe = platform === "win32" ? "usd-previs.exe" : "usd-previs"
  const pathEnv = env.PATH ?? env.Path ?? ""
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, exe)
    if (existsSync(candidate)) return candidate
  }
  return null
}

const OVSTAGE_VERSION = "0.4.0"
const OVRTX_VERSION = "0.7.0"

function readMarker(path: string): string | null {
  if (!existsSync(path)) return null
  try {
    return readFileSync(path, "utf8").trim()
  } catch {
    return ""
  }
}

export function hasValidRuntime(runtimeDir: string): boolean {
  const ovrtx = join(runtimeDir, "ovrtx", "bin")
  const ovstage = join(runtimeDir, "ovstage", "bin")
  const ovstageMarker = readMarker(join(runtimeDir, "ovstage", ".complete"))
  const hasOvstage =
    ovstageMarker !== null
      ? existsSync(ovstage) && ovstageMarker === OVSTAGE_VERSION
      : existsSync(ovstage) &&
        existsSync(join(ovstage, "plugins")) &&
        ((existsSync(join(ovstage, "ovstage.dll")) &&
          existsSync(join(ovstage, "ovstage-dynamic.dll")) &&
          existsSync(join(ovstage, "ovstage_history.dll"))) ||
          readdirSync(ovstage).some((name) => name.endsWith(".so") || name.includes(".so.")))
  const ovrtxMarker = readMarker(join(runtimeDir, "ovrtx", ".complete"))
  const hasShaders = existsSync(join(ovrtx, "cache", "shadercache", "vulkan", "gpu_foundation", "common", "version"))
  const hasMdl = existsSync(join(ovrtx, "library", "mdl", "Base", "OmniPBR.mdl"))
  const hasOvrtx = existsSync(ovrtx) && hasShaders && hasMdl && (ovrtxMarker === null || ovrtxMarker === OVRTX_VERSION)
  return hasOvstage && hasOvrtx
}

function readInstalledVersion(dataDir: string, runtimeDir: string): string | null {
  for (const file of [join(dataDir, "manifest.json"), join(runtimeDir, "manifest.json")]) {
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }
      if (typeof parsed.version === "string" && parsed.version.trim()) return parsed.version.trim()
    } catch {
      // Ignore corrupt manifest and try next candidate.
    }
  }
  return null
}

export function inspectHost(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): HostInspection {
  const dataDir = defaultDataDir(env, platform)
  const runtimeDir = defaultRuntimeDir(env, platform)
  const binary = resolveUsdPrevisBinary(env, platform)
  if (!binary || !hasValidRuntime(runtimeDir)) {
    return { kind: "not-found" }
  }
  return { kind: "found", version: readInstalledVersion(dataDir, runtimeDir) ?? "0.1.0" }
}

function killTree(child: ChildProcess) {
  if (child.pid === undefined) return
  if (process.platform === "win32") {
    // usd-previs owns its download/extraction children via a kill-on-close Job Object.
    child.kill()
    return
  }
  try {
    process.kill(-child.pid, "SIGKILL")
  } catch {
    child.kill("SIGKILL")
  }
}

export function runInstallRuntimeProcess(
  binaryPath: string,
  runtimeDir: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = RUNTIME_INSTALL_TIMEOUT_MS,
  args: string[] = ["install-runtime", "--dir", runtimeDir],
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      // Its own process group on Unix, so a timeout stops its downloads and extractions too.
      detached: process.platform !== "win32",
    })
    let stderr = ""
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2000)
    })
    let timedOut = false
    // A timeout stops the whole process tree and settles only once it is gone: the shared install is never
    // released while something still writes the runtime.
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
    }, timeoutMs)
    child.on("error", (err) => {
      // After a timeout, a failed kill must not settle early: only `close` (the process gone) does.
      if (timedOut) return
      clearTimeout(timer)
      reject(err)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (timedOut) reject(new Error("NVIDIA runtime download timed out"))
      else if (code === 0) resolve()
      else reject(new Error(stderr.trim() || `install-runtime exited with code ${code ?? 1}`))
    })
  })
}

const INSTALL_SYMBOL = Symbol.for("neuralnomads.usd.install")
type InstallStore = Record<symbol, Promise<InstallHostOutput> | undefined>

// The install in flight in this daemon, if any (every OpenCode location shares it).
export function installInFlight(): Promise<InstallHostOutput> | undefined {
  return (globalThis as unknown as InstallStore)[INSTALL_SYMBOL]
}

// One install at a time for the whole daemon: a second caller (a panel launch, the Install button, another
// project) joins the running one instead of writing the same files concurrently.
export function installHostShared(
  marker: IntegrationMarker,
  version: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<InstallHostOutput> {
  const store = globalThis as unknown as InstallStore
  const running = store[INSTALL_SYMBOL]
  if (running) return running
  const install = installHost(marker, version, env).finally(() => {
    if (store[INSTALL_SYMBOL] === install) store[INSTALL_SYMBOL] = undefined
  })
  store[INSTALL_SYMBOL] = install
  return install
}

export async function installHost(
  _marker: IntegrationMarker,
  version: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: InstallDeps = {},
): Promise<InstallHostOutput> {
  const platform = deps.platform ?? process.platform
  const arch = deps.arch ?? process.arch
  const asset = releaseAssetName(platform, arch)
  if (!asset) {
    return {
      outcome: "refused",
      detail: boundedDetail("USD RTX requires Windows x64 or Linux x64 with an NVIDIA RTX GPU."),
    }
  }

  const dataDir = defaultDataDir(env, platform)
  const runtimeDir = defaultRuntimeDir(env, platform)
  const binPath = defaultBinaryPath(env, platform)
  const fetchFn = deps.fetch ?? globalThis.fetch

  try {
    mkdirSync(join(dataDir, "bin"), { recursive: true })
    const releaseBase = (env.USD_PREVIS_RELEASE_BASE_URL?.trim() || DEFAULT_RELEASE_BASE).replace(/\/+$/, "")
    const url = `${releaseBase}/usd-v${version}/${asset}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), BINARY_DOWNLOAD_TIMEOUT_MS)
    let bytes: Buffer
    try {
      const res = await fetchFn(url, { signal: controller.signal, redirect: "follow" })
      if (!res.ok) {
        throw new Error(`Release binary download failed with HTTP ${res.status}`)
      }
      bytes = Buffer.from(await res.arrayBuffer())
    } finally {
      clearTimeout(timer)
    }
    if (bytes.length < 1024) {
      throw new Error("Downloaded usd-previs binary is empty or truncated")
    }
    const tmpPath = `${binPath}.tmp-${process.pid}-${Date.now()}`
    try {
      writeFileSync(tmpPath, bytes)
      if (platform !== "win32") chmodSync(tmpPath, 0o755)
      renameSync(tmpPath, binPath)
    } catch (error) {
      rmSync(tmpPath, { force: true })
      throw error
    }

    if (!hasValidRuntime(runtimeDir)) {
      const runtimeEnv = { ...env, USD_PREVIS_RUNTIME_DIR: runtimeDir }
      if (deps.runInstallRuntime) {
        await deps.runInstallRuntime(binPath, runtimeDir, runtimeEnv)
      } else {
        await runInstallRuntimeProcess(binPath, runtimeDir, runtimeEnv, deps.runtimeTimeoutMs)
      }
    }

    writeFileSync(
      join(dataDir, "manifest.json"),
      `${JSON.stringify({ version, platform, arch, installedAt: new Date().toISOString() }, null, 2)}\n`,
    )
    return { outcome: "installed", detail: boundedDetail(`Installed usd-previs ${version} and NVIDIA RTX runtime.`) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { outcome: "failed", detail: boundedDetail(`USD RTX install failed: ${message}`) }
  }
}
