import type { Plugin } from "@opencode/plugin"

import { setupUsd } from "./integration.ts"

const plugin: Plugin.Plugin = {
  id: "neuralnomads.usd",
  setup: (ctx) => setupUsd(ctx),
}

export default plugin
