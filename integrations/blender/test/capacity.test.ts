import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { runInNewContext } from "node:vm"
import { startFakeHost } from "../../../packages/testing/src/index.ts"
import { readPackage } from "../plugin/src/integration.ts"
import { acquireWorker, renderSlot, reserveWorker, resources } from "../plugin/src/resources.ts"
import { addTask } from "../plugin/src/tasks.ts"
import { announcement, loadPlugin, memoryStorage } from "./helpers/plugin.ts"

const panelID = "neuralnomads.blender"
it("renders multiple jobs and refreshes the panel on a session event", async () => {
  const source = readFileSync(new URL("../plugin/panel/init.ts", import.meta.url), "utf8")
  const ui = new Proxy(
    {},
    {
      get:
        () =>
        (...args: unknown[]) =>
          args,
    },
  )
  const job = { frames: { done: 1, total: 4 }, state: "rendering", elapsed: 5, local: false }
  let notify = (_event: object) => {}
  const cn = {
    context: () => ({ sessionId: "ses_test", locale: "fr" }),
    contextChanged: { Connect() {} },
    plugin: {
      changed: {
        Connect(fn: typeof notify) {
          notify = fn
        },
      },
      action: async () => ({
        result: { renderJobs: [{ ...job }, { ...job, local: true, output: "demo.png", cancellable: true }] },
      }),
    },
  }
  const panel = runInNewContext(`${stripTypeScriptTypes(source)};module.exports`, {
    module: {},
    require: (name: string) => (name === "@rune/ui" ? ui : cn),
  })
  await delay(0)
  const first = JSON.stringify(panel.render())
  assert.match(first, /Autre session/)
  assert.match(first, /25 %/)
  assert.equal(first.match(/Annuler le rendu/g)?.length, 1)
  job.frames.done = 2
  notify({ sessionID: "ses_test" })
  await delay(0)
  assert.match(JSON.stringify(panel.render()), /50 %/)
})
it("admits a waiting render once and removes an aborted request", async () => {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const active = Array.from({ length: resources().max_renders }, () => renderSlot(() => gate))
  const abort = new AbortController()
  const cancelled = renderSlot(async () => assert.fail(), { owner: "cancel", signal: abort.signal })
  const waiting = renderSlot(async () => resources().renders, { owner: "next", signal: new AbortController().signal })
  assert.equal(resources().waiting_renders, 2)
  abort.abort()
  await assert.rejects(cancelled, /abort/i)
  release()
  await Promise.all(active)
  assert.equal(await waiting, 1)
  assert.equal(resources().waiting_renders, 0)
  assert.equal(resources().renders, 0)
})
it("queues at the daemon limit, ignores stale heartbeats and reclaims a confirmed exit once", async () => {
  const { max_workers } = resources()
  const slots = Array.from({ length: max_workers }, () => reserveWorker("ses_one"))
  try {
    const first = slots[0]
    assert.ok(first)
    first.lease.updated = 0
    first.lease.exited = () => false
    const abort = new AbortController()
    const cancelled = acquireWorker("cancel", abort.signal)
    abort.abort()
    await assert.rejects(cancelled, /abort/i)
    const signal = new AbortController().signal
    await assert.rejects(acquireWorker("timeout", signal, 10), /capacity timeout/)
    const a = acquireWorker("a", signal)
    const b = acquireWorker("b", signal)
    assert.equal(resources().waiting, 2)
    assert.equal(resources().slots[0]?.silent, true)
    first.lease.exited = () => true
    assert.equal(resources().workers, max_workers)
    first()
    const release = await a
    assert.equal(resources().waiting, 1)
    assert.equal(resources("a").slots.filter((s) => s.local).length, 1)
    release()
    release()
    ;(await b)()
    assert.equal(resources().workers, max_workers - 1)
  } finally {
    for (const free of slots) free()
  }
})

it("shows project render progress across panel reloads without sharing paths, controls or other projects", async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-progress-"))
  const log = join(directory, "render.log")
  const start = {
    pid: process.pid,
    log,
    work: directory,
    kind: "frames" as const,
    output: join(directory, "private-#.png"),
    targets: ["private-a", "private-b"],
    frames: ["private-a", "private-b"],
    start: 1,
    end: 2,
    scene: "private-scene",
    source: "auto",
    reports_progress: true,
  }
  writeFileSync(log, `OPENCODE_PROGRESS {"count":1,"seconds":3,"at":${Date.now() / 1000}}\nFra:2 | Sample 4/16\n`)
  const task = await renderSlot(async (transfer) => {
    const t = addTask(start, "ses_one")
    t.directory = directory
    transfer()
    assert.equal(resources().renders, 1)
    return t
  })
  const second = addTask(start, "ses_test")
  second.directory = directory
  try {
    for (const [index, dir] of [directory, join(directory, "other"), directory].entries()) {
      const p = await loadPlugin({ location: { directory: dir } })
      try {
        const read = async () =>
          (await p.rpc("panelAction", { panelID, sessionID: "ses_test", action: "status" })) as {
            renderJobs: { local: boolean; state: string; frames: { done: number }; samples: string; output?: string }[]
          }
        const { renderJobs } = await read()
        if (dir !== directory) {
          assert.deepEqual(renderJobs, [])
          continue
        }
        assert.equal(renderJobs.length, 2)
        assert.equal(renderJobs[0]?.frames.done, 1)
        assert.equal(renderJobs[0]?.samples, "4/16")
        assert.equal(renderJobs[0]?.local, false)
        assert.doesNotMatch(JSON.stringify(renderJobs[0]), /private|ses_one|cancellable/)
        assert.equal(renderJobs[1]?.output, start.output)
        assert.match(
          JSON.stringify(
            await p.rpc("panelAction", {
              panelID,
              sessionID: "ses_test",
              action: "cancel",
              payload: { task: task.id },
            }),
          ),
          /No matching render/,
        )
        if (index === 2) {
          second.cancelled = true
          writeFileSync(log, 'OPENCODE_FAILED "private-error"\n')
          const terminal = await read()
          assert.deepEqual(
            terminal.renderJobs.map((job) => job.state),
            ["failed", "cancelled"],
          )
          assert.doesNotMatch(JSON.stringify(terminal.renderJobs[0]), /private-error/)
          task.finished = Date.now() - 31000
          second.finished = Date.now() - 31000
          assert.deepEqual((await read()).renderJobs, [])
        }
      } finally {
        await p.cleanup()
      }
    }
  } finally {
    task.finished = Date.now()
    second.finished = Date.now()
    rmSync(directory, { recursive: true, force: true })
  }
})

const blender = process.env.NEURALNOMADS_BLENDER_EXECUTABLE
for (const timing of ["during budget load", "after queueing"]) {
  it(`routes auto through a verified desktop offer ${timing} and reads its frame`, { timeout: 10000 }, async () => {
    const storage = memoryStorage()
    const p = await loadPlugin({ storage, options: { blenderExecutable: process.execPath } })
    const gui = await startFakeHost({
      hostVersion: readPackage().version,
      appVersion: "5.3.0",
      scriptHandle: "desktop",
      capabilities: {
        methods: ["hello", "scene", "status"],
        operations: [],
        undo: "grouped_best_effort",
        background: false,
      },
      methods: { status: () => ({ busy: false, render_frame: 42 }) },
    })
    const slots = Array.from({ length: resources().max_workers }, () => reserveWorker("ses_one"))
    try {
      await assert.rejects(p.tool("blender_hosts", { headless: "interactive" }, "ses_one"), /No Blender is offered/)
      const advertise = () => p.rpc("advertise", announcement(gui.endpoint, gui.scriptHandle))
      const get = storage.get
      storage.get = async (key) => {
        if (timing === "during budget load" && key === "panel-budget/ses_test") await advertise()
        return get(key)
      }
      const auto = p.tool("blender_hosts", { headless: "auto" })
      if (timing === "after queueing") {
        for (let i = 0; i < 100 && !resources().waiting; i++) await delay(10)
        assert.equal(resources().waiting, 1)
        await advertise()
      }
      assert.equal(JSON.parse(String((await auto).content)).mode, "interactive")
      const result = (await p.rpc("panelAction", { panelID, sessionID: "ses_test", action: "status" })) as {
        desktopFrame: number
      }
      assert.equal(result.desktopFrame, 42)
      assert.equal(resources().waiting, 0)
      assert.equal(resources().workers, slots.length)
    } finally {
      for (const free of slots) free()
      await p.cleanup()
      await gui.close()
    }
  })
}
it("keeps the slot across streamed rollback and snapshot restore ahead of a queued session", {
  skip: !blender,
  timeout: 90000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-handoff-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const slots = Array.from({ length: resources().max_workers - 1 }, () => reserveWorker("other"))
  const sessionID = "ses_test"
  const stream = async () => {
    const view = (await p.rpc("viewportState", { sessionID, live: true })) as { streamID: string }
    assert.ok(view.streamID)
    return view.streamID
  }
  const panel = async (action: string) =>
    (await p.rpc("panelAction", { panelID, sessionID, action })) as {
      worker: { slot: string; pid: number }
      error?: string
    }
  let waiter: ReturnType<typeof acquireWorker> | undefined
  try {
    await p.tool("blender_hosts", { headless: "start_factory" })
    const original = (await panel("status")).worker
    const first = await stream()
    waiter = acquireWorker("ses_one", new AbortController().signal, 100000)
    assert.equal(resources().waiting, 1)
    const edit = await p.tool("blender_execute_code", {
      code: "import bpy\nbpy.data.objects['Cube'].location.x=9",
      validate: { checks: [{ object: "Cube", path: "location[0]", value: 0 }] },
    })
    const rejected = JSON.parse(String(edit.content))
    assert.equal(rejected.rollback?.scene.restored, true, JSON.stringify(rejected))
    const restored = (await panel("status")).worker
    assert.equal(restored.slot, original.slot)
    assert.notEqual(restored.pid, original.pid)
    assert.equal(resources().waiting, 1)
    assert.deepEqual(await p.rpc("viewportInput", { sessionID, streamID: first, commands: [] }), {
      status: "unavailable",
    })
    const read = await p.tool("blender_execute_code", {
      read_only: true,
      code: "import bpy\nresult=bpy.data.objects['Cube'].location.x",
    })
    assert.equal(JSON.parse(String(read.content)).result, 0)
    await stream()
    const snapshot = await panel("restore")
    assert.equal(snapshot.error, undefined)
    assert.equal(snapshot.worker.slot, original.slot)
    assert.notEqual(snapshot.worker.pid, restored.pid)
    assert.equal(resources().waiting, 1)
    await p.cleanup()
    const free = await waiter
    free()
    waiter = undefined
    assert.equal(resources().workers, slots.length)
  } finally {
    if (waiter)
      void waiter.then(
        (free) => free(),
        () => {},
      )
    for (const free of slots) free()
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
it("resumes a single auto launch and observes an in-process render with no viewport and zero render slots", {
  skip: !blender,
  timeout: 90000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "blender-admission-"))
  const p = await loadPlugin({ location: { directory }, options: { blenderExecutable: blender } })
  const slots = Array.from({ length: resources().max_workers }, () => reserveWorker("ses_one"))
  const status = async () =>
    (await p.rpc("panelAction", { panelID, sessionID: "ses_test", action: "status" })) as {
      workers: unknown[]
      capacity: ReturnType<typeof resources>
      workerRenders: { frame: number }[]
    }
  try {
    await p.rpc("panelAction", { panelID, sessionID: "ses_test", action: "prefer_factory" })
    const start = () => p.tool("blender_hosts", { headless: "auto" })
    const launches = Promise.all([start(), start()])
    for (let i = 0; i < 100 && !resources().waiting; i++) await delay(20)
    const before = await status()
    assert.equal(before.workers.length, 0)
    assert.equal(before.capacity.waiting, 1)
    assert.equal(before.capacity.workers, before.capacity.max_workers)
    slots[0]?.()
    await launches
    assert.equal((await status()).workers.length, 1)
    assert.equal(resources().workers, before.capacity.max_workers)
    const failed = await p.tool("blender_execute_code", {
      code: "import bpy\nbpy.data.objects['Cube'].location.x=9",
      validate: { checks: [{ object: "Cube", path: "location[0]", value: 0 }] },
    })
    const rollback = JSON.parse(String(failed.content))
    assert.equal(rollback.rollback?.scene.restored, true, JSON.stringify(rollback))
    assert.equal(resources().workers, before.capacity.max_workers)
    assert.equal(resources("ses_one").slots.filter((slot) => slot.local).length, slots.length - 1)
    for (const free of slots) free()
    const render = p.tool("blender_execute_code", {
      timeout_s: 30,
      code: `import bpy,time
s=bpy.context.scene
s.frame_set(9)
s.render.engine='CYCLES'
s.cycles.device='CPU'
s.cycles.samples=1
s.render.resolution_x=s.render.resolution_y=64
def pause(*_): time.sleep(.6)
bpy.app.handlers.render_pre.append(pause)
try: bpy.ops.render.render()
finally: bpy.app.handlers.render_pre.remove(pause)`,
    })
    let seen = false
    for (let i = 0; i < 250 && !seen; i++) {
      const current = await status()
      seen = current.workerRenders.some((r) => r.frame === 9) && current.capacity.renders === 0
      await delay(20)
    }
    const result = JSON.parse(String((await render).content))
    assert.equal(result.status, "executed", result.message)
    assert.ok(seen)
  } finally {
    for (const free of slots) free()
    await p.cleanup()
    rmSync(directory, { recursive: true, force: true })
  }
})
