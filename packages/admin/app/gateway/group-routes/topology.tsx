import { useMemo, useState, type MouseEvent } from "react";
import { useTranslations } from "next-intl";
import {
	addTarget,
	availableTargets,
	candidateKey,
	emptyRoute,
	inheritedStrategy,
	type Endpoint,
	move,
	preview,
	sorted,
	type Catalog,
	type CandidateCheck,
	type Draft,
	type ModelRoute,
	type RouteTarget,
	type Resource,
} from "./editor";
const strategies = [
	"weighted_round_robin",
	"weighted_random",
	"hash_affinity",
	"weight_priority",
] as const;
export type ResourceFilters = Partial<
	Record<"site_id" | "account_id" | "upstream_group_id", string>
>;
type Props = {
	group: Draft;
	catalog: Catalog;
	locked: boolean;
	filter: string;
	modelSearch: string;
	operation: string;
	selectedModelId?: string;
	setSelectedModelId: (id: string) => void;
	setModelSearch: (v: string) => void;
	setOperation: (v: string, model?: string, resource?: string) => void;
	candidateChecks: ReadonlyMap<string, CandidateCheck>;
	setCandidateOperation: (model: string, resource: string, operation: string) => void;
	view: "model" | "resource";
	setView: (v: "model" | "resource") => void;
	resourceFilters?: ResourceFilters;
	selectedResourceId?: string;
	setResource: (id: string) => void;
	setFilter: (v: string, fields: ResourceFilters) => void;
	onMap?: (model: string, trigger: HTMLElement, site?: string, resource?: string) => void;
	update: (models: ModelRoute[], selected?: string) => void;
};
export function Topology({
	group,
	catalog,
	locked,
	filter,
	view,
	setView,
	setFilter,
	resourceFilters = {},
	selectedResourceId,
	setResource,
	modelSearch,
	operation,
	selectedModelId,
	setSelectedModelId,
	setModelSearch,
	setOperation,
	candidateChecks,
	setCandidateOperation,
	onMap,
	update,
}: Props) {
	const t = useTranslations("groupRoutes");
	const [expanded, setExpanded] = useState(false);
	const models = group.models;
	const selectedModel =
		models.find((route) => route.gateway_model_id === selectedModelId) ?? models[0];
	const names = new Map(catalog.models.map((m) => [m.id, m.name]));
	const resources = new Map(catalog.resources.map((r) => [r.id, r]));
	const attached = new Set(
		models.flatMap((route) => route.targets.map((target) => target.resource_id))
	);
	const missing: Resource[] = [...attached]
		.filter((id) => !resources.has(id))
		.map((id) => ({ id, name: id, site: "", account: "", status: "missing" }));
	const facets = [
		["site_id", "site"],
		["account_id", "account"],
		["upstream_group_id", "upstream_group"],
	] as const;
	const filtering = !!filter || Object.values(resourceFilters).some(Boolean);
	const available = [...catalog.resources, ...missing].filter(
		(r) =>
			facets.every(([key]) => !resourceFilters[key] || (r[key] ?? "-") === resourceFilters[key]) &&
			[r.name, r.site, r.account, r.upstream_group]
				.join(" ")
				.toLowerCase()
				.includes(filter.trim().toLowerCase())
	);
	const visibleResources = available.filter(
		(r) =>
			attached.has(r.id) ||
			models.some((m) =>
				catalog.mappings.some(
					(mapping) =>
						mapping.resource_id === r.id && mapping.gateway_model_id === m.gateway_model_id
				)
			)
	);
	const currentResource =
		visibleResources.find((r) => r.id === selectedResourceId) ?? visibleResources[0];
	const resourceRoutes = view === "resource" && currentResource
		? models.filter((route) => route.targets.some((target) => target.resource_id === currentResource.id))
		: [];
	function resourceInfo(resource: Resource) {
		return (
			t(resource.resource_kind === "api_key" ? "upstreamKey" : "independent") +
			" · …" +
			resource.id.slice(-6)
		);
	}
	const candidatesByModel = useMemo(
		() =>
			new Map(
				models.map((route) => [
					route.gateway_model_id,
					new Map(
						availableTargets(group, route, catalog, operation).map((target) => [
							target.resource,
							target,
						])
					),
				])
			),
		[group, models, catalog, operation]
	);
	function completeMapping(event: MouseEvent<HTMLButtonElement>, model: string, resource?: string) {
		onMap?.(model, event.currentTarget, resource && resources.get(resource)?.site_id, resource);
	}
	const choices = catalog.models.filter(
		(m) =>
			m.enabled &&
			!models.some((r) => r.gateway_model_id === m.id) &&
			m.name.toLowerCase().includes(modelSearch.toLowerCase())
	);
	function patch(route: ModelRoute, values: Partial<ModelRoute>) {
		update(models.map((m) => (m === route ? { ...m, ...values } : m)));
	}
	function mapped(route: ModelRoute, id: string) {
		return catalog.mappings.filter(
			(m) => m.gateway_model_id === route.gateway_model_id && m.resource_id === id && m.enabled
		);
	}
	function changeTarget(route: ModelRoute, target: RouteTarget, values: Partial<RouteTarget>) {
		patch(route, {
			targets: route.targets.map((item) => (item === target ? { ...item, ...values } : item)),
		});
	}
	function add(route: ModelRoute, id: string) {
		if (candidatesByModel.get(route.gateway_model_id)?.has(id)) patch(route, addTarget(route, id));
	}
	function override(
		route: ModelRoute,
		field: "sticky_enabled" | "prefer_request_protocol" | "allow_protocol_conversion",
		label: string,
		inherited: boolean,
		disabled = false
	) {
		return (
			<label>
				{label}
				<select
					disabled={disabled}
					value={String(route[field])}
					onChange={(e) =>
						patch(route, {
							[field]: e.target.value === "null" ? null : e.target.value === "true",
						})
					}
				>
					<option value="null">
						{t("inherit")} · {t(inherited ? "on" : "off")}
					</option>
					<option value="true">{t("on")}</option>
					<option value="false">{t("off")}</option>
				</select>
			</label>
		);
	}
	function endpointStatus(endpoint: Endpoint) {
		const entries = endpoint.entries.filter((entry) => entry.requestOperation === operation);
		if (!entries.length) return endpoint.source === "protocol_default" ? "unknown" : "unsupported";
		if (!endpoint.usable) return "endpointUnconfigured";
		return entries.some((entry) => entry.adapter === "passthrough") ? "direct" : "converted";
	}
	function row(route: ModelRoute, target: RouteTarget) {
		const list = sorted(route.targets);
		const index = list.indexOf(target);
		const resource = resources.get(target.resource_id);
		const maps = mapped(route, target.resource_id);
		const check = candidateChecks.get(candidateKey(route.gateway_model_id, target.resource_id));
		const incompatible = check && !check.options.includes(check.candidate.operation);
		const total = list
			.filter((edge) => edge.enabled && edge.priority === target.priority)
			.reduce((sum, edge) => sum + edge.weight, 0);
		const share = target.enabled && total ? Math.round((100 * target.weight) / total) : 0;
		const disabledMapping = catalog.mappings.some(
			(mapping) =>
				mapping.resource_id === target.resource_id &&
				mapping.gateway_model_id === route.gateway_model_id &&
				!mapping.enabled
		);
		const singleTarget = { ...route, targets: [{ ...target, enabled: true }] };
		const eligible = preview(group, singleTarget, maps, operation).length > 0;
		const missingPrice =
			!eligible &&
			(group.break_even_enabled || group.billing_mode === "upstream_cost") &&
			preview(
				{ ...group, break_even_enabled: false, billing_mode: "model_price" },
				singleTarget,
				maps,
				operation
			).length > 0;
		const label =
			view === "model" ? resource?.name ?? target.resource_id : names.get(route.gateway_model_id);
		const reorder = (from: number, to: number) => {
			patch(route, { targets: move(list, from, to) });
		};
		return (
			<div
				className="ml-target"
				data-route-resource={target.resource_id}
				key={view === "model" ? target.resource_id : route.gateway_model_id}
				tabIndex={0}
				draggable={!locked && view === "model"}
				onDragStart={(e) =>
					e.dataTransfer.setData(
						"application/json",
						JSON.stringify([route.gateway_model_id, index])
					)
				}
				onDragOver={(e) => e.preventDefault()}
				onDrop={(e) => {
					e.preventDefault();
					if (locked) return;
					const data = e.dataTransfer.getData("application/json");
					if (!data) return;
					try {
						const [model, from] = JSON.parse(data);
						if (model === route.gateway_model_id && Number.isInteger(from)) reorder(from, index);
					} catch {
						return;
					}
				}}
				onKeyDown={(e) => {
					if (!locked && e.altKey && ["ArrowDown", "ArrowUp"].includes(e.key)) {
						e.preventDefault();
						reorder(index, index + (e.key === "ArrowUp" ? -1 : 1));
					}
				}}
			>
				<div>
					<b>{label}</b>
					<small>
						{t("weightShare")} · {share}% <progress value={share} max={100} />
					</small>
					{view === "model" && resource && (
						<small>
							{resourceInfo(resource)} · {resource.site} / {resource.account}
							{resource.upstream_group && " / " + resource.upstream_group}
						</small>
					)}
					{maps.length ? (
						maps.map((mapping, index) => (
							<div className="ml-capability" key={index}>
								<small>
									{mapping.upstream_model_name}
									{!mapping.available && " · " + t(mapping.unavailable_reason ?? "unavailable")}
								</small>
								{mapping.endpoints.length ? (
									mapping.endpoints.map((endpoint, i) => (
										<small key={i}>
											{endpoint.protocol}/{endpoint.operation} · {t(endpoint.source)} ·{" "}
											{t(endpointStatus(endpoint))}
										</small>
									))
								) : (
									<small>{t("unknown")}</small>
								)}
							</div>
						))
					) : (
						<small>
							{t(!resource ? "resourceRemoved" : disabledMapping ? "mappingDisabled" : "unmapped")}
						</small>
					)}
					{maps.some((mapping) => mapping.available) && !eligible && (
						<small>{t(missingPrice ? "missingUpstreamPrice" : "notEligibleForOperation")}</small>
					)}
					{check && (
						<label>
							{t("candidateOperation")}
							<select
								aria-invalid={incompatible || undefined}
								disabled={!check.options.length}
								value={check.candidate.operation}
								onChange={(event) => setCandidateOperation(route.gateway_model_id, target.resource_id, event.target.value)}
							>
								{incompatible && <option disabled>{check.candidate.operation}</option>}
								{check.options.map((option) => <option key={option}>{option}</option>)}
							</select>
						</label>
					)}
					{incompatible && <small className="ml-error">{t("incompatibleCandidate")}</small>}
					{onMap && (!maps.length || !eligible || incompatible) && (
						<button
							type="button"
							onClick={(event) => completeMapping(event, route.gateway_model_id, resource?.id)}
						>
							{t("completeMapping")}
						</button>
					)}
					{missingPrice && (
						<a className="underline" target="_blank" rel="noreferrer" href="/gateway/models">
							{t("manageModelPricing")}
						</a>
					)}
					{resource?.site_id && !maps.some((mapping) => mapping.available) && (
						<a
							className="underline"
							target="_blank"
							rel="noreferrer"
							href={
								"/gateway/providers/" +
								encodeURIComponent(resource.site_id) +
								"/keys?resource=" +
								encodeURIComponent(resource.id)
							}
						>
							{t("manageResource")}
						</a>
					)}
				</div>
				<label>
					{t("priority")}
					<input
						type="number"
						min={0}
						max={2147483647}
						value={target.priority}
						onChange={(e) => changeTarget(route, target, { priority: Number(e.target.value) })}
					/>
				</label>
				<label>
					{t("weight")}
					<input
						type="number"
						min={1}
						max={2147483647}
						value={target.weight || ""}
						required
						onChange={(e) => changeTarget(route, target, { weight: Number(e.target.value) })}
					/>
				</label>
				<label className="ml-check">
					<input
						type="checkbox"
						checked={target.enabled}
						onChange={(e) => changeTarget(route, target, { enabled: e.target.checked })}
					/>
					{t("on")}
				</label>
				<div className="ml-actions">
					<button
						type="button"
						title={t("up")}
						disabled={!index}
						onClick={() => reorder(index, index - 1)}
					>
						↑
					</button>
					<button
						type="button"
						title={t("down")}
						disabled={index === list.length - 1}
						onClick={() => reorder(index, index + 1)}
					>
						↓
					</button>
					<button
						type="button"
						onClick={() =>
							patch(route, {
								targets: route.targets.filter((x) => x !== target),
							})
						}
					>
						{t("remove")}
					</button>
				</div>
			</div>
		);
	}
	function modelCard(route: ModelRoute) {
		const id = route.gateway_model_id;
		const eligible = candidatesByModel.get(id)!;
		const visible = new Set(available.map((resource) => resource.id));
		const candidates = [...eligible.keys()]
			.filter((id) => visible.has(id))
			.map((id) => resources.get(id)!);
		const tiers = [...new Set(sorted(route.targets).map((x) => x.priority))];
		const attempts =
			group.enabled && catalog.models.find((model) => model.id === id)?.enabled
				? preview(group, route, catalog.mappings, operation)
				: [];
		const directCount = attempts.filter((a) => a.direct).length;
		const prefer = route.prefer_request_protocol ?? group.prefer_request_protocol;
		const convert = route.allow_protocol_conversion ?? group.allow_protocol_conversion;
		const bands =
			prefer && convert
				? ([
						["direct", attempts.filter((a) => a.direct)],
						["converted", attempts.filter((a) => !a.direct)],
				  ] as const)
				: ([["candidates", attempts]] as const);
		function swap(a: number, b: number) {
			const strategies = { ...route.tier_strategies };
			const first = strategies[a];
			const second = strategies[b];
			if (first) strategies[b] = first;
			else delete strategies[b];
			if (second) strategies[a] = second;
			else delete strategies[a];
			patch(route, {
				tier_strategies: strategies,
				targets: route.targets.map((x) => ({
					...x,
					priority: x.priority === a ? b : x.priority === b ? a : x.priority,
				})),
			});
		}
		return (
			<article key={id} className="ml-route" data-route-model={id} tabIndex={-1}>
				<div className="ml-card-heading">
					<div>
						<h3>{names.get(id) ?? id}</h3>
						<small>{t("resources", { count: route.targets.length })}</small>
					</div>
					<div className="ml-actions">
						<button
							type="button"
							disabled={locked || !route.targets.length}
							onClick={() => patch(route, { targets: [] })}
						>
							{t("clear")}
						</button>
						<button
							type="button"
							disabled={locked}
							onClick={() => update(models.filter((m) => m !== route))}
						>
							{t("removeModel")}
						</button>
					</div>
				</div>
				<div className="ml-preview">
					<small>
						{t("sticky")} ·{" "}
						{t(
							route.sticky_enabled ?? group.selection_strategy === "sticky_priority" ? "on" : "off"
						)}{" "}
						({t(route.sticky_enabled == null ? "inherit" : "modelOverride")}) ·{" "}
						{route.sticky_idle_ttl_seconds ?? group.sticky_idle_ttl_seconds}s (
						{t(route.sticky_idle_ttl_seconds == null ? "inherit" : "modelOverride")})
					</small>
					<small>
						{t("prefer")} · {t(!convert ? "directOnly" : prefer ? "on" : "off")} (
						{t(route.prefer_request_protocol == null ? "inherit" : "modelOverride")}) ·{" "}
						{t("convert")} · {t(convert ? "on" : "off")} (
						{t(route.allow_protocol_conversion == null ? "inherit" : "modelOverride")})
					</small>
					<small>
						{t("breakEven")} · {t(group.break_even_enabled ? "on" : "off")} ({t("inherit")}) ·{" "}
						{t("sameResource")}
					</small>
				</div>
				<details className="ml-options">
					<summary>{t("settings")}</summary>
					<fieldset disabled={locked} className="ml-option-grid">
						{override(
							route,
							"sticky_enabled",
							t("sticky"),
							group.selection_strategy === "sticky_priority"
						)}
						<label>
							{t("ttl")}
							<input
								type="number"
								min={1}
								max={86400}
								placeholder={t("inherit") + " · " + group.sticky_idle_ttl_seconds}
								value={route.sticky_idle_ttl_seconds ?? ""}
								onChange={(e) =>
									patch(route, {
										sticky_idle_ttl_seconds: e.target.value ? Number(e.target.value) : null,
									})
								}
							/>
						</label>
						{override(
							route,
							"prefer_request_protocol",
							t("prefer"),
							group.prefer_request_protocol,
							!(route.allow_protocol_conversion ?? group.allow_protocol_conversion)
						)}
						{override(
							route,
							"allow_protocol_conversion",
							t("convert"),
							group.allow_protocol_conversion
						)}
					</fieldset>
				</details>
				<fieldset disabled={locked}>
					{!route.targets.length && <p className="ml-empty">{t("empty")}</p>}
					{tiers.map((priority, i) => (
						<div key={priority} className="ml-tier">
							<div className="ml-actions">
								<b>
									{t(i ? "backup" : "primary")} · {priority}
								</b>
								<select
									aria-label={t("strategy")}
									value={route.tier_strategies[priority] ?? ""}
									onChange={(e) => {
										const tier_strategies = { ...route.tier_strategies };
										const strategy = e.target.value;
										if (strategy)
											tier_strategies[priority] = strategy as (typeof strategies)[number];
										else delete tier_strategies[priority];
										patch(route, { tier_strategies });
									}}
								>
									<option value="">
										{t("inherit")} · {t("rule_" + inheritedStrategy(group))}
									</option>
									{strategies.map((s) => (
										<option key={s} value={s}>
											{t(s)}
										</option>
									))}
								</select>
								<button type="button" disabled={!i} onClick={() => swap(priority, tiers[i - 1])}>
									{t("tierUp")}
								</button>
								<button
									type="button"
									disabled={i === tiers.length - 1}
									onClick={() => swap(priority, tiers[i + 1])}
								>
									{t("tierDown")}
								</button>
							</div>
							{route.targets.filter((x) => x.priority === priority).map((x) => row(route, x))}
						</div>
					))}
					<label className="ml-add">
						{t("addResource")}
						<select
							value=""
							disabled={!candidates.length}
							onChange={(e) => add(route, e.target.value)}
						>
							<option value="">{t(candidates.length ? "choose" : "none")}</option>
							{candidates.map((r) => (
								<option key={r.id} value={r.id}>
									{r.site} / {r.account}
									{r.upstream_group && " / " + r.upstream_group} / {r.name} ·{" "}
									{eligible.get(r.id)?.model} ·{" "}
									{t(eligible.get(r.id)?.direct ? "direct" : "converted")}
								</option>
							))}
						</select>
					</label>
					{!candidates.length && onMap && (
						<button type="button" onClick={(event) => completeMapping(event, id)}>
							{t("completeMapping")}
						</button>
					)}
					{available
						.filter(
							(r) => !eligible.has(r.id) && !route.targets.some((edge) => edge.resource_id === r.id)
						)
						.map((r) => {
							const maps = mapped(route, r.id);
							const reason = !maps.length
								? catalog.mappings.some((m) => m.resource_id === r.id && m.gateway_model_id === id)
									? "mappingDisabled"
									: "unmapped"
								: !maps.some((m) => m.available)
								? maps[0].unavailable_reason ?? "unavailable"
								: availableTargets(
										{ ...group, break_even_enabled: false, billing_mode: "model_price" },
										route,
										catalog,
										operation
								  ).some((a) => a.resource === r.id)
								? "missingUpstreamPrice"
								: "notEligibleForOperation";
							return (
								<small key={r.id}>
									{r.name} · {resourceInfo(r)} · {t(reason)}{" "}
									{onMap && (
										<button type="button" onClick={(event) => completeMapping(event, id, r.id)}>
											{t("completeModelMapping", { model: r.name })}
										</button>
									)}{" "}
									{r.site_id && (
										<a
											className="underline"
											href={
												"/gateway/providers/" +
												encodeURIComponent(r.site_id) +
												"/keys?resource=" +
												encodeURIComponent(r.id)
											}
											target="_blank"
											rel="noreferrer"
										>
											{t("manageResource")}
										</a>
									)}
								</small>
							);
						})}
				</fieldset>
				<div className="ml-preview">
					<b>
						{t("preview")} · {operation}
					</b>
					<small>{t("previewScope")}</small>
					<small>
						{t("candidateCounts", {
							direct: directCount,
							converted: attempts.length - directCount,
						})}
					</small>
					{!attempts.length && <small>{t("unavailable")}</small>}
					{bands.map(
						([band, candidates]) =>
							candidates.length > 0 && (
								<div key={band}>
									{bands.length > 1 && <b>{t(band)}</b>}
									{tiers.map((priority) => {
										const tier = candidates.filter((a) => a.priority === priority);
										if (!tier.length) return null;
										const override = route.tier_strategies[priority];
										const strategy = override ?? inheritedStrategy(group);
										return (
											<div key={priority} className="ml-preview-tier">
												<small>
													{t("priority")} {priority} · {!override && t("inherit") + " · "}
													{t("rule_" + strategy)}
												</small>
												<ul>
													{tier.map((a) => (
														<li key={a.resource}>
															{resources.get(a.resource)?.name ?? a.resource} · {a.model} ·{" "}
															{a.protocol}/{a.operation} · {t(a.direct ? "direct" : "converted")} ·{" "}
															{t("weight")} {a.weight}
														</li>
													))}
												</ul>
											</div>
										);
									})}
								</div>
							)
					)}
				</div>
			</article>
		);
	}
	return (
		<section className="ml-card">
			<div className="ml-card-heading">
				<h2>{t("routes")}</h2>
				<div className="ml-actions">
					{(["model", "resource"] as const).map((v) => (
						<button type="button" key={v} aria-pressed={view === v} onClick={() => setView(v)}>
							{t(v)}
						</button>
					))}
				</div>
			</div>
			<div className="ml-option-grid">
				<label>
					{t("filterModels")}
					<input
						type="search"
						value={modelSearch}
						onChange={(e) => setModelSearch(e.target.value)}
					/>
				</label>
				<label>
					{t("addModel")}
					<select
						disabled={locked}
						value=""
						onChange={(e) => {
							if (e.target.value) {
								update([...models, emptyRoute(e.target.value)], e.target.value);
							}
						}}
					>
						<option value="">{t("choose")}</option>
						{choices.map((m) => (
							<option key={m.id} value={m.id}>
								{m.name}
							</option>
						))}
					</select>
				</label>
				<label>
					{t("filter")}
					<input
						type="search"
						value={filter}
						onChange={(e) => setFilter(e.target.value, resourceFilters)}
					/>
				</label>
				<label>
					{t("operation")}
					<select value={operation} onChange={(e) => setOperation(
						e.target.value,
						view === "model"
							? selectedModel?.gateway_model_id
							: resourceRoutes.length === 1 ? resourceRoutes[0].gateway_model_id : undefined,
						view === "resource" ? currentResource?.id : undefined
					)}>
						{[
							"responses",
							"chat",
							"messages",
							"images.generations",
							"images.edits",
							"models.generate",
						].map((op) => (
							<option key={op}>{op}</option>
						))}
					</select>
				</label>
			</div>
			<div className="ml-option-grid">
				{facets.map(([key, label]) => {
					const options = new Map(catalog.resources.map((r) => [r[key] ?? "-", r[label] ?? "—"]));
					return (
						<label key={key}>
							{t(label)}
							<select
								value={resourceFilters[key] ?? ""}
								onChange={(event) =>
									setFilter(filter, { ...resourceFilters, [key]: event.target.value })
								}
							>
								<option value="">{t("allResources")}</option>
								{[...options].map(([id, name]) => (
									<option key={id} value={id}>
										{name} · {id.slice(-6)}
									</option>
								))}
							</select>
						</label>
					);
				})}
			</div>
			{filtering && (
				<button type="button" onClick={() => setFilter("", {})}>
					{t("clearResourceFilter")}
				</button>
			)}
			{!catalog.resources.length && (
				<p>
					{t("noResources")}{" "}
					<a className="underline" href="/gateway/providers" target="_blank" rel="noreferrer">
						{t("manageResource")}
					</a>
				</p>
			)}
			{filtering && !available.length && <p role="status">{t("none")}</p>}
			<p>{t("orderHint")}</p>
			{!models.length && <div className="ml-empty">{t("noModels")}</div>}
			{view === "model" ? (
				<div className="ml-topology-layout">
					<button
						type="button"
						className="ml-current"
						aria-expanded={expanded}
						onClick={() => setExpanded(!expanded)}
					>
						{names.get(selectedModel?.gateway_model_id)} ▾
					</button>
					<nav
						className="ml-model-sidebar"
						data-expanded={expanded}
						aria-label={t("models", { count: models.length })}
					>
						{models
							.filter((route) => {
								const name = names.get(route.gateway_model_id) ?? route.gateway_model_id;
								return `${name} ${route.gateway_model_id}`
									.toLowerCase()
									.includes(modelSearch.toLowerCase());
							})
							.map((route) => (
								<button
									type="button"
									key={route.gateway_model_id}
									aria-current={
										(selectedModel?.gateway_model_id ?? selectedModelId) === route.gateway_model_id
											? "true"
											: undefined
									}
									onClick={() => {
										setSelectedModelId(route.gateway_model_id);
										setExpanded(false);
									}}
								>
									<strong>{names.get(route.gateway_model_id) ?? route.gateway_model_id}</strong>
									<small>{t("resources", { count: route.targets.length })}</small>
									<small>
										{t(
											group.enabled &&
												catalog.models.some((m) => m.enabled && m.id === route.gateway_model_id) &&
												preview(group, route, catalog.mappings, operation).length
												? "on"
												: "unavailable"
										)}
									</small>
								</button>
							))}
					</nav>
					<div className="ml-model-detail">
						{selectedModel ? (
							modelCard(selectedModel)
						) : (
							<div className="ml-empty">{t("noModels")}</div>
						)}
					</div>
				</div>
			) : (
				<>
					{onMap &&
						models
							.filter((route) => !candidatesByModel.get(route.gateway_model_id)?.size)
							.map((route) => (
								<button
									type="button"
									key={route.gateway_model_id}
									disabled={locked}
									onClick={(event) => completeMapping(event, route.gateway_model_id)}
								>
									{t("completeModelMapping", {
										model: names.get(route.gateway_model_id) ?? route.gateway_model_id,
									})}
								</button>
							))}
					<div className="ml-topology-layout">
						<button
							type="button"
							className="ml-current"
							aria-expanded={expanded}
							onClick={() => setExpanded(!expanded)}
						>
							{currentResource?.name ?? t("none")} ▾
						</button>
						<nav className="ml-model-sidebar" data-expanded={expanded}>
							{visibleResources.map((resource) => (
								<button
									type="button"
									key={resource.id}
									aria-current={currentResource === resource ? "true" : undefined}
									onClick={() => {
										setResource(resource.id);
										setExpanded(false);
									}}
								>
									{resource.name}
									<small>{resourceInfo(resource)}</small>
								</button>
							))}
						</nav>
						{visibleResources
							.filter((r) => r === currentResource)
							.map((resource) => {
								const refs = [
									...new Set(
										catalog.references
											.filter((r) => r.resource_id === resource.id && r.group_id !== group.id)
											.map((r) => r.group_name)
									),
								];
								const selected = models.filter((m) =>
									m.targets.some((x) => x.resource_id === resource.id)
								);
								const options = models.filter(
									(m) =>
										!selected.includes(m) &&
										candidatesByModel.get(m.gateway_model_id)?.has(resource.id)
								);
								if (!options.length && !selected.length)
									return <p key={resource.id}>{t("notEligibleForOperation")}</p>;
								return (
									<fieldset key={resource.id} disabled={locked} className="ml-route">
										<h3>
											{resource.name}{" "}
											{resource.site && " · " + resource.site + " / " + resource.account}
											{resource.upstream_group && " / " + resource.upstream_group}
										</h3>
										<small>
											{t("otherGroups")} · {refs.join("、") || "—"}
										</small>
										{selected.map((m) =>
											row(m, m.targets.find((x) => x.resource_id === resource.id)!)
										)}
										{options.length > 0 && (
											<label className="ml-add">
												{t("assign")}
												<select
													value=""
													onChange={(e) => {
														const route = options.find(
															(m) => m.gateway_model_id === e.target.value
														);
														if (route) add(route, resource.id);
													}}
												>
													<option value="">{t("choose")}</option>
													{options.map((m) => (
														<option key={m.gateway_model_id} value={m.gateway_model_id}>
															{names.get(m.gateway_model_id)} ·{" "}
															{candidatesByModel.get(m.gateway_model_id)?.get(resource.id)?.model}·{" "}
															{t(
																candidatesByModel.get(m.gateway_model_id)?.get(resource.id)?.direct
																	? "direct"
																	: "converted"
															)}
														</option>
													))}
												</select>
											</label>
										)}
									</fieldset>
								);
							})}
					</div>
				</>
			)}
		</section>
	);
}
