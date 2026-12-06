import assert from "node:assert/strict"
import { it } from "node:test"
import { runSentinelScenario } from "../../../packages/testing/src/index.ts"
import { readPackage } from "../plugin/src/integration.ts"
import { loadPlugin } from "./helpers.ts"

it("RPC sentinels stay out of every output and event, including bindingRead", async () => {
  const plugin = await loadPlugin()
  try {
    const result = await runSentinelScenario(
      { call: (method, input) => plugin.rpc(method, input as object), events: plugin.events },
      { sessionID: "ses_test", hostVersion: readPackage().version, appVersion: "2.0.0-rc.1" },
    )
    assert.deepEqual(result.errors, [])
  } finally {
    await plugin.cleanup()
  }
})
