# paseo-epi-provider

Standalone [Paseo](https://paseo.sh) provider plugin (`epi`) for [EPI](https://github.com/Epresin/pi) (a Pi fork with native subagents, background tasks, codemode, and `web_run`).

Registers provider ID `epi` so it can coexist alongside Paseo's built-in `pi` provider.

## Features

- Native tool rendering for `bash` (with `exitCode`/`timedOut`), `read`, `write`, `edit`, `find`, `grep`, `ls`, `web_run` (`search` / `fetch` / `plain_text`), `codemode` (with nested call folding by `parentToolCallId`), `subagent`, `wait`, and `cancel`.
- Live inspectable subagent subsessions (`session.subsession`) using per-receipt child IDs (`epi:<epiSessionId>:<receiptId>`) with `runStartIndex` slicing for resumed tasks.
- Background task lifecycle coordination: same-turn receipt merging, cross-turn result cards, wait-progress merging, background image materialization, and authoritative `session.can_stop_runtime`.
- Full session persistence, branch-aware history replay (including historical summary subagent reconstruction), cross-directory resume, mid-turn steering, extension UI dialogs, and conversation rewind via `/paseo_tree`.
- Built-in EPI MCP registration (`stdio` and Streamable HTTP) and system prompt injection.
- Built-in EPI slash commands (`/compact`, `/autocompact`, `/model`, `/thinking`, `/name`, `/session`, `/tasks`, `/export`, `/copy`, `/reload`) merged alongside extension, prompt, and skill commands.

## Requirements

- Paseo `>= 0.22.0` with `pluginsEnabled: true`
- EPI (`pi`) built with the opt-in background task RPC bridge (`subscribe_background_tasks`, `get_background_tasks`, `get_task_transcript`, `cancel_background_task`)

## Installation

Install from a local clone:

```bash
paseo plugin install /path/to/paseo-epi-provider
```

Or install directly from GitHub:

```bash
paseo plugin install https://github.com/Epresin/paseo-epi-provider
```

Ensure `pi` is on Paseo's `PATH`, or override the executable in `~/.paseo/config.json`:

```json
{
  "pluginsEnabled": true,
  "agents": {
    "providers": {
      "epi": {
        "command": ["pi"]
      }
    }
  }
}
```

Verify with:

```bash
paseo plugin ls
paseo provider diagnostic epi
```

## Development

```bash
npm install --ignore-scripts
npm run typecheck
npm test
```
