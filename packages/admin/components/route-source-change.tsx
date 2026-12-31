"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { ROUTE_SOURCE_PERMISSIONS } from "@/lib/admin-principal";
import { useAdminPagePermissions } from "@/lib/admin-page-permissions";
import { api, RequestError } from "@/lib/moonlight-api";
import { AdminDialog } from "./admin-dialog";

export type KeySource = {
	moonlight_enabled: boolean;
	moonlight_group_id: string | null;
	migrated: boolean | null;
};
type RoutingSnapshot = {
	group: {
		name: string;
		policy_version: number;
		selection_strategy: string;
		sticky_idle_ttl_seconds: number;
		billing_mode: string;
		billing_multiplier: string;
		break_even_enabled: boolean;
		prefer_request_protocol: boolean;
		allow_protocol_conversion: boolean;
	};
	raw: { resource_id: string }[];
	targets: {
		resource_id: string;
		gateway_model_id: string;
		priority: number;
		weight: number;
		enabled: boolean;
	}[];
	keys: { id: string; moonlight_model_access_mode: string; moonlight_model_ids: string[] }[];
	grants: unknown[];
	legacy: { routes: { model_id: string; route_group: string }[] } | null;
};
type Preview = {
	confirmation: string;
	version: number;
	before: RoutingSnapshot;
	target?: RoutingSnapshot;
};

export function RouteSourceChange({
	groupId,
	keyId,
	rollback,
	restoreEdit = false,
	disabled,
	onChanged,
}: {
	groupId: string;
	keyId?: string;
	rollback: boolean;
	restoreEdit?: boolean;
	disabled?: boolean;
	onChanged: () => Promise<void>;
}) {
	const t = useTranslations("groupRoutes");
	const permissions = useAdminPagePermissions();
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [review, setReview] = useState<{ request: object; preview: Preview }>();
	const title = t(
		restoreEdit ? "previewRestore" : rollback ? "previewRollback" : "previewMigration"
	);
	if (!ROUTE_SOURCE_PERMISSIONS.every((code) => permissions.includes(code)))
		return <p>{t("sourcePermission")}</p>;
	async function preview() {
		setOpen(true);
		setReview(undefined);
		setBusy(true);
		setError("");
		const request = {
			group_id: groupId,
			key_id: keyId,
			action: restoreEdit ? "restore" : rollback ? "rollback" : "migrate",
			request_id: crypto.randomUUID(),
		};
		try {
			setReview({ request, preview: await api<Preview>("route-source/preview", "POST", request) });
		} catch (err) {
			setError(String(err));
		} finally {
			setBusy(false);
		}
	}
	async function confirm() {
		if (!review || busy) return;
		setBusy(true);
		setError("");
		try {
			await api("route-source/confirm", "POST", {
				...review.request,
				confirmation: review.preview.confirmation,
				confirmed: true,
			});
			await onChanged();
			setOpen(false);
		} catch (err) {
			if (err instanceof RequestError && err.status < 500) setReview(undefined);
			setError(String(err));
		} finally {
			setBusy(false);
		}
	}
	const state = review?.preview.before;
	const group = state?.group;
	const legacy = keyId ? "OctaFuse" : t("dynamicSource");
	const target = keyId ? group?.name : t("modelSource");
	return (
		<>
			<button
				type="button"
				className="admin-secondary rounded border px-3 py-2"
				disabled={disabled || !groupId || busy}
				onClick={() => void preview()}
			>
				{title}
			</button>
			<AdminDialog
				open={open}
				busy={busy}
				title={title}
				onClose={() => setOpen(false)}
				footer={
					<>
						<button type="button" disabled={busy} onClick={() => setOpen(false)}>
							{t("close")}
						</button>
						<button
							type="button"
							className="admin-primary rounded px-3 py-2 text-white"
							disabled={busy || disabled}
							onClick={() => void (review ? confirm() : preview())}
						>
							{review ? t(restoreEdit ? "confirmRestore" : "confirmSource") : t("refresh")}
						</button>
					</>
				}
			>
				{error && (
					<p role="alert" className="text-red-700">
						{error}
					</p>
				)}
				{busy && <p role="status">{t("busy")}</p>}
				{state && group && (
					<section className="space-y-3 break-words text-sm">
						<h3 className="font-semibold">
							{restoreEdit ? (
								t("restoreVersions", {
									from: group.policy_version,
									to: review.preview.target?.group.policy_version ?? "—",
									next: group.policy_version + 1,
								})
							) : (
								<>
									{rollback ? target : legacy} → {rollback ? legacy : target} · v
									{review.preview.version}
								</>
							)}
						</h3>
						<p>{t(restoreEdit ? "restoreImpact" : keyId ? "keyImpact" : "groupImpact")}</p>
						{restoreEdit &&
							review.preview.target &&
							[state, review.preview.target].map((snapshot) => (
								<section key={snapshot.group.policy_version}>
									<strong>
										{snapshot.group.name} · v{snapshot.group.policy_version} ·{" "}
										{t(snapshot.group.billing_mode === "model_price" ? "price" : "cost")} ×{" "}
										{snapshot.group.billing_multiplier}
									</strong>
									<p>
										{t("strategy")} · {t("rule_" + snapshot.group.selection_strategy)} · {t("ttl")}{" "}
										{snapshot.group.sticky_idle_ttl_seconds}
									</p>
									{snapshot.targets.map((edge) => (
										<p key={JSON.stringify([edge.gateway_model_id, edge.resource_id])}>
											{edge.gateway_model_id} → {edge.resource_id} · {t("priority")} {edge.priority}{" "}
											· {t("weight")} {edge.weight} · {t(edge.enabled ? "on" : "off")}
										</p>
									))}
								</section>
							))}
						<p>
							{group.name} · v{group.policy_version} · {t("rule_" + group.selection_strategy)} ·{" "}
							{t("ttl")} {group.sticky_idle_ttl_seconds} ·{" "}
							{t(group.billing_mode === "model_price" ? "price" : "cost")} ×{" "}
							{group.billing_multiplier} · {t("breakEven")}{" "}
							{t(group.break_even_enabled ? "on" : "off")}
						</p>
						<p>
							{t("prefer")} {t(group.prefer_request_protocol ? "on" : "off")} · {t("convert")}{" "}
							{t(group.allow_protocol_conversion ? "on" : "off")}
						</p>
						{state.legacy && (
							<p>
								OctaFuse ·{" "}
								{state.legacy.routes.map((r) => r.model_id + ":" + r.route_group).join(", ") || "—"}
							</p>
						)}
						<p>
							{group.name} ·{" "}
							{state.targets.map((r) => r.gateway_model_id + " → " + r.resource_id).join(", ") ||
								"—"}
						</p>
						{state.raw
							.filter((r) => !state.targets.some((edge) => edge.resource_id === r.resource_id))
							.map((r) => (
								<p key={r.resource_id}>
									{t("unmapped")} · {r.resource_id}
								</p>
							))}
						<p>{t("references", { keys: state.keys.length, grants: state.grants.length })}</p>
						{state.keys.map((k) => (
							<p key={k.id}>
								{k.id} · {k.moonlight_model_access_mode} · {k.moonlight_model_ids?.join(", ")}
							</p>
						))}
						<details>
							<summary>{t("snapshot")}</summary>
							<pre className="whitespace-pre-wrap break-all text-xs">
								{JSON.stringify(
									review.preview.target ? { before: state, target: review.preview.target } : state,
									null,
									2
								)}
							</pre>
						</details>
					</section>
				)}
			</AdminDialog>
		</>
	);
}
