export type FyroxOptions = {
  requestTimeoutMs: number
  buildTimeoutMs: number
}

const number = (value: unknown, fallback: number, min: number, max: number) => {
  const n = Number(value)
  return Number.isFinite(n) && n >= min ? Math.min(n, max) : fallback
}

export function readOptions(options: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): FyroxOptions {
  const source = options ?? {}
  return {
    requestTimeoutMs: number(
      source.requestTimeoutMs ?? env.NEURALNOMADS_FYROX_REQUEST_TIMEOUT_MS,
      30_000,
      1_000,
      600_000,
    ),
    buildTimeoutMs: number(
      source.buildTimeoutMs ?? env.NEURALNOMADS_FYROX_BUILD_TIMEOUT_MS,
      1_200_000,
      10_000,
      3_600_000,
    ),
  }
}
