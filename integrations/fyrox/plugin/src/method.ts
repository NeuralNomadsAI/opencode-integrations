import { type EntryPut, methodAttacher as kitAttacher, resetMethodForTests as resetKit } from "./kit.ts"

export const METHOD_KEY = "fyrox.method"
export const METHOD_TEXT = [
  "Making a game in the attached Fyrox editor:",
  "- Fyrox games are Rust: the scene (nodes, properties) lives in the editor; behaviour lives in scripts, Rust structs in the project's game crate registered in its plugin.",
  "- Read before writing: fyrox_context, then fyrox_tree and fyrox_inspect. Every engine and game type is reflected: inspect a node to learn its property paths and value types instead of guessing.",
  "- Change the scene with fyrox_set (property path + JSON value), fyrox_create, fyrox_delete, fyrox_add_script: each is one undo step in the editor, and the answer reads the value back.",
  "- Write scripts in the game crate, then fyrox_build: fix every error it returns before going on. A script appears in fyrox_types once the editor loads the new build.",
  "- See what you build: fyrox_viewport returns the editor's view as an image, and can frame a node or pick what is under a point first.",
  "- fyrox_save writes the scene file; fyrox_play runs the game in its own process.",
  "- Note each tool that failed you or forced a workaround, and report them at the end: they are how this editor improves.",
].join("\n")

export type { EntryPut }

export const methodAttacher = (put: EntryPut | undefined) => kitAttacher(put, { key: METHOD_KEY, text: METHOD_TEXT })

export function resetMethodForTests() {
  resetKit(METHOD_KEY)
}
