import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { diagnosticOf } from "../plugin/src/cargo.ts"
import { addDependency, inspectHost, installHost, registerPlugin } from "../plugin/src/host-install.ts"
import { readPackage } from "../plugin/src/integration.ts"

const MAIN = `fn main() {\r\n    let mut editor = Editor::new(None);\r\n    editor.run(event_loop)\r\n}\r\n`

function project() {
  const root = mkdtempSync(join(tmpdir(), "fyrox-project-"))
  mkdirSync(join(root, "editor", "src"), { recursive: true })
  writeFileSync(
    join(root, "editor", "Cargo.toml"),
    '[package]\nname = "editor"\n\n[dependencies]\nfyroxed_base = { workspace = true }\n',
  )
  writeFileSync(join(root, "editor", "src", "main.rs"), MAIN)
  return root
}

it("registers the plugin once, before the editor runs, keeping line endings", () => {
  const once = registerPlugin(MAIN) as string
  assert.match(once, /add_editor_plugin\(opencode_link_fyrox::OpenCodeLink::new\(&event_loop\)\);\r\n {4}editor\.run/)
  assert.equal(registerPlugin(once), once)
  assert.equal(registerPlugin("fn main() {}"), undefined)
})

it("adds the dependency once to the editor crate", () => {
  const toml = '[package]\nname = "editor"\n\n[dependencies]\nfyrox = { workspace = true }\n'
  const added = addDependency(toml)
  assert.match(added, /\[dependencies\]\nopencode_link_fyrox = \{ path = "\.\.\/opencode\/fyrox" \}\nfyrox/)
  assert.equal(addDependency(added), added)
})

it("installs into a project found from a subfolder, then reports it installed", () => {
  const root = project()
  try {
    const marker = readPackage().opencodeIntegration
    assert.equal(inspectHost(join(root, "editor")).kind, "not-found")
    assert.equal(installHost(marker, join(root, "editor", "src")).outcome, "installed")
    assert.deepEqual(inspectHost(root), { kind: "found", version: readPackage().version })
    assert.match(readFileSync(join(root, "opencode", "link", "src", "lib.rs"), "utf8"), /OpenCode Link/)
    assert.equal(installHost(marker, root).outcome, "unchanged")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("refuses a folder that is not a Fyrox project", () => {
  const root = mkdtempSync(join(tmpdir(), "not-fyrox-"))
  try {
    assert.equal(installHost(readPackage().opencodeIntegration, root).outcome, "refused")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("keeps cargo's errors and warnings with their place", () => {
  const line = JSON.stringify({
    reason: "compiler-message",
    message: {
      level: "error",
      message: "cannot find value `speed`",
      rendered: "error[E0425]: cannot find value `speed`",
      spans: [{ file_name: "game/src/paddle.rs", line_start: 12, is_primary: true }],
    },
  })
  assert.deepEqual(diagnosticOf(line), {
    level: "error",
    message: "cannot find value `speed`",
    file: "game/src/paddle.rs",
    line: 12,
    rendered: "error[E0425]: cannot find value `speed`",
  })
  assert.equal(diagnosticOf('{"reason":"compiler-artifact"}'), undefined)
  assert.equal(diagnosticOf("not json"), undefined)
})
