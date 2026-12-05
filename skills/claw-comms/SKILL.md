---
name: claw-comms
description: "Talk to the fleet claws (main/BEE, swan, wasp, hornet, workerbee, sensitive) on the dam OpenClaw gateway: send a workorder, prove delivery, inspect/clear a stale session model pin. Triggers: talk to claw, message swan, message wasp, message hornet, message workerbee, message bee, openclaw agent, deliver workorder, claw comms, session pin"
---

# Claw Comms

Send a claw a task and prove it answered. One OpenClaw gateway on `dam`, profile `bee`.

**Always pass `--profile bee`.** Bare `openclaw` uses a dead default profile (`~/.openclaw`, port 18790).

## Ground truth

```bash
openclaw --version                                  # OpenClaw 2026.12.2 (438cab8)
openclaw --profile bee status                       # running, 7 agents, :18789
openclaw --profile bee agents list                  # NOT "agent list" (that errors)
openclaw --profile bee health
curl -s -m 5 http://127.0.0.1:18789/health          # {"ok":true,"status":"live"}
```

Agents: `main` (BEE), `swan`, `wasp`, `hornet` (default), `workerbee`, `sensitive`.
Five cloud claws use `opencode-go-botspace/muse-spark-1.3-contributor`; `sensitive` uses the local nest lane `strata-poly-nest/qwen4-35b-a3b-ud-iq2_xs` (no fallbacks).

## Send a workorder (the command)

```bash
openclaw --profile bee agent \
  --agent <swan|wasp|hornet|workerbee|main|sensitive> \
  -m "Your task. Reply DONE." \
  --thinking off --timeout 300 --json
```

Proof = `"status":"ok"`, `"summary":"completed"`, non-empty `.result.meta.finalAssistantVisibleText`, `fallbackUsed:false`.

```bash
| jq '{status, text: .result.meta.finalAssistantVisibleText,
       provider: .result.meta.executionTrace.winnerProvider,
       model: .result.meta.executionTrace.winnerModel,
       fallback: .result.meta.executionTrace.fallbackUsed}'
# {"status":"ok","text":"OK","provider":"opencode-go-botspace",
#  "model":"muse-spark-1.3-contributor","fallback":false}
```

- **Never claim delivery** without the agent reply or a named failure.
- Fallback = `.result.meta.executionTrace.fallbackUsed == true`; inspect `.result.meta.executionTrace.attempts[]`.
- Wrong provider = `.result.meta.executionTrace.winnerProvider` (and `.result.meta.agentMeta.provider`) not the expected lane. If it still says ok, the turn worked but the routing is wrong (usually a session pin).
- **Timeouts:** muse `120`–`300`; `sensitive` `600`–`1800` (cold nest turns can exceed 180 s).

## Long workorders

```bash
# preferred: file, up to 4 MiB; do NOT also pass -m (exits 1)
openclaw --profile bee agent --agent workerbee \
  --session-key agent:workerbee:my-job \
  --message-file /tmp/workorder.md --thinking off --json

# stdin
cat /tmp/workorder.md | openclaw --profile bee agent --agent workerbee \
  --session-key agent:workerbee:my-job --message-file - --thinking off --json
```

For `openclaw message send` (channel text, no agent turn) there is no file/stdin option; keep each message ≤ ~8 KB and split. For `agent`, a 17 KB file is fine — split anyway if generated in pieces, sending parts to the same `--session-key`.

## Session model pins

A channel session can stay pinned to an old model after the config default changes. Inspect with the RPC, **not** `openclaw sessions` (which can show `null`):

```bash
openclaw --profile bee gateway call sessions.describe \
  --params '{"key":"agent:swan:telegram:direct:<id>"}' --json \
| jq '.session | {key, model, modelProvider, modelOverrideSource}'
# modelOverrideSource "user" = pinned
```

Clear it (needs `operator.write`); only when explicitly authorised, it changes routing:

```bash
openclaw --profile bee gateway call sessions.patch \
  --params '{"key":"agent:swan:telegram:direct:<id>","model":null}' --json
# resolves back to config default; modelOverrideSource becomes "default"
```

`/model default` in chat does **not** clear the pin. Add `"agentId":"<name>"` to the params if the key needs it.

## Profile / state-root pitfalls

- `--profile bee` → `~/.openclaw-bee` (symlink to `~/.openclaw-bee-clean`), config `openclaw.json`, port 18789.
- Bare `openclaw` → `~/.openclaw`, port 18790, **unreachable**; 1 agent.
- `~/.openclaw-{hornet,swan,wasp,workerbee}` are legacy state roots; only `openclaw-gateway-bee.service` exists. nest has no OpenClaw install.
- `gateway status` may warn “CLI and service using different config paths” — benign if `readlink -f ~/.openclaw-bee` is `/home/mark/.openclaw-bee-clean`.
- `STRATA_POLY_KEY` must be in `secrets.providers.env.allowlist` and in `~/.openclaw-bee-clean/gateway.systemd.env` / `~/.config/fleet/rendered/gateway-bee.env`; otherwise startup fails `required secrets are unavailable`. Reference those paths only; never print their contents.
- Config edits need `systemctl --user restart openclaw-gateway-bee.service` (only when idle), then `curl :18789/health`.

## Failures

- `doctor` (no `--fix`) is read-only; the `0.0.0.0` bind warning is expected (LAN + token auth).
- Pager: `~/.local/bin/fleet-alert "message"`; `--dry-run` to preview. There is no real `--help` — `fleet-alert --help` sends `--help` as the message.

Full tested guide: `~/projects/fleet-control/docs/CLAW-COMMS-2026-12-05.md`.
