// Plugin behaviour without Blender: status derivation, offers and leases with an injected clock,
// advertisement refusals, attachment (explicit and automatic), tools forwarding to a fake host, images as
// attachments, the fixed programs, legacy detection and host installation.

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, describe, it } from "node:test"

import { startFakeHost } from "../../../packages/testing/src/index.ts"
import { readPackage, SCRIPT_MAX_BYTES } from "../plugin/src/integration.ts"
import { OFFER_LEASE_MS, OFFER_RENEW_MS } from "../plugin/src/kit.ts"
import { METHOD_KEY, METHOD_TEXT, resetMethodForTests } from "../plugin/src/method.ts"
import { announcement, clock, fixturePaths, type LoadedPlugin, loadPlugin } from "./helpers/plugin.ts"

const cleanups: Array<() => Promise<void> | void> = []
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
})

async function plugin(input: Parameters<typeof loadPlugin>[0] = {}): Promise<LoadedPlugin> {
  const loaded = await loadPlugin(input)
  cleanups.push(() => loaded.cleanup())
  return loaded
}

// The methods an OpenCode Link 0.4.8 host lists, on Blender 5.3.
const CAPABILITIES = {
  methods: ["hello", "scene", "apply", "execute_code", "lab_tool", "release"],
  operations: [],
  undo: "grouped_best_effort" as const,
  background: false,
}

async function fakeHost(options: Parameters<typeof startFakeHost>[0] = {}) {
  const host = await startFakeHost({
    hostVersion: readPackage().version,
    appVersion: "5.3.0",
    scriptHandle: "blend-test",
    capabilities: CAPABILITIES,
    ...options,
  })
  cleanups.push(() => host.close())
  return host
}

function paths() {
  const fixture = fixturePaths()
  cleanups.push(() => fixture.cleanup())
  return fixture
}

const content = (result: { content?: unknown }) => JSON.parse(String(result.content))

type Status = {
  host: { state: string; action?: string; partVersion?: string }
  connection: { state: string }
  notices?: string[]
}

describe("status.host.state (AC-B7, AC-B13)", () => {
  it("ok, outdated and incompatible come only from a live hello", async () => {
    for (const [options, state] of [
      [{ hostVersion: readPackage().version }, "ok"],
      [{ hostVersion: "0.3.8" }, "outdated"],
      [{ appVersion: "5.2.3" }, "incompatible"],
      [{ hostVersion: "99.0.0" }, "incompatible"],
    ] as const) {
      const loaded = await plugin({ paths: paths() })
      assert.equal(((await loaded.rpc("status")) as Status).host.state, "unknown")
      const host = await fakeHost(options)
      assert.deepEqual(await loaded.rpc("advertise", announcement(host.endpoint, host.scriptHandle)), {
        outcome: "accepted",
      })
      const status = (await loaded.rpc("status")) as Status
      assert.equal(status.host.state, state, JSON.stringify(options))
      assert.equal(status.host.action, state === "outdated" ? "update" : undefined)
      assert.equal(status.connection.state, "available")
    }
  })

  it("unsupported under the simulated WSL condition", async () => {
    const loaded = await plugin({ wsl: () => true, paths: paths() })
    assert.equal(((await loaded.rpc("status")) as Status).host.state, "unsupported")
    const installed = (await loaded.rpc("installHost", {})) as { outcome: string; detail: string }
    assert.equal(installed.outcome, "refused")
    assert.match(installed.detail, /WSL/)
  })

  it("closed Blender: unknown without inspection, absent for an empty folder, outdated for an older manifest", async () => {
    const fixture = paths()
    assert.deepEqual(((await (await plugin({ paths: fixture })).rpc("status")) as Status).host, {
      state: "unknown",
      expectedRange: readPackage().opencodeIntegration.host?.range,
    })
    const empty = join(fixture.root, "extensions")
    mkdirSync(empty)
    const absent = (
      (await (await plugin({ paths: fixture, options: { hostInspectionDir: empty } })).rpc("status")) as Status
    ).host
    assert.deepEqual(absent, {
      state: "absent",
      expectedRange: readPackage().opencodeIntegration.host?.range,
      action: "install",
    })
    mkdirSync(join(empty, "opencode_link"))
    writeFileSync(join(empty, "opencode_link", "blender_manifest.toml"), 'id = "opencode_link"\nversion = "0.3.8"\n')
    const outdated = (
      (await (await plugin({ paths: fixture, options: { hostInspectionDir: empty } })).rpc("status")) as Status
    ).host
    assert.deepEqual(outdated, {
      state: "outdated",
      expectedRange: readPackage().opencodeIntegration.host?.range,
      partVersion: "0.3.8",
      action: "update",
    })
  })

  it("the default inspection folder is the newest Blender >= 5.3 user extensions repository", async () => {
    const fixture = paths()
    const root = join(fixture.env.XDG_CONFIG_HOME as string, "blender")
    for (const version of ["4.5", "5.2"]) mkdirSync(join(root, version), { recursive: true })
    assert.equal(((await (await plugin({ paths: fixture })).rpc("status")) as Status).host.state, "unknown")
    mkdirSync(join(root, "5.3"), { recursive: true })
    assert.equal(((await (await plugin({ paths: fixture })).rpc("status")) as Status).host.state, "absent")
  })

  it("loading never installs the host part", async () => {
    const fixture = paths()
    const dir = join(fixture.root, "extensions")
    mkdirSync(dir)
    await plugin({ paths: fixture, options: { hostInspectionDir: dir } })
    assert.deepEqual(readdirSync(dir), [])
  })
})

describe("offers and leases (AC-B8, AC-B15)", () => {
  it("an offer lives 15 s without renewal and a renewal at 5 s extends it", async () => {
    const time = clock()
    const loaded = await plugin({ now: time.now })
    const host = await fakeHost()
    const offer = announcement(host.endpoint, host.scriptHandle)
    assert.deepEqual(await loaded.rpc("advertise", offer), { outcome: "accepted" })
    time.advance(OFFER_LEASE_MS - 100)
    assert.equal(((await loaded.rpc("hosts")) as { offers: unknown[] }).offers.length, 1)
    time.advance(200)
    assert.equal(((await loaded.rpc("hosts")) as { offers: unknown[] }).offers.length, 0)

    assert.deepEqual(await loaded.rpc("advertise", offer), { outcome: "accepted" })
    time.advance(OFFER_RENEW_MS)
    assert.deepEqual(await loaded.rpc("advertise", offer), { outcome: "renewed" })
    time.advance(OFFER_LEASE_MS - 100)
    assert.equal(((await loaded.rpc("hosts")) as { offers: unknown[] }).offers.length, 1)
    time.advance(OFFER_RENEW_MS + 200)
    assert.equal(((await loaded.rpc("hosts")) as { offers: unknown[] }).offers.length, 0)
  })

  it("attachHost binds the session; a bound session is refused by a second host", async () => {
    const loaded = await plugin()
    const first = await fakeHost()
    const second = await fakeHost({ scriptHandle: "blend-second" })
    await loaded.rpc("advertise", announcement(first.endpoint, first.scriptHandle, "first"))
    await loaded.rpc("advertise", announcement(second.endpoint, second.scriptHandle, "second"))
    const offers = ((await loaded.rpc("hosts")) as { offers: Array<{ offerID: string }> }).offers
    assert.equal(offers.length, 2)
    const [a, b] = offers.map((offer) => offer.offerID) as [string, string]
    assert.deepEqual(await loaded.rpc("attachHost", { offerID: a, sessionID: "ses_one" }), { outcome: "attached" })
    assert.deepEqual(await loaded.rpc("attachHost", { offerID: a, sessionID: "ses_one" }), { outcome: "attached" })
    assert.deepEqual(await loaded.rpc("attachHost", { offerID: b, sessionID: "ses_one" }), { outcome: "busy" })
    assert.deepEqual(await loaded.rpc("attachHost", { offerID: "offer_unknown00", sessionID: "ses_one" }), {
      outcome: "gone",
    })
    assert.equal(((await loaded.rpc("status")) as Status).connection.state, "attached")
  })

  it("a lost withdraw still breaks the binding within 15 s; a withdraw breaks it at once", async () => {
    const time = clock()
    const loaded = await plugin({ now: time.now })
    const host = await fakeHost()
    await loaded.rpc("advertise", announcement(host.endpoint, host.scriptHandle))
    const offerID = loaded.registry.hosts().offers[0]?.offerID as string
    loaded.registry.attach(offerID, "ses_one")
    time.advance(OFFER_LEASE_MS - 100)
    assert.ok(loaded.registry.binding("ses_one"))
    time.advance(200)
    assert.equal(loaded.registry.binding("ses_one"), null)

    await loaded.rpc("advertise", announcement(host.endpoint, host.scriptHandle))
    loaded.registry.attach(loaded.registry.hosts().offers[0]?.offerID as string, "ses_one")
    loaded.events.splice(0)
    assert.deepEqual(await loaded.rpc("withdraw", { offer_key: "test-offer", token: "0".repeat(64) }), {
      outcome: "none",
    })
    assert.deepEqual(await loaded.rpc("withdraw", { offer_key: "test-offer", token: host.endpoint.token }), {
      outcome: "withdrawn",
    })
    assert.equal(loaded.registry.binding("ses_one"), null)
    assert.deepEqual(
      loaded.events.map((event) => event.name),
      ["hosts_changed", "status_changed"],
    )
  })
})

describe("advertisement refusals (AC-B14)", () => {
  it("refuses bad hosts, schema violations and failed hellos without creating an offer", async () => {
    const loaded = await plugin()
    const host = await fakeHost()
    const valid = announcement(host.endpoint, host.scriptHandle)
    const wrongToken = await fakeHost({ token: "a".repeat(64) })
    const otherProtocol = await fakeHost({ protocol: 2 })
    const held = new Set<net.Socket>()
    const silent = net.createServer((socket) => void held.add(socket))
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", () => resolve()))
    cleanups.push(() => {
      for (const socket of held) socket.destroy()
      return new Promise<void>((resolve) => silent.close(() => resolve()))
    })
    const closed = net.createServer()
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", () => resolve()))
    const closedPort = (closed.address() as net.AddressInfo).port
    await new Promise<void>((resolve) => closed.close(() => resolve()))

    const cases: Array<[string, unknown]> = [
      ["localhost", { ...valid, host: "localhost" }],
      ["any address", { ...valid, host: "0.0.0.0" }],
      ["extra field", { ...valid, extra: true }],
      ["short token", { ...valid, token: "abc" }],
      ["label with the port", { ...valid, label: `Blender ${host.endpoint.port}` }],
      ["protocol 2 announced", { ...valid, protocol: 2 }],
      ["wrong token", { ...valid, token: "b".repeat(64) }],
      ["other protocol in hello", announcement(otherProtocol.endpoint, otherProtocol.scriptHandle)],
      ["other script handle", { ...announcement(wrongToken.endpoint, "blend-other") }],
      ["closed port", { ...valid, port: closedPort }],
      ["hello timeout", { ...valid, port: (silent.address() as net.AddressInfo).port }],
      ["no real host", { ...valid, port: 1, token: "c".repeat(64) }],
    ]
    for (const [label, input] of cases) {
      assert.deepEqual(await loaded.rpc("advertise", input), { outcome: "refused" }, label)
    }
    assert.deepEqual(await loaded.rpc("hosts"), { offers: [] })
  })
})

describe("attachment", () => {
  beforeEach(() => resetMethodForTests())

  async function offered(count = 1, answer: (action: string) => "allow" | "deny" = () => "allow") {
    const loaded = await plugin({ answer })
    const hosts = []
    for (let index = 0; index < count; index += 1) {
      const host = await fakeHost({
        scriptHandle: `blend-${index}`,
        methods: { scene: () => ({ revision: 0, objects: [] }) },
      })
      await loaded.rpc("advertise", announcement(host.endpoint, host.scriptHandle, `offer-${index}`))
      hosts.push(host)
    }
    return { loaded, hosts, offerIDs: loaded.registry.hosts().offers.map((offer) => offer.offerID) }
  }

  it("the only offered Blender nobody uses attaches itself at the first Blender call, without permission", async () => {
    const { loaded, hosts, offerIDs } = await offered()
    assert.equal(loaded.registry.binding("ses_test"), null)
    await loaded.tool("blender_context")
    assert.equal(loaded.registry.binding("ses_test")?.offerID, offerIDs[0])
    assert.deepEqual(loaded.permissions, [])
    // The offer's hello, then this conversation's: it names the process, for a call after Blender closed.
    assert.deepEqual(
      hosts[0]?.requests.map((request) => request.method),
      ["hello", "hello", "scene"],
    )
    // The method joins the conversation once.
    await loaded.tool("blender_context")
    assert.deepEqual(loaded.instructions, [{ sessionID: "ses_test", key: METHOD_KEY, value: METHOD_TEXT }])
    // Held by this conversation, it never attaches itself to another one.
    await assert.rejects(loaded.tool("blender_context", {}, "ses_one"), /attached to another conversation/)
    assert.equal(
      content(await loaded.tool("blender_hosts", {}, "ses_one")).blenders[0].attached,
      "another conversation",
    )
    assert.equal(loaded.registry.binding("ses_one"), null)
  })

  it("an explicit attach to a Blender another conversation uses says they share one document (0.4.8)", async () => {
    const { loaded, offerIDs } = await offered()
    const first = content(await loaded.tool("blender_hosts", { attach: offerIDs[0] }))
    assert.equal(first.attached, "attached")
    assert.equal(first.shared, undefined)
    const second = content(await loaded.tool("blender_hosts", { attach: offerIDs[0] }, "ses_one"))
    assert.equal(second.attached, "attached")
    assert.match(second.shared, /Another conversation is attached to this Blender too: both change the same document/)
  })

  it("allows shared desktop reads but fences overlapping and stale authors", async () => {
    const loaded = await plugin()
    let revision = 1,
      enter!: () => void,
      release!: () => void
    const waiting = new Promise<void>((resolve) => {
      enter = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const host = await fakeHost({
      methods: {
        scene: () => ({ revision }),
        execute_code: async (params) => {
          if (params.if_revision !== revision) throw Object.assign(new Error("stale"), { code: "stale_revision" })
          enter()
          await gate
          return { revision: ++revision, status: "executed" }
        },
      },
    })
    await loaded.rpc("advertise", announcement(host.endpoint, host.scriptHandle))
    for (const id of ["ses_test", "ses_one"]) {
      await loaded.tool("blender_hosts", { attach: loaded.registry.hosts().offers[0]?.offerID }, id)
      await loaded.tool("blender_context", {}, id)
    }
    const change = (id: string) => loaded.tool("blender_execute_code", { code: "pass" }, id)
    const first = change("ses_test")
    await waiting
    try {
      await assert.rejects(change("ses_one"), /Another operation/)
    } finally {
      release()
    }
    await first
    await assert.rejects(change("ses_one"), /changed since your last read/)
    await loaded.tool("blender_context", {}, "ses_one")
    await change("ses_one")
    assert.equal(revision, 3)
  })

  it("never attaches by itself with two offered Blenders or an incompatible one", async () => {
    const two = await offered(2)
    await assert.rejects(two.loaded.tool("blender_context"), /No Blender is attached to this conversation/)
    assert.equal(two.loaded.registry.binding("ses_test"), null)
    const loaded = await plugin()
    const old = await fakeHost({ appVersion: "5.2.3" })
    await loaded.rpc("advertise", announcement(old.endpoint, old.scriptHandle))
    await assert.rejects(loaded.tool("blender_context"), /incompatible add-on/)
    assert.equal(loaded.registry.binding("ses_test"), null)
    const none = await plugin({ answer: () => "deny" })
    await assert.rejects(none.tool("blender_hosts", { headless: "interactive" }, "ses_one"), /No Blender is offered/)
    await assert.rejects(none.tool("blender_context", {}, "ses_one"), /No Blender is offered/)
    await assert.rejects(none.tool("blender_context"), /rejected/)
    assert.deepEqual(none.permissions.at(-1)?.resources, ["headless:start"])
  })

  it("auto prefers the desktop; explicit background requests a separate worker", async () => {
    const { loaded, offerIDs } = await offered(1, () => "deny")
    const auto = content(await loaded.tool("blender_hosts", { headless: "auto" }))
    assert.equal(auto.interactive.offerID, offerIDs[0])
    assert.equal(auto.workers.length, 0)
    await assert.rejects(loaded.tool("blender_hosts", { headless: "background" }), /rejected/)
    assert.equal(loaded.registry.binding("ses_test")?.offerID, offerIDs[0])
  })

  it("blender_hosts lists without permission; attach asks it; detach releases", async () => {
    let answer: "allow" | "deny" = "deny"
    const { loaded, offerIDs } = await offered(2, () => answer)
    const listed = content(await loaded.tool("blender_hosts"))
    assert.equal(listed.blenders.length, 2)
    assert.equal(listed.host.state, "ok")
    assert.equal(loaded.permissions.length, 0)
    await assert.rejects(loaded.tool("blender_hosts", { attach: offerIDs[1] }), /rejected/)
    assert.equal(loaded.registry.binding("ses_test"), null)
    answer = "allow"
    const attached = content(await loaded.tool("blender_hosts", { attach: offerIDs[1] }))
    assert.equal(attached.attached, "attached")
    assert.equal(
      attached.blenders.find((b: { offerID: string }) => b.offerID === offerIDs[1]).attached,
      "this conversation",
    )
    assert.deepEqual(
      loaded.permissions.map((request) => request.action),
      ["blender_attach", "blender_attach"],
    )
    // With two offered Blenders, another conversation sees which one this conversation holds.
    const other = content(await loaded.tool("blender_hosts", {}, "ses_one"))
    assert.equal(
      other.blenders.find((b: { offerID: string }) => b.offerID === offerIDs[1]).attached,
      "another conversation",
    )
    assert.equal(other.blenders.find((b: { offerID: string }) => b.offerID === offerIDs[0]).attached, null)
    assert.equal(content(await loaded.tool("blender_hosts", { detach: true })).detached, "detached")
    assert.equal(loaded.registry.binding("ses_test"), null)
    await assert.rejects(loaded.tool("blender_hosts", { attach: "offer_unknown00" }), /No offered Blender/)
  })
})

describe("tools", () => {
  beforeEach(() => resetMethodForTests())

  type Methods = Record<string, (params: Record<string, unknown>) => unknown>
  async function attached(
    methods: Methods = {},
    answer: (action: string) => "allow" | "deny" = () => "allow",
    revision = 0,
  ) {
    const loaded = await plugin({ answer })
    const host = await fakeHost({ methods, revision })
    await loaded.rpc("advertise", announcement(host.endpoint, host.scriptHandle))
    loaded.registry.attach(loaded.registry.hosts().offers[0]?.offerID as string, "ses_test")
    return { loaded, host }
  }

  it("exposes the original eleven tools by default", async () => {
    const loaded = await plugin()
    assert.deepEqual(loaded.toolNames(), [
      "blender_apply",
      "blender_context",
      "blender_execute_code",
      "blender_hosts",
      "blender_import",
      "blender_inspect",
      "blender_install_host",
      "blender_lab",
      "blender_render",
      "blender_save",
      "blender_verify",
    ])
    assert.equal(loaded.skills.size, 0)
    await assert.rejects(loaded.tool("blender_geometry", { action: "help" }), /not registered/)
    const help = content(await loaded.tool("blender_hosts", { headless: "production" }))
    assert.match(help.params.quality, /artifacts/)
    assert.equal(help.params.bmesh, undefined)
    await loaded.tool("blender_hosts", { headless: "production", params: { action: "budget" } })
    assert.equal(loaded.permissions.length, 0)
  })

  it("blender_context reads the typed scene with the query", async () => {
    let received: Record<string, unknown> | undefined
    const { loaded } = await attached({
      scene: (params) => {
        received = params
        return { revision: 3, objects: [{ name: "Cube" }] }
      },
    })
    assert.equal(content(await loaded.tool("blender_context", { match: "C*" })).revision, 3)
    assert.deepEqual(received, { script_handle: "blend-test", match: "C*", limit: 50, offset: 0 })
  })

  it("blender_apply checks the batch, then sends it once with a command_id and the current revision", async () => {
    const calls: Array<Record<string, unknown>> = []
    const { loaded } = await attached(
      {
        apply: (params) => {
          calls.push(params)
          return { status: "applied", revision: 8 }
        },
      },
      () => "allow",
      7,
    )
    await assert.rejects(
      loaded.tool("blender_apply", { operations: [{ op: "scene.create_object" }] }),
      /expected one of/,
    )
    await assert.rejects(
      loaded.tool("blender_apply", { operations: [{ op: "create_object", kind: "mesh", name: "A", body: "x" }] }),
      /body: applies to text only/,
    )
    await assert.rejects(
      loaded.tool("blender_apply", {
        operations: Array.from({ length: 51 }, () => ({ op: "set_camera", ref: "Cam" })),
      }),
      /1 to 50/,
    )
    assert.equal(calls.length, 0)
    const operations = [
      { op: "create_object", kind: "mesh", name: "A", as: "a" },
      { op: "set_parent", ref: "$a", parent: null },
    ]
    const first = content(
      await loaded.tool("blender_apply", { command_id: "c1", operations, expect: [{ ref: "B", exists: false }] }),
    )
    assert.equal(first.status, "applied")
    assert.deepEqual(calls[0], {
      script_handle: "blend-test",
      command_id: "c1",
      if_revision: 7,
      expect: [{ ref: "object:B", predicate: "absent" }],
      operations: [
        { op: "create_object", args: { kind: "mesh", name: "A", as: "a" } },
        { op: "set_parent", args: { ref: "$a" } },
      ],
    })
    // The same command_id answers the first result without a second batch.
    assert.equal(content(await loaded.tool("blender_apply", { command_id: "c1", operations })).replayed, true)
    await loaded.tool("blender_apply", { if_revision: 0, operations })
    assert.equal(calls.length, 2)
    assert.equal(calls[1]?.if_revision, 0, "revision 0 is a revision")
    assert.match(String(calls[1]?.command_id), /^c-/)
  })

  it("host refusals become explanations", async () => {
    const { loaded } = await attached({
      apply: () => {
        throw Object.assign(new Error("stale"), { code: "stale_revision" })
      },
    })
    await assert.rejects(
      loaded.tool("blender_apply", { if_revision: 0, operations: [{ op: "set_camera", ref: "Cam" }] }),
      /changed since your last read/,
    )
  })

  it("other conversations attaching other Blenders never make this one's ownership unverifiable (Luna 06)", async () => {
    const { location } = { location: { directory: join(tmpdir(), "location") } }
    const sessions = new Map(["ses_test", "ses_one", "ses_two"].map((id) => [id, { id, location: { ...location } }]))
    let during: (() => void) | undefined
    const loaded = await plugin({
      location,
      sessions,
      // OpenCode's session lookup takes time; meanwhile another conversation changes the shared offers.
      nativeGet: async ({ sessionID }) => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        const run = during
        during = undefined
        run?.()
        return sessions.get(sessionID)
      },
      answer: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        loaded.registry.detach("ses_two")
        loaded.registry.attach(offerOf("Blender: b.blend"), "ses_two")
        return "allow" as const
      },
    })
    const methods = {
      scene: () => ({ revision: 0, objects: [] }),
      execute_code: () => ({ status: "executed", result: {} }),
    }
    const blenders = await Promise.all(
      ["a", "b", "c"].map((name) => fakeHost({ scriptHandle: `blend-${name}`, methods })),
    )
    for (const [index, host] of blenders.entries())
      await loaded.rpc("advertise", {
        ...announcement(host.endpoint, host.scriptHandle, `offer-${index}`),
        label: `Blender: ${"abc"[index]}.blend`,
      })
    const offerOf = (label: string) =>
      loaded.registry.hosts().offers.find((offer) => offer.label === label)?.offerID ?? ""
    const listed = content(await loaded.tool("blender_hosts", { attach: offerOf("Blender: a.blend") }))
    assert.equal(listed.attached, "attached")
    assert.deepEqual(listed.attached_to, { offerID: offerOf("Blender: a.blend"), label: "Blender: a.blend" })
    // Another conversation attaches c while this one's ownership is looked up.
    during = () => loaded.registry.attach(offerOf("Blender: c.blend"), "ses_one")
    const scene = content(await loaded.tool("blender_context"))
    assert.deepEqual(scene.attached_to, { offerID: offerOf("Blender: a.blend"), label: "Blender: a.blend" })
    // And another attaches b while this one's code run waits for its permission.
    content(await loaded.tool("blender_execute_code", { code: "x = 1" }))
    assert.ok(
      blenders[0]?.requests.some((request) => request.method === "execute_code"),
      "ran on a.blend",
    )
    assert.ok(!blenders[1]?.requests.some((request) => request.method === "execute_code"), "never on b.blend")
  })

  it("blender_context releases a quarantine with the revision of a read, then reads again", async () => {
    const calls: Array<[string, Record<string, unknown>]> = []
    let quarantined = true
    const { loaded } = await attached({
      release: (params) => {
        calls.push(["release", params])
        quarantined = false
        return { released: true, revision: 8 }
      },
      scene: (params) => {
        calls.push(["scene", params])
        return quarantined
          ? {
              revision: 7,
              quarantined: true,
              quarantine: { cause: "failed code", may_have_changed: ["Object 'Stray' added"] },
            }
          : { revision: 8 }
      },
    })
    const read = content(await loaded.tool("blender_context"))
    assert.deepEqual(read.quarantine.may_have_changed, ["Object 'Stray' added"])
    const released = content(await loaded.tool("blender_context", { release_quarantine: read.revision }))
    assert.equal(released.released, true)
    assert.equal(released.quarantined, undefined)
    assert.deepEqual(
      calls.map(([method, params]) => [method, params.revision]),
      [
        ["scene", undefined],
        ["release", 7],
        ["scene", undefined],
      ],
    )
    assert.deepEqual(loaded.permissions, [], "a release asks nothing: the agent read the scene")
  })

  it("blender_execute_code asks permission on every run; a denied run reaches nothing", async () => {
    let answer: "allow" | "deny" = "allow"
    const runs: Array<Record<string, unknown>> = []
    const { loaded } = await attached(
      {
        execute_code: (params) => {
          runs.push(params)
          return { status: "executed", result: { n: runs.length } }
        },
      },
      () => answer,
    )
    assert.equal(content(await loaded.tool("blender_execute_code", { code: "result = 1" })).result.n, 1)
    assert.equal(
      content(await loaded.tool("blender_execute_code", { code: "result = 2", read_only: true })).result.n,
      2,
    )
    answer = "deny"
    await assert.rejects(loaded.tool("blender_execute_code", { code: "result = 3" }), /rejected/)
    assert.equal(runs.length, 2)
    assert.equal(runs[1]?.read_only, true)
    assert.deepEqual(
      loaded.permissions.map((request) => request.action),
      ["blender_execute_code", "blender_execute_code", "blender_execute_code"],
    )
  })

  it("blender_execute_code runs a script file byte for byte, asking permission for it (journal entry 56)", async () => {
    const runs: Array<Record<string, unknown>> = []
    const { loaded } = await attached({
      execute_code: (params) => {
        runs.push(params)
        return { status: "executed", result: {} }
      },
    })
    const dir = mkdtempSync(join(tmpdir(), "blender-script-"))
    const text = 'path = "C:\\\\work\\\\a.png"\nlines = "one\\ntwo"\nresult = {"path": path, "lines": lines}\n'
    writeFileSync(join(dir, "fall.py"), `\uFEFF${text}`)
    content(await loaded.tool("blender_execute_code", { path: join(dir, "fall.py") }))
    assert.equal(runs[0]?.code, text, "the file's text, without its byte order mark")
    assert.equal(runs[0]?.filename, join(dir, "fall.py"))
    assert.deepEqual(loaded.permissions.at(-1)?.resources, [join(dir, "fall.py")])
    await assert.rejects(loaded.tool("blender_execute_code", { path: join(dir, "none.py") }), /No script/)
    await assert.rejects(
      loaded.tool("blender_execute_code", { path: join(dir, "fall.py"), code: "x = 1" }),
      /code or path, not both/,
    )
    writeFileSync(join(dir, "big.py"), Buffer.alloc(SCRIPT_MAX_BYTES + 1, 0x20))
    await assert.rejects(loaded.tool("blender_execute_code", { path: join(dir, "big.py") }), /over/)
    assert.equal(runs.length, 1)
  })

  it("blender_import searches without asking, imports with permission and follows the task (journal entry 58)", async () => {
    const applied: Array<{ op: string; args: Record<string, unknown> }> = []
    let polls = 0
    const loaded = await plugin()
    const host = await fakeHost({
      capabilities: { ...CAPABILITIES, methods: [...CAPABILITIES.methods, "tasks"] },
      methods: {
        apply: (params) => {
          const operation = (params.operations as Array<{ op: string; args: Record<string, unknown> }>)[0]
          applied.push(operation as { op: string; args: Record<string, unknown> })
          const result = operation?.op.includes("search")
            ? { results: [{ asset_base_id: "abc", name: "Weathered planks" }] }
            : { task: { task_id: "task-1", kind: "sketchfab", state: "running", title: "Colt", elapsed_s: 0.1 } }
          return { status: "applied", results: [{ op: operation?.op, result }] }
        },
        tasks: (params) => {
          polls += 1
          // The add-on's snapshot (tasks.py Task.snapshot).
          return {
            task_id: params.task_id,
            kind: "sketchfab",
            state: polls < 3 ? "running" : "done",
            created: ["object:Colt"],
          }
        },
      },
    })
    await loaded.rpc("advertise", announcement(host.endpoint, host.scriptHandle))
    loaded.registry.attach(loaded.registry.hosts().offers[0]?.offerID as string, "ses_test")
    const found = content(
      await loaded.tool("blender_import", {
        source: "blenderkit",
        action: "search",
        query: "planks",
        asset_type: "material",
      }),
    )
    assert.equal(found.results[0].asset_base_id, "abc")
    assert.deepEqual(applied[0], {
      op: "addons.search_blenderkit_assets",
      args: { query: "planks", page: 1, asset_type: "material" },
    })
    assert.deepEqual(loaded.permissions, [], "a search asks nothing")
    const imported = content(await loaded.tool("blender_import", { source: "sketchfab", id: "uid-colt", wait_s: 30 }))
    assert.deepEqual(applied[1], { op: "addons.import_sketchfab_model", args: { uid: "uid-colt" } })
    assert.equal(imported.task.state, "done")
    assert.deepEqual(imported.task.created, ["object:Colt"])
    assert.deepEqual(loaded.permissions, [{ action: "blender_import", resources: ["sketchfab:uid-colt"] }])
    content(await loaded.tool("blender_import", { source: "file", path: "props/colt.glb" }))
    assert.equal(applied[2]?.op, "assets.import_file")
    assert.ok(String(applied[2]?.args.source).endsWith(join("props", "colt.glb")))
    content(await loaded.tool("blender_import", { source: "blenderkit", id: "abc", target_object: "Wall" }))
    assert.deepEqual(applied[3], {
      op: "addons.import_blenderkit_asset",
      args: { asset_base_id: "abc", target_object: "Wall" },
    })
    assert.equal(content(await loaded.tool("blender_import", { task: "task-1" })).state, "done")
    const original = loaded.registry.hosts().offers[0]?.offerID
    const other = await fakeHost({ scriptHandle: "another-document" })
    await loaded.rpc("advertise", announcement(other.endpoint, other.scriptHandle, "other-offer"))
    const alternate = loaded.registry.hosts().offers.find((offer) => offer.offerID !== original)
    assert.ok(alternate)
    await loaded.tool("blender_hosts", { detach: true })
    assert.equal(content(await loaded.tool("blender_hosts", { attach: alternate.offerID })).attached, "attached")
    await assert.rejects(loaded.tool("blender_import", { task: "task-1", cancel: true }), /original scene/)
    assert.ok(!other.requests.some((req) => req.method === "tasks"))
    await loaded.tool("blender_hosts", { detach: true })
    assert.equal(content(await loaded.tool("blender_hosts", { attach: original })).attached, "attached")
    assert.equal(
      content(await loaded.tool("blender_import", { task: "task-1" })).origin.instanceID,
      imported.task.origin.instanceID,
    )
    await assert.rejects(loaded.tool("blender_import", { source: "file", action: "search", query: "x" }), /by path/)
    await assert.rejects(loaded.tool("blender_import", { source: "sketchfab" }), /needs id/)
  })

  it("blender_save retries once when the file was briefly held, and says so; other failures are not retried", async () => {
    const answers = [
      {
        status: "failed",
        message: "RuntimeError: Error: Unable to make version backup: Permission denied",
        traceback: "",
      },
      { status: "executed", result: { saved: "D:/film/western_ia.blend", bytes: 42 } },
      { status: "failed", message: "RuntimeError: Error: Cannot change old file (file saved with @)", traceback: "" },
      { status: "failed", message: "RuntimeError: Error: Cannot change old file (file saved with @)", traceback: "" },
      { status: "failed", message: "ValueError: path must end with .blend", traceback: "" },
    ]
    let calls = 0
    const { loaded } = await attached({ execute_code: () => answers[calls++] })
    const saved = content(await loaded.tool("blender_save", {}))
    assert.equal(saved.saved, "D:/film/western_ia.blend")
    assert.match(saved.retried, /Unable to make version backup/)
    assert.equal(calls, 2)
    await assert.rejects(loaded.tool("blender_save", {}), /file saved with @/, "retried once only")
    assert.equal(calls, 4)
    await assert.rejects(loaded.tool("blender_save", { path: "x" }), /must end with \.blend/)
    assert.equal(calls, 5, "not retried")
  })

  it("a save says how to read the file back: blender_save, a copy, and a code run that saved (0.4.7)", async () => {
    const answers = [
      {
        status: "executed",
        saved: true,
        saved_steps: ["OpenCode: code"],
        result: { saved: "D:/shots/ex06.blend", bytes: 9 },
      },
      { status: "executed", result: { saved: "D:/shots/copy.blend", bytes: 9, copy: true } },
      { status: "executed", saved: true, result: {} },
      { status: "executed", result: { z: 1 } },
    ]
    let calls = 0
    const { loaded } = await attached({ execute_code: () => answers[calls++] })
    const saved = content(await loaded.tool("blender_save", {}))
    assert.deepEqual(saved.wrote_steps, ["OpenCode: code"])
    assert.equal(saved.check, "blender_verify with saved: true reads what this file holds.")
    const copy = content(await loaded.tool("blender_save", { path: "copy.blend", copy: true }))
    assert.equal(copy.check, 'blender_verify with saved: "D:/shots/copy.blend" reads what this file holds.')
    const code = content(await loaded.tool("blender_execute_code", { code: "import bpy\nbpy.ops.wm.save_mainfile()" }))
    assert.equal(code.check, "blender_verify with saved: true reads what this file holds.")
    const plain = content(await loaded.tool("blender_execute_code", { code: "result = {'z': 1}" }))
    assert.equal(plain.check, undefined, "only after a save")
  })

  it("inspect, verify and save run their fixed programs read only, asking nothing", async () => {
    const sent: Array<Record<string, unknown>> = []
    const results = [
      { blender: "5.3.0", type: { type: "Strip" } },
      { blender: "5.3.0", facts: { image: { black: true } }, image_base64: "iVBORw0KGgo=" },
      { saved: "x.blend" },
    ]
    const { loaded } = await attached({
      execute_code: (params) => {
        sent.push(params)
        return { status: "executed", result: results[sent.length - 1] }
      },
    })
    assert.equal(content(await loaded.tool("blender_inspect", { type: 'Strip"); import os #' })).blender, "5.3.0")
    const verified = (await loaded.tool("blender_verify", { frame: 30 })).content as Array<{
      type: string
      text?: string
      uri?: string
    }>
    assert.equal(JSON.parse(verified[0]?.text ?? "{}").facts.image.black, true)
    assert.equal(verified[1]?.uri, "data:image/png;base64,iVBORw0KGgo=")
    assert.equal(content(await loaded.tool("blender_save", { path: "copy.blend", copy: true })).saved, "x.blend")
    for (const params of sent) {
      assert.equal(params.read_only, true)
      assert.match(String(params.code), /^import json\nPARAMS = json\.loads\("/)
      assert.ok(!/^import os #/m.test(String(params.code)), "parameters stay JSON data")
    }
    assert.match(String(sent[2]?.code), /save_as_mainfile/)
    assert.deepEqual(loaded.permissions, [])
    await assert.rejects(loaded.tool("blender_inspect", {}), /type, operator/)
  })

  it("blender_lab runs a Lab tool in Blender and returns its image as an attachment", async () => {
    let received: Record<string, unknown> | undefined
    const { loaded } = await attached({
      lab_tool: (params) => {
        received = params
        return { status: "ok", result: { width: 8, image_base64: "iVBORw0KGgo=" } }
      },
    })
    const result = (
      await loaded.tool("blender_lab", {
        tool: "get_screenshot_of_window_as_image",
        args: { size_limit_in_bytes: 1000 },
      })
    ).content as Array<{ type: string; text?: string; uri?: string }>
    assert.deepEqual(received, {
      script_handle: "blend-test",
      tool: "get_screenshot_of_window_as_image",
      args: { size_limit_in_bytes: 1000 },
    })
    assert.ok(!result[0]?.text?.includes("iVBORw0KGgo="), "no base64 in the text")
    assert.equal(result[1]?.uri, "data:image/png;base64,iVBORw0KGgo=")
    await assert.rejects(loaded.tool("blender_lab", { tool: "execute_blender_code" }), /Expected one of/)
  })

  it("blender_render follows a background render to its end, and cancels one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blender-render-"))
    cleanups.push(() => void 0)
    const frames = [1, 2, 3].map((frame) => join(dir, `shot_${String(frame).padStart(4, "0")}.png`))
    const log = join(dir, "render.log")
    // A stand-in for the render Blender: writes its markers and frames, then finishes.
    const script = `const fs=require("fs");const log=${JSON.stringify(log)};const w=(t)=>fs.appendFileSync(log,t+"\\n");w('OPENCODE_RENDER {"engine":"CYCLES","size":[160,90]}');let i=0;const f=${JSON.stringify(frames)};const t=setInterval(()=>{if(i<f.length){w("Fra:"+(i+1)+" Mem:1M | Sample 4/16");fs.writeFileSync(f[i],"png");w("Time: 00:00.20 (Saving: 00:00.01)");i++}else{w('OPENCODE_DONE {"bytes":9}');clearInterval(t)}},150)`
    const child = spawn(process.execPath, ["-e", script], { stdio: "ignore" })
    const slow = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" })
    cleanups.push(() => {
      slow.kill()
      child.kill()
    })
    let next = { pid: child.pid, log, frames }
    const { loaded } = await attached({
      execute_code: () => ({
        status: "executed",
        result: {
          ...next,
          work: dir,
          kind: "frames",
          output: join(dir, "shot_####.png"),
          targets: next.frames,
          start: 1,
          end: 3,
          scene: "Scene",
          source: "auto",
        },
      }),
    })
    const started = content(
      await loaded.tool("blender_render", { output: "shot_####.png", frame_start: 1, frame_end: 3 }),
    )
    assert.match(started.task, /^render-/)
    const done = content(await loaded.tool("blender_render", { task: started.task, wait_s: 10 }))
    assert.equal(done.state, "done")
    assert.equal(done.frames.done, 3)
    assert.equal(done.settings.engine, "CYCLES")
    next = { pid: slow.pid, log: join(dir, "slow.log"), frames: [join(dir, "never.png")] }
    const second = content(await loaded.tool("blender_render", { output: "never.png" }))
    assert.equal(second.state, "rendering")
    assert.equal(content(await loaded.tool("blender_render", { task: second.task, cancel: true })).state, "cancelled")
    await assert.rejects(loaded.tool("blender_render", {}), /output is required/)
    assert.deepEqual(loaded.permissions, [])
  })

  it("blender_render waits for a long render in one call, beyond 2 minutes (journal entry 62)", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "blender-render-"))
    const slow = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" })
    cleanups.push(() => void slow.kill())
    const { loaded } = await attached({
      execute_code: () => ({
        status: "executed",
        result: {
          pid: slow.pid,
          log: join(dir, "long.log"),
          frames: [join(dir, "film.mp4")],
          work: dir,
          kind: "video",
          output: join(dir, "film.mp4"),
          targets: [join(dir, "film.mp4")],
          start: 1,
          end: 720,
          scene: "Scene",
          source: "auto",
        },
      }),
    })
    const started = content(await loaded.tool("blender_render", { output: "film.mp4" }))
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 })
    let ended: number | undefined
    const waiting = loaded.tool("blender_render", { task: started.task, wait_s: 600 }).then((result) => {
      ended = Date.now()
      return content(result)
    })
    // Simulated time: half-second polls until the call returns.
    for (let step = 0; step < 2_000 && ended === undefined; step += 1) {
      t.mock.timers.tick(500)
      await new Promise((resolve) => setImmediate(resolve))
    }
    const status = await waiting
    assert.equal(status.state, "rendering")
    assert.ok(ended !== undefined && ended - 1_000_000 >= 600_000, `waited ${((ended ?? 0) - 1_000_000) / 1000} s`)
    t.mock.timers.reset()
    content(await loaded.tool("blender_render", { task: started.task, cancel: true }))
  })

  it("an add-on without the 0.4 methods is told to update", async () => {
    const { loaded } = await attached()
    const old = await fakeHost({
      hostVersion: "0.3.8",
      scriptHandle: "blend-old",
      capabilities: { ...CAPABILITIES, methods: ["hello", "context", "apply"] },
    })
    const other = await plugin()
    await other.rpc("advertise", announcement(old.endpoint, old.scriptHandle))
    other.registry.attach(other.registry.hosts().offers[0]?.offerID as string, "ses_test")
    await assert.rejects(other.tool("blender_context"), /no scene method: install OpenCode Link 0\.6\.0/)
    assert.ok(loaded)
  })
})

describe("legacy installation (AC-B16)", () => {
  it("a shim in the Global configuration produces legacy_install", async () => {
    const fixture = paths()
    assert.equal(((await (await plugin({ paths: fixture })).rpc("status")) as Status).notices, undefined)
    const plugins = join(fixture.env.XDG_CONFIG_HOME as string, "opencode", "plugins")
    mkdirSync(plugins, { recursive: true })
    writeFileSync(join(plugins, "blender.ts"), "export default {}\n")
    assert.deepEqual(((await (await plugin({ paths: fixture })).rpc("status")) as Status).notices, ["legacy_install"])
  })

  it("a listener answering the earlier bridge's ping produces legacy_install after hosts", async () => {
    const server = net.createServer((socket) => {
      socket.on("data", () =>
        socket.end(`${JSON.stringify({ status: "success", protocol: { name: "opencode-blender-bridge" } })}\n`),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const loaded = await plugin({ paths: paths(), legacyPort: (server.address() as net.AddressInfo).port })
    assert.equal(((await loaded.rpc("status")) as Status).notices, undefined, "status alone opens no socket")
    await loaded.rpc("hosts")
    await loaded.internals.legacy.refresh()
    assert.deepEqual(((await loaded.rpc("status")) as Status).notices, ["legacy_install"])
    assert.ok(loaded.events.some((event) => event.name === "status_changed"))
  })
})

describe("host installation", () => {
  it("installs, leaves an identical copy unchanged and updates an older one", async () => {
    const fixture = paths()
    const dir = join(fixture.root, "extensions")
    mkdirSync(dir)
    const loaded = await plugin({ paths: fixture, options: { hostInspectionDir: dir } })
    const installed = (await loaded.rpc("installHost", {})) as { outcome: string; detail: string }
    assert.equal(installed.outcome, "installed")
    assert.doesNotMatch(installed.detail, /[/\\]/)
    const manifest = readFileSync(join(dir, "opencode_link", "blender_manifest.toml"), "utf8")
    assert.match(manifest, new RegExp(`version = "${readPackage().version}"`))
    assert.ok(existsSync(join(dir, "opencode_link", "thin_plan.py")))
    assert.equal(((await loaded.rpc("installHost", {})) as { outcome: string }).outcome, "unchanged")
    writeFileSync(join(dir, "opencode_link", "blender_manifest.toml"), 'version = "0.0.1"\n')
    assert.equal(((await loaded.rpc("installHost", {})) as { outcome: string }).outcome, "updated")
    assert.deepEqual(readdirSync(dir), ["opencode_link"])
    assert.equal(((await loaded.rpc("status")) as Status).host.state, "unknown")
  })

  it("refuses without a Blender 5.3 user folder, and blender_install_host asks permission", async () => {
    const loaded = await plugin({ paths: paths() })
    const refused = (await loaded.rpc("installHost", {})) as { outcome: string; detail: string }
    assert.equal(refused.outcome, "refused")
    assert.match(refused.detail, /Blender 5\.3/)
    await loaded.tool("blender_install_host")
    assert.deepEqual(
      loaded.permissions.map((request) => request.action),
      ["blender_install_host"],
    )
  })
})
