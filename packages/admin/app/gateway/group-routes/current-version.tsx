import type { RefObject } from "react";
import { useTranslations } from "next-intl";
import { inheritedStrategy, type Catalog, type Draft } from "./editor";

export function CurrentVersion({
	current,
	draftVersion,
	catalog,
	headingRef,
	busy,
	onKeepDraft,
}: {
	current: Draft;
	draftVersion: Draft["policy_version"];
	catalog: Catalog;
	headingRef: RefObject<HTMLHeadingElement>;
	busy: boolean;
	onKeepDraft: () => void;
}) {
	const t = useTranslations("groupRoutes");
	const names = new Map(catalog.models.map((model) => [model.id, model.name]));
	const resources = new Map(
		catalog.resources.map((resource) => [resource.id, resource])
	);
	const toggle = (value: boolean | null) =>
		t(value === null ? "inherit" : value ? "on" : "off");
	return (
		<section className="ml-card" aria-labelledby="ml-current-version">
			<h2 id="ml-current-version" ref={headingRef} tabIndex={-1}>
				{t("versionSummary", {
					current: current.policy_version ?? "—",
					draft: draftVersion ?? "—",
				})}
			</h2>
			<p>
				<b>{current.name}</b>
				{current.description && <> · {current.description}</>}
			</p>
			<p>
				{t("enabled")} {toggle(current.enabled)} · {t("prefer")}{" "}
				{toggle(current.prefer_request_protocol)} · {t("convert")}{" "}
				{toggle(current.allow_protocol_conversion)}
			</p>
			{current.models.map((model) => (
				<details className="ml-options" key={model.gateway_model_id}>
					<summary>
						{names.get(model.gateway_model_id) ?? model.gateway_model_id} ·{" "}
						{t("resources", { count: model.targets.length })}
					</summary>
					<p>
						{t("prefer")} {toggle(model.prefer_request_protocol)} ·{" "}
						{t("convert")} {toggle(model.allow_protocol_conversion)} ·{" "}
						{t("sticky")} {toggle(model.sticky_enabled)} · {t("ttl")}{" "}
						{model.sticky_idle_ttl_seconds ?? t("inherit")}
					</p>
					{Object.entries(model.tier_strategies)
						.sort(([a], [b]) => Number(b) - Number(a))
						.map(([tier, strategy]) => (
							<p key={tier}>
								{t("priority")} {tier} · {t(strategy)}
							</p>
						))}
					<p>
						{t("inherit")} · {t(`rule_${inheritedStrategy(current)}`)}
					</p>
					<ol className="ml-current-targets">
						{model.targets.map((target) => {
							const resource = resources.get(target.resource_id);
							return (
								<li key={target.resource_id}>
									{resource
										? [resource.site, resource.account, resource.name].join(
												" / "
										  )
										: target.resource_id}{" "}
									· {t("priority")} {target.priority} · {t("weight")}{" "}
									{target.weight} · {toggle(target.enabled)}
								</li>
							);
						})}
					</ol>
				</details>
			))}
			<button type="button" disabled={busy} onClick={onKeepDraft}>
				{t("useCurrentVersion")}
			</button>
		</section>
	);
}
