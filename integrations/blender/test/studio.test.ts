import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { createJobs } from "../plugin/src/jobs.ts"
import { projectTools } from "../plugin/src/project.ts"
import { recovery } from "../plugin/src/recovery.ts"
import { budgets, renderSlot, reserveWorker, resources } from "../plugin/src/resources.ts"

it("releases a failed job and separates wait cancellation from job cancellation", async () => {
  const jobs = createJobs()
  const signal = new AbortController().signal
  const start = jobs.start("a", "edit", () => {
    throw new Error("cannot start")
  })
  try {
    const failed = await jobs.control("a", { action: "wait", id: start.id }, 10, signal)
    assert.ok("state" in failed && failed.state === "failed")
    const { id } = jobs.start(
      "a",
      "edit",
      (stop) =>
        new Promise((_, reject) => {
          stop.addEventListener("abort", () => reject(stop.reason), { once: true })
        }),
    )
    await assert.rejects(jobs.control("b", { id }, 0, signal), /Unknown/)
    await assert.rejects(jobs.control("a", { id, action: "wait" }, 60, AbortSignal.abort()), { name: "AbortError" })
    const active = await jobs.control("a", { id }, 0, signal)
    assert.ok("state" in active && active.state === "running")
    await jobs.control("a", { id, action: "cancel" }, 0, signal)
    const cancelled = await jobs.control("a", { id, action: "wait" }, 60, signal)
    assert.ok("state" in cancelled && cancelled.state === "cancelled")
  } finally {
    await jobs.close()
  }
})

it("reuses unchanged blocks, separates owners and rejects corrupt recovery data", async () => {
  const directory = await mkdtemp(join(tmpdir(), "blender-delta-"))
  try {
    const file = join(directory, "input.blend")
    const store = recovery(directory, "first", "main")
    const data = randomBytes(1024 * 1024)
    await writeFile(file, data)
    await store.capture(file, 1, true)
    data.writeUInt8(data.readUInt8(0) ^ 1, 0)
    await writeFile(file, data)
    const point = await store.capture(file, 2, true)
    assert.equal(point.reused, 768 * 1024)
    assert.ok(point.written < data.length / 3)
    assert.deepEqual(await readFile((await store.restore()).file), data)
    assert.equal(await recovery(directory, "second", "main").current(), undefined)
    await writeFile(join(store.root, String(point.blocks[1])), "damaged")
    await assert.rejects(store.restore())
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it("shares slots, releases failures, and charges only the owning budget", async () => {
  const { max_workers, max_renders } = resources()
  const release = Array.from({ length: max_workers }, () => reserveWorker())
  try {
    assert.throws(() => reserveWorker(), /limit reached/)
  } finally {
    for (const free of release) free()
  }
  const occupy = (n: number): Promise<void> =>
    renderSlot(async () => {
      if (n) await occupy(n - 1)
    })
  await assert.rejects(occupy(max_renders), /capacity reached/)
  assert.equal(resources().renders, 0)
  const limits = budgets()
  limits.set("a", { frames: 40 })
  limits.set("b", { frames: 20 })
  limits.spend("a", 1, 35, 1000)
  assert.equal(limits.remaining("a").frames, 5)
  assert.equal(limits.remaining("b").frames, 20)
})

it("persists project entries, detects stale revisions and refreshes the asset index", async () => {
  const directory = await mkdtemp(join(tmpdir(), "blender-library-"))
  try {
    const project = projectTools(directory)
    const style = await project.library("style", { value: { accent: "coral" } })
    assert.deepEqual(await projectTools(directory).library("style", {}), style)
    await assert.rejects(project.library("style", { value: { accent: "red" }, replace: "old" }), /digest/)
    const signal = new AbortController().signal
    assert.equal((await project.index({}, signal)).indexed, 0)
    await writeFile(join(directory, "Red_Oak.glb"), "v1")
    assert.equal((await project.index({}, signal)).indexed, 0)
    assert.equal((await project.index({ refresh: true, query: "oak red", kind: "model" }, signal)).total, 1)
    const [file] = await project.files(["Red_Oak.glb"], signal)
    assert.ok(file?.passed)
    await writeFile(join(directory, "Red_Oak.glb"), "v2")
    assert.equal((await project.files([file], signal))[0]?.passed, false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
