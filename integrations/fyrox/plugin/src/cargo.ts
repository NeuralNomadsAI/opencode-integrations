// Builds the game crate of a Fyrox project with cargo and returns its diagnostics as data.

import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const MAX_DIAGNOSTICS = 40

export type Diagnostic = { level: string; message: string; file?: string; line?: number; rendered?: string }

export type BuildResult = {
  ok: boolean
  command: string
  seconds: number
  errors: number
  warnings: number
  diagnostics: Diagnostic[]
  tail?: string
}

// The game crate's package name, from game/Cargo.toml.
export function gamePackage(project: string): string {
  const toml = readFileSync(join(project, "game", "Cargo.toml"), "utf8")
  const name = /^\[package\][\s\S]*?^name\s*=\s*"([^"]+)"/m.exec(toml)?.[1]
  if (!name) throw new Error("game/Cargo.toml has no package name")
  return name
}

// One line of cargo's JSON messages, kept when it is a compiler error or warning.
export function diagnosticOf(line: string): Diagnostic | undefined {
  let message: {
    reason?: string
    message?: {
      level?: string
      message?: string
      rendered?: string
      spans?: Array<{ file_name?: string; line_start?: number; is_primary?: boolean }>
    }
  }
  try {
    message = JSON.parse(line)
  } catch {
    return undefined
  }
  const body = message.message
  if (message.reason !== "compiler-message" || !body?.level || !body.message) return undefined
  if (body.level !== "error" && body.level !== "warning") return undefined
  const span = body.spans?.find((s) => s.is_primary) ?? body.spans?.[0]
  return {
    level: body.level,
    message: body.message,
    ...(span?.file_name ? { file: span.file_name, line: span.line_start } : {}),
    ...(body.rendered ? { rendered: body.rendered.slice(0, 1500) } : {}),
  }
}

export function runCargo(
  project: string,
  options: { hotReload?: boolean; timeoutMs: number; signal?: AbortSignal; cargo?: string },
): Promise<BuildResult> {
  const args = options.hotReload
    ? [
        "build",
        "--package",
        "game_dylib",
        "--no-default-features",
        "--features",
        "dylib-engine",
        "--profile",
        "dev-hot-reload",
      ]
    : ["build", "--package", gamePackage(project)]
  args.push("--message-format=json-diagnostic-short")
  const env = { ...process.env, ...(options.hotReload ? { RUSTFLAGS: "-C prefer-dynamic=yes" } : {}) }
  const command = `cargo ${args.join(" ")}`
  const started = Date.now()
  return new Promise((resolvePromise, reject) => {
    const child = spawn(options.cargo ?? "cargo", args, { cwd: project, env, windowsHide: true })
    const diagnostics: Diagnostic[] = []
    let errors = 0
    let warnings = 0
    let buffer = ""
    let stderr = ""
    const timer = setTimeout(() => child.kill(), options.timeoutMs)
    const abort = () => child.kill()
    options.signal?.addEventListener("abort", abort, { once: true })
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8")
      const lines = buffer.split("\n")
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        const diagnostic = diagnosticOf(line)
        if (!diagnostic) continue
        if (diagnostic.level === "error") errors += 1
        else warnings += 1
        // Errors first: they are what the agent must fix.
        if (diagnostic.level === "error") diagnostics.unshift(diagnostic)
        else diagnostics.push(diagnostic)
      }
    })
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4000)
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      reject(new Error(`cargo could not start: ${error.message}`))
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", abort)
      resolvePromise({
        ok: code === 0,
        command,
        seconds: Math.round((Date.now() - started) / 100) / 10,
        errors,
        warnings,
        diagnostics: diagnostics.slice(0, MAX_DIAGNOSTICS),
        ...(code === 0 ? {} : { tail: stderr.split("\n").slice(-15).join("\n") }),
      })
    })
  })
}
