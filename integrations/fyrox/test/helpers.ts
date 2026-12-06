import { resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { Info, ToolContext } from "@opencode/plugin/promise/tool"
import { createOfferRegistry, HELLO_TIMEOUT_MS, requestHost } from "../../../packages/integration-kit/src/index.ts"
import { type FyroxDeps, readPackage, setupFyrox } from "../plugin/src/integration.ts"
import { resetMethodForTests } from "../plugin/src/method.ts"

export function memoryStorage() {
  const values = new Map<string, unknown>()
  return {
    values,
    async get(key: string) {
      return values.get(key)
    },
    async set(key: string, value: unknown) {
      values.set(key, structuredClone(value))
    },
    async remove(key: string) {
      values.delete(key)
    },
    async scan({ prefix, after, limit = 100 }: { prefix: string; after?: string; limit?: number }) {
      const keys = [...values.keys()].filter((key) => key.startsWith(prefix) && (!after || key > after)).sort()
      const page = keys.slice(0, limit)
      return {
        entries: page.map((key) => ({ key, value: values.get(key) })),
        ...(keys.length > limit ? { next: page.at(-1) } : {}),
      }
    },
  }
}

export async function loadPlugin(
  input: {
    now?: () => number
    answer?: (action: string) => Promise<void> | void
    env?: NodeJS.ProcessEnv
    wsl?: () => boolean
    storage?: ReturnType<typeof memoryStorage>
    directory?: string
  } = {},
) {
  resetMethodForTests()
  const marker = readPackage().opencodeIntegration
  const host = marker.host as NonNullable<typeof marker.host>
  const registry = createOfferRegistry({
    expected: { protocol: host.protocol, range: host.range, appVersions: host.appVersions },
    now: input.now,
    hello: (endpoint, scriptHandle) =>
      requestHost(endpoint, "hello", { script_handle: scriptHandle }, { timeoutMs: HELLO_TIMEOUT_MS }),
  })
  const handlers: Record<string, (input: unknown, context: object) => Promise<unknown>> = {}
  const events: Array<{ name: string; data: unknown }> = []
  const tools = new Map<string, Info>()
  const permissions: string[] = []
  const location = { directory: resolve(input.directory ?? "test-location") }
  const sessions = new Map(["ses_test", "ses_other"].map((id) => [id, { id, location: { ...location } }]))
  const storage = input.storage ?? memoryStorage()
  const ctx = {
    location,
    storage,
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID)
        if (!session) throw new Error("not found")
        return session
      },
      instructions: {
        entry: {
          put: async () => {},
        },
      },
    },
    rpc: {
      register: async (_definition: unknown, registered: typeof handlers) => {
        Object.assign(handlers, registered)
        return {
          events: {
            emit: async (name: string, data: unknown) => {
              events.push({ name, data })
            },
          },
          dispose: async () => {},
        }
      },
    },
    tool: {
      transform: async (callback: (editor: object) => void) => {
        callback({ namespace: () => {}, add: (tool: Info) => tools.set(`fyrox_${tool.name}`, tool) })
        return { dispose: async () => {} }
      },
    },
    permission: {
      assert: async (req: { action: string }) => {
        permissions.push(req.action)
        await input.answer?.(req.action)
      },
    },
  }

  const cleanup = await setupFyrox(ctx as unknown as Plugin.Context, {
    registry,
    env: input.env ?? {},
    now: input.now,
    wsl: input.wsl ?? (() => false),
  } satisfies FyroxDeps)

  const signal = new AbortController().signal
  return {
    tools,
    events,
    permissions,
    registry: cleanup.internals.registry,
    rpc: (method: string, payload: object = {}) => {
      const handler = handlers[method]
      if (!handler) throw new Error(`Missing RPC handler: ${method}`)
      return handler(payload, { signal })
    },
    tool: async (name: string, args: Record<string, unknown> = {}, sessionID = "ses_test") => {
      const def = tools.get(name)
      if (!def) throw new Error(`Missing tool: ${name}`)
      const context: ToolContext = {
        sessionID,
        agent: "build",
        messageID: "msg_test",
        id: "call_test",
        signal,
      } as ToolContext
      return await def.execute(args as never, context)
    },
    cleanup,
  }
}

export function announcement(
  endpoint: { host: string; port: number; token: string },
  scriptHandle: string,
  extra: Partial<{ label: string; offer_key: string }> = {},
) {
  return {
    host: endpoint.host,
    port: endpoint.port,
    token: endpoint.token,
    script_handle: scriptHandle,
    label: extra.label ?? "breakout — scene.rgs",
    protocol: 1,
    offer_key: extra.offer_key ?? "fyrox-test-offer",
  }
}
