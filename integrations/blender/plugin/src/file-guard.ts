import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { lstat, realpath } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import { programsDir } from "./paths.ts"

// Only explicitly declared regular project outputs. Never follow links out of the project.
export async function protectFiles(directory: string, inputs: string[], python: string) {
  if (inputs.length > 16) throw new Error("At most 16 project files per rollback.")
  const root = await realpath(directory)
  const paths = []
  for (const input of inputs) {
    const path = resolve(root, input)
    const local = relative(root, path)
    if (
      !input ||
      isAbsolute(input) ||
      local.startsWith("..") ||
      isAbsolute(local) ||
      (await realpath(path)) !== path ||
      !(await lstat(path)).isFile()
    )
      throw new Error("Rollback requires existing project-relative regular files without symlinks.")
    paths.push(path)
  }
  const folder = join(root, ".private", "blender-snapshots", randomUUID())
  // Use Blender's isolated Python only for edits declaring outputs. The lock owner
  // also performs the restore, so losing it can never trigger an unlocked write.
  const child = spawn(python, ["-I", "-S", join(programsDir, "rollback.py")], { windowsHide: true })
  let detail = ""
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    detail += chunk
  })
  child.on("error", (error) => {
    detail = error.message
  })
  child.stdin.on("error", () => {}) // close reports launch failures and broken pipes
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve))
  const failure = () =>
    new Error(`Output protection failed: ${detail.trim().split("\n").at(-1)}. Check backups: ${folder}`)
  const ready = new Promise<boolean>((resolve) => child.stdout.once("data", () => resolve(true)))
  child.stdin.write(`${JSON.stringify({ paths, folder })}\n`)
  if (!(await Promise.race([ready, closed.then(() => false)]))) throw failure()
  async function finish(command: string) {
    child.stdin.end(`${command}\n`)
    if ((await closed) !== 0) throw failure()
  }
  return {
    folder,
    cleanup: () => finish("commit"),
    restore: () => finish("restore"),
    async release() {
      if (!child.stdin.writableEnded) child.stdin.end()
      await closed
    },
  }
}
