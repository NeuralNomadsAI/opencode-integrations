import { createHash, randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises"
import { extname, isAbsolute, join, relative, resolve } from "node:path"
import { fileDigest, label } from "./production.ts"

type Params = Record<string, unknown>
const categories: Record<string, string> = {
  blend: "library",
  glb: "model",
  gltf: "model",
  obj: "model",
  fbx: "model",
  usd: "model",
  usda: "model",
  usdc: "model",
  usdz: "model",
  stl: "model",
  abc: "animation",
  bvh: "animation",
  hdr: "environment",
  exr: "environment",
  jpg: "texture",
  jpeg: "texture",
  png: "texture",
  tif: "texture",
  tiff: "texture",
  webp: "texture",
  sbsar: "material",
}
const sha = (text: string) => createHash("sha256").update(text).digest("hex")
type Asset = { path: string; kind: string; bytes: number; mtime: number; tags: string[] }
export function projectTools(directory: string) {
  const root = join(directory, ".private", "blender-studio")
  async function store(path: string, data: unknown) {
    const text = JSON.stringify(data)
    const tmp = join(root, randomUUID())
    await mkdir(root, { recursive: true })
    await writeFile(tmp, text, { flag: "wx" })
    await rename(tmp, path)
  }
  async function read<T>(path: string, empty: T): Promise<T> {
    try {
      return JSON.parse(await readFile(path, "utf8"))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return empty
      throw e
    }
  }
  async function library(action: string, p: Params) {
    const kind = action === "style" ? "style" : action === "helper" ? "helper" : "recipe"
    if (kind !== "style" && !p.name) {
      const files = await readdir(root).catch((err) => {
        if (err.code === "ENOENT") return [] as string[]
        throw err
      })
      return {
        names: files
          .filter((f) => f.startsWith(`${kind}-`) && f.endsWith(".json"))
          .map((f) => f.slice(kind.length + 1, -5)),
      }
    }
    const name = kind === "style" ? "project" : label(p.name)
    const path = join(root, `${kind}-${name}.json`)
    const current = await read<Params>(path, {})
    if (p.value === undefined) return current
    if (current.digest && current.digest !== p.replace)
      throw new Error("Read the current version and provide its digest in replace.")
    if (
      kind === "helper"
        ? typeof p.value !== "string" || !p.value.trim()
        : !p.value || typeof p.value !== "object" || Array.isArray(p.value)
    )
      throw new Error("Use Python text for a helper, JSON object for style or recipe.")
    const text = JSON.stringify(p.value)
    if (Buffer.byteLength(text) > 65536) throw new Error("Project entry exceeds 64 KiB.")
    const entry = { name, digest: sha(text), value: p.value }
    await store(path, entry)
    return entry
  }
  async function helpers(names: unknown, style: boolean) {
    if (names !== undefined && (!Array.isArray(names) || names.length > 8))
      throw new Error("Use up to eight named helpers.")
    const sources = []
    if (style) {
      const guide = (await library("style", {})) as Params
      if (!guide.value) throw new Error("Set a project style first.")
      sources.push(`STYLE = __import__("json").loads(${JSON.stringify(JSON.stringify(guide.value))})`)
    }
    for (const name of (names ?? []) as string[]) {
      const entry = (await library("helper", { name })) as Params
      if (typeof entry.value !== "string" || entry.digest !== sha(JSON.stringify(entry.value)))
        throw new Error(`Missing or changed helper ${name}.`)
      sources.push(entry.value)
    }
    return sources.join("\n")
  }
  async function index(p: Params, signal: AbortSignal) {
    const base = await realpath(resolve(directory, String(p.root ?? ".")))
    const path = join(root, `assets-${sha(base)}.json`)
    let cache = await read<{ assets: Asset[]; truncated: boolean; at: number }>(path, {
      assets: [],
      truncated: false,
      at: 0,
    })
    if (p.refresh || !cache.at) {
      const assets: Asset[] = []
      const folders = [base]
      let scanned = 0
      while (folders.length && scanned < 50000) {
        const folder = folders.pop()
        if (!folder) break
        for (const entry of await readdir(folder, { withFileTypes: true })) {
          signal.throwIfAborted()
          if (++scanned > 50000) break
          if (
            entry.isSymbolicLink() ||
            entry.name.startsWith(".") ||
            ["node_modules", "dist", "__pycache__"].includes(entry.name)
          )
            continue
          const file = join(folder, entry.name)
          if (entry.isDirectory()) {
            folders.push(file)
            continue
          }
          const kind = categories[extname(file).slice(1).toLowerCase()]
          if (!kind || !entry.isFile()) continue
          const info = await stat(file)
          const local = relative(base, file)
          const tags = [
            ...new Set(
              local
                .toLowerCase()
                .split(/[^\p{L}\d]+/u)
                .filter(Boolean),
            ),
          ]
          assets.push({ path: file, kind, bytes: info.size, mtime: info.mtimeMs, tags })
        }
      }
      cache = { assets, truncated: scanned >= 50000, at: Date.now() }
      await store(path, cache)
    }
    const tokens = String(p.query ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
    const hits = cache.assets.filter(
      (a) => (!p.kind || a.kind === p.kind) && tokens.every((t) => a.tags.some((k) => k.includes(t))),
    )
    hits.sort(
      (a, b) =>
        tokens.reduce((n, k) => n + Number(b.tags.includes(k)) - Number(a.tags.includes(k)), 0) ||
        a.path.localeCompare(b.path),
    )
    return {
      base,
      indexed: cache.assets.length,
      at: cache.at,
      truncated: cache.truncated,
      total: hits.length,
      items: hits.slice(0, Math.min(100, Math.max(1, Number(p.limit ?? 20)))),
    }
  }
  async function files(inputs: unknown, signal: AbortSignal) {
    if (inputs === undefined) return []
    if (!Array.isArray(inputs) || inputs.length > 128)
      throw new Error("Provide up to 128 project-relative deliverables.")
    const base = await realpath(directory)
    const results = []
    for (const input of inputs) {
      const { path, sha256 } = typeof input === "string" ? { path: input, sha256: undefined } : input
      if (typeof path !== "string" || isAbsolute(path)) throw new Error("Use a project-relative path.")
      try {
        const file = await realpath(resolve(base, path))
        const local = relative(base, file)
        if (local.startsWith("..") || isAbsolute(local)) throw new Error("Outside project.")
        const info = await fileDigest(file, signal)
        if (!info.bytes) throw new Error("Missing or empty file.")
        results.push({ path, ...info, passed: sha256 === undefined || sha256 === info.sha256 })
      } catch (error) {
        signal.throwIfAborted()
        results.push({ path, passed: false, error: String(error) })
      }
    }
    return results
  }
  return { library, helpers, index, files }
}
