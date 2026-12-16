# Maintaining the Blender integration

Paths below are relative to `integrations/blender/`. Run commands at the
repository root. For installation and user workflows see
[README](plugin/README.md) and [Guide en français](plugin/GUIDE.fr.md).

## Code map

| Change                  | Entry points                                                                                      | Contract to preserve                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tools and permissions   | `plugin/methods/tools/`, `plugin/src/integration.ts`, `domains.ts`                                | Domain aliases use the same permission checks and transaction paths as older host actions. `help` is local.                                                           |
| Desktop discovery       | `host/opencode_link/`, `plugin/src/attachments.ts`, `packages/integration-kit` at repository root | One verified binding per conversation. Never log the offer token. Keep automatic and explicit target selection distinct.                                              |
| Private Blender         | `plugin/src/headless.ts`, `workspace.ts`, `plugin/programs/headless.py`                           | Launch the official executable, verify the bundled Link, keep its registry private. Execute Blender API work on the main thread.                                      |
| Panel and live view     | `plugin/panel/`, `plugin/programs/live.py`, `native_view.py`, `viewport.py`                       | Desktop streams RGBA locally; remote views use JPEG. Drop stale stream IDs and input during an internal render. Keep the viewport mounted while dimmed.               |
| Rendering and checks    | `plugin/src/programs.ts`, `plugin/programs/child.py`, `render*.py`, `verify*.py`                  | Pass JSON data to fixed programs. `child.py` is prepended for desktop and private dispatch, including the saved-still fast path. Scene mode preserves scene settings. |
| Limits and cancellation | `plugin/src/resources.ts`, `tasks.ts`, `jobs.ts`                                                  | Slots are shared across locations. Budgets and job ownership are scoped to a conversation. An interrupted wait does not cancel the underlying task.                   |
| Recovery and delivery   | `plugin/src/recovery.ts`, `file-guard.ts`, `production.ts`, `project.ts`                          | Checkpoints preserve scene data. External rollback covers only declared regular files. Check SHA-256 before reusing deliveries.                                       |

`src/plugin.ts` and `src/sidecar.ts` are separate entry points. The console
panel is reached from the sidecar. The integration kit uses `@opencode/client`
there even though the main plugin only imports SDK types. The Rune panel is
loaded as source by `panelBundle()`, not bundled into `dist/index.js`.
Python programs may be read as text or embedded in other programs: check
`programs.ts`, worker imports and string references before deleting one.
`render_job.py` is a `%` template; compile its expanded form, not the raw file.

## Editing workflow

1. For a tool change, update its manifest, handler, domain help if applicable,
   [user reference](plugin/README.md) and tests. Keep example parameters
   under `params` for domain tools. Check invalid input and denied access.
2. Change `host/opencode_link/` only for Link changes. Regenerate its payload
   with `npm run build:host -w @neuralnomads/opencode-blender` when needed.
   The manifest and package versions must agree. Check the generated hash.
   For typed operations run `python integrations/blender/host/ops_json.py`;
   do not hand-edit `host/ops.json` or the generated README table.
3. If Rune code changes, update the panel manifest version for cache
   invalidation. Test a real pointer and keyboard; RPC-only input cannot
   establish native focus. Save live work before reloading the local loader.
4. Record unreleased user-visible changes in [CHANGELOG](plugin/CHANGELOG.md).

## Repeatable checks

Use Node.js 22.18+ and npm. `npm ci` installs the locked workspace dependencies
on a fresh checkout. Run build before marker checks or native tests: the build
recreates `dist`. For a checkout with no other integration bundles, run the
root `npm run build` first because marker checks load all integrations.

```sh
npm run typecheck -w @neuralnomads/opencode-blender
npm exec -- biome check integrations/blender
npm run build -w @neuralnomads/opencode-blender
npm run check:markers
node --test --test-concurrency=1 "integrations/blender/test/*.test.ts"
git diff --check
npm pack --dry-run --json -w @neuralnomads/opencode-blender
```

Set these variables in the test shell **before** running the test command.
Missing optional executables cause suites to skip. Report skips separately.

| Variable                          | Value and purpose                                                                                                                                                                               |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PYTHON`                          | Python executable for stubs, generated tables and synthetic render-device tests. Blender's bundled Python works on Windows.                                                                     |
| `BLENDER_TEST_BIN`                | Absolute Blender 5.3 executable for isolated host, extension and conformance tests.                                                                                                             |
| `NEURALNOMADS_BLENDER_EXECUTABLE` | Same path for private workers, viewport, rendering, recovery and simulation tests. Some tests exercise the user profile.                                                                        |
| `BLENDER_TEST_DEVICE`             | CPU by default. Select e.g. `OPTIX` only on compatible hardware.                                                                                                                                |
| `OPENCODE_TEST_BIN`               | Absolute path to the actual **2.2.5** executable pinned by `test/helpers/opencode.ts`. Use a separate temporary install as in `.github/workflows/ci.yml`. Native tests use an isolated service. |

Example PowerShell setup for Blender on Windows:

```powershell
$root = 'C:\Program Files\Blender Foundation\Blender 5.3'
$env:BLENDER_TEST_BIN = Join-Path $root 'blender.exe'
$env:NEURALNOMADS_BLENDER_EXECUTABLE = $env:BLENDER_TEST_BIN
$env:PYTHON = Join-Path $root '5.3\python\bin\python.exe'
```

For changes to worker lifetime or the renderer, compare memory after warm-up,
check owner isolation and verify resource release.
Record profile, device, resolution, samples and whether the renderer was reused.

## Files and recovery

- `.private/blender-history/` holds per-conversation journals;
  `.private/blender-studio/` holds project inputs and the asset index.
- `.private/blender-snapshots/` contains rollback files and suspended scenes;
  `.private/blender-recovery/` holds rolling checkpoints. The current manifest
  references shared blocks. Do not remove individual blocks.
- `.private/blender-production/` contains the board, versions and companion
  files. These are project data, not disposable caches.
- A render's `log` identifies its directory under the system temporary
  `opencode-blender-render/` folder. Preserve failed job logs and working
  copies until the output is checked. Never clean a running job's folder.
- `renders/simulations/` contains local test output.
  Remove only identified fixtures. Other files in `renders/` may be user work.

## Before a release decision

Review the dry-run file list: built entry and declaration, host ZIP and
digest, manifests, Rune sources, Python programs, licence and guides. Exclude
project data, tests, credentials and local loader paths. Check the matching
Link version in a clean profile. Complete the [manual protocol](test/MANUAL.md)
and record versions, test results and outstanding limitations. These checks
are local; they do not publish a package or push a branch.
