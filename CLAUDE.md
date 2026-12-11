# CLAUDE.md

magpie-redact-aliases — a magpie page+service plugin whose page edits settings.json's `redactWords` and `redactAliases` (the cli-tools magpie build's word stand-ins) in rows, instead of hand-editing the file. Public repo: zydou/magpie-redact-aliases. User-facing docs live in README.md (Chinese); keep it in sync with behavior changes. The page UI is Chinese-only on purpose — no i18n, do not add languages without being asked.

## Commands

- `bun run test` — the whole gate: `bun test`.
- `bun test test/aliases.test.mjs` — one file.
- Release: bump `package.json` version → commit → `git tag vX.Y.Z` → `git push && git push --tags`.

## Architecture

Magpie loads `src/index.mjs` (package.json `main`) in its Bun host when the page is served; it starts the local service and nothing else — no gateway hooks, masking stays magpie's own. Bun runs the plain `.mjs` directly — no build step, no dependencies.

    index.mjs    entry: start the service on the port option
    service.mjs  the HTTP service: stateView / applyState (read, validate,
                 atomic write of the two keys) and the loopback guards
    aliases.mjs  checkAliases + standInOK/aliasWordOK, mirroring magpie's
                 redact.CheckAliases so a save here is a save the gateway
                 accepts

The page (`page/`, plain JS, no build) is sandboxed shut: it reaches the service via `magpie.service` (magpie web proxy) or `127.0.0.1:<port option>` (desktop window), POSTing with a text/plain body so the desktop call is a simple request with no CORS preflight.

## Invariants

- Two keys only: the service reads and writes `redactWords` and `redactAliases`. The rest of settings.json is never returned to the page and never rewritten from a stale copy — every save re-reads the file, changes the two keys, and writes it back atomically (temp file in the same folder, fsync, rename, mode kept).
- Validation mirrors `redact.CheckAliases` in the cli-tools patch, including dormant rows (a stand-in whose word left `redactWords` is kept unchecked and inert) and no minimum stand-in length (`minAliasLen = 0` there). When that patch changes its rules, this mirror changes in the same commit, and a test here pins each refusal.
- A refused table writes nothing. A 400 answer carries the refusal's own message (Chinese, shown verbatim on the page); anything else is a 500.
- Loopback only: the service binds 127.0.0.1 and refuses a non-loopback Host or an Origin that is present and not `null` — the same checks magpie's service proxy makes. It must never answer a fetch from a browser page on another site.
- The file the host works beside is `settings.json` in the host's working directory (magpie starts the host in its config folder); `MAGPIE_SETTINGS_FILE` overrides the path.
- Listen retries while the port is held (a restarting host's predecessor) instead of failing the load; the page retries its fetch meanwhile.

## Testing

- `checkAliases` cases pin each refusal the gateway makes, dormancy included.
- Service cases run over real HTTP on an ephemeral port against a temp settings.json: save keeps other keys and the file mode, a refused save is 400 with the file byte-identical, a foreign Origin is 403.

## Conventions

- Conventional Commits; every commit ends with `Co-Authored-By: Claude Code <noreply@anthropic.com>`.
- `docs:` commits must end the subject with `[skip ci]`.
