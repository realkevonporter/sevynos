# Sevyn Code (Fabric RN app) — P1 chrome

SevynOS IDE chrome. Mockup approved by Kevon 2026-12-12 ~05:30 EST.
Full scope and phase plan: `~/workspace/sevyn-code/SCOPE.md`.

Store-distributed `.sevyn` bundle (not baked into the image), same
pattern as Sevyn Studio / SevynMusic Radio. Support files
(`tokens.*`, `theme.ts`, `icons.ts`, `cli.ts`, `react-native.d.ts`)
are copies of the Studio Fabric app's, so this directory is
self-contained for the build tool. `sevyn-global.d.ts` declares the
host-global subset used here (full declaration: `v2/apps/src/jsx.d.ts`
in the sevynos tree).

## Build

From a sevynos repo tree:

```sh
node v2/app-build/build-user-app.mjs --src <code app dir> --bundler metro --out code.sevyn
```

where `<code app dir>` is this directory. Manifest: id `code`, name
"Sevyn Code", version 0.1.0, renderer `fabric`, permissions
`cli.exec` + `status.read`, indigo `#5B5BD6`, glyph `</>`.

## Tests

```sh
node --test ~/workspace/sevyn-code/tests/code-lib.test.mjs   # 11 tests
```

`code-lib.ts` is pure logic (templates, CLI command lines, Problems
parsing, terminal guard) and is tested directly; `Code.tsx` only
renders and wires `cli.exec`.

## What P1 does

- **Project templates** — Hello SevynOS, Counter, List. Each
  generates a real `manifest.json` (fabric renderer, version
  0.1.0) + `index.tsx` RN entry registered under the app id +
  README, shown in the explorer/editor preview. Create makes
  `/data/Projects/<id>` via `sevyn files mkdir`. Reserved system
  ids (shell, terminal, store, …) are refused.
- **Build** → `sevyn app build /data/Projects/<id> --out
  /data/Projects/<id>.sevyn`; errors/warnings parsed into the
  Problems panel with file:line:column when the CLI provides them.
- **Run** → Build, then `sevyn app install <bundle>`, then
  `sevyn app run <id>`, stopping at the first failure.
- **Publish** → builds the bundle and reports it ready. There is
  no `sevyn store publish` verb yet, so no submission is faked.
- **AI panel** — Ask / Generate / Explain file / Fix problems via
  `sevyn ai ask` (the AI sidebar backend). Prompts are sanitized
  before riding the cli.exec command line.
- **Integrated terminal** — the `sevyn` CLI only (locked
  2026-09-26, no Linux shell). Shell metacharacters are refused.
- **Output panel** — every command and its real output, capped at
  200 entries. Toolbar shows `sevyn code status` for the
  code-server workbench.

## What P1 does NOT do (honest limits)

- **No code-server editor surface yet.** The editor is a read-only
  preview of the generated template files. The real editor is the
  code-server workbench in a WPE WebKit surface at
  127.0.0.1:8080 — gated on the P0 spike (typing latency + 60fps
  on the GF65, WPE engine flip unproven on that GPU).
- **Template files are not written to disk yet.** There is no
  verified `sevyn files write` verb; files land on disk with the
  code-server surface (P0) or a write verb. Until then Build runs
  against the project folder and surfaces the CLI's real answer —
  it never reports a faked success.
- **Publish stops at the bundle** (see above). Store submission is
  still the catalog publish step.
- No debugger, git panel, or Open VSX pre-seeds — P2 per scope.

## Files

- `index.tsx` — Fabric entry, error boundary, `code` registration.
- `Code.tsx` — toolbar, explorer, editor preview, AI panel,
  Problems/Terminal/Output panels + CLI wiring.
- `code-lib.ts` — templates + pure IDE logic (tested).
- `manifest.json` — bundle identity.
- Copied support: `tokens.js/.d.ts`, `theme.ts`, `icons.ts`,
  `cli.ts`, `react-native.d.ts`, `sevyn-global.d.ts`.

## 0.6.0 — physics/streaming editor upgrades

Game panel (`GamePanel.tsx`, logic in `code-lib.ts`, tested by
`v2/apps/test/code-lib-test.mjs`):

- Scene components: `rigidBody` (static/dynamic/kinematic, mass,
  gravity scale, damping, sleeping), `collider`
  (box/sphere/capsule, size, friction, restitution, trigger),
  `joint` (distance/ball/hinge, target, limits, motor), `lod`
  (near/far), scene `streaming` grid (cellSize/budgetCells).
  Inspector edits them; components ride the play frame to
  sevyn-gamed (older daemons ignore unknown fields).
- Hot reload: while playing, polls `main.scene.json`
  size+mtime every 1s and re-reads on change, preserving the
  selection; manual Reload button covers same-second edits.
- Profiler: daemon `stats` object when the gameRender reply
  carries one; otherwise JS-measured frame time + scene counts,
  labeled per line.
- Visual debug: collider wireframes, joint anchors, streaming
  cell bounds projected into the play frame (quad pass, so
  occluded behind models), plus a JS raycast probe.
- Daemon log panel: tail of `/data/logs/sevyn-gamed.log` via
  `sevyn files lines` + ranged `cat`, last error surfaced.
- Asset browser shows kind + size; model preview is the viewer
  (no fake texture thumbnails).
