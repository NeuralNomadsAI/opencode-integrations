import type { Plugin } from "@opencode/plugin"

import { setupFyrox } from "./integration.ts"

const plugin: Plugin.Plugin = {
  id: "neuralnomads.fyrox",
  setup: (ctx) => setupFyrox(ctx),
}

export default plugin
