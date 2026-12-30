// Project board. One writer per claim, immutable numbered deliveries. Never share a live host.
import { createHash, randomUUID } from "node:crypto"
import { createReadStream, lstatSync, mkdirSync, readFileSync, renameSync, watch, writeFileSync } from "node:fs"
import { copyFile, mkdir, readdir, realpath, rm, stat } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"

export function label(value: unknown) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(value))
    throw new Error("Use a name with 1–48 letters, digits, _ or -.")
  return value
}

type Version = {
  artifacts?: { path: string; file: string; sha256: string }[]
  file: string
  author: string
  inputs: Record<string, number>
  sha256: string
  key?: string
  reviewer?: string
}
type Item = {
  name: string
  note: string
  owner?: string
  claimedInputs?: Record<string, number>
  depends: string[]
  versions: Version[]
  assignee?: string
  review?: boolean
  candidate?: Version
  comments?: { author: string; message: string; at: number }[]
}
const digest = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex")

// Board versions and delivery checks must agree on what constitutes a stable file.
export async function fileDigest(file: string, signal?: AbortSignal) {
  const start = await stat(file)
  if (!start.isFile()) throw new Error("Expected a regular file.")
  const hash = createHash("sha256")
  for await (const part of createReadStream(file, { signal })) hash.update(part)
  const end = await stat(file)
  if (start.mtimeMs !== end.mtimeMs || start.size !== end.size || start.ino !== end.ino || start.dev !== end.dev)
    throw new Error("File changed during verification.")
  return { bytes: start.size, sha256: hash.digest("hex") }
}

export function production(directory: string) {
  const root = join(directory, ".private", "blender-production")
  const path = join(root, "board.json")
  function read(): Item[] {
    try {
      return JSON.parse(readFileSync(path, "utf8"))
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return []
      throw e
    }
  }
  function state(items: Item[]) {
    const result = new Map<string, string>()
    return items.map((item) => {
      const last = item.versions.at(-1)
      const ready = item.depends.every((name) => result.get(name) === "done")
      const stale =
        last && item.depends.some((name) => last.inputs[name] !== items.find((t) => t.name === name)?.versions.length)
      const status = !ready
        ? "blocked"
        : item.candidate
          ? "review"
          : item.owner
            ? "claimed"
            : stale
              ? "stale"
              : last
                ? "done"
                : "open"
      result.set(item.name, status)
      return { ...item, status }
    })
  }
  async function fingerprint(file: string, source = false) {
    if (!source && (dirname(file) !== root || !file.endsWith(".blend") || !lstatSync(file).isFile()))
      throw new Error("Invalid production file.")
    return (await fileDigest(file)).sha256
  }
  async function intact(version: Version) {
    if ((await fingerprint(version.file)) !== version.sha256) return false
    if (!version.artifacts?.length) return true
    // Windows can return different casing or expand a short project path.
    // Resolve only the project prefix, keeping links inside the delivery detectable.
    const project = await realpath(directory)
    for (const artifact of version.artifacts) {
      const base = `${version.file}.files`
      const target = resolve(base, artifact.path)
      const local = relative(base, target)
      if (
        local.startsWith("..") ||
        isAbsolute(local) ||
        target !== artifact.file ||
        !lstatSync(target).isFile() ||
        (await realpath(target)) !== resolve(project, relative(directory, target)) ||
        (await fingerprint(target, true)) !== artifact.sha256
      )
        return false
    }
    return true
  }
  async function companions(inputs: unknown, base: string) {
    if (inputs === undefined) return []
    if (!Array.isArray(inputs) || inputs.length > 64) throw new Error("Provide up to 64 project files or directories.")
    const project = await realpath(directory)
    const result: NonNullable<Version["artifacts"]> = []
    const visited = new Set<string>()
    async function add(path: string) {
      const local = relative(project, path)
      if (
        !local ||
        isAbsolute(local) ||
        local.startsWith("..") ||
        local.split(/[\\/]/).some((s) => s === ".git" || s === ".private") ||
        lstatSync(path).isSymbolicLink() ||
        (await realpath(path)) !== path
      )
        throw new Error("Expected a regular project artifact without links.")
      if (visited.has(path)) return
      visited.add(path)
      if (visited.size > 2048) throw new Error("Maximum 2048 artifact entries.")
      if (lstatSync(path).isDirectory()) {
        for (const child of (await readdir(path)).sort()) await add(join(path, child))
        return
      }
      const sha256 = await fingerprint(path, true)
      const file = join(base, local)
      await mkdir(dirname(file), { recursive: true })
      await copyFile(path, file, 1)
      if ((await fingerprint(file, true)) !== sha256) throw new Error("Artifact changed during publication.")
      result.push({ path: local, file, sha256 })
    }
    try {
      for (const input of inputs) {
        if (typeof input !== "string" || isAbsolute(input)) throw new Error("Use project-relative artifact paths.")
        await add(resolve(project, input))
      }
      return result
    } catch (error) {
      await rm(base, { recursive: true, force: true })
      throw error
    }
  }
  async function change(
    id: string,
    action: string,
    args: Record<string, unknown>,
    snapshot?: string,
    signal?: AbortSignal,
    scene = "",
    sceneFile?: { file: string; verify: () => Promise<void> },
    dependencies: string[] = [],
  ) {
    const items = read()
    const before = digest(items)
    const report = (list: Item[]) => ({ tasks: state(list), cursor: digest(list) })
    if (action === "wait") {
      if (args.cursor !== undefined && args.cursor !== before) return { ...report(items), changed: true }
      mkdirSync(root, { recursive: true })
      await new Promise<void>((resolve, reject) => {
        const watcher = watch(root, (_kind, file) => {
          if (!file || file === "board.json") finish()
        })
        const timer = setTimeout(() => finish(), 1000 * Math.max(0, Math.min(60, Number(args.wait_s ?? 30))))
        const abort = () => finish(new Error("Cancelled."))
        function finish(error?: Error) {
          watcher.close()
          clearTimeout(timer)
          signal?.removeEventListener("abort", abort)
          if (error) reject(error)
          else resolve()
        }
        watcher.on("error", finish)
        signal?.addEventListener("abort", abort, { once: true })
        if (signal?.aborted) abort()
        else if (digest(read()) !== before) finish()
      })
      const current = read()
      return { ...report(current), changed: digest(current) !== before }
    }
    if (action === "board") return report(items)
    const name = label(args.name)
    const item = items.find((t) => t.name === name)
    if (action === "plan") {
      if (item) throw new Error("Task already exists.")
      const depends = Array.isArray(args.depends) ? args.depends.map(label) : []
      if (depends.some((d) => !items.some((t) => t.name === d))) throw new Error("Plan dependencies first.")
      items.push({
        name,
        note: String(args.note ?? "").slice(0, 1000),
        depends,
        versions: [],
        assignee: args.assignee as string | undefined,
        review: args.review === true,
      })
    } else {
      if (!item) throw new Error("No such task.")
      const inputs = Object.fromEntries(
        item.depends.map((d) => [d, items.find((t) => t.name === d)?.versions.length ?? 0]),
      )
      if (["claim", "publish", "submit", "approve", "lookup"].includes(action)) {
        if (!item.depends.every((d) => state(items).some((t) => t.name === d && t.status === "done")))
          throw new Error("Dependencies not ready.")
      }
      let key: string | undefined
      if (["publish", "submit", "lookup"].includes(action) && args.recipe) {
        const hashes = []
        for (const dependency of item.depends) {
          const version = items.find((t) => t.name === dependency)?.versions.at(-1)
          if (!version?.sha256 || !(await intact(version)))
            throw new Error("Missing or modified dependency. Republish first.")
          hashes.push([dependency, version.sha256, version.artifacts?.map((a) => [a.path, a.sha256])])
        }
        const sources = []
        for (const file of dependencies) sources.push([file, await fingerprint(file, true)])
        if (Array.isArray(args.sources)) {
          if (args.sources.length > 64) throw new Error("Maximum 64 project source files.")
          const base = await realpath(directory)
          for (const input of args.sources) {
            if (typeof input !== "string" || isAbsolute(input))
              throw new Error("Expected a project-relative source file.")
            const file = await realpath(resolve(base, input))
            const local = relative(base, file)
            if (isAbsolute(local) || local.startsWith("..")) throw new Error("Source outside project.")
            sources.push([local, await fingerprint(file, true)])
          }
        }
        const sceneHash = sceneFile ? await fingerprint(sceneFile.file, true) : null
        await sceneFile?.verify()
        key = digest([name, args.recipe, hashes, sources, ...(scene ? [scene, sceneHash] : [])])
      }
      if (action === "lookup") {
        if (!key) throw new Error("Provide a reproducible recipe.")
        const version = item.versions.findLast((v) => v.key === key)
        let hit = false
        if (version) {
          try {
            hit = await intact(version)
          } catch {
            hit = false
          }
        }
        if (digest(read()) !== before) throw new Error("Board changed during cache verification. Retry.")
        return { hit, key, file: hit ? version?.file : undefined, artifacts: hit ? version?.artifacts : undefined }
      }
      if (action === "comment") {
        const message = String(args.note ?? "")
          .trim()
          .slice(0, 1000)
        if (!message) throw new Error("A comment requires note.")
        item.comments = [...(item.comments ?? []), { author: id, message, at: Date.now() }].slice(-100)
      } else if (action === "assign") {
        if (item.owner || item.candidate) throw new Error("Release the task before reassignment.")
        item.assignee = args.assignee as string | undefined
      } else if (action === "approve" || action === "reject") {
        const version = item.candidate
        if (!version || version.author === id) throw new Error("A different conversation must review the submission.")
        if (action === "approve") {
          if (JSON.stringify(inputs) !== JSON.stringify(version.inputs) || !(await intact(version)))
            throw new Error("Changed submission or dependencies. Reject and resubmit.")
          item.versions.push({ ...version, reviewer: id })
        }
        delete item.candidate
      } else if (action === "claim") {
        if (item.candidate || (item.assignee && item.assignee !== id))
          throw new Error("Under review or assigned to another conversation.")
        if (item.owner && item.owner !== id) throw new Error("Claimed by another conversation.")
        item.owner = id
        item.claimedInputs = inputs
      } else {
        if (item.owner !== id) throw new Error("Claim the task first.")
        if (action === "publish" || action === "submit") {
          if (item.review && action === "publish") throw new Error("Submit for review instead.")
          if (!snapshot) throw new Error("Missing snapshot.")
          if (JSON.stringify(inputs) !== JSON.stringify(item.claimedInputs))
            throw new Error("Dependencies changed. Review new versions and claim again.")
          const file = join(root, `${name}-v${item.versions.length + 1}-${randomUUID()}.blend`)
          const version = {
            file,
            inputs,
            author: id,
            key,
            sha256: await fingerprint(snapshot),
            artifacts: await companions(args.artifacts, `${file}.files`),
          }
          if (action === "submit") item.candidate = version
          else item.versions.push(version)
        } else if (action !== "release") throw new Error("Unknown board operation.")
        delete item.owner
        delete item.claimedInputs
      }
    }
    mkdirSync(root, { recursive: true })
    // No await between the optimistic concurrency check and atomic commit.
    const file = items.find((t) => t.name === name)
    const delivery = action === "submit" ? file?.candidate : action === "publish" ? file?.versions.at(-1) : undefined
    if (digest(read()) !== before) {
      if (delivery?.artifacts?.length) await rm(`${delivery.file}.files`, { recursive: true, force: true })
      throw new Error("Board changed. Refresh and retry.")
    }
    const tmp = `${path}.${randomUUID()}`
    writeFileSync(tmp, JSON.stringify(items, null, 2), { flag: "wx" })
    if (snapshot && delivery) renameSync(snapshot, delivery.file)
    renameSync(tmp, path)
    return report(items)
  }
  return change
}
