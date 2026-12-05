# OpenCode for Fyrox

Lets OpenCode build games in the [Fyrox](https://fyrox.rs) editor: it reads and changes the open scene through Fyrox's reflection, with the editor's undo, attaches the game's scripts, compiles the game and runs it.

Preview, for Fyrox 2.0.

## Install

1. Add the plugin to OpenCode's global configuration (`~/.config/opencode/opencode.json`):

   ```json
   { "plugins": ["@neuralnomads/opencode-fyrox@^0.1"] }
   ```

2. In a conversation opened on the game project, ask OpenCode to run `fyrox_install_host`. It copies two crates into the project (`opencode/fyrox`, the editor plugin, and `opencode/link`), adds the plugin to `editor/Cargo.toml` and registers it in `editor/src/main.rs`. The project's own Fyrox builds it.
3. Rebuild and start the editor. For scripts that reload without restarting the editor, start it in hot-reload mode:

   ```sh
   RUSTFLAGS="-C prefer-dynamic=yes" cargo run --package editor --no-default-features --features dylib --profile dev-hot-reload
   ```

The editor offers itself to OpenCode when it starts; the first Fyrox tool call of a conversation attaches it.

## Tools

| Tool                                             | Does                                                                             |
| ------------------------------------------------ | -------------------------------------------------------------------------------- |
| `fyrox_hosts`                                    | Lists the editors offered, attaches or detaches one                              |
| `fyrox_install_host`                             | Installs or updates the editor plugin in a game project                          |
| `fyrox_context`                                  | Project, open scene, mode, revision, selection, undo depth                       |
| `fyrox_tree`                                     | The scene's nodes: handle, name, type, scripts, children                         |
| `fyrox_inspect`                                  | A node's properties through reflection, with their types                         |
| `fyrox_set`                                      | Sets one property (path + JSON value), one undo step, read back                  |
| `fyrox_create`, `fyrox_delete`, `fyrox_reparent` | Node changes, one undo step each                                                 |
| `fyrox_add_script`                               | Attaches one of the game's scripts to a node                                     |
| `fyrox_types`                                    | Node kinds and the game's scripts the editor knows                               |
| `fyrox_undo`                                     | Undo or redo                                                                     |
| `fyrox_save`, `fyrox_open_scene`                 | Scene files                                                                      |
| `fyrox_build`                                    | Compiles the game (or its hot-reload library) and returns cargo's errors as data |
| `fyrox_play`                                     | Runs or stops the game                                                           |

Property paths are Fyrox's: fields separated by dots, `[i]` for list items, `Variant@field` inside an enum, for example `base.local_transform.local_position` or `base.scripts[0].script.Some@0.instance.velocity`. `fyrox_inspect` shows them.

## Notes

- The editor plugin answers on the editor's own thread. While its window is unfocused, the Fyrox 2.0 editor suspends its updates: requests then answer `busy` until it is active again, unless the editor can be woken from another thread (proposed to Fyrox).
- In Fyrox 2.0.0-rc.1, a project's hot-reload editor loses its OpenGL backend and closes at startup (fix proposed to Fyrox); until it is merged, hot reload needs a Fyrox with that fix.
- Hot reload is experimental in Fyrox: if the game behaves strangely after a reload, build the editor normally and restart it.

## License

MIT
