# Interface protocol

The CI runs the add-on's tests, the plugin's tools and the conformance checks in a background Blender. What needs Blender's interface (the Undo History, Edit mode, a GPU render, screenshots) is checked by hand, on a workstation, before each release of OpenCode Link, in a conversation with the plugin installed. Record the result in the pull request.

## Requirements

- Blender 5.3 or later, with OpenCode Link of this version installed (`blender_install_host`, or the archive in `host/blender/`) and enabled, in a profile you can change.
- An OpenCode client with this plugin in the global configuration.

## CodeNomad Rune — pending native validation

Use a build containing [CodeNomad #2552](https://github.com/NeuralNomadsAI/CodeNomad/pull/2552).
Record the Rune build, panel version, OS, Blender version and input device.
Use a disposable project. Mark a step untested if the target device is unavailable.

1. Confirm the budget starts off and collapsed. Enable it. With a physical
   pointer, enter `1 h`, `20 min`, `3 s`, `7` renders, `70` frames and
   `8000` MB. Move directly from minutes to RAM and back; confirm keystrokes
   always go to the last clicked field. Check labels, margins and Tab.
2. Reject `60` minutes, correct the value and apply. Verify 4,803 seconds
   configured and 8,000,000,000 bytes. Change only frames; the deadline
   must not restart. Switch conversations and return. Clear a limit, then
   disable the budget and confirm the values no longer apply.
3. Open a user worker and a factory worker. Switch between them and confirm
   the active document, selection and live view belong to the same worker.
4. During a slow in-session preview check dimming, the pause label and ignored
   navigation. Check automatic recovery after completion and a failed render.
   During a final render verify that orbit and timeline controls still work.
5. On a paired touch device check orbit, pan, zoom, seeking, reverse playback,
   pause and reconnection. Confirm the camera view is unobstructed.
6. Save incrementally, try cancelling a close, then transfer to a desktop
   with Link enabled. Confirm the expected file before closing the session.

## Desktop Blender steps

| #   | Ask the conversation, or do                                                | Check                                                                                                                                |
| --- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | With one Blender open, any Blender request (for example "read the scene"). | The conversation is attached without a permission request; `blender_hosts` shows it attached to "this conversation".                 |
| 2   | "Create three cubes in one apply."                                         | **Edit ▸ Undo History** shows **one** step `OpenCode: …`; one **Ctrl+Z** removes the three cubes, **Ctrl+Shift+Z** brings them back. |
| 3   | Select a cube, press **Tab** (Edit mode), then ask for a change.           | The change is refused as not in Object mode; nothing changed. Press **Tab** again.                                                   |
| 4   | Move a cube by hand, then ask for a change with the revision read before.  | Refused as changed since the last read; a replayed `command_id` applies nothing.                                                     |
| 5   | "Verify the render at frame 1" (EEVEE).                                    | `blender_verify` returns an image and its facts (camera used, black or not).                                                         |
| 6   | "Take a screenshot of the window" (`blender_lab`).                         | The image comes back as an attachment.                                                                                               |
| 7   | "Run `print(1)` in Blender."                                               | `blender_execute_code` asks permission; a refusal runs nothing.                                                                      |
| 8   | Disable OpenCode Link in the preferences.                                  | Within 15 s `blender_hosts` lists no Blender and the conversation is no longer attached.                                             |
| 9   | "Add a Multires sphere and paint a mask stroke on it by script."           | The stroke runs, `warnings` says the mask layer was created first; leaving Sculpt mode keeps Blender open.                           |
| 10  | "Mark the sphere as an asset and generate its preview by script."          | With `bpy.context.temp_override(id=...)` the preview is generated (`preview.image_size` 128 × 128, not empty).                       |

## Quarantine

A failed restoration cannot be provoked from the interface: a modal operator only makes the add-on answer `busy`. The background host tests cover it by making the undo fail. In the interface, the quarantine shows as "Quarantined" in the add-on's panel, and **Reset OpenCode Link** clears it.

## Last recorded result

Blender 5.3.0 (Windows), OpenCode Link 0.4.0 through a conversation: the trial missions of the pull request that introduced 0.4.0 (steps 1, 2, 5 and 6 in a real scene).
