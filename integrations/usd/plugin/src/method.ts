import { type EntryPut, methodAttacher as kitAttacher, resetMethodForTests as resetKit } from "./kit.ts"

export const METHOD_KEY = "usd.method"
export const METHOD_TEXT = [
  "Working on the attached OpenUSD RTX scene (usd-previs):",
  "- The agent drives the viewport camera by default (camera_mode: agent): frame what you inspect or edit with usd_camera so the user sees your work live.",
  "- Respect user camera takeover: when camera_mode is user, read the user's framing and picked prim before acting; do not override the camera unless asked.",
  "- Speak-first workflow: use usd_viewport (action: snapshot) + usd_context (visible_prims) + usd_pick_screen(x, y) to identify objects the user describes without asking them to click.",
  "- Use usd_focus to highlight the prim you are acting on and show numbered markers (1, 2) if an object reference is ambiguous.",
  "- Apply scene changes through usd_apply with if_revision from usd_context and a stable command_id; verify visually with usd_viewport snapshot after changes.",
  "- Save changes explicitly with usd_save when the user is satisfied.",
].join("\n")

export type { EntryPut }

export const methodAttacher = (put: EntryPut | undefined) => kitAttacher(put, { key: METHOD_KEY, text: METHOD_TEXT })

export function resetMethodForTests() {
  resetKit(METHOD_KEY)
}
