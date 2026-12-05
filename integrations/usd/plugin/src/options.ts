export type UsdOptions = {
  requestTimeoutMs: number
}

const DEFAULT_TIMEOUT_MS = 60_000

export function readOptions(options: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): UsdOptions {
  const source = options ?? {}
  const timeout = Number(source.requestTimeoutMs ?? env.NEURALNOMADS_USD_REQUEST_TIMEOUT_MS)
  return {
    requestTimeoutMs: Number.isFinite(timeout) && timeout >= 1_000 ? Math.min(timeout, 600_000) : DEFAULT_TIMEOUT_MS,
  }
}
