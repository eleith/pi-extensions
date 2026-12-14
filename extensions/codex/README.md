# codex

context controls, account usage, and fast-mode requests using Pi's existing Codex login.
for models without a bundled limit, turning on extended context checks the Codex catalog.
select the model in Pi's official Codex provider using OAuth without provider overrides.
if the catalog advertises a valid maximum, the extension saves it on the current branch
for offline reuse. for example, GPT-6.3 Astra can go from 272K to 872K. larger Pi catalog
windows are preserved.

## why

keep more context before compaction when you need it. this changes Pi's local
compaction window, not server capacity or account limits. larger context may cost more.

## install

```sh
pi install npm:@eleith-pi/codex
```

## use

- `/eleith:codex` opens the local context and fast-mode inspector, including compaction and cache status. Bare `context` and `fast` open the same overview.
- `/eleith:codex context on` selects the verified local window when larger.
- `/eleith:codex context off` returns to the catalog baseline, confirming reductions.
- `/eleith:codex context toggle` switches the saved context preference.
- `/eleith:codex fast on` checks catalog eligibility and requests priority processing after confirmation of higher allowance use.
- `/eleith:codex fast off` requests standard processing.
- `/eleith:codex fast toggle` switches the saved fast preference.
- `/eleith:codex usage` opens account allowance and reset information in the same inspector, showing a spinner while fetching.

## config

set a command prefix in `~/.pi/agent/extensions/eleith.json`:

```json
{ "commandPrefix": "personal" }
```

then use `/personal:codex`.
