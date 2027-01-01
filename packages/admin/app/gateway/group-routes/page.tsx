"use client";
import { Suspense, useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { legacySelection } from "./legacy";
import { useTranslations } from "next-intl";
import { ROUTE_SOURCE_PERMISSIONS } from "@/lib/admin-principal";
import { RouteSourceChange } from "@/components/route-source-change";
import { AdminPageTitle } from "@/components/admin-page-title";
import { useAdminPageAccess } from "@/lib/admin-page-permissions";
import {
	api,
	availableTargets,
	blank,
	candidateKey,
	checkCandidateOperations,
	candidateOperationsForDraft,
	detail,
	filterPersistedCandidates,
	matches,
	payload,
	repairCandidateOperations,
	RequestError,
	type CandidateCheck,
	type CandidateOperation,
	type Group,
	type Draft,
	type Catalog,
	type Pending,
	type Receipt,
} from "./editor";
import { Topology, type ResourceFilters } from "./topology";
import { MappingPanel, type MappingContext } from "./mapping-panel";
import { CurrentVersion } from "./current-version";
import "./group-routes.css";

type Session = {
	modelSearch?: string;
	selectedModelId?: string;
	operation?: string;
	draft: Draft;
	pending?: Pending;
	versionConflict?: boolean;
	filter: string;
	resourceFilters?: ResourceFilters;
	selectedResourceId?: string;
	view: "model" | "resource";
	dirty: boolean;
	listSearch?: string;
	listScroll?: number;
	mapping?: MappingContext;
	candidateOperations?: CandidateOperation[];
	persistedTargetKeys?: string[];
};
function targetKeys(draft: Draft) {
	return draft.models.flatMap((route) =>
		route.targets.map((target) => candidateKey(route.gateway_model_id, target.resource_id))
	);
}
function start(draft: Draft, selectedModelId?: string): Session {
	return {
		draft,
		selectedModelId: selectedModelId ?? draft.models[0]?.gateway_model_id,
		filter: "",
		view: "model",
		dirty: !draft.id,
		persistedTargetKeys: draft.id ? targetKeys(draft) : [],
	};
}
function persist(key: string, session: Session | null) {
	try {
		if (session && (session.dirty || session.mapping))
			sessionStorage.setItem(key, JSON.stringify(session));
		else sessionStorage.removeItem(key);
	} catch {
		/* Keep the in-memory draft when browser storage is unavailable. */
	}
}
export default function GroupRoutesPage() {
	return (
		<Suspense>
			<GroupRouteEntry />
		</Suspense>
	);
}
function GroupRouteEntry() {
	const query = useSearchParams().toString();
	return <GroupWorkspace key={query} query={query} />;
}
function GroupWorkspace({ query }: { query: string }) {
	const [ready, setReady] = useState(false);
	const focusResource = useRef<string | undefined>(undefined);
	const t = useTranslations("groupRoutes");
	const access = useAdminPageAccess();
	const writable = access?.permissions.includes("routes.write") ?? false;
	const key = "moonlight.routes:" + access?.type + ":" + access?.id;
	const [groups, setGroups] = useState<Group[]>([]);
	const [catalog, setCatalog] = useState<Catalog>();
	const [session, setSession] = useState<Session | null>(null);
	const [closed, setClosed] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const billing = useTranslations("moonlightBilling");
	const [saved, setSaved] = useState(false);
	const [search, setSearch] = useState("");
	const [current, setCurrent] = useState<Draft>();
	const [selection, setSelection] = useState<ReturnType<typeof legacySelection>>();
	const legacyResolved = useRef<string | undefined>(undefined);
	const legacyOpen = useRef<(id?: string, modelId?: string, resourceId?: string) => Promise<void>>(
		async () => {}
	);
	const draft = session?.draft;
	const candidates = session?.candidateOperations;
	const candidateChecks = useMemo(
		() =>
			draft && catalog
				? checkCandidateOperations(draft, catalog.mappings, candidates)
				: new Map<string, CandidateCheck>(),
		[draft, catalog, candidates]
	);
	const incompatible = Array.from(candidateChecks.values()).filter(
		({ candidate, options }) => !options.includes(candidate.operation)
	);
	const canEdit =
		writable &&
		(!draft?.migrated ||
			ROUTE_SOURCE_PERMISSIONS.every((code) => access?.permissions.includes(code)));
	const mapping = session?.mapping;
	const canMap =
		access?.permissions.includes("providers.read") &&
		access.permissions.includes("providers.write");
	const [mappingNotice, setMappingNotice] = useState("");
	const [mappingRefreshFailed, setMappingRefreshFailed] = useState(false);
	const mappingBusy = useRef(false);
	const closeMappingRef = useRef<() => Promise<void>>(async () => {});
	const mappingFocus = useRef<HTMLElement | null>(null);
	const mappingReturn = useRef<MappingContext | null>(null);
	const editing = !!draft && !!catalog && !closed;
	const page = useRef<HTMLDivElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const currentHeading = useRef<HTMLHeadingElement>(null);
	const searchField = useRef<HTMLInputElement>(null);
	const listFocus = useRef<HTMLElement | null>(null);
	const editorFocus = useRef<HTMLElement | null>(null);
	const listScroll = useRef(0);
	const editorScroll = useRef(0);
	const restore = useRef(false);
	const workspace = () => page.current?.closest(".admin-workspace") ?? document.scrollingElement;
	useLayoutEffect(() => {
		if (mappingReturn.current !== null && editing && !mapping && !busy) {
			const card = [
				...(page.current?.querySelectorAll<HTMLElement>("[data-route-model]") ?? []),
			].find((item) => item.dataset.routeModel === mappingReturn.current?.model);
			const target = mappingFocus.current?.isConnected
				? mappingFocus.current
				: card ?? heading.current;
			target?.focus({ preventScroll: true });
			const container = workspace();
			if (container) container.scrollTop = mappingReturn.current.scroll;
			mappingReturn.current = null;
			return;
		}
		if (editing && !mapping && !busy && focusResource.current) {
			const target = Array.from(
				page.current?.querySelectorAll<HTMLElement>("[data-route-resource]") ?? []
			).find((item) => item.dataset.routeResource === focusResource.current);
			focusResource.current = undefined;
			if (target) {
				restore.current = false;
				target.focus({ preventScroll: true });
				target.scrollIntoView({ block: "center" });
				return;
			}
		}
		if (!restore.current) return;
		restore.current = false;
		const previous = editing ? editorFocus.current : listFocus.current;
		const fallback = editing ? heading.current : searchField.current;
		const target =
			previous?.isConnected && !previous.matches(":disabled") && !previous.closest("[hidden]")
				? previous
				: fallback;
		target?.focus({ preventScroll: true });
		const scroll = workspace();
		if (scroll) scroll.scrollTop = editing ? editorScroll.current : listScroll.current;
	}, [editing, mapping, busy, session]);
	useLayoutEffect(() => {
		if (current) currentHeading.current?.focus();
	}, [current]);
	function captureList(trigger: HTMLElement) {
		listFocus.current = trigger;
		listScroll.current = workspace()?.scrollTop ?? listScroll.current;
		restore.current = true;
	}
	function closeEditor() {
		editorScroll.current = workspace()?.scrollTop ?? 0;
		restore.current = true;
		setClosed(true);
		setError("");
	}
	const refresh = useCallback(async () => {
		const [list, options] = await Promise.all([
			api<Group[]>("groups"),
			api<Catalog>(query ? "group-route-catalog?legacy=1" : "group-route-catalog"),
		]);
		setGroups(list);
		setCatalog(options);
	}, [query]);
	useEffect(() => {
		if (!access) return;
		let active = true;
		refresh()
			.then(async () => {
				if (!active) return;
				let restored: Session | undefined;
				try {
					const raw = writable && sessionStorage.getItem(key);
					if (raw) restored = JSON.parse(raw) as Session;
				} catch {
					/* Session storage may be unavailable. */
				}
				if (restored) {
					// An uncertain write can only replay its original payload or verify its receipt.
					if (!restored.pending) {
						const latest = restored.draft.id ? await api<Draft>(detail(restored.draft.id)) : null;
						if (!active) return;
						if (latest && (restored.versionConflict || latest.policy_version !== restored.draft.policy_version)) {
							restored = {
								...restored,
								dirty: true,
								mapping: undefined,
								versionConflict: true,
								persistedTargetKeys: undefined,
							};
							setCurrent(latest);
						} else {
							const persistedTargetKeys = latest ? targetKeys(latest) : [];
							restored = {
								...restored,
								persistedTargetKeys,
								candidateOperations: filterPersistedCandidates(restored.candidateOperations, new Set(persistedTargetKeys)),
							};
						}
					}
					setSession(restored);
					setSearch(restored.listSearch ?? "");
					listScroll.current = restored.listScroll ?? 0;
				}
			})
			.catch((e) => { if (active) setError(e.message); })
			.finally(() => { if (active) setReady(true); });
		return () => {
			active = false;
		};
	}, [access, key, writable, refresh]);
	function change(next: Session | null) {
		const state = next && {
			...next,
			listSearch: next.listSearch ?? search,
			listScroll: listScroll.current,
		};
		setSession(state);
		persist(key, state);
		setSaved(false);
	}
	function openMapping(model: string, trigger: HTMLElement, site?: string, resource?: string) {
		if (!session || locked || !canMap) return;
		const scroll = workspace()?.scrollTop ?? 0;
		mappingFocus.current = trigger;
		setMappingNotice("");
		setMappingRefreshFailed(false);
		change({ ...session, mapping: { model, site, resource, scroll } });
		window.history.pushState({ ...window.history.state, moonlightMapping: key }, "");
		const container = workspace();
		if (container) container.scrollTop = 0;
	}
	async function refreshAfterMapping(context?: MappingContext) {
		if (!session || !draft) return;
		const route = draft.models.find((route) => route.gateway_model_id === context?.model);
		const operation = session.operation ?? "responses";
		const before = new Set(
			route && catalog
				? availableTargets(draft, route, catalog, operation).map((target) => target.resource)
				: []
		);
		setBusy(true);
		setMappingRefreshFailed(false);
		try {
			const [options, latest] = await Promise.all([
				api<Catalog>("group-route-catalog"),
				draft.id ? api<Draft>(detail(draft.id)) : null,
			]);
			setCatalog(options);
			if (route)
				setMappingNotice(
					t("mappingRefreshed", {
						count: availableTargets(draft, route, options, operation).filter(
							(target) => !before.has(target.resource)
						).length,
					})
				);
			if (latest && latest.policy_version !== draft.policy_version) {
				change({
					...session,
					dirty: true,
					mapping: undefined,
					versionConflict: true,
					persistedTargetKeys: undefined,
				});
				setCurrent(latest);
			}
		} catch {
			setMappingRefreshFailed(true);
		} finally {
			setBusy(false);
		}
	}
	async function closeMapping() {
		if (!session?.mapping) return;
		const context = session.mapping;
		mappingReturn.current = context;
		change({ ...session, mapping: undefined });
		await refreshAfterMapping(context);
	}
	useLayoutEffect(() => {
		closeMappingRef.current = closeMapping;
	});
	useEffect(() => {
		if (!mapping || !canMap) return;
		const back = () => {
			if (mappingBusy.current) {
				window.history.pushState({ ...window.history.state, moonlightMapping: key }, "");
				return;
			}
			void closeMappingRef.current();
		};
		window.addEventListener("popstate", back);
		return () => window.removeEventListener("popstate", back);
	}, [mapping, canMap, key]);
	function patch(values: Partial<Draft>, selectedModelId = session?.selectedModelId) {
		if (!session?.persistedTargetKeys || locked) return;
		const operation = session.operation ?? "responses";
		const candidateOperations = candidateOperationsForDraft(
			values.models ?? session.draft.models,
			session.draft.models,
			session.candidateOperations,
			new Set(session.persistedTargetKeys),
			operation
		);
		change({
			...session,
			selectedModelId,
			candidateOperations,
			dirty: true,
			draft: { ...session.draft, ...values },
		});
	}
	function changePreview(operation: string, model?: string, resource?: string) {
		if (!session) return;
		const candidateOperations = locked
			? session.candidateOperations
			: repairCandidateOperations(
					session.candidateOperations, candidateChecks, operation, model, resource
				);
		change({ ...session, operation, candidateOperations });
	}
	function changeCandidate(model: string, resource: string, operation: string) {
		if (
			!session || locked ||
			!candidateChecks.get(candidateKey(model, resource))?.options.includes(operation)
		)
			return;
		change({
			...session,
			candidateOperations: session.candidateOperations?.map((entry) =>
				entry.model_id === model && entry.resource_id === resource ? { ...entry, operation } : entry
			),
		});
	}
	async function open(
		id?: string,
		trigger?: HTMLElement,
		selectedModelId?: string,
		resourceId?: string
	) {
		if (!ready) return;
		if (session?.pending) {
			if (closed && trigger) captureList(trigger);
			setClosed(false);
			return;
		}
		if (session?.dirty && !window.confirm(t("discard"))) return;
		setBusy(true);
		setError("");
		try {
			const next = id ? await api<Draft>(detail(id)) : blank();
			if (trigger && !editing) captureList(trigger);
			editorFocus.current = null;
			editorScroll.current = 0;
			focusResource.current = resourceId;
			change(start(next, selectedModelId));
			setCurrent(undefined);
			setClosed(false);
		} catch (e) {
			setError(String(e));
		} finally {
			setBusy(false);
		}
	}
	useLayoutEffect(() => {
		legacyOpen.current = (id, modelId, resourceId) => open(id, undefined, modelId, resourceId);
	});
	useEffect(() => {
		if (!ready || !catalog || legacyResolved.current === query) return;
		legacyResolved.current = query;
		if (!query) {
			setSelection(undefined);
			return;
		}
		const result = legacySelection(new URLSearchParams(query), groups, catalog);
		setSelection(result);
		setClosed(true);
		if (result.automatic) {
			const [choice] = result.choices;
			void legacyOpen.current(choice.group.id, choice.modelId, choice.resourceId);
		}
	}, [catalog, groups, query, ready]);
	async function save() {
		if (!session || !draft || busy || !canEdit || session.versionConflict) return;
		if (!session.pending && (!session.persistedTargetKeys || incompatible.length)) return;
		const clear =
			draft.id &&
			!draft.models.length &&
			groups.some((group) => group.id === draft.id && group.model_count > 0);
		if (!session.pending && clear && !window.confirm(t("clearModels"))) return;
		setBusy(true);
		setError("");
		setSaved(false);
		let pending = session.pending ?? {
			body: {
				...payload(draft, crypto.randomUUID()),
				...(clear && { clear_models: true }),
				candidate_operations: session.candidateOperations?.length ? session.candidateOperations : undefined,
			},
		};
		change({ ...session, dirty: true, pending });
		try {
			if (!pending.receipt) {
				const receipt = await api<Receipt>(
					draft.id ? detail(draft.id) : "group-routes",
					draft.id ? "PUT" : "POST",
					pending.body
				);
				pending = { ...pending, receipt };
				change({ ...session, dirty: true, pending });
			}
			const actual = await api<Draft>(detail(pending.receipt!.id));
			if (!matches(actual, pending)) throw new Error(t("mismatch"));
			await refresh();
			change({
				...session,
				draft: actual,
				pending: undefined,
				candidateOperations: undefined,
				persistedTargetKeys: targetKeys(actual),
				dirty: false,
			});
			setSaved(true);
		} catch (e) {
			if (!pending.receipt && e instanceof RequestError) {
				const rejection = e.confirmedRejection(pending.body.request_id);
				if (rejection) {
					const versionConflict = rejection === "version" || (!!draft.id && !session.persistedTargetKeys);
					change({
						...session,
						pending: undefined,
						dirty: true,
						versionConflict,
						persistedTargetKeys: versionConflict ? undefined : session.persistedTargetKeys ?? [],
					});
					setCurrent(undefined);
					if (rejection === "rejected" && candidates?.length) {
						const latest = await api<Catalog>("group-route-catalog").catch(() => undefined);
						if (latest) setCatalog(latest);
					}
				}
			}
			setError((e instanceof Error ? e.message : String(e)) + " · " + t("retained"));
		} finally {
			setBusy(false);
		}
	}
	async function compareCurrent(session: Session) {
		if (!session.draft.id) return;
		setBusy(true);
		setError("");
		try {
			setCurrent(await api<Draft>(detail(session.draft.id)));
		} catch (e) {
			setError(String(e));
		} finally {
			setBusy(false);
		}
	}
	function discardDraft() {
		const message = session?.pending && !session.pending.receipt ? "discardUnknown" : "discard";
		if (!window.confirm(t(message))) return;
		change(null);
		setCurrent(undefined);
		closeEditor();
		void refresh().catch((e) => setError(e.message));
	}
	const locked = !canEdit || busy || !!session?.pending || !!session?.versionConflict || !session?.persistedTargetKeys;
	return (
		<div className="ml-page" ref={page}>
			<header className="ml-title" hidden={!!mapping && !!canMap}>
				<AdminPageTitle>{t("title")}</AdminPageTitle>
				<div className="ml-actions">
					<button
						disabled={busy}
						onClick={() => {
							setError("");
							void refresh().catch((e) => setError(e.message));
						}}
					>
						{t("refresh")}
					</button>
					{writable && (
						<button
							className="ml-primary"
							disabled={busy || !ready || !catalog}
							onClick={(e) => void open(undefined, e.currentTarget)}
						>
							＋ {t("new")}
						</button>
					)}
				</div>
			</header>
			{error && (
				<div role="alert" className="ml-error">
					{error}
				</div>
			)}
			{
				<section className="ml-card" hidden={editing}>
					{selection && (
						<section className="ml-preview">
							<p role="status">{t(selection.choices.length ? "chooseSource" : "legacyMissing")}</p>
							<div className="ml-actions">
								{selection.choices.map(({ group, modelId, resourceId }) => (
									<button
										type="button"
										disabled={busy}
										key={JSON.stringify([group.id, modelId, resourceId])}
										onClick={(e) => void open(group.id, e.currentTarget, modelId, resourceId)}
									>
										{group.name} · {modelId} ·{" "}
										{catalog?.resources.find((r) => r.id === resourceId)?.name} · {resourceId} ·{" "}
										{group.id}
									</button>
								))}
							</div>
							{selection.routes.map((route) => (
								<small key={route.id}>
									OctaFuse · {route.route_group} · {route.model_id} → {route.provider_name} /{" "}
									{route.provider_model_name} · {route.upstream_protocol} · {route.status}
								</small>
							))}
						</section>
					)}
					<div className="ml-card-heading">
						<h2>{t("groups")}</h2>
						<input
							type="search"
							ref={searchField}
							aria-label={t("search")}
							placeholder={t("search")}
							value={search}
							onChange={(e) => {
								setSearch(e.target.value);
								if (session) change({ ...session, listSearch: e.target.value });
							}}
						/>
					</div>
					{session?.dirty && (
						<button
							className="ml-primary"
							onClick={(e) => {
								captureList(e.currentTarget);
								setClosed(false);
							}}
						>
							{t("resume")} · {draft?.name || t("new")}
						</button>
					)}
					<div className="ml-groups">
						{groups
							.filter((g) => g.name.toLowerCase().includes(search.toLowerCase()))
							.map((g) => (
								<button
									disabled={busy || !ready}
									className="ml-group"
									key={g.id}
									onClick={(e) => void open(g.id, e.currentTarget)}
								>
									<b>{g.name}</b>
									<span>{g.enabled ? t("on") : t("off")}</span>
									<small>
										{t("models", { count: g.model_count })} · v{g.policy_version}
									</small>
									<small>
										{g.billing_mode === "upstream_cost"
											? t("cost")
											: t("price") + " × " + g.billing_multiplier}
										{g.break_even_enabled && " · " + t("breakEven")}
									</small>
									<small>
										{g.model_ids
											?.slice(0, 3)
											.map((id) => catalog?.models.find((m) => m.id === id)?.name ?? id)
											.join(" · ")}
									</small>
									{g.model_ids?.some(
										(id) =>
											!catalog?.references.some(
												(r) => r.group_id === g.id && r.gateway_model_id === id
											)
									) && <small className="ml-error">{t("empty")}</small>}
									<strong>{t("configure")} →</strong>
								</button>
							))}
					</div>
					{!groups.length && <p>{catalog ? t("noGroups") : t("loading")}</p>}
				</section>
			}
			{mapping && canMap && (
				<MappingPanel
					context={mapping}
					modelName={
						catalog?.models.find((model) => model.id === mapping.model)?.name ?? mapping.model
					}
					onBusy={(value) => {
						mappingBusy.current = value;
					}}
					close={() => {
						if (window.history.state?.moonlightMapping === key) window.history.back();
						else void closeMapping();
					}}
				/>
			)}
			{session && draft && catalog && (
				<form
					hidden={!editing || (!!mapping && !!canMap)}
					onFocusCapture={(e) => {
						const target = e.target as HTMLElement;
						if (target !== heading.current && !target.hasAttribute("data-close-editor"))
							editorFocus.current = target;
					}}
					onSubmit={(e) => {
						e.preventDefault();
						void save();
					}}
				>
					<div className="ml-card">
						<div className="ml-card-heading">
							<h2 ref={heading} tabIndex={-1}>
								{draft.id ? t("configure") : t("new")}
							</h2>
							<button type="button" disabled={busy} data-close-editor onClick={closeEditor}>
								{session.dirty ? t("closeDraft") : t("close")}
							</button>
						</div>
						<h3>{draft.name}</h3>
						{draft.id && (draft.model_routing_enabled === false || draft.migrated) && (
							<>
								{!draft.model_routing_enabled && (
									<>
										<p>{t("groupImpact")}</p>
										{draft.legacy_resources?.map((edge) => (
											<small key={edge.resource_id}>
												{catalog.resources.find((r) => r.id === edge.resource_id)?.name ??
													edge.resource_id}{" "}
												· {t(edge.enabled ? "on" : "off")} · {t("priority")} {edge.priority} ·{" "}
												{t("weight")} {edge.weight}{" "}
												{!draft.models.some((route) =>
													route.targets.some((target) => target.resource_id === edge.resource_id)
												) && t("unmapped")}
											</small>
										))}
									</>
								)}
								<RouteSourceChange
									groupId={draft.id}
									rollback={!!draft.model_routing_enabled}
									restoreEdit={draft.restore_edit}
									disabled={locked || session.dirty}
									onChanged={async () => {
										await refresh();
										await open(draft.id!, undefined, session.selectedModelId);
									}}
								/>
							</>
						)}
						<details open={!draft.id}>
							<summary>{t("groupSettings")}</summary>
							<fieldset className="ml-settings" disabled={locked}>
								<label>
									{t("name")}
									<input
										required
										maxLength={120}
										value={draft.name}
										onChange={(e) => patch({ name: e.target.value })}
									/>
								</label>
								<label>
									{t("description")}
									<input
										value={draft.description ?? ""}
										maxLength={4000}
										onChange={(e) => patch({ description: e.target.value || null })}
									/>
								</label>
								<div className="ml-toggles">
									<label>
										<input
											type="checkbox"
											checked={draft.enabled}
											onChange={(e) => patch({ enabled: e.target.checked })}
										/>
										{t("enabled")}
									</label>
									<label>
										<input
											type="checkbox"
											disabled={!draft.allow_protocol_conversion}
											checked={draft.prefer_request_protocol}
											onChange={(e) => patch({ prefer_request_protocol: e.target.checked })}
										/>
										{t("prefer")}
									</label>
									<label>
										<input
											type="checkbox"
											checked={draft.allow_protocol_conversion}
											onChange={(e) => patch({ allow_protocol_conversion: e.target.checked })}
										/>
										{t("convert")}
									</label>
								</div>
							</fieldset>
							<fieldset className="ml-settings" disabled={locked}>
								<label>
									{billing("mode")}
									<select
										value={draft.billing_mode}
										onChange={(e) =>
											patch({ billing_mode: e.target.value as Draft["billing_mode"] })
										}
									>
										<option value="model_price">{t("price")}</option>
										<option value="upstream_cost">{t("cost")}</option>
									</select>
								</label>
								<label>
									{billing("multiplier")}
									<input
										required
										inputMode="decimal"
										pattern="[0-9]{1,10}([.][0-9]{1,8})?"
										value={draft.billing_multiplier}
										disabled={draft.billing_mode === "upstream_cost"}
										onChange={(e) => patch({ billing_multiplier: e.target.value })}
									/>
								</label>
								<div className="ml-toggles">
									<label>
										<input
											type="checkbox"
											checked={draft.break_even_enabled}
											disabled={draft.billing_mode === "upstream_cost"}
											onChange={(e) => patch({ break_even_enabled: e.target.checked })}
										/>
										{t("breakEven")}
									</label>
								</div>
							</fieldset>
							<small>{t("costHint")}</small>
						</details>
					</div>
					{session.versionConflict && current && (
						<CurrentVersion
							current={current}
							draft={draft}
							catalog={catalog}
							headingRef={currentHeading}
							busy={busy}
							onKeepDraft={() => {
								if (!window.confirm(t("confirmUseVersion"))) return;
								const persistedTargetKeys = targetKeys(current);
								change({
									...session,
									versionConflict: false,
									persistedTargetKeys,
									candidateOperations: candidateOperationsForDraft(
										draft.models,
										current.models,
										session.candidateOperations,
										new Set(persistedTargetKeys),
										session.operation ?? "responses"
									),
									draft: {
										...current,
										name: draft.name,
										description: draft.description,
										enabled: draft.enabled,
										prefer_request_protocol: draft.prefer_request_protocol,
										allow_protocol_conversion: draft.allow_protocol_conversion,
										billing_mode: draft.billing_mode,
										billing_multiplier: draft.billing_multiplier,
										break_even_enabled: draft.break_even_enabled,
										models: draft.models,
									},
								});
								setCurrent(undefined);
								heading.current?.focus();
							}}
						/>
					)}
					{mappingNotice && <p role="status">{mappingNotice}</p>}
					{mappingRefreshFailed && (
						<div role="alert" className="ml-error">
							{t("mappingRefreshFailed")}{" "}
							<button type="button" disabled={busy} onClick={() => void refreshAfterMapping()}>
								{t("refresh")}
							</button>
						</div>
					)}
					<Topology
						group={draft}
						catalog={catalog}
						locked={locked || draft.model_routing_enabled === false}
						view={session.view}
						filter={session.filter}
						modelSearch={session.modelSearch ?? ""}
						operation={session.operation ?? "responses"}
						selectedModelId={session.selectedModelId}
						setSelectedModelId={(selectedModelId) => change({ ...session, selectedModelId })}
						setModelSearch={(modelSearch) => change({ ...session, modelSearch })}
						setOperation={changePreview}
						candidateChecks={candidateChecks}
						setCandidateOperation={changeCandidate}
						setView={(view) => change({ ...session, view })}
						resourceFilters={session.resourceFilters}
						selectedResourceId={session.selectedResourceId}
						setResource={(selectedResourceId) => change({ ...session, selectedResourceId })}
						setFilter={(filter, resourceFilters) => change({ ...session, filter, resourceFilters })}
						onMap={canMap ? openMapping : undefined}
						update={(models, selected) => patch({ models }, selected)}
					/>
					{!locked && incompatible.length > 0 && (
						<section className="ml-error" role="status">
							<strong>{t("incompatibleCandidates")}</strong>
							<ul>
								{incompatible.map(({ candidate: { model_id, resource_id, operation } }) => (
									<li key={candidateKey(model_id, resource_id)}>
										<button type="button" onClick={() => {
											focusResource.current = resource_id;
											change({ ...session, view: "model", selectedModelId: model_id, modelSearch: "" });
										}}>
											{catalog.models.find((model) => model.id === model_id)?.name ?? model_id} ·{" "}
											{catalog.resources.find((resource) => resource.id === resource_id)?.name ?? resource_id} · {operation}
										</button>
									</li>
								))}
							</ul>
						</section>
					)}
					<footer className="ml-savebar">
						<div role="status">
							{busy
								? t("busy")
								: saved
								? t("verified")
								: session.pending
								? t("pending")
								: session.versionConflict
								? t("versionConflict")
								: session.dirty
								? t("dirty")
								: t("models", { count: draft.models.length })}
							{error && <p className="ml-error">{error}</p>}
						</div>
						<div className="ml-actions">
							{session.versionConflict && (
								<button type="button" disabled={busy} onClick={() => void compareCurrent(session)}>
									{t("compareCurrent")}
								</button>
							)}
							{(error || session.versionConflict) &&
								(!session.pending || session.pending.receipt) && (
									<button
										type="button"
										disabled={busy}
										onClick={() => {
											const id = session.pending?.receipt?.id ?? draft.id;
											if (!window.confirm(t("discard"))) return;
											setBusy(true);
											void (id ? api<Draft>(detail(id)) : Promise.resolve(blank()))
												.then((next) => {
													change(start(next));
													setCurrent(undefined);
													setError("");
												})
												.catch((e) => setError(String(e)))
												.finally(() => setBusy(false));
										}}
									>
										{t("reload")}
									</button>
								)}
							{session.dirty && (
								<button type="button" disabled={busy} onClick={discardDraft}>
									{t("discardDraft")}
								</button>
							)}
							{canEdit && (
								<button
									className="ml-primary"
									disabled={
										busy || !session.dirty || !draft.name.trim() || !!session.versionConflict ||
										(!session.pending && (!session.persistedTargetKeys || incompatible.length > 0))
									}
									type="submit"
								>
									{session.pending ? t("retry") : t("save")}
								</button>
							)}
						</div>
					</footer>
				</form>
			)}
		</div>
	);
}
