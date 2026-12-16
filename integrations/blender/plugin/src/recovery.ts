// A rolling, content-addressed checkpoint per project, conversation and worker.
// The manifest is committed last. Never use an output path from the manifest.
import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { deflateRaw, inflateRaw } from "node:zlib"

const compress = promisify(deflateRaw),
  expand = promisify(inflateRaw)
const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex")
const size = 256 * 1024
type Point = {
  blocks: string[]
  bytes: number
  digest: string
  frame: number
  factory: boolean
  at: number
  written: number
  reused: number
}

export function recovery(project: string, id: string, name: string) {
  const root = join(project, ".private", "blender-recovery", hash(JSON.stringify([id, name])))
  const manifest = join(root, "current.json")
  async function current(): Promise<Point | undefined> {
    try {
      return JSON.parse(await readFile(manifest, "utf8"))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return
      throw e
    }
  }
  async function capture(file: string, frame: number, factory: boolean) {
    await mkdir(root, { recursive: true })
    const previous = await current()
    const blocks: string[] = []
    const known = new Set(previous?.blocks)
    let bytes = 0,
      written = 0,
      reused = 0
    const digest = createHash("sha256")
    for await (const chunk of createReadStream(file, { highWaterMark: size })) {
      const key = hash(chunk)
      blocks.push(key)
      digest.update(chunk)
      bytes += chunk.length
      if (known.has(key)) {
        reused += chunk.length
        continue
      }
      const packed = await compress(chunk, { level: 1 })
      const tmp = join(root, randomUUID())
      await writeFile(tmp, packed, { flag: "wx" })
      await rename(tmp, join(root, key))
      written += packed.length
      known.add(key)
    }
    if (!bytes) throw new Error("Empty recovery checkpoint.")
    const point = { blocks, bytes, digest: digest.digest("hex"), frame, factory, at: Date.now(), written, reused }
    const tmp = join(root, randomUUID())
    await writeFile(tmp, JSON.stringify(point), { flag: "wx" })
    await rename(tmp, manifest)
    const retained = new Set(blocks)
    for (const key of await readdir(root))
      if (/^[a-f0-9]{64}$/.test(key) && !retained.has(key)) await rm(join(root, key), { force: true })
    return point
  }
  async function restore() {
    const point = await current()
    if (!point || !Array.isArray(point.blocks) || !point.blocks.length) throw new Error("No recovery point.")
    // Same directory as the original temporary snapshot: preserve // paths.
    const file = join(root, `Blender-recovered-${randomUUID()}.blend`)
    const out = await open(file, "wx")
    const digest = createHash("sha256")
    try {
      for (const key of point.blocks) {
        if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid recovery manifest.")
        const block = await expand(await readFile(join(root, key)), { maxOutputLength: size })
        if (hash(block) !== key) throw new Error("Corrupt recovery block.")
        digest.update(block)
        await out.writeFile(block)
      }
      if (digest.digest("hex") !== point.digest || (await out.stat()).size !== point.bytes)
        throw new Error("Recovery integrity check failed.")
    } catch (error) {
      await out.close()
      await rm(file, { force: true })
      throw error
    }
    await out.close()
    return { file, factory: point.factory }
  }
  return {
    root,
    current,
    capture,
    restore,
    async clear() {
      await rm(manifest, { force: true })
      for (const key of await readdir(root).catch(() => []))
        if (/^[a-f0-9]{64}$/.test(key)) await rm(join(root, key), { force: true })
    },
  }
}
