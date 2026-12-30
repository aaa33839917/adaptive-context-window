/**
 * Adaptive context-window policy for compaction.
 *
 * `dsh-compaction-basic` decides when to compact from the capacity the LLM
 * adapter declares for the route plus fixed reserves (`W × ratio` versus
 * `W − O − headroom`). For a self-hosted model the declared number is an
 * assumption: the server may serve a smaller window, its refusal wording may
 * not map to `CONTEXT_WINDOW_EXCEEDED`, and a fixed `headroomTokens` squeezes
 * small windows long before the ratio trigger. This plugin is a policy
 * overlay, not a second compaction engine. It adds:
 *
 * 1. one per-session projection unit that folds the durable log for what the
 *    server actually accepted (provider usage totals) and what it refused
 *    (failures classified as context-limit failures, including wordings the
 *    adapter does not recognize), keyed per route so a model switch mid-session
 *    cannot carry evidence across windows;
 * 2. a trigger and retained tail recomputed from that learned window, with a
 *    window-proportional headroom (`headroomRatio`) so the fixed reserve no
 *    longer dominates small windows, and an overflow-escalated safety margin
 *    (`marginStepTokens`, capped by `maxSafetyMarginTokens`) that tightens as
 *    refusals accumulate;
 * 3. an evidence time-to-live (`evidenceTtlEvents`) so a limit learned from an
 *    old refusal stops steering after the server may have changed;
 * 4. a recovery path for a refused request the adapter did not classify: one
 *    reduction through the same backend, then a retry only when the surface
 *    replacement generation advanced.
 *
 * It makes no model call of its own and mutates no surface directly. Every
 * replacement goes through the compaction service, so the backend's bracket
 * transaction, durable lock, and shrink validation remain the single owner of
 * the surface. Two rules keep it from becoming a second decision-maker:
 *
 * - the service is resolved through `agent.ctx`, so the plugin uses the same
 *   instance the agent's own policy uses, never a parallel one;
 * - with `onlyWhenLearned` (default) it defers to that backend whenever it has
 *   nothing the backend does not already know — that is, until a refusal or a
 *   stated limit has been observed. Per step boundary exactly one of the two
 *   acts: the plugin when its learned line is lower, the backend otherwise.
 *
 * @module @local/adaptive-context-window
 */

import z from '@deepseek-ai/schemastery'

export const name = 'adaptive-context-window'

/** Required services. `compaction` and `toolResultPruner` stay optional so the plugin degrades to pure observation when they are absent. */
export const inject = ['tokenMeter', 'sessionProjections']

const KEY = 'contextWindowProbe'
/** Persisted-cache version. `lastEvidenceSeq` is an optional addition whose absence preserves the historical never-stale meaning, so the version stays. */
const STATE_VERSION = 2

const DEFAULTS = {
  providers: [],
  thresholdRatio: 0.8,
  retainRatio: 0.16,
  headroomTokens: 65536,
  headroomRatio: 0.0625,
  safetyMarginTokens: 4096,
  marginStepTokens: 2048,
  maxSafetyMarginTokens: 32768,
  evidenceTtlEvents: 0,
  onlyWhenLearned: true,
  logDecisions: true,
}

/** Provider wordings that identify a request exceeding the model's real window. */
const OVERFLOW_PATTERNS = [
  /\bmaximum (?:allowed |supported )?context (?:length|window)\b/i,
  /\bcontext (?:length|window) (?:exceeded|overflow)\b/i,
  /\bexceeds? (?:the |this |its |your |a )?(?:model'?s )?(?:maximum )?context\b/i,
  /\b(?:input|prompt|request) (?:is |tokens )?too (?:long|large)\b/i,
  /\btoo many tokens\b/i,
  /\b(?:prompt|input) tokens\b.{0,24}\bexceed\b/i,
  /上下文(?:长度|窗口).{0,16}(?:超出|超过|上限|限制)/,
  /超出.{0,16}(?:上下文|窗口|最大)/,
]

/** Wordings that state the limit itself, so the learned window is the server's own number. */
const LIMIT_PATTERNS = [
  /maximum (?:allowed |supported )?context (?:length|window) (?:is|of|:)\s*(\d{3,9})/i,
  /context (?:length|window) (?:is|of|:)\s*(\d{3,9})/i,
  /context (?:length|window)\s*\((\d{3,9})\s*tokens?\)/i,
  /\blimit(?: of)?\s*(\d{3,9})\s*tokens?/i,
  /(?:上下文|窗口)(?:长度)?[^0-9]{0,8}(\d{3,9})/,
  /(\d{3,9})\s*tokens?\)?\s*(?:是上限|超过)/,
]

function isOverflowText(text) {
  return typeof text === 'string' && OVERFLOW_PATTERNS.some(pattern => pattern.test(text))
}

/** Parse the stated limit, or the first plausible token count when the message only implies one. */
function parseLimit(text) {
  if (typeof text !== 'string') return null
  for (const pattern of LIMIT_PATTERNS) {
    const match = pattern.exec(text)
    if (match !== null) return Number(match[1])
  }
  return null
}

function isPositiveInt(value) {
  return Number.isInteger(value) && value > 0
}

function isNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0
}

/**
 * Fill defaults over the loader-validated config and report values this
 * plugin still refuses, so a bad number fails loud at mount instead of
 * silently steering compaction.
 * @param value - untrusted config after Loader normalization.
 * @returns the resolved settings, or `{ issues }` naming every rejected field.
 */
export function normalizeConfig(value) {
  const out = {
    providers: [...DEFAULTS.providers],
    thresholdRatio: DEFAULTS.thresholdRatio,
    retainRatio: DEFAULTS.retainRatio,
    headroomTokens: DEFAULTS.headroomTokens,
    headroomRatio: DEFAULTS.headroomRatio,
    safetyMarginTokens: DEFAULTS.safetyMarginTokens,
    marginStepTokens: DEFAULTS.marginStepTokens,
    maxSafetyMarginTokens: DEFAULTS.maxSafetyMarginTokens,
    evidenceTtlEvents: DEFAULTS.evidenceTtlEvents,
    onlyWhenLearned: DEFAULTS.onlyWhenLearned,
    logDecisions: DEFAULTS.logDecisions,
  }
  if (value === undefined || value === null) return out
  const issues = []
  for (const [key, raw] of Object.entries(value)) {
    if (!(key in DEFAULTS)) {
      issues.push({ message: `unknown key "${key}"`, path: [key] })
      continue
    }
    if (key === 'providers') {
      if (!Array.isArray(raw) || raw.some(entry => typeof entry !== 'string' || entry.length === 0)) {
        issues.push({ message: 'providers must be an array of non-empty strings', path: [key] })
        continue
      }
      out.providers = [...raw]
    } else if (key === 'logDecisions' || key === 'onlyWhenLearned') {
      if (typeof raw !== 'boolean') {
        issues.push({ message: `${key} must be a boolean`, path: [key] })
        continue
      }
      out[key] = raw
    } else if (key === 'thresholdRatio' || key === 'retainRatio' || key === 'headroomRatio') {
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > 1) {
        issues.push({ message: `${key} must be a number in (0, 1]`, path: [key] })
        continue
      }
      out[key] = raw
    } else {
      if (!isNonNegativeInt(raw)) {
        issues.push({ message: `${key} must be a non-negative integer`, path: [key] })
        continue
      }
      out[key] = raw
    }
  }
  return issues.length === 0 ? out : { issues }
}

/** Schema the settings pipeline and the Loader project; ranges are enforced by `normalizeConfig` at mount. */
export const Config = z.object({
  providers: z.array(z.string()),
  thresholdRatio: z.number(),
  retainRatio: z.number(),
  headroomTokens: z.number().step(1).min(0),
  headroomRatio: z.number(),
  safetyMarginTokens: z.number().step(1).min(0),
  marginStepTokens: z.number().step(1).min(0),
  maxSafetyMarginTokens: z.number().step(1).min(0),
  evidenceTtlEvents: z.number().step(1).min(0),
  onlyWhenLearned: z.boolean(),
  logDecisions: z.boolean(),
})

/** Standard Schema for the projection state; the registry only needs `parse`. */
const stateSchema = {
  '~standard': {
    version: 1,
    vendor: 'adaptive-context-window',
    validate(value) {
      if (typeof value !== 'object' || value === null) {
        return { issues: [{ message: 'probe state must be an object' }] }
      }
      if (value.current !== null && typeof value.current !== 'string') {
        return { issues: [{ message: 'probe current must be null or a provider/model key' }] }
      }
      if (typeof value.routes !== 'object' || value.routes === null) {
        return { issues: [{ message: 'probe routes must be an object' }] }
      }
      for (const [key, entry] of Object.entries(value.routes)) {
        if (typeof entry !== 'object' || entry === null) {
          return { issues: [{ message: `probe route ${key} must be an object` }] }
        }
        if (entry.declared !== null && !isPositiveInt(entry.declared)) {
          return { issues: [{ message: `probe route ${key} declared must be null or a positive integer` }] }
        }
        if (!Number.isInteger(entry.maxAcceptedTotal) || entry.maxAcceptedTotal < 0) {
          return { issues: [{ message: `probe route ${key} maxAcceptedTotal must be a non-negative integer` }] }
        }
        if (entry.statedLimit !== null && !isPositiveInt(entry.statedLimit)) {
          return { issues: [{ message: `probe route ${key} statedLimit must be null or a positive integer` }] }
        }
        if (!Number.isInteger(entry.overflowCount) || entry.overflowCount < 0) {
          return { issues: [{ message: `probe route ${key} overflowCount must be a non-negative integer` }] }
        }
        // Optional: an older checkpoint without it keeps the historical never-stale meaning.
        if (entry.lastEvidenceSeq !== undefined && !isNonNegativeInt(entry.lastEvidenceSeq)) {
          return { issues: [{ message: `probe route ${key} lastEvidenceSeq must be a non-negative integer when present` }] }
        }
      }
      return { value }
    },
  },
  parse(value) {
    const result = this['~standard'].validate(value)
    if (result.issues) throw new Error(`contextWindowProbe state: ${result.issues[0]?.message ?? 'invalid'}`)
    return result.value
  },
}

function init() {
  return { current: null, routes: {} }
}

function entryOf(routes, key) {
  return routes[key] ?? { declared: null, maxAcceptedTotal: 0, statedLimit: null, overflowCount: 0 }
}

/**
 * Pure fold: the same reference is returned for every event this unit ignores.
 * Evidence is keyed per route, so a model switch mid-session cannot carry a
 * window learned under one model onto another: a request a 512k model accepted
 * proves nothing about a 128k model, and a limit that model stated is not this
 * model's limit.
 */
export function fold(state, event) {
  switch (event.type) {
    case 'request/context': {
      const data = event.data
      if (!isPositiveInt(data.contextWindow)) return state
      const key = `${data.provider}/${data.model}`
      const entry = entryOf(state.routes, key)
      if (state.current === key && entry.declared === data.contextWindow) return state
      return {
        ...state,
        current: key,
        routes: { ...state.routes, [key]: { ...entry, declared: data.contextWindow } },
      }
    }
    case 'assistant/message': {
      const usage = event.data.usage
      if (usage === undefined || state.current === null) return state
      const total = Number.isInteger(usage.totalTokens)
        ? usage.totalTokens
        : usage.inputTokens + usage.outputTokens
          + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
      const entry = entryOf(state.routes, state.current)
      // A request this route completed proves that route's window is at least this large.
      if (total <= entry.maxAcceptedTotal) return state
      return { ...state, routes: { ...state.routes, [state.current]: { ...entry, maxAcceptedTotal: total } } }
    }
    case 'llm/retry':
    case 'turn/end': {
      const failure = event.type === 'llm/retry' ? event.data.failure : event.data.reason?.error
      if (failure === undefined || state.current === null) return state
      if (!isOverflowText(failure.message)) return state
      const key = state.current
      const entry = entryOf(state.routes, key)
      const stated = parseLimit(failure.message)
      const nextEntry = { ...entry, overflowCount: entry.overflowCount + 1 }
      if (stated !== null && (nextEntry.statedLimit === null || stated < nextEntry.statedLimit)) {
        nextEntry.statedLimit = stated
      }
      const seq = typeof event.seq === 'number' ? event.seq : undefined
      if (seq !== undefined) nextEntry.lastEvidenceSeq = seq
      return { ...state, routes: { ...state.routes, [key]: nextEntry } }
    }
    default:
      return state
  }
}

/**
 * The safety margin one route's refusals have earned: the configured base,
 * widened by every recorded overflow, capped so escalation stays bounded.
 * @param entry - the route's folded evidence.
 * @param settings - resolved plugin settings.
 * @returns the margin subtracted from a refused request's measured size.
 */
export function escalatedMargin(entry, settings) {
  return Math.min(
    settings.safetyMarginTokens + entry.overflowCount * settings.marginStepTokens,
    settings.maxSafetyMarginTokens,
  )
}

/**
 * Whether the route's limit evidence has outlived `evidenceTtlEvents`. Evidence
 * without a recorded sequence (an older checkpoint) never goes stale, keeping
 * the historical meaning.
 * @param entry - the route's folded evidence.
 * @param currentSeq - the session's latest surface sequence.
 * @param settings - resolved plugin settings.
 * @returns true when the learned limit must be discarded for this decision.
 */
export function staleEvidence(entry, currentSeq, settings) {
  if (settings.evidenceTtlEvents <= 0) return false
  if (entry.statedLimit === null && entry.overflowCount === 0) return false
  if (typeof entry.lastEvidenceSeq !== 'number') return false
  return currentSeq - entry.lastEvidenceSeq > settings.evidenceTtlEvents
}

/**
 * The window one route has actually demonstrated: its own stated limit when it
 * gave one, otherwise the smallest size it refused less the escalated margin,
 * floored by the largest request it accepted. Never above that route's declared
 * capacity.
 * @param entry - the route's folded evidence.
 * @param refused - this process's smallest refused request size, when observed.
 * @param settings - resolved plugin settings.
 * @returns the effective window, or the declared one when nothing bounds it.
 */
export function effectiveWindow(entry, refused, settings) {
  const upper = entry.statedLimit ?? (refused === undefined ? undefined : refused - escalatedMargin(entry, settings))
  if (upper === undefined) return entry.declared
  if (entry.declared === null) return Math.max(upper, entry.maxAcceptedTotal)
  return Math.max(Math.min(entry.declared, upper), entry.maxAcceptedTotal)
}

/**
 * Scale the learned window into the trigger and retained-tail budgets. The
 * headroom is the smaller of the fixed token cap and the window-proportional
 * share, so a small window keeps a fair trigger instead of being dominated by
 * a reserve sized for million-token routes.
 * @param effective - the route's effective window.
 * @param reservedOutput - output tokens one routed request reserves.
 * @param settings - resolved plugin settings.
 * @returns the concrete budgets, or null when they cannot express a safe trigger.
 */
export function resolveSpec(effective, reservedOutput, settings) {
  if (!isPositiveInt(effective)) return null
  const messageBudget = effective - reservedOutput
  if (messageBudget <= 0) return null
  const headroom = Math.min(settings.headroomTokens, Math.floor(effective * settings.headroomRatio))
  const pressureBudget = messageBudget - headroom
  if (pressureBudget <= 0) return null
  const threshold = Math.floor(Math.min(effective * settings.thresholdRatio, pressureBudget))
  const retain = Math.floor(messageBudget * settings.retainRatio)
  if (retain >= threshold) return null
  return { effective, threshold, retain, headroom }
}

/**
 * Tool-pairing balance over the current surface, recomputed per call: cut `i` is
 * the cut before surface position `i`, and the final entry is the cut after the
 * tail. Kept local so the plugin resolves nothing outside the harness installation.
 */
function balancedCuts(session) {
  const surface = session.surface.nodes
  const cuts = [true]
  let inProgress = 0
  for (const seq of surface) {
    const event = session.eventAt(seq)
    if (event === undefined || event.seq !== seq) return null
    if (event.type === 'assistant/message') {
      inProgress += event.data.message.content.filter(block => block.type === 'tool-call').length
    } else if (event.type === 'tool/result') {
      inProgress -= 1
      if (inProgress < 0) return null
    }
    cuts.push(inProgress === 0)
  }
  return cuts
}

/** Mirror of the backend's selection: first non-system node, priced tail, balanced edges. */
function selectRange(session, measurement, retainTokens) {
  const priced = measurement.nodes
  if (priced.length === 0) return null
  const surface = session.surface.nodes
  if (surface.length !== priced.length) return null
  const cuts = balancedCuts(session)
  if (cuts === null) return null
  const head = session.eventAt(surface[0])
  const firstIdx = head !== undefined && head.type === 'system/message' ? 1 : 0
  let accumulated = 0
  let keepFromIdx = priced.length
  for (let index = priced.length - 1; index >= 0; index -= 1) {
    accumulated += priced[index].tokens
    keepFromIdx = index
    if (accumulated >= retainTokens) break
  }
  if (keepFromIdx <= firstIdx) return null
  while (keepFromIdx > firstIdx && !cuts[keepFromIdx]) keepFromIdx -= 1
  if (keepFromIdx <= firstIdx) return null
  return { start: surface[firstIdx], end: surface[keepFromIdx - 1] }
}

export function apply(ctx, config) {
  const normalized = normalizeConfig(config)
  if (Array.isArray(normalized.issues)) {
    throw new Error(
      'adaptive-context-window: '
      + normalized.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; '),
    )
  }
  const settings = normalized
  const refused = new Map()
  const defaultCapCache = new Map()

  const routeMatches = route => {
    if (route === undefined) return false
    if (settings.providers.length === 0) return true
    return settings.providers.some(entry => entry.endsWith('*')
      ? route.provider.startsWith(entry.slice(0, -1))
      : route.provider === entry)
  }

  async function reservedOutput(route) {
    const key = `${route.provider}/${route.model}`
    const configured = ctx.get('llm')?.resolveModelInfo?.(route.provider, route.model)
    if (configured !== undefined) {
      const info = await configured
      const value = info?.defaultMaxTokens
      if (Number.isInteger(value)) defaultCapCache.set(key, value)
    }
    return defaultCapCache.get(key) ?? 0
  }

  async function specFor(session) {
    const header = session.requestHeader()
    const route = header?.config
    if (route === undefined || !routeMatches(route)) return null
    const state = ctx.sessionProjections.stateOf(session, KEY)
    if (state === undefined) return null
    // Evidence is read for the route the request is actually going to, not for
    // whatever route this session used earlier.
    const key = `${route.provider}/${route.model}`
    const recorded = entryOf(state.routes, key)
    const nodes = session.surface.nodes
    const currentSeq = nodes.length === 0 ? 0 : nodes[nodes.length - 1]
    // Stale limit evidence stops steering; the in-memory refusal size, when
    // present, was observed in this process and stays fresh.
    const evidence = staleEvidence(recorded, currentSeq, settings)
      ? { ...recorded, statedLimit: null, overflowCount: 0 }
      : recorded
    const refusedSize = refused.get(`${session.id}|${key}`)
    const effective = effectiveWindow(evidence, refusedSize, settings)
    const reserved = header.config.maxTokens ?? await reservedOutput(route)
    return {
      route,
      key,
      evidence,
      learned: evidence.statedLimit !== null || refusedSize !== undefined,
      spec: resolveSpec(effective, reserved, settings),
    }
  }

  const disposeProjection = ctx.sessionProjections.register({
    key: KEY,
    stateSchema,
    init,
    apply: fold,
    stateVersion: STATE_VERSION,
  })

  const disposePreStep = ctx.on('agent/pre-step', async (payload, next) => {
    const { agent, signal } = payload
    if (signal.aborted) return next()
    const compaction = agent.ctx.get('compaction')
    if (compaction === undefined) return next()
    const entry = await specFor(agent.session)
    if (entry === null || entry.spec === null) return next()
    if (settings.onlyWhenLearned && !entry.learned) return next()

    let measurement = ctx.tokenMeter.measure(agent.session)
    if (measurement.totalTokens < entry.spec.threshold) return next()

    const pruner = agent.ctx.get('toolResultPruner')
    if (pruner !== undefined) {
      pruner.pruneSession(agent.session)
      measurement = ctx.tokenMeter.measure(agent.session)
    }
    if (measurement.totalTokens < entry.spec.threshold) return next()

    const range = selectRange(agent.session, measurement, entry.spec.retain)
    if (range === null) return next()

    try {
      const result = await compaction.compactRegion(range.start, range.end, agent, signal)
      if (settings.logDecisions) {
        ctx.logger.info(
          `adaptive compaction on ${entry.key}: learned window ${entry.spec.effective} `
          + `(declared ${entry.evidence.declared ?? 'none'}, accepted ${entry.evidence.maxAcceptedTotal}, `
          + `refusals ${entry.evidence.overflowCount}, margin ${escalatedMargin(entry.evidence, settings)}), `
          + `headroom ${entry.spec.headroom}, threshold ${entry.spec.threshold}, `
          + `pressure ${measurement.totalTokens}, retained ${entry.spec.retain}, `
          + `shadowed ${result.shadowedSeqs.length} nodes (~${result.shadowedTokenCount} tokens)`,
        )
      }
    } catch (error) {
      ctx.logger.warn(
        `adaptive compaction failed: ${error instanceof Error ? error.message : String(error)}; `
        + 'continuing the turn',
      )
    }
    return next()
  }, { prepend: true })

  const disposeRequestError = ctx.on('agent/request-error', async (payload, next) => {
    const { agent, failure, signal } = payload
    if (signal.aborted) return next()
    const route = agent.session.requestHeader()?.config
    if (route === undefined || !routeMatches(route)) return next()

    const canonical = failure.code === 'CONTEXT_WINDOW_EXCEEDED'
    if (!canonical && !isOverflowText(failure.message)) return next()

    // The refused request's size is an upper bound on the real window.
    const measured = ctx.tokenMeter.measure(agent.session).totalTokens
    const key = `${route.provider}/${route.model}`
    const mapKey = `${agent.session.id}|${key}`
    const previous = refused.get(mapKey)
    if (previous === undefined || measured < previous) refused.set(mapKey, measured)

    // Canonical overflow stays the backend's decision; this plugin only records evidence.
    if (canonical) return next()

    const compaction = agent.ctx.get('compaction')
    if (compaction === undefined) return next()
    const entry = await specFor(agent.session)
    if (entry === null || entry.spec === null) return next()
    if (settings.onlyWhenLearned && !entry.learned) return next()

    const generation = agent.session.surface.replaceGeneration
    try {
      const range = selectRange(agent.session, ctx.tokenMeter.measure(agent.session), 0)
      if (range === null) return next()
      await compaction.compactRegion(range.start, range.end, agent, signal)
    } catch (error) {
      ctx.logger.warn(
        `adaptive overflow recovery failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      return next()
    }
    if (agent.session.surface.replaceGeneration > generation) {
      if (settings.logDecisions) {
        ctx.logger.info(
          `adaptive recovery: unclassified context refusal at ${measured} tokens `
          + `against declared ${entry.evidence.declared ?? 'none'}; retried from the reduced surface`,
        )
      }
      return { kind: 'retry' }
    }
    return next()
  }, { prepend: true })

  return () => {
    disposeProjection()
    disposePreStep()
    disposeRequestError()
    refused.clear()
    defaultCapCache.clear()
  }
}