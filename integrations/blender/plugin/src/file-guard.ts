// Only explicitly declared regular project outputs. Never follow links out of the project.
import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { copyFile, lstat, mkdir, realpath, rename, rm } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"

export async function protectFiles(directory: string, paths: string[]) {
  if (paths.length > 16) throw new Error("At most 16 project files per rollback.")
  const root = await realpath(directory)
  const saved: { path: string; backup: string }[] = []
  const folder = join(root, ".private", "blender-snapshots", randomUUID())
  const cleanup = async () => rm(folder, { recursive: true, force: true })
  try {
    await mkdir(folder, { recursive: true })
    for (const input of paths) {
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
      const backup = join(folder, String(saved.length))
      await copyFile(path, backup, constants.COPYFILE_EXCL)
      saved.push({ path, backup })
    }
  } catch (error) {
    await cleanup()
    throw error
  }
  return {
    cleanup,
    async restore() {
      for (const { path, backup } of saved) {
        if ((await realpath(dirname(path))) !== dirname(path))
          throw new Error(`Output directory changed. Backups: ${folder}`)
        const tmp = `${path}.${randomUUID()}`
        await copyFile(backup, tmp, constants.COPYFILE_EXCL)
        await rename(tmp, path)
      }
      await cleanup()
    },
  }
}
