import z from "@deepseek-ai/schemastery";
import { isModelInvocable, renderSkillContent } from "@deepseek-ai/dsh-skill";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { applyBodies, buildInjectionMessage, classifySelection, escapePromptBraces, mergeSelection, validateSelection, workspaceForCwd } from "./helpers.js";
import { appendFile, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

//#region src/index.ts
function resolveDshHome() {
	return process.env.DSH_HOME || join(homedir(), ".dsh");
}
const LOG_FILE = join(resolveDshHome(), "dsh-skill-injector.log");
const MAX_LOG_BYTES = 1048576;
function makeLog() {
	let queue = Promise.resolve();
	let reportedFailure = false;
	return async (event, detail) => {
		queue = queue.then(async () => {
			try {
				const current = await stat(LOG_FILE).catch(() => null);
				if (current && current.size >= MAX_LOG_BYTES) {
					await rm(LOG_FILE + ".1", { force: true });
					await rename(LOG_FILE, LOG_FILE + ".1");
				}
				await appendFile(LOG_FILE, `${JSON.stringify({
					ts: new Date().toISOString(),
					event,
					detail
				})}\n`, "utf8");
				reportedFailure = false;
			} catch (e) {
				if (!reportedFailure) {
					reportedFailure = true;
					try {
						process.stderr.write(`[dsh-skill-injector] log write failed (${String(e?.message ?? e)}); further failures silenced\n`);
					} catch {}
				}
			}
		});
		await queue;
	};
}
const name = "dsh-skill-injector";
/** Loader row name; the profile entry id unless the composition renames it. */
const ENTRY_NAME = "dsh-skill-injector";
const SECTION_NAME = "dsh-skill-injector:active";
const SECTION_ORDER = 150;
/** Upper bound on the cold-cache resolve awaited at `agent/created`. */
const STAMP_RESOLVE_DEADLINE_MS = 3e3;
/** Bound on the per-agent stamp ledger. */
const MAX_TRACKED_AGENTS = 200;
const Config = z.object({
	mode: z.union([z.const("each-prompt"), z.const("start-only")]).default("each-prompt").volatile(),
	selected: z.array(z.string()).default([]).volatile(),
	showDock: z.boolean().default(true).volatile(),
	workspaces: z.dict(z.array(z.string())).default({}).volatile()
});
const inject = [
	"webServer",
	"settings",
	"skills",
	"systemPrompt"
];
/** Unwrap a volatile reference, tolerating a plain value (tests, older hosts). */
function readLive(value, fallback) {
	if (value !== null && typeof value === "object" && typeof value.get === "function") {
		const live = value.get();
		return live === undefined ? fallback : live;
	}
	return value ?? fallback;
}
/** Normalize the Loader-supplied Config into a validated InjectorConfig. */
function resolveConfig(raw) {
	const r = validateSelection({
		mode: raw.mode ?? "each-prompt",
		selected: Array.isArray(raw.selected) ? raw.selected : [],
		showDock: raw.showDock ?? true,
		...raw.workspaces !== undefined ? { workspaces: raw.workspaces } : {}
	});
	return r.ok ? r.config : {
		mode: "each-prompt",
		selected: [],
		showDock: true
	};
}
/**

* Resolve with the promise's value, or with `undefined` once `ms` elapses.

* Used to bound the cold-cache resolve awaited inside `agent/created`, which

* is a serial event: a wedged skill scan must never wedge session creation.

*/
function withDeadline(promise, ms) {
	return new Promise((resolve) => {
		let settled = false;
		let timer;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			resolve(value);
		};
		timer = setTimeout(() => finish(undefined), ms);
		promise.then((value) => finish(value), () => finish(undefined));
	});
}
function apply(ctx, pluginConfig) {
	const c = ctx;
	const { webServer, settings, skills, systemPrompt } = c;
	/**
	
	* The live configuration. All three Config fields are volatile, so a settings
	
	* write commits into the same wrappers and only emits
	
	* `loader/volatile-update` — reading through the wrappers is what makes a
	
	* Save take effect without an entry reload (and without losing the body
	
	* cache or the agent scope).
	
	*/
	function config() {
		return resolveConfig({
			mode: readLive(pluginConfig?.mode, "each-prompt"),
			selected: readLive(pluginConfig?.selected, []),
			showDock: readLive(pluginConfig?.showDock, true),
			workspaces: readLive(pluginConfig?.workspaces, {})
		});
	}
	/** This plugin's profile entry id, which is what `settings.update` addresses. */
	const ENTRY_ID = (() => {
		try {
			const rows = (c.get?.("loader"))?.entries?.() ?? [];
			const own = rows.find((row) => row.options?.name === ENTRY_NAME && typeof row.options.id === "string");
			return own?.options?.id ?? ENTRY_NAME;
		} catch {
			return ENTRY_NAME;
		}
	})();
	try {
		ctx.effect(() => settings.configure({ auto: false }));
	} catch {}
	/** name -> last-good skill body. Replaced only on `ready`; see applyBodies. */
	let bodies = new Map();
	/** True once a pass ran with an agent scope; gates the UI's Remove action. */
	let hasScopedRead = false;
	/** agentId -> skill names stamped in start-only mode. */
	const injectedByAgent = new Map();
	/** Track seqs of skill-invocation messages we injected, for compaction detection. */
	const skillEventSeqs = new Map();
	let currentAgentId = null;
	/** Live agent handle (used as the skills lookup scope) + its workspace cwd. */
	let currentAgent = null;
	/**
	
	* In-flight resolve plus the selection/scope key it was computed from, so
	
	* concurrent triggers share a pass only when they agree on both.
	
	*/
	let refreshInFlight = null;
	/** Monotonic pass id: a slower older pass must never commit over a newer one. */
	let passSeq = 0;
	const log = makeLog();
	/**
	
	* Log a list of names: the count every time (so a stable catalog is still
	
	* visible), the full list only when it actually changed (so the 5s poll does
	
	* not flood the file).
	
	*/
	const lastNameSignatures = new Map();
	function logNames(event, names, extra) {
		const signature = names.join(",");
		const changed = lastNameSignatures.get(event) !== signature;
		lastNameSignatures.set(event, signature);
		log(event, `count=${names.length} ${extra}${changed ? " names=" + signature : " unchanged"}`);
	}
	/** Message text of an unknown throw, for a user-facing reason string. */
	function errorText(e) {
		return String(e?.message ?? e);
	}
	/** Remember the scope a read should use, keeping the injected list truthful. */
	function remember(agent) {
		if (agent === null || agent.id === undefined || agent.inject === undefined) return;
		currentAgent = agent;
		currentAgentId = agent.id;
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
	function discoverAgent() {
		try {
			const get = c.get;
			if (typeof get !== "function") return null;
			const agents = get.call(c, "agents");
			const rows = agents?.list?.() ?? [];
			return rows[rows.length - 1] ?? null;
		} catch {
			return null;
		}
	}
	/** Skill lookups MUST use the live agent's scope: the filesystem provider
	
	* registers in the agent preset's layer, so a host-global lookup is empty. */
	function lookupOptions() {
		const agent = currentAgent ?? discoverAgent();
		if (agent === null) {
			log("lookup", "unscoped:no-live-agent");
			return undefined;
		}
		remember(agent);
		const cwd = agent.session?.header?.cwd;
		log("lookup", `scoped agent=${agent.id} cwd=${cwd ?? "-"}`);
		return cwd !== undefined ? {
			scope: agent,
			cwd
		} : { scope: agent };
	}
	/** Mirrors the model-side `usable` filter: a skill is usable if no host restriction
	
	*  or the skill's resource base matches the lookup's host. */
	function usable(lookup, skill) {
		if (lookup.host === undefined) return true;
		const base = skill.resourceBase;
		return base === undefined || base.kind === "url" || base.kind === "directory" && base.host === lookup.host;
	}
	/**
	
	* The registered workspaces, or [] when the profile has no registry (a host
	
	* without `@deepseek-ai/dsh-workspace`). Every field is read defensively: the
	
	* registry belongs to another plugin, so a shape change must degrade to
	
	* "no workspaces", never to a failed apply.
	
	*/
	function workspaceRows() {
		try {
			const registry = c.get?.("workspaceRegistry");
			const rows = registry?.list?.() ?? [];
			const out = [];
			for (const row of rows) {
				if (typeof row?.id !== "string" || typeof row?.path !== "string") continue;
				out.push({
					id: row.id,
					path: row.path,
					title: typeof row.title === "string" && row.title !== "" ? row.title : row.id
				});
			}
			return out;
		} catch {
			return [];
		}
	}
	/** The workspace this session's cwd resolves to (longest registered prefix). */
	function activeWorkspaceId() {
		const agent = currentAgent ?? discoverAgent();
		const cwd = agent?.session?.header?.cwd;
		return workspaceForCwd(cwd, workspaceRows());
	}
	/**
	
	* The selection one session receives: the global list plus that workspace's
	
	* additions. A cwd outside every workspace (or no registry) is global only.
	
	*/
	function effectiveFor(cfg) {
		const workspaceId = activeWorkspaceId();
		const extra = workspaceId !== undefined ? cfg.workspaces?.[workspaceId] ?? [] : [];
		const merged = mergeSelection(cfg.selected, extra);
		return {
			...merged,
			...workspaceId !== undefined ? { workspaceId } : {}
		};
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
	function resolveSelection() {
		const cfg = config();
		const options = lookupOptions();
		const effective = effectiveFor(cfg);
		const key = (options !== undefined ? "scoped:" : "unscoped:") + (effective.workspaceId ?? "-") + ":" + effective.selected.join(",");
		if (refreshInFlight !== null && refreshInFlight.key === key) return refreshInFlight.promise;
		const seq = ++passSeq;
		log("resolveSelection:start", `seq=${seq} key=${key} mode=${cfg.mode} selected=${effective.selected.join(",")}`);
		const promise = (async () => {
			const prevBodies = bodies;
			const scoped = options !== undefined;
			if (scoped) hasScopedRead = true;
			let catalog;
			try {
				const observation = await skills.snapshot(options);
				catalog = {
					kind: "scoped",
					names: observation.skills.map((s) => s.name),
					complete: observation.complete
				};
			} catch (e) {
				catalog = {
					kind: "error",
					reason: errorText(e)
				};
			}
			const advertised = new Set(catalog.kind === "scoped" ? catalog.names : []);
			const loads = new Map();
			const fresh = new Map();
			for (const skillName of effective.selected) {
				if (!advertised.has(skillName)) continue;
				try {
					const skill = await skills.get(skillName, options);
					if (skill === undefined || typeof skill.content !== "string") {
						loads.set(skillName, {
							ok: false,
							reason: "skill body could not be loaded"
						});
						continue;
					}
					fresh.set(skillName, {
						name: skill.name,
						description: skill.description,
						content: skill.content,
						provider: skill.provider,
						...skill.resourceBase !== undefined ? { resourceBase: skill.resourceBase } : {}
					});
					loads.set(skillName, { ok: true });
				} catch (e) {
					loads.set(skillName, {
						ok: false,
						reason: errorText(e)
					});
				}
			}
			const rows = classifySelection({
				selected: effective.selected,
				catalog,
				scoped,
				loads
			});
			const nextBodies = applyBodies(prevBodies, rows, fresh);
			if (seq === passSeq) bodies = nextBodies;
			const result = {
				key,
				mode: cfg.mode,
				selected: cfg.selected,
				effective: effective.selected,
				truncated: effective.truncated,
				...effective.workspaceId !== undefined ? { workspaceId: effective.workspaceId } : {},
				rows,
				cached: new Set(nextBodies.keys())
			};
			log("resolveSelection:done", `seq=${seq} rows=${rows.length} cached=${result.cached.size}`);
			return result;
		})().finally(() => {
			if (refreshInFlight !== null && refreshInFlight.promise === promise) refreshInFlight = null;
		});
		refreshInFlight = {
			key,
			promise
		};
		return promise;
	}
	/** Concatenated <skill_content> blocks for the effective selection (each-prompt path). */
	function renderActiveSkills() {
		const blocks = [];
		for (const skillName of effectiveFor(config()).selected) {
			const skill = bodies.get(skillName);
			if (skill === undefined) continue;
			blocks.push(escapePromptBraces(renderSkillContent(skill)));
		}
		return blocks.join("\n\n");
	}
	/** This session's own event log (DSH >= 0.2 accessor). */
	function historyEvents(agent) {
		try {
			const session = agent.session;
			if (session === undefined) return [];
			if (typeof session.ownEvents === "function") return session.ownEvents() ?? [];
			return [];
		} catch {
			return [];
		}
	}
	/**
	
	* The skill name a session event invokes, or undefined. Event shapes vary
	
	* across host versions: some wrap the message (`data.message.source`), some
	
	* inline it (`data.source`) — read both.
	
	*/
	function skillInvocationName(event) {
		const source = event?.data?.source ?? event?.data?.message?.source;
		return source?.kind === "skill-invocation" && typeof source.name === "string" ? source.name : undefined;
	}
	/** True when the session log already carries a stamped skill-invocation for `name`. */
	function alreadyInHistory(agent, skillName) {
		try {
			const session = agent.session;
			if (!session) return false;
			const inLog = historyEvents(agent).some((e) => e.type === "user/message" && skillInvocationName(e) === skillName);
			if (!inLog) return false;
			const surface = session.surface;
			if (!surface || !Array.isArray(surface.nodes) || surface.nodes.length === 0) return inLog;
			for (const seq of surface.nodes) try {
				const event = session.eventAt(seq);
				if (event !== undefined && event.type === "user/message" && skillInvocationName(event) === skillName) return true;
			} catch {}
			return false;
		} catch {
			return false;
		}
	}
	ctx.effect(() => systemPrompt.section({
		name: SECTION_NAME,
		order: SECTION_ORDER,
		text: () => config().mode === "each-prompt" ? renderActiveSkills() : ""
	}));
	/**
	
	* Stamp the selected skills this session has not stamped yet. Idempotent:
	
	* `injectedByAgent` and `alreadyInHistory` make a second call after a later
	
	* resolve a no-op, which is what lets a cold cache stamp in two passes.
	
	*/
	function stampSelected(agent) {
		const id = agent.id;
		if (id === undefined || agent.inject === undefined) return;
		const cfg = config();
		if (cfg.mode !== "start-only") return;
		const stamped = new Set(injectedByAgent.get(id) ?? []);
		const agentSkillSeqs = skillEventSeqs.get(id);
		if (agentSkillSeqs === undefined) skillEventSeqs.set(id, new Map());
		for (const skillName of effectiveFor(cfg).selected) {
			if (stamped.has(skillName)) continue;
			const skill = bodies.get(skillName);
			if (skill === undefined) {
				log("stampSelected:skip", `agent=${id} skill=${skillName} reason=no-body`);
				continue;
			}
			if (alreadyInHistory(agent, skillName)) {
				log("stampSelected:skip", `agent=${id} skill=${skillName} reason=in-history`);
				stamped.add(skillName);
				continue;
			}
			try {
				agent.inject(createUserMessage(buildInjectionMessage(skillName, renderSkillContent(skill))));
				stamped.add(skillName);
				log("stampSelected:injected", `agent=${id} skill=${skillName}`);
			} catch {}
		}
		injectedByAgent.set(id, [...stamped]);
		if (injectedByAgent.size > MAX_TRACKED_AGENTS) {
			const oldest = injectedByAgent.keys().next().value;
			injectedByAgent.delete(oldest);
			skillEventSeqs.delete(oldest);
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
	function onAgentCreated(agent) {
		try {
			if (agent === undefined || agent.id === undefined || agent.inject === undefined) return;
			remember(agent);
			log("onAgentCreated", `agent=${agent.id} mode=${config().mode}`);
			stampSelected(agent);
			if (config().mode !== "start-only") return;
			return withDeadline(resolveSelection(), STAMP_RESOLVE_DEADLINE_MS).then(() => {
				try {
					stampSelected(agent);
					log("onAgentCreated:stamp2", `agent=${agent.id}`);
				} catch {}
			}).catch(() => {});
		} catch {
			return;
		}
	}
	async function buildSnapshot(pass) {
		let available = [];
		try {
			const options = lookupOptions();
			const summaries = await skills.list(options);
			logNames("available-list", summaries.map((s) => s.name), `options=${options ? "scoped" : "unscoped"} mode=${pass.mode}`);
			available = summaries.filter(isModelInvocable).filter((s) => usable(options ?? {}, s)).map((s) => ({
				name: s.name,
				description: s.description,
				...s.path ? { path: s.path } : {},
				...s.source ? { source: s.source } : {}
			}));
			logNames("available-filtered", available.map((a) => a.name), `options=${options ? "scoped" : "unscoped"} mode=${pass.mode}`);
		} catch (e) {
			available = [];
			log("available-list", `ERROR ${errorText(e)}`);
		}
		const unresolved = pass.rows.filter((r) => r.state !== "ready").map((r) => ({
			...r,
			cached: pass.cached.has(r.name)
		}));
		const cfg = config();
		const workspaces = workspaceRows().map((row) => ({
			id: row.id,
			title: row.title,
			path: row.path,
			selection: cfg.workspaces?.[row.id] ?? []
		}));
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
			injected: currentAgentId !== null ? injectedByAgent.get(currentAgentId) ?? [] : [],
			canRemove: hasScopedRead,
			showDock: cfg.showDock
		};
	}
	function json(res, status, body) {
		res.writeHead(status, {
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store"
		});
		res.end(JSON.stringify(body));
	}
	async function readBody(req) {
		const chunks = [];
		for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
		return Buffer.concat(chunks).toString("utf8");
	}
	/** Register a route without letting a duplicate tear down the whole entry. */
	function registerRoute(path, handler) {
		try {
			return webServer.register({
				kind: "exact",
				path,
				handler
			});
		} catch (e) {
			try {
				c.logger?.warn?.(`[dsh-skill-injector] could not register ${path}: ${errorText(e)}`);
			} catch {}
			return () => {};
		}
	}
	ctx.effect(() => {
		const disposers = [];
		disposers.push(c.on("loader/volatile-update", () => {
			log("trigger:volatile-update", "");
			void resolveSelection();
		}));
		disposers.push(c.on("settings/document-updated", (ns) => {
			if (ns === ENTRY_ID) {
				log("trigger:document-updated", "");
				void resolveSelection();
			}
		}));
		disposers.push(c.on("skills/change", () => {
			log("trigger:skills-change", "");
			void resolveSelection();
		}));
		disposers.push(c.on("agent/created", (payload) => onAgentCreated(payload?.agent)));
		disposers.push(c.on("agent/disposed", (payload) => {
			if (payload?.agent !== undefined && payload.agent === currentAgent) {
				currentAgent = null;
				currentAgentId = null;
			}
		}));
		disposers.push(c.on("session/event", (_session, event) => {
			if (event?.type !== "compaction/summary") return;
			const shadowedSeqs = event.data?.shadowedSeqs;
			if (!Array.isArray(shadowedSeqs) || shadowedSeqs.length === 0) return;
			if (currentAgent === null || currentAgentId === null) return;
			const cfg = config();
			if (cfg.mode !== "start-only") return;
			const restampNames = new Set();
			for (const seq of shadowedSeqs) try {
				const ev = currentAgent.session?.eventAt(seq);
				if (ev?.type !== "user/message") continue;
				const skillName = skillInvocationName(ev);
				if (skillName !== undefined && effectiveFor(cfg).selected.includes(skillName)) {
					const stamped = new Set(injectedByAgent.get(currentAgentId) ?? []);
					stamped.delete(skillName);
					injectedByAgent.set(currentAgentId, [...stamped]);
					restampNames.add(skillName);
					log("compaction:restamp", `agent=${currentAgentId} skill=${skillName} seq=${String(seq)}`);
				}
			} catch {}
			if (restampNames.size > 0) {
				const agent = currentAgent;
				const id = currentAgentId;
				const names = [...restampNames];
				setTimeout(() => {
					try {
						if (agent === null || agent.inject === undefined) return;
						if (config().mode !== "start-only") return;
						for (const skillName of names) {
							const skill = bodies.get(skillName);
							if (skill === undefined) {
								log("compaction:skip", `agent=${id} skill=${skillName} reason=no-body`);
								continue;
							}
							try {
								agent.inject(createUserMessage(buildInjectionMessage(skillName, renderSkillContent(skill))));
								const stamped = new Set(injectedByAgent.get(id) ?? []);
								stamped.add(skillName);
								injectedByAgent.set(id, [...stamped]);
								log("compaction:re-injected", `agent=${id} skill=${skillName}`);
							} catch (e) {
								log("compaction:inject-error", `agent=${id} skill=${skillName} error=${errorText(e)}`);
							}
						}
					} catch {}
				}, 0);
			}
		}));
		disposers.push(registerRoute("/dsh-skill-injector/api", async (_req, res) => {
			try {
				const pass = await resolveSelection();
				json(res, 200, await buildSnapshot(pass));
			} catch (e) {
				json(res, 500, {
					ok: false,
					error: errorText(e)
				});
			}
		}));
		disposers.push(registerRoute("/dsh-skill-injector/api/config", async (req, res) => {
			try {
				const bodyText = await readBody(req);
				let parsed;
				try {
					parsed = JSON.parse(bodyText);
				} catch {
					json(res, 400, {
						ok: false,
						error: "request body must be JSON"
					});
					return;
				}
				const r = validateSelection(parsed);
				if (!r.ok) {
					json(res, 400, {
						ok: false,
						error: r.error
					});
					return;
				}
				let patch = r.config;
				if (r.config.workspaces !== undefined) {
					const live = workspaceRows();
					if (live.length > 0) {
						const ids = new Set(live.map((row) => row.id));
						const kept = {};
						for (const [id, names] of Object.entries(r.config.workspaces)) if (ids.has(id)) kept[id] = names;
						patch = {
							...r.config,
							workspaces: kept
						};
					}
				}
				await settings.update(ENTRY_ID, patch);
				log("config:save", `mode=${patch.mode} selected=${patch.selected.join(",")} workspaces=${Object.keys(patch.workspaces ?? {}).join(",")}`);
				void resolveSelection();
				json(res, 200, {
					ok: true,
					mode: patch.mode,
					selected: patch.selected,
					showDock: patch.showDock,
					...patch.workspaces !== undefined ? { workspaces: patch.workspaces } : {}
				});
			} catch (e) {
				json(res, 500, {
					ok: false,
					error: errorText(e)
				});
			}
		}));
		void resolveSelection();
		return () => {
			for (const d of disposers) try {
				d();
			} catch {}
		};
	});
}

//#endregion
export { Config, apply, inject, name };