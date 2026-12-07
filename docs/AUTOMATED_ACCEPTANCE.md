# Automated desktop acceptance

The production target is Windows 11 x64 with WebView2. Electron is a development
harness; macOS native tests do not replace Windows acceptance.

## Repeatable gates

1. `npm run verify:prepush`: strict renderer/desktop types, host/runtime, equations, main, release integrity,
   renderer unit tests, headless browser scenarios and Electron smoke tests.
2. `npm run build:vite`, followed by the browser/drawing fixture preparation
   scripts in `scripts/prepare-pywebview-*-fixtures.mjs`.
3. `.venv-pywebview/bin/python -m desktop_pywebview.verify_native`: actual native
   UI, save/discard, recovery and locale restarts, formulas/images, outlines,
   Python input/execution/export/cancellation and a 20-cycle endurance suite.
   On Windows use `.venv-pywebview\Scripts\python.exe`.
4. `npm run package:pywebview`, then replay `verify_native --executable PATH` on
   the packaged executable. On macOS PATH is the executable inside the app.
5. Windows candidate CI additionally verifies downloaded single-file startup
   with NTFS download markers, the original broken package as a negative control,
   a system-only PATH and empty Python/venv paths, and cleanup of onefile
   extraction. This excludes a developer Python from startup but is not a fresh
   organization-managed VM. Source and downloaded EXE run the same
   native suite, including endurance checks.
6. For a complete local non-interactive audit, also run `npm run test:native:full`
   and the optional `npm run test:packaged` Electron development checks. Both run
   all three native spec files, not just smoke. When preserving an existing
   `release/` directory, build with an isolated electron-builder output directory
   and replay the same suite with `ELECTRON_E2E_EXECUTABLE` pointing to that package.
   Save assertions wait for the application's completion notice before reading
   JSON; file existence alone can observe an in-progress Save As rebase write.

`--suite NAME` selects native groups without silently skipping the default full
inventory. `PYWEBVIEW_SOAK_CYCLES` accepts 6-200 (default 20). A completion report
must be freshly written; exit code zero alone is not a pass.

The endurance gate compares idle DOM nodes, canvas count, workbook cache entries,
Python child count, host memory and cycle latency after warm-up. Host memory uses
working set on Windows and peak RSS on macOS/Linux, with a 256 MiB growth alarm.
These are bounded-growth
alarms, not proof of zero memory leakage or coverage of all WebView subprocess
memory. A browser selection check at cycle boundaries cannot detect every brief
intermediate selection flash.

Headless visual acceptance covers minimum/normal window sizes, dialog geometry
and stacking, full-height editor and visible selection. Screenshots are attached
as evidence, not automatically accepted historical pixel goldens. Native macOS
image/formula screenshots use `PYWEBVIEW_NATIVE_SNAPSHOTS=PATH` and assert actual
nonblank pixels, not merely successful SVG conversion.

## Workspace hygiene

Keep run-owned profiles, logs and temporary build files in a dedicated `.tmp/`
subdirectory. Native case temporary directories are removed on success/failure.
Retain compact reports/screenshots separately, then remove only directories owned
by the run. Never clear all of `.tmp`, existing samples or unrelated processes.
Tests must remain non-activating; normal startup behavior is unchanged.

## Human decision only

- Representative private projects: compare equation/image appearance with Excel
  and confirm that extraction/generated output matches the intended business use.
- Organization-managed Windows machine: security-policy acceptance, native dialog
  accessibility, window dragging and the subjective readability of the UI.

Do not repeat automated JSON, save/discard, switching, recovery or Python tests
manually unless an automated failure needs investigation. Record unsupported
platforms/skips explicitly; historical CI success is not a new run of changed code.
