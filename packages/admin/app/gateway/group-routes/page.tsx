"use client";
import {
	useState,
	useEffect,
	useCallback,
	useLayoutEffect,
	useRef,
} from "react";
import { useTranslations } from "next-intl";
import { AdminPageTitle } from "@/components/admin-page-title";
import { useAdminPageAccess } from "@/lib/admin-page-permissions";
import {
	api,
	availableTargets,
	blank,
	detail,
	matches,
	payload,
	RequestError,
	type Group,
	type Draft,
	type Catalog,
	type Pending,
	type Receipt,
} from "./editor";
import { Topology } from "./topology";
import { MappingPanel, type MappingContext } from "./mapping-panel";
import { CurrentVersion } from "./current-version";
import "./group-routes.css";

type Session = {
	modelSearch?: string;
	operation?: string;
	draft: Draft;
	pending?: Pending;
	versionConflict?: boolean;
	filter: string;
	view: "model" | "resource";
	dirty: boolean;
	listSearch?: string;
	listScroll?: number;
	mapping?: MappingContext;
	candidateOperations?: NonNullable<Pending["body"]["candidate_operations"]>;
};
function start(draft: Draft): Session {
	return { draft, filter: "", view: "model", dirty: !draft.id };
}
function persist(key: string, session: Session | null) {
	try {
		if (session && (session.dirty || session.mapping)) sessionStorage.setItem(key, JSON.stringify(session));
		else sessionStorage.removeItem(key);
	} catch {
		/* Keep the in-memory draft when browser storage is unavailable. */
	}
}
export default function GroupRoutesPage() {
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
	const draft = session?.draft;
	const mapping = session?.mapping;
	const canMap = access?.permissions.includes("providers.read") && access.permissions.includes("providers.write");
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
	const workspace = () =>
		page.current?.closest(".admin-workspace") ?? document.scrollingElement;
	useLayoutEffect(() => {
		if (mappingReturn.current !== null && editing && !mapping && !busy) {
			const card = [...(page.current?.querySelectorAll<HTMLElement>("[data-route-model]") ?? [])].find(item => item.dataset.routeModel === mappingReturn.current?.model);
			const target = mappingFocus.current?.isConnected ? mappingFocus.current : card ?? heading.current;
			target?.focus({ preventScroll: true });
			const container = workspace();
			if (container) container.scrollTop = mappingReturn.current.scroll;
			mappingReturn.current = null;
			return;
		}
		if (!restore.current) return;
		restore.current = false;
		const previous = editing ? editorFocus.current : listFocus.current;
		const fallback = editing ? heading.current : searchField.current;
		const target =
			previous?.isConnected &&
			!previous.matches(":disabled") &&
			!previous.closest("[hidden]")
				? previous
				: fallback;
		target?.focus({ preventScroll: true });
		const scroll = workspace();
		if (scroll)
			scroll.scrollTop = editing ? editorScroll.current : listScroll.current;
	}, [editing, mapping, busy]);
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
			api<Catalog>("group-route-catalog"),
		]);
		setGroups(list);
		setCatalog(options);
	}, []);
	useEffect(() => {
		if (!access) return;
		let active = true;
		refresh()
			.then(() => {
				if (!active || !writable) return;
				try {
					const raw = sessionStorage.getItem(key);
					if (raw) {
						const restored = JSON.parse(raw) as Session;
						setSession(restored);
						setSearch(restored.listSearch ?? "");
						listScroll.current = restored.listScroll ?? 0;
					}
				} catch {
					/* Session storage may be unavailable. */
				}
			})
			.catch((e) => setError(e.message));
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
		const route = draft.models.find(route => route.gateway_model_id === context?.model);
		const operation = session.operation ?? "responses";
		const before = new Set(route && catalog ? availableTargets(draft, route, catalog, operation).map(target => target.resource) : []);
		setBusy(true);
		setMappingRefreshFailed(false);
		try {
			const [options, latest] = await Promise.all([
				api<Catalog>("group-route-catalog"), draft.id ? api<Draft>(detail(draft.id)) : null,
			]);
			setCatalog(options);
			if (route) setMappingNotice(t("mappingRefreshed", { count: availableTargets(draft, route, options, operation).filter(target => !before.has(target.resource)).length }));
			if (latest && latest.policy_version !== draft.policy_version) {
				change({ ...session, dirty: true, mapping: undefined, versionConflict: true });
				setCurrent(latest);
			}
		} catch { setMappingRefreshFailed(true); }
		finally { setBusy(false); }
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
	function patch(values: Partial<Draft>) {
		if (!session || !writable || session.pending) return;
		const previous = new Map(session.draft.models.map(route => [route.gateway_model_id, new Set(route.targets.map(target => target.resource_id))]));
		const remembered = new Map(session.candidateOperations?.map(entry => [JSON.stringify([entry.model_id, entry.resource_id]), entry.operation]));
		const operation = session.operation ?? "responses";
		const candidateOperations = values.models?.flatMap(route => route.targets.flatMap(target => {
			const model_id = route.gateway_model_id;
			const resource_id = target.resource_id;
			const addedFor = remembered.get(JSON.stringify([model_id, resource_id])) ?? (previous.get(model_id)?.has(resource_id) ? undefined : operation);
			return addedFor ? [{ model_id, resource_id, operation: addedFor }] : [];
		})) ?? session.candidateOperations;
		change({ ...session, candidateOperations, dirty: true, draft: { ...session.draft, ...values } });
	}
	async function open(id?: string, trigger?: HTMLElement) {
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
			change(start(next));
			setCurrent(undefined);
			setClosed(false);
		} catch (e) {
			setError(String(e));
		} finally {
			setBusy(false);
		}
	}
	async function save() {
		if (!session || !draft || busy || !writable || session.versionConflict)
			return;
		setBusy(true);
		setError("");
		setSaved(false);
		let pending = session.pending ?? {
			body: { ...payload(draft, crypto.randomUUID()), candidate_operations: session.candidateOperations },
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
			change({ ...session, draft: actual, pending: undefined, candidateOperations: undefined, dirty: false });
			setSaved(true);
		} catch (e) {
			if (!pending.receipt && e instanceof RequestError) {
				const rejection = e.confirmedRejection(pending.body.request_id);
				if (rejection) {
					change({
						...session,
						pending: undefined,
						dirty: true,
						versionConflict: rejection === "version",
					});
					setCurrent(undefined);
				}
			}
			setError(
				(e instanceof Error ? e.message : String(e)) + " · " + t("retained")
			);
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
		const message =
			session?.pending && !session.pending.receipt
				? "discardUnknown"
				: "discard";
		if (!window.confirm(t(message))) return;
		change(null);
		setCurrent(undefined);
		closeEditor();
		void refresh().catch((e) => setError(e.message));
	}
	const locked = !writable || busy || !!session?.pending;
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
							disabled={busy || !catalog}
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
							.filter((g) =>
								g.name.toLowerCase().includes(search.toLowerCase())
							)
							.map((g) => (
								<button
									disabled={busy}
									className="ml-group"
									key={g.id}
									onClick={(e) => void open(g.id, e.currentTarget)}
								>
									<b>{g.name}</b>
									<span>{g.enabled ? t("on") : t("off")}</span>
									<small>{t("models", { count: g.model_count })}</small>
									<strong>{t("configure")} →</strong>
								</button>
							))}
					</div>
					{!groups.length && <p>{catalog ? t("noGroups") : t("loading")}</p>}
				</section>
			}
			{mapping && canMap && <MappingPanel context={mapping}
				modelName={catalog?.models.find(model => model.id === mapping.model)?.name ?? mapping.model}
				onBusy={value => { mappingBusy.current = value; }} close={() => {
					if (window.history.state?.moonlightMapping === key) window.history.back();
					else void closeMapping();
				}} />}
			{session && draft && catalog && (
				<form
					hidden={!editing || (!!mapping && !!canMap)}
					onFocusCapture={(e) => {
						const target = e.target as HTMLElement;
						if (
							target !== heading.current &&
							!target.hasAttribute("data-close-editor")
						)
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
							<button
								type="button"
								disabled={busy}
								data-close-editor
								onClick={closeEditor}
							>
								{session.dirty ? t("closeDraft") : t("close")}
							</button>
						</div>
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
									onChange={(e) =>
										patch({ description: e.target.value || null })
									}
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
										onChange={(e) =>
											patch({ prefer_request_protocol: e.target.checked })
										}
									/>
									{t("prefer")}
								</label>
								<label>
									<input
										type="checkbox"
										checked={draft.allow_protocol_conversion}
										onChange={(e) =>
											patch({ allow_protocol_conversion: e.target.checked })
										}
									/>
									{t("convert")}
								</label>
							</div>
						</fieldset>
						<fieldset className="ml-settings" disabled={locked}>
							<label>{billing("mode")}
								<select value={draft.billing_mode} onChange={e => patch({ billing_mode: e.target.value as Draft["billing_mode"] })}>
									<option value="model_price">{t("price")}</option>
									<option value="upstream_cost">{t("cost")}</option>
								</select>
							</label>
							<label>{billing("multiplier")}
								<input required inputMode="decimal" pattern="[0-9]{1,10}([.][0-9]{1,8})?" value={draft.billing_multiplier}
									disabled={draft.billing_mode === "upstream_cost"} onChange={e => patch({ billing_multiplier: e.target.value })} />
							</label>
							<div className="ml-toggles">
								<label><input type="checkbox" checked={draft.break_even_enabled} disabled={draft.billing_mode === "upstream_cost"}
									onChange={e => patch({ break_even_enabled: e.target.checked })} />{t("breakEven")}</label>
							</div>
						</fieldset>
						<small>
							{t("costHint")}
						</small>
					</div>
					{session.versionConflict && current && (
						<CurrentVersion
							current={current}
							draftVersion={draft.policy_version}
							catalog={catalog}
							headingRef={currentHeading}
							busy={busy}
							onKeepDraft={() => {
								if (!window.confirm(t("confirmUseVersion"))) return;
								change({
									...session,
									versionConflict: false,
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
					{mappingRefreshFailed && <div role="alert" className="ml-error">{t("mappingRefreshFailed")} <button type="button" disabled={busy}
						onClick={() => void refreshAfterMapping()}>{t("refresh")}</button></div>}
					<Topology
						group={draft}
						catalog={catalog}
						locked={locked}
						view={session.view}
						filter={session.filter}
						modelSearch={session.modelSearch ?? ""}
						operation={session.operation ?? "responses"}
						setModelSearch={(modelSearch) =>
							change({ ...session, modelSearch })
						}
						setOperation={(operation) => change({ ...session, operation })}
						setView={(view) => change({ ...session, view })}
						setFilter={(filter) => change({ ...session, filter })}
						onMap={canMap ? openMapping : undefined}
						update={(models) => patch({ models })}
					/>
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
								<button
									type="button"
									disabled={busy}
									onClick={() => void compareCurrent(session)}
								>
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
											void (
												id ? api<Draft>(detail(id)) : Promise.resolve(blank())
											)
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
							{writable && (
								<button
									className="ml-primary"
									disabled={
										busy ||
										!session.dirty ||
										!draft.name.trim() ||
										!!session.versionConflict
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
