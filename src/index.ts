/**
 * dsh-skill-injector — host half.
 *
 * Owns the injector's configuration (mode + selected skills) and injects them
 * into sessions two ways:
 *   - `each-prompt`: a systemPrompt.section re-rendered every assembly,
 *   - `start-only`: agent.inject() on `agent/created` (one durable user/message
 *     stamped per skill, deduped against session history).
 * Serves the snapshot to the client bundle over HTTP
 * (`GET /dsh-skill-injector/api`) and accepts selection writes
 * (`PUT /dsh-skill-injector/api/config`).
 *
 * DSH >= 0.2 settings model: a plugin's settings ARE its Loader entry Config.
 * The schema below is exported as `Config`, the Loader hands the resolved value
 * to `apply()`, and writes go through `settings.update(entryId, patch)`, which
 * persists into the profile patch and reconciles the entry.
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { isModelInvocable, renderSkillContent, type SkillResourceBase, type SkillSummary } from '@deepseek-ai/dsh-skill'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'
import {
  applyBodies,
  buildInjectionMessage,
  classifySelection,
  escapePromptBraces,
  mergeSelection,
  validateSelection,
  workspaceForCwd,
  type CatalogObservation,
  type ClassifiedSkill,
  type InjectorConfig,
  type LoadOutcome,
} from './helpers.js'
import { appendFile, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

function resolveDshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

const LOG_FILE = join(resolveDshHome(), 'dsh-skill-injector.log')
const MAX_LOG_BYTES = 1 << 20 // 1 MB

function makeLog() {
  let queue = Promise.resolve()
  let reportedFailure = false
  return async (event: string, detail: string) => {
    queue = queue.then(async () => {
      try {
        const current = await stat(LOG_FILE).catch(() => null)
        if (current && current.size >= MAX_LOG_BYTES) {
          await rm(LOG_FILE + '.1', { force: true })
          await rename(LOG_FILE, LOG_FILE + '.1')
        }
        await appendFile(LOG_FILE, `${JSON.stringify({ ts: new Date().toISOString(), event, detail })}\n`, 'utf8')
        reportedFailure = false
      } catch (e) {
        // The log is a diagnostic aid, never a failure path — but a silent
        // write failure also hides every diagnostic, so surface the reason on
        // stderr once per failure streak (the host's stdout/stderr shows up in
        // its launch console).
        if (!reportedFailure) {
          reportedFailure = true
          try {
            process.stderr.write(`[dsh-skill-injector] log write failed (${String((e as Error)?.message ?? e)}); further failures silenced\n`)
          } catch {
            /* nothing else to try */
          }
        }
      }
    })
    await queue
  }
}

export const name = 'dsh-skill-injector'

/** Loader row name; the profile entry id unless the composition renames it. */
const ENTRY_NAME = 'dsh-skill-injector'
const SECTION_NAME = 'dsh-skill-injector:active'
const SECTION_ORDER = 150
/** Upper bound on the cold-cache resolve awaited at `agent/created`. */
const STAMP_RESOLVE_DEADLINE_MS = 3000
/** Bound on the per-agent stamp ledger. */
const MAX_TRACKED_AGENTS = 200

/**
 * The plugin's Config — this schema IS the settings namespace under DSH >= 0.2.
 * Schemastery defaults make every field optional in the profile patch, so an
 * entry mounted with no `config:` block resolves to "each-prompt, nothing
 * selected".
 *
 * All three fields are `.volatile()` on purpose. `ctx.settings.update()` refuses
 * to write a field that is not "volatile", and the Loader compares a config
 * change field-by-field for volatile nodes: a write that touches only these
 * fields is committed IN PLACE (the same wrappers get new values and
 * `loader/volatile-update` fires) instead of reloading the entry. That is what
 * keeps this plugin's route registrations, body cache and agent scope alive
 * across a Save.
 */
export const Config = z.object({
  mode: z.union([z.const('each-prompt'), z.const('start-only')]).default('each-prompt').volatile(),
  selected: z.array(z.string()).default([]).volatile(),
  // Opt-out for the composer dock line: users running other dock contributions
  // need a way to reclaim the space without patching the built client bundle.
  showDock: z.boolean().default(true).volatile(),
  // Per-workspace ADDITIONS to `selected`, keyed by `workspaceRegistry` id. A
  // session whose cwd sits inside a registered workspace also receives that
  // workspace's list; everything else gets the global selection alone.
  workspaces: z.dict(z.array(z.string())).default({}).volatile(),
})

// Hard deps: webServer serves the routes, settings persists the selection,
// skills loads skill bodies, systemPrompt owns the each-prompt section.
export const inject = ['webServer', 'settings', 'skills', 'systemPrompt']

interface SkillDef {
  name: string
  description: string
  content: string
  provider: string
  resourceBase?: SkillResourceBase
}

/** The shape of one entry in a session's immutable event log (read-only here). */
interface SessionEventLike {
  readonly type?: string
  readonly data?: any
}

/** The subset of a live agent this plugin reads (see `agent/created`). */
interface SessionAgent {
  id?: string
  session?: Session & {
    /** DSH >= 0.2: this session's events after the fork-inherited prefix. */
    ownEvents?: () => readonly SessionEventLike[]
  }
  inject?: (message: unknown) => void
}

interface Snapshot {
  ok: boolean
  error?: string
  mode: InjectorConfig['mode']
  /** The GLOBAL selection (what the panel's global target edits). */
  selected: string[]
  /** What this session actually receives: global + its workspace's additions. */
  effective: string[]
  /** True when the merge hit MAX_SELECTED and some workspace skills were dropped. */
  truncated: boolean
  /** Workspaces the panel may target; empty when no registry is mounted. */
  workspaces: Array<{ id: string; title: string; path: string; selection: string[] }>
  /** The workspace this session resolves to, or null outside every workspace. */
  activeWorkspaceId: string | null
  available: Array<{ name: string; description: string; path?: string; source?: string }>
  unresolved: UnresolvedSkill[]
  injected: string[]
  /** True once a scoped resolve has run, so the UI never offers Remove off the boot race. */
  canRemove: boolean
  /** Whether the client should render the composer dock line (user opt-out). */
  showDock: boolean
}

/** One registry workspace, as this plugin needs it. */
interface WorkspaceRow {
  id: string
  path: string
  title: string
}

/** The subset of `ctx.workspaceRegistry` this plugin reads. */
interface WorkspaceRegistryLike {
  list?: () => Array<{ id?: unknown; path?: unknown; title?: unknown }>
}

/** One classification pass: the inputs it was computed from, plus its rows. */
interface ResolvePass {
  key: string
  mode: InjectorConfig['mode']
  /** The global selection, echoed to the panel. */
  selected: string[]
  /** The merged selection the rows describe. */
  effective: string[]
  truncated: boolean
  /** Workspace this pass resolved against, if any. */
  workspaceId?: string
  rows: ClassifiedSkill[]
  /** Names holding a last-good body after this pass, so `cached` describes this pass. */
  cached: ReadonlySet<string>
}

/** An unresolved row as the UI sees it: the classification, plus whether a
 *  last-good body is still being injected in its place. */
interface UnresolvedSkill extends ClassifiedSkill {
  cached: boolean
}

/** The Loader's view of one entry, read only to learn this plugin's entry id. */
interface LoaderLike {
  entries?: () => Array<{ options?: { id?: string; name?: string } }>
}

type HostCtx = {
  /** Cordis service lookup; used for optional services (loader, agents). */
  get?: (name: string) => unknown
  logger?: { warn?: (message: string) => void }
  webServer: {
    register(route: {
      kind: 'exact' | 'prefix'
      path: string
      handler: (req: {
        method?: string
        [k: string]: unknown
      } & AsyncIterable<unknown>, res: {
        writeHead(status: number, headers: Record<string, string>): void
        end(body: string): void
      }) => void | Promise<void>
    }): () => void
  }
  settings: {
    /** DSH >= 0.2: opt out of the schema-generated page (we ship our own). */
    configure(presentation: { auto?: boolean }): () => void
    /** DSH >= 0.2: merge fields into the Loader entry's Config. */
    update(ns: string, patch: object, expectedRevision?: number): Promise<void>
  }
  skills: {
    list(options?: Record<string, unknown>): Promise<SkillSummary[]>
    /** Catalog + discovery completeness: `complete: false` means "retry later", never "deleted". */
    snapshot(options?: Record<string, unknown>): Promise<{ skills: SkillSummary[]; complete: boolean }>
    get(name: string, options?: Record<string, unknown>): Promise<SkillDef | undefined>
  }
  systemPrompt: {
    section(section: { name: string; order: number; text: string | (() => string) }): () => void
  }
  on(event: string, listener: (...args: any[]) => any): () => void
}

/** A schemastery `.volatile()` output: a stable reference whose value is read live. */
interface VolatileValue<T> {
  get(): T
}

/** The resolved Config object the Loader hands to `apply()`. */
interface PluginConfig {
  mode?: VolatileValue<string> | string
  selected?: VolatileValue<string[]> | string[]
  showDock?: VolatileValue<boolean> | boolean
  workspaces?: VolatileValue<Record<string, string[]>> | Record<string, string[]>
}

/** Unwrap a volatile reference, tolerating a plain value (tests, older hosts). */
function readLive<T>(value: VolatileValue<T> | T | undefined, fallback: T): T {
  if (value !== null && typeof value === 'object' && typeof (value as VolatileValue<T>).get === 'function') {
    const live = (value as VolatileValue<T>).get()
    return live === undefined ? fallback : live
  }
  return (value as T | undefined) ?? fallback
}

/** Normalize the Loader-supplied Config into a validated InjectorConfig. */
function resolveConfig(raw: {
  mode?: unknown
  selected?: unknown
  showDock?: unknown
  workspaces?: unknown
}): InjectorConfig {
  const r = validateSelection({
    mode: raw.mode ?? 'each-prompt',
    selected: Array.isArray(raw.selected) ? raw.selected : [],
    showDock: raw.showDock ?? true,
    ...(raw.workspaces !== undefined ? { workspaces: raw.workspaces } : {}),
  })
  return r.ok ? r.config : { mode: 'each-prompt', selected: [], showDock: true }
}

/**
 * Resolve with the promise's value, or with `undefined` once `ms` elapses.
 * Used to bound the cold-cache resolve awaited inside `agent/created`, which
 * is a serial event: a wedged skill scan must never wedge session creation.
 */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (value: T | undefined): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(value)
    }
    timer = setTimeout(() => finish(undefined), ms)
    promise.then((value) => finish(value), () => finish(undefined))
  })
}

export function apply(ctx: Context, pluginConfig?: PluginConfig): void {
  const c = ctx as unknown as HostCtx
  const { webServer, settings, skills, systemPrompt } = c

  /**
   * The live configuration. All three Config fields are volatile, so a settings
   * write commits into the same wrappers and only emits
   * `loader/volatile-update` — reading through the wrappers is what makes a
   * Save take effect without an entry reload (and without losing the body
   * cache or the agent scope).
   */
  function config(): InjectorConfig {
    return resolveConfig({
      mode: readLive(pluginConfig?.mode, 'each-prompt'),
      selected: readLive(pluginConfig?.selected, []),
      showDock: readLive(pluginConfig?.showDock, true),
      workspaces: readLive(pluginConfig?.workspaces, {}),
    })
  }

  /** This plugin's profile entry id, which is what `settings.update` addresses. */
  const ENTRY_ID = ((): string => {
    try {
      const rows = (c.get?.('loader') as LoaderLike | undefined)?.entries?.() ?? []
      const own = rows.find((row) => row.options?.name === ENTRY_NAME && typeof row.options.id === 'string')
      return own?.options?.id ?? ENTRY_NAME
    } catch {
      return ENTRY_NAME
    }
  })()

  // The bundle ships its own settings page, so the schema-generated one would
  // be a duplicate. DSH 0.2.x always has `configure`; the try/catch contains a
  // host that still refuses the policy.
  try {
    ctx.effect(() => settings.configure({ auto: false }))
  } catch {
    // contained: a host that refuses the policy still gets the custom page
  }

  /** name -> last-good skill body. Replaced only on `ready`; see applyBodies. */
  let bodies = new Map<string, SkillDef>()
  /** True once a pass ran with an agent scope; gates the UI's Remove action. */
  let hasScopedRead = false
  /** agentId -> skill names stamped in start-only mode. */
  const injectedByAgent = new Map<string, string[]>()
  /** Track seqs of skill-invocation messages we injected, for compaction detection. */
  const skillEventSeqs = new Map<string, Map<string, number>>() // agentId -> skillName -> seq
  let currentAgentId: string | null = null
  /** Live agent handle (used as the skills lookup scope) + its workspace cwd. */
  let currentAgent: SessionAgent | null = null
  /**
   * In-flight resolve plus the selection/scope key it was computed from, so
   * concurrent triggers share a pass only when they agree on both.
   */
  let refreshInFlight: { key: string; promise: Promise<ResolvePass> } | null = null
  /** Monotonic pass id: a slower older pass must never commit over a newer one. */
  let passSeq = 0

  const log = makeLog()

  /**
   * Log a list of names: the count every time (so a stable catalog is still
   * visible), the full list only when it actually changed (so the 5s poll does
   * not flood the file).
   */
  const lastNameSignatures = new Map<string, string>()
  function logNames(event: string, names: string[], extra: string): void {
    const signature = names.join(',')
    const changed = lastNameSignatures.get(event) !== signature
    lastNameSignatures.set(event, signature)
    log(event, `count=${names.length} ${extra}${changed ? ' names=' + signature : ' unchanged'}`)
  }

  /** Message text of an unknown throw, for a user-facing reason string. */
  function errorText(e: unknown): string {
    return String((e as Error)?.message ?? e)
  }

  /** Remember the scope a read should use, keeping the injected list truthful. */
  function remember(agent: SessionAgent): void {
    if (agent === null || agent.id === undefined || agent.inject === undefined) return
    currentAgent = agent
    currentAgentId = agent.id
  }

  /**
   * Recover a live agent from the registry.
   *
   * A volatile save commits in place, but this entry can still be RE-APPLIED
   * (an ordinary config field, a rebuild, a loader reload), and the fresh
   * instance starts with no scope: without this, the settings page would report
   * `no-scope` and an empty catalog until the next session opened. The registry
   * only holds live agents, and `agent/disposed` clears a remembered one, so a
   * recovered scope is never a disposed scope.
   */
  function discoverAgent(): SessionAgent | null {
    try {
      const get = c.get
      if (typeof get !== 'function') return null
      const agents = get.call(c, 'agents') as { list?: () => SessionAgent[] } | undefined
      const rows = agents?.list?.() ?? []
      return rows[rows.length - 1] ?? null
    } catch {
      return null
    }
  }

 /** Skill lookups MUST use the live agent's scope: the filesystem provider
  * registers in the agent preset's layer, so a host-global lookup is empty. */
 function lookupOptions(): { scope: unknown; cwd?: string } | undefined {
   const agent = currentAgent ?? discoverAgent()
   if (agent === null) {
     log('lookup', 'unscoped:no-live-agent')
     return undefined
   }
   remember(agent)
   const cwd = agent.session?.header?.cwd
   log('lookup', `scoped agent=${agent.id} cwd=${cwd ?? '-'}`)
   return cwd !== undefined ? { scope: agent, cwd } : { scope: agent }
 }

  /** Mirrors the model-side `usable` filter: a skill is usable if no host restriction
   *  or the skill's resource base matches the lookup's host. */
  function usable(lookup: { scope?: unknown; cwd?: string; host?: string }, skill: SkillSummary): boolean {
    if (lookup.host === undefined) return true
    const base = skill.resourceBase
    return base === undefined || base.kind === 'url' || (base.kind === 'directory' && base.host === lookup.host)
  }

  /**
   * The registered workspaces, or [] when the profile has no registry (a host
   * without `@deepseek-ai/dsh-workspace`). Every field is read defensively: the
   * registry belongs to another plugin, so a shape change must degrade to
   * "no workspaces", never to a failed apply.
   */
  function workspaceRows(): WorkspaceRow[] {
    try {
      const registry = c.get?.('workspaceRegistry') as WorkspaceRegistryLike | undefined
      const rows = registry?.list?.() ?? []
      const out: WorkspaceRow[] = []
      for (const row of rows) {
        if (typeof row?.id !== 'string' || typeof row?.path !== 'string') continue
        out.push({ id: row.id, path: row.path, title: typeof row.title === 'string' && row.title !== '' ? row.title : row.id })
      }
      return out
    } catch {
      return []
    }
  }

  /** The workspace this session's cwd resolves to (longest registered prefix). */
  function activeWorkspaceId(): string | undefined {
    const agent = currentAgent ?? discoverAgent()
    const cwd = agent?.session?.header?.cwd
    return workspaceForCwd(cwd, workspaceRows())
  }

  /**
   * The selection one session receives: the global list plus that workspace's
   * additions. A cwd outside every workspace (or no registry) is global only.
   */
  function effectiveFor(cfg: InjectorConfig): { selected: string[]; truncated: boolean; workspaceId?: string } {
    const workspaceId = activeWorkspaceId()
    const extra = workspaceId !== undefined ? (cfg.workspaces?.[workspaceId] ?? []) : []
    const merged = mergeSelection(cfg.selected, extra)
    return { ...merged, ...(workspaceId !== undefined ? { workspaceId } : {}) }
  }

  /**
   * One classification pass over the current selection. Reads the catalog once
   * (with its completeness flag), loads bodies only for advertised names, then
   * applies the result to the last-good body map.
   *
   * A pass is shared only with a trigger that agrees on the selection and the
   * scope: a save or a newly arrived scope must not inherit rows computed from
   * the previous ones. Only the newest pass may commit bodies, so a pass that
   * settles late cannot speak for a selection it no longer describes.
   */
  function resolveSelection(): Promise<ResolvePass> {
    // One snapshot per pass: a Save landing mid-pass must not make the rows and
    // the selection they describe disagree.
    const cfg = config()
    const options = lookupOptions()
    const effective = effectiveFor(cfg)
    const key =
      (options !== undefined ? 'scoped:' : 'unscoped:') +
      (effective.workspaceId ?? '-') +
      ':' +
      effective.selected.join(',')
    if (refreshInFlight !== null && refreshInFlight.key === key) return refreshInFlight.promise
    const seq = ++passSeq
    log('resolveSelection:start', `seq=${seq} key=${key} mode=${cfg.mode} selected=${effective.selected.join(',')}`)
    const promise = (async (): Promise<ResolvePass> => {
      // Snapshot the last-good map this pass starts from: a pass that loses the
      // seq race must still report `cached` for its own rows.
      const prevBodies = bodies
      const scoped = options !== undefined
      if (scoped) hasScopedRead = true

      let catalog: CatalogObservation
      try {
        const observation = await skills.snapshot(options)
        catalog = {
          kind: 'scoped',
          names: observation.skills.map((s) => s.name),
          complete: observation.complete,
        }
      } catch (e) {
        catalog = { kind: 'error', reason: errorText(e) }
      }

      const advertised = new Set(catalog.kind === 'scoped' ? catalog.names : [])
      const loads = new Map<string, LoadOutcome>()
      const fresh = new Map<string, SkillDef>()
      for (const skillName of effective.selected) {
        if (!advertised.has(skillName)) continue
        try {
          const skill = await skills.get(skillName, options)
          if (skill === undefined || typeof skill.content !== 'string') {
            loads.set(skillName, { ok: false, reason: 'skill body could not be loaded' })
            continue
          }
          fresh.set(skillName, {
            name: skill.name,
            description: skill.description,
            content: skill.content,
            provider: skill.provider,
            ...(skill.resourceBase !== undefined ? { resourceBase: skill.resourceBase } : {}),
          })
          loads.set(skillName, { ok: true })
        } catch (e) {
          loads.set(skillName, { ok: false, reason: errorText(e) })
        }
      }

      const rows = classifySelection({ selected: effective.selected, catalog, scoped, loads })
      // Compute this pass's body map even when a newer pass already superseded it,
      // so `cached` always describes the rows it is returned with. Only the newest
      // pass may publish it.
      const nextBodies = applyBodies(prevBodies, rows, fresh)
      if (seq === passSeq) bodies = nextBodies
      const result = {
        key,
        mode: cfg.mode,
        selected: cfg.selected,
        effective: effective.selected,
        truncated: effective.truncated,
        ...(effective.workspaceId !== undefined ? { workspaceId: effective.workspaceId } : {}),
        rows,
        cached: new Set(nextBodies.keys()),
      }
      log('resolveSelection:done', `seq=${seq} rows=${rows.length} cached=${result.cached.size}`)
      return result
    })().finally(() => {
      if (refreshInFlight !== null && refreshInFlight.promise === promise) refreshInFlight = null
    })
    refreshInFlight = { key, promise }
    return promise
  }

  /** Concatenated <skill_content> blocks for the effective selection (each-prompt path). */
  function renderActiveSkills(): string {
    const blocks: string[] = []
    for (const skillName of effectiveFor(config()).selected) {
      // Renders any name that has a body, whatever its state: transient failures
      // keep their last-good body and `unknown` is the only state without one.
      const skill = bodies.get(skillName)
      if (skill === undefined) continue
      // Section text goes through strict {{variable}} interpolation; escape
      // {{ so unknown refs in skill bodies never throw (messages are not
      // interpolated, so start-only keeps raw content).
      blocks.push(escapePromptBraces(renderSkillContent(skill)))
    }
    return blocks.join('\n\n')
  }

  /** This session's own event log (DSH >= 0.2 accessor). */
  function historyEvents(agent: SessionAgent): readonly SessionEventLike[] {
    try {
      const session = agent.session
      if (session === undefined) return []
      if (typeof session.ownEvents === 'function') return session.ownEvents() ?? []
      return []
    } catch {
      return []
    }
  }

  /**
   * The skill name a session event invokes, or undefined. Event shapes vary
   * across host versions: some wrap the message (`data.message.source`), some
   * inline it (`data.source`) — read both.
   */
  function skillInvocationName(event: SessionEventLike): string | undefined {
    const source = event?.data?.source ?? event?.data?.message?.source
    return source?.kind === 'skill-invocation' && typeof source.name === 'string' ? source.name : undefined
  }

  /** True when the session log already carries a stamped skill-invocation for `name`. */
  function alreadyInHistory(agent: SessionAgent, skillName: string): boolean {
    try {
      const session = agent.session
      if (!session) return false
      // Check log first (original behavior)
      const inLog = historyEvents(agent).some((e) => e.type === 'user/message' && skillInvocationName(e) === skillName)
      if (!inLog) return false
      // Check surface - if not on surface, it was compacted away
      const surface = (session as { surface?: { nodes?: unknown } }).surface
      if (!surface || !Array.isArray(surface.nodes) || surface.nodes.length === 0) return inLog
      for (const seq of surface.nodes) {
        try {
          // Existing Session history read; migration deferred.
          // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
          const event = (session as { eventAt(seq: unknown): SessionEventLike | undefined }).eventAt(seq)
          if (event !== undefined && event.type === 'user/message' && skillInvocationName(event) === skillName) {
            return true
          }
        } catch {
          // one unreadable node must not fail the whole surface scan
        }
      }
      return false
    } catch {
      return false
    }
  }

  // each-prompt: re-rendered into the system prompt on every assembly.
  ctx.effect(() =>
    systemPrompt.section({
      name: SECTION_NAME,
      order: SECTION_ORDER,
      text: () => (config().mode === 'each-prompt' ? renderActiveSkills() : ''),
    }),
  )

  /**
   * Stamp the selected skills this session has not stamped yet. Idempotent:
   * `injectedByAgent` and `alreadyInHistory` make a second call after a later
   * resolve a no-op, which is what lets a cold cache stamp in two passes.
   */
  function stampSelected(agent: SessionAgent): void {
    const id = agent.id
    if (id === undefined || agent.inject === undefined) return
    const cfg = config()
    if (cfg.mode !== 'start-only') return
    const stamped = new Set(injectedByAgent.get(id) ?? [])
    const agentSkillSeqs = skillEventSeqs.get(id)
    if (agentSkillSeqs === undefined) {
      skillEventSeqs.set(id, new Map())
    }
    for (const skillName of effectiveFor(cfg).selected) {
      if (stamped.has(skillName)) continue
      const skill = bodies.get(skillName)
      if (skill === undefined) {
        log('stampSelected:skip', `agent=${id} skill=${skillName} reason=no-body`)
        continue
      }
      if (alreadyInHistory(agent, skillName)) {
        log('stampSelected:skip', `agent=${id} skill=${skillName} reason=in-history`)
        stamped.add(skillName)
        continue
      }
      try {
        agent.inject(createUserMessage(buildInjectionMessage(skillName, renderSkillContent(skill))))
        // Note: we don't get the seq back from inject; it will be captured by session/event listener
        stamped.add(skillName)
        log('stampSelected:injected', `agent=${id} skill=${skillName}`)
      } catch {
        // contained: never let one bad stamp break the session start
      }
    }
    injectedByAgent.set(id, [...stamped])
    if (injectedByAgent.size > MAX_TRACKED_AGENTS) {
      const oldest = injectedByAgent.keys().next().value as string
      injectedByAgent.delete(oldest)
      skillEventSeqs.delete(oldest)
    }
  }

  /**
   * start-only: stamp once per selected skill, deduped against this process's
   * stamps and the session history.
   *
   * `agent/created` is a SERIAL event on DSH >= 0.2 and its listeners are
   * awaited before creation resolves, with queued input held until they finish.
   * Pass 1 stamps whatever the cache already holds; pass 2 awaits a scoped
   * resolve for a cold cache and stamps the remainder, so the injected context
   * is in the inbox before the first turn instead of racing it. A failed or
   * slow resolve is contained — session creation must never depend on it.
   */
  function onAgentCreated(agent: SessionAgent | undefined): void | Promise<void> {
    try {
      if (agent === undefined || agent.id === undefined || agent.inject === undefined) return
      remember(agent)
      log('onAgentCreated', `agent=${agent.id} mode=${config().mode}`)
      stampSelected(agent)
      if (config().mode !== 'start-only') return
      return withDeadline(resolveSelection(), STAMP_RESOLVE_DEADLINE_MS)
        .then(() => {
          try {
            stampSelected(agent)
            log('onAgentCreated:stamp2', `agent=${agent.id}`)
          } catch {
            // contained: a stamp failure must not fail agent creation
          }
        })
        .catch(() => {
          // contained: each await inside the pass is already contained
        })
    } catch {
      // contained: a throw here would fail agent creation
      return
    }
  }

  async function buildSnapshot(pass: ResolvePass): Promise<Snapshot> {
    let available: Array<{ name: string; description: string; path?: string; source?: string }> = []
    try {
      const options = lookupOptions()
      const summaries = await skills.list(options)
      logNames(
        'available-list',
        summaries.map((s) => s.name),
        `options=${options ? 'scoped' : 'unscoped'} mode=${pass.mode}`,
      )
      available = summaries
        .filter(isModelInvocable)
        // Model-side `usable` filter: keeps the panel aligned with what the
        // model can invoke when a lookup names a remote exec host.
        .filter((s) => usable(options ?? {}, s))
        // `path` and `source` are provider-optional: virtual skills have neither.
        // The client uses `path` to group rows by directory and `source`
        // (`project-*` / `user-*` / …) to split global from project skills, so
        // forwarding them when present is enough.
        .map((s) => ({
          name: s.name,
          description: s.description,
          ...(s.path ? { path: s.path } : {}),
          ...(s.source ? { source: s.source } : {}),
        }))
      logNames(
        'available-filtered',
        available.map((a) => a.name),
        `options=${options ? 'scoped' : 'unscoped'} mode=${pass.mode}`,
      )
    } catch (e) {
      available = []
      log('available-list', `ERROR ${errorText(e)}`)
    }
    // `cached` reports whether a last-good body is still held for this name: a
    // transient failure keeps injecting it, so a row is not necessarily "not
    // injecting" — `unknown` (and a first-ever failure) is.
    const unresolved: UnresolvedSkill[] = pass.rows
      .filter((r) => r.state !== 'ready')
      .map((r) => ({ ...r, cached: pass.cached.has(r.name) }))
    // The panel edits one target at a time: the global list, or one workspace's
    // additions. Rows are reported for every live workspace so a removed one
    // stops being offered (its stored entry simply stops matching anything).
    const cfg = config()
    const workspaces = workspaceRows().map((row) => ({
      id: row.id,
      title: row.title,
      path: row.path,
      selection: cfg.workspaces?.[row.id] ?? [],
    }))
    return {
      ok: true,
      mode: pass.mode,
      selected: pass.selected,
      effective: pass.effective,
      truncated: pass.truncated,
      workspaces,
      activeWorkspaceId: pass.workspaceId ?? null,
      available,
      unresolved,
      injected: currentAgentId !== null ? (injectedByAgent.get(currentAgentId) ?? []) : [],
      canRemove: hasScopedRead,
      showDock: cfg.showDock,
    }
  }

  function json(
    res: { writeHead(s: number, h: Record<string, string>): void; end(b: string): void },
    status: number,
    body: unknown,
  ): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(body))
  }

  async function readBody(req: AsyncIterable<unknown>): Promise<string> {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  /** Register a route without letting a duplicate tear down the whole entry. */
  function registerRoute(path: string, handler: Parameters<HostCtx['webServer']['register']>[0]['handler']): () => void {
    try {
      return webServer.register({ kind: 'exact', path, handler })
    } catch (e) {
      try {
        c.logger?.warn?.(`[dsh-skill-injector] could not register ${path}: ${errorText(e)}`)
      } catch {
        /* logging is best-effort */
      }
      return () => {}
    }
  }

  ctx.effect(() => {
    const disposers: Array<() => void> = []

    // A Save touches only volatile fields, so the Loader commits it in place and
    // announces it here rather than reloading this entry. Re-resolve so the new
    // selection's bodies land before the next assembly.
    disposers.push(c.on('loader/volatile-update', () => { log('trigger:volatile-update', ''); void resolveSelection() }))
    // Covers a host (or a write that also touches ordinary fields) that reloads
    // the entry's form document instead.
    disposers.push(
      c.on('settings/document-updated', (ns: string) => {
        if (ns === ENTRY_ID) { log('trigger:document-updated', ''); void resolveSelection() }
      }),
    )
    // Refresh the cache when a skill file changes on disk (the filesystem
    // provider invalidates the registry).
    disposers.push(c.on('skills/change', () => { log('trigger:skills-change', ''); void resolveSelection() }))

    // Agent lifecycle: a new agent supplies the lookup scope and the start-only
    // stamp; a disposed one must not stay the scope a lookup uses.
    disposers.push(c.on('agent/created', (payload: { agent?: SessionAgent }) => onAgentCreated(payload?.agent)))
    disposers.push(
      c.on('agent/disposed', (payload: { agent?: SessionAgent }) => {
        if (payload?.agent !== undefined && payload.agent === currentAgent) {
          currentAgent = null
          currentAgentId = null
        }
      }),
    )

    // Compaction handling: if a compaction removes skill-invocation messages from the surface,
    // re-stamp them for the current agent.
    disposers.push(
      c.on('session/event', (_session: unknown, event: { type: string; data?: any }) => {
        if (event?.type !== 'compaction/summary') return
        const shadowedSeqs = event.data?.shadowedSeqs
        if (!Array.isArray(shadowedSeqs) || shadowedSeqs.length === 0) return
        if (currentAgent === null || currentAgentId === null) return
        const cfg = config()
        if (cfg.mode !== 'start-only') return
        const restampNames = new Set<string>()
        for (const seq of shadowedSeqs) {
          try {
            // Existing Session history read; migration deferred.
            // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
            const ev = currentAgent.session?.eventAt(seq)
            if (ev?.type !== 'user/message') continue
            const skillName = skillInvocationName(ev)
            if (skillName !== undefined && effectiveFor(cfg).selected.includes(skillName)) {
              // Remove from injectedByAgent so the ledger matches the surface.
              const stamped = new Set(injectedByAgent.get(currentAgentId) ?? [])
              stamped.delete(skillName)
              injectedByAgent.set(currentAgentId, [...stamped])
              restampNames.add(skillName)
              log('compaction:restamp', `agent=${currentAgentId} skill=${skillName} seq=${String(seq)}`)
            }
          } catch {
            // ignore read errors
          }
        }
        if (restampNames.size > 0) {
          // Defer past the compaction transaction. This listener runs
          // synchronously inside append("compaction/summary"), BEFORE the
          // checkpoint message that applies the shadowing `surfaceOp: replace`
          // lands — an append right now races the open transaction and is
          // rejected. One macrotask later the checkpoint has been appended and
          // the surface is final, so the re-injection is accepted and lands
          // after the checkpoint.
          const agent = currentAgent
          const id = currentAgentId as string
          const names = [...restampNames]
          setTimeout(() => {
            try {
              if (agent === null || agent.inject === undefined) return
              if (config().mode !== 'start-only') return
              for (const skillName of names) {
                const skill = bodies.get(skillName)
                if (skill === undefined) {
                  log('compaction:skip', `agent=${id} skill=${skillName} reason=no-body`)
                  continue
                }
                try {
                  agent.inject(createUserMessage(buildInjectionMessage(skillName, renderSkillContent(skill))))
                  const stamped = new Set(injectedByAgent.get(id) ?? [])
                  stamped.add(skillName)
                  injectedByAgent.set(id, [...stamped])
                  log('compaction:re-injected', `agent=${id} skill=${skillName}`)
                } catch (e) {
                  log('compaction:inject-error', `agent=${id} skill=${skillName} error=${errorText(e)}`)
                }
              }
            } catch {
              // contained: never let a restamp break the compaction flow
            }
          }, 0)
        }
      }),
    )

    disposers.push(
      registerRoute('/dsh-skill-injector/api', async (_req, res) => {
        try {
          const pass = await resolveSelection()
          json(res, 200, await buildSnapshot(pass))
        } catch (e) {
          json(res, 500, { ok: false, error: errorText(e) })
        }
      }),
    )

    disposers.push(
      registerRoute('/dsh-skill-injector/api/config', async (req, res) => {
        try {
          const bodyText = await readBody(req)
          let parsed: unknown
          try {
            parsed = JSON.parse(bodyText)
          } catch {
            json(res, 400, { ok: false, error: 'request body must be JSON' })
            return
          }
          const r = validateSelection(parsed)
          if (!r.ok) {
            json(res, 400, { ok: false, error: r.error })
            return
          }
          // Persist into the profile patch as this entry's Config. All fields
          // are volatile, so the Loader commits the new values into the live
          // wrappers instead of reloading the entry; echo what was validated so
          // the page can settle immediately, and warm the cache in the
          // background for the next poll.
          //
          // Workspace entries for workspaces that no longer exist are dropped
          // on write: the registry is authoritative, and keeping orphans would
          // let a re-created directory inherit a stale selection.
          let patch: InjectorConfig = r.config
          if (r.config.workspaces !== undefined) {
            const live = workspaceRows()
            if (live.length > 0) {
              const ids = new Set(live.map((row) => row.id))
              const kept: Record<string, string[]> = {}
              for (const [id, names] of Object.entries(r.config.workspaces)) {
                if (ids.has(id)) kept[id] = names
              }
              patch = { ...r.config, workspaces: kept }
            }
          }
          await settings.update(ENTRY_ID, patch)
          log('config:save', `mode=${patch.mode} selected=${patch.selected.join(',')} workspaces=${Object.keys(patch.workspaces ?? {}).join(',')}`)
          void resolveSelection()
          json(res, 200, {
            ok: true,
            mode: patch.mode,
            selected: patch.selected,
            showDock: patch.showDock,
            ...(patch.workspaces !== undefined ? { workspaces: patch.workspaces } : {}),
          })
        } catch (e) {
          json(res, 500, { ok: false, error: errorText(e) })
        }
      }),
    )

    void resolveSelection()

    return () => {
      for (const d of disposers) {
        try {
          d()
        } catch {
          /* best-effort teardown */
        }
      }
    }
  })
}
