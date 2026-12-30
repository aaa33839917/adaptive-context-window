# adaptive-context-window

A [DeepSeek Harness (DSH)](https://github.com/deepseek-ai) plugin (`@local/adaptive-context-window`) that learns a route's real input window from provider usage and refusals, and moves the compaction trigger to match it.

## Problem

`dsh-compaction-basic` decides when to compact from the capacity the LLM adapter *declares* for the route plus fixed reserves (`W × ratio` versus `W − O − headroom`). For a self-hosted model the declared number is only an assumption:

- the server may actually serve a smaller window;
- its refusal wording may not map to `CONTEXT_WINDOW_EXCEEDED`;
- a fixed `headroomTokens` reserve squeezes small windows long before the ratio trigger.

## What it adds

This plugin is a **policy overlay**, not a second compaction engine. It adds:

1. **A per-session learned window** — one projection unit folds the durable log for what the server actually accepted (provider usage totals) and what it refused (failures classified as context-limit failures, including wordings the adapter does not recognize), keyed per route so a model switch mid-session cannot carry evidence across windows.
2. **A recomputed trigger and retained tail** from that learned window, with:
   - window-proportional headroom (`headroomRatio`) so the fixed reserve no longer dominates small windows;
   - an overflow-escalated safety margin (`marginStepTokens`, capped by `maxSafetyMarginTokens`) that tightens as refusals accumulate.
3. **Evidence TTL** (`evidenceTtlEvents`) — a limit learned from an old refusal stops steering after the server may have changed.
4. **A recovery path for unclassified refusals** — one reduction through the same backend, then a retry only when the surface replacement generation advanced.

It makes no model call of its own and mutates no surface directly. Every replacement goes through the compaction service, so the backend's bracket transaction, durable lock, and shrink validation remain the single owner of the surface.

Two rules keep it from becoming a second decision-maker:

- the service is resolved through `agent.ctx`, so the plugin uses the same instance the agent's own policy uses, never a parallel one;
- with `onlyWhenLearned` (default) it defers to the backend whenever it has nothing the backend does not already know. Per step boundary exactly one of the two acts: the plugin when its learned line is lower, the backend otherwise.

## Configuration

Placed on the host plane (per-route policy, not a preset). Defaults shipped in `cordis.patch.yml`:

| Option | Default | Meaning |
|---|---|---|
| `providers` | `[localllm, local-llm]` | Provider names this policy applies to; `*` suffix prefix-matches |
| `thresholdRatio` | `0.8` | Fraction of the learned window that triggers compaction |
| `retainRatio` | `0.16` | Fraction of the window retained after compaction |
| `headroomTokens` | `65536` | Fixed reserve tokens |
| `headroomRatio` | `0.0625` | Headroom is `min(headroomTokens, effective × headroomRatio)` |
| `safetyMarginTokens` | `4096` | Initial safety margin below the learned limit |
| `marginStepTokens` | `2048` | Margin tightened per observed overflow |
| `maxSafetyMarginTokens` | `32768` | Cap for the escalated margin |
| `evidenceTtlEvents` | `0` | Events after which learned evidence expires (`0` = never) |
| `onlyWhenLearned` | `true` | Defer to the backend until something is learned |
| `logDecisions` | `true` | Log policy decisions |

## Install

Copy the plugin into your DSH profile plugin directory (or reference it from your host tree) and enable it; the plugin ships a `dsh.bundle.patch` (`cordis.patch.yml`) that re-enables `compaction-basic` and `compaction-tool-result-pruner` as fallbacks and inserts this policy. It also ships a web client settings page (`client.js`) with `en`/`zh` locales.

## Layout

```
index.js          # host-side policy plugin (projection unit + trigger recomputation)
client.js         # web client plugin (settings UI)
cordis.patch.yml  # host-plane patch: provider list and tuning knobs
locale/           # en.json / zh.json client strings
icon.svg          # plugin icon
```