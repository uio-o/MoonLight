"use client";

import { useFeedback } from "@/components/feedback";
import { SupplierResources } from "./supplier-resources";
import { useAdminPagePermissions } from "@/lib/admin-page-permissions";

import {
	ArrowPathIcon,
	CodeBracketIcon,
	DocumentDuplicateIcon,
	TrashIcon,
	XMarkIcon,
	InformationCircleIcon,
	AdjustmentsHorizontalIcon,
	Cog6ToothIcon,
	PlusIcon,
	ShareIcon,
	KeyIcon,
	ServerStackIcon,
	ChatBubbleLeftEllipsisIcon,
} from "@heroicons/react/24/outline";
import { useTranslations, useLocale } from "next-intl";
import { providerImportCatalogCopy } from "@/lib/provider-catalog-pure";
import {
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
	type KeyboardEvent,
} from "react";
import {
	endpointForms,
	formDataToEndpointsMap,
	getProtocolEndpointMode,
	getSelectedProtocolCapabilities,
	providerCustomParamsToFormData,
	toggleProtocolCapability,
	suggestProtocolEndpointUrl,
	protocolFormHasOverrides,
	switchProtocolEndpointMode,
	protocolFormIsConfigured,
} from "../provider-utils";
import {
	CUSTOM_PROVIDER_KIND,
	pickProviderCatalogText,
	pickProviderKindLabel,
} from "@/lib/provider-kind";
import { InfoHintPopover } from "@/components/InfoHintPopover";
import { VendorIcon } from "@/components/model-vendor-icon";
import { generateCustomProviderId, rerollCustomProviderId } from "@/lib/custom-provider-icon";
import type { UpstreamProtocol } from "@octafuse/core/upstream-protocol";
import type {
	GatewayProvider,
	ProtocolCustomParamsForm,
	ProtocolEndpointForm,
	ProviderFormData,
	ProviderImportCatalogRow,
} from "../types";
import { EMPTY_PROTOCOL_CUSTOM_PARAMS_FORM } from "../types";
import { ProviderCatalogOutboundLink } from "./provider-catalog-outbound-link";
import { useProviderRoutes } from "../use-provider-routes";
import { ProviderEndpointsJsonPreview } from "./provider-endpoints-json-preview";
import { ProviderRelatedRoutes } from "./provider-related-routes";
import { ProviderProtocolIcon } from "./provider-protocol-icon";
import { PROVIDER_ENDPOINT_FIELDS } from "../provider-endpoint-fields";

type ProviderModalProps = {
	open: boolean;
	catalogRows: ProviderImportCatalogRow[];
	catalogLoading: boolean;
	catalogError: string;
	initialTab?: "basic" | "endpoints" | "params" | "routes" | "supplier" | "mappings";
	initialAccount?: string;
	initialResource?: string;
	editingProvider: GatewayProvider | null;
	duplicateSourceId: string | null;
	formData: ProviderFormData;
	saveError: string;
	isSaving: boolean;
	isDeleting: boolean;
	onClose: () => void;
	onFormChange: (form: ProviderFormData) => void;
	onSave: (keepOpen?: boolean) => Promise<GatewayProvider | undefined>;
	onDelete: (id: string) => void;
	onDuplicate: (provider: GatewayProvider) => void;
	onRoutesChanged: () => Promise<void>;
};

const inputClass =
	"w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-gray-500";

const PROTOCOL_TABS: Array<{
	key: UpstreamProtocol;
	labelKey:
		| "openaiOptional"
		| "anthropicOptional"
		| "geminiOptional"
		| "dashscopeOptional"
		| "minimaxOptional"
		| "volcengineOptional"
		| "elevenlabsOptional";
}> = [
	{ key: "openai", labelKey: "openaiOptional" },
	{ key: "anthropic", labelKey: "anthropicOptional" },
	{ key: "gemini", labelKey: "geminiOptional" },
	{ key: "dashscope", labelKey: "dashscopeOptional" },
	{ key: "minimax", labelKey: "minimaxOptional" },
	{ key: "volcengine", labelKey: "volcengineOptional" },
	{ key: "elevenlabs", labelKey: "elevenlabsOptional" },
];

function initialParamsTab(params: ProviderFormData["customParams"]): UpstreamProtocol {
	const configured = PROTOCOL_TABS.find(({ key }) => {
		const entry = params[key];
		return entry && (entry.headers.length > 0 || entry.bodyText.trim());
	});
	return configured?.key ?? "openai";
}

/** Arrow/Home/End navigation for both levels of tabs. */
function navigateTabs(event: KeyboardEvent<HTMLButtonElement>) {
	if (
		![
			"ArrowLeft",
			"ArrowRight",
			"ArrowUp",
			"ArrowDown",
			"Home",
			"End",
		].includes(event.key)
	)
		return;
	const tabs = Array.from(
		event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
			'[role="tab"]'
		) ?? []
	);
	if (!tabs.length) return;
	const index = tabs.indexOf(event.currentTarget);
	const next =
		event.key === "Home"
			? 0
			: event.key === "End"
			? tabs.length - 1
			: (index +
					(event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1) +
					tabs.length) %
			  tabs.length;
	event.preventDefault();
	tabs[next].focus();
	tabs[next].click();
}

function EndpointUrlField({
	id,
	name,
	path,
	description,
	value,
	placeholder,
	websocket,
	suggestedUrl,
	onChange,
}: {
	id: string;
	name: string;
	path: string;
	description: string;
	value: string;
	placeholder: string;
	websocket?: boolean;
	suggestedUrl?: string | null;
	onChange: (value: string) => void;
}) {
	const t = useTranslations("providers.modal");
	const filled = Boolean(value.trim());
	return (
		<div className="min-w-0 px-4 py-4">
			<div className="mb-2.5 flex flex-wrap items-center gap-x-2 gap-y-1.5">
				<label htmlFor={id} className="text-sm font-medium text-gray-800">
					{name}
				</label>
				<InfoHintPopover
					label={t("capabilityHelp", { name })}
					openOnHover
					openOnFocus
					portal
					align="start"
				>
					<p className="leading-5">{description}</p>
				</InfoHintPopover>
				<code
					id={`${id}-path`}
					className={`ml-auto break-all rounded px-1.5 py-0.5 text-xs font-medium leading-5 ${
						filled ? "bg-gray-50 text-gray-800" : "bg-gray-100 text-gray-600"
					}`}
				>
					{websocket ? "WSS " : ""}
					{path}
				</code>
			</div>
			<input
				id={id}
				aria-describedby={`${id}-path`}
				type="url"
				value={value}
				onChange={(event) => onChange(event.target.value)}
				className={`w-full rounded-lg border px-3 py-2.5 font-mono text-[13px] leading-5 text-gray-900 transition-colors placeholder:text-gray-400 focus:border-gray-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-gray-100 ${
					filled
						? "border-gray-200 bg-gray-50/30"
						: "border-gray-200 bg-white hover:border-gray-300"
				}`}
				autoComplete="off"
				spellCheck={false}
				placeholder={placeholder}
			/>
			{!filled && suggestedUrl ? (
				<button
					type="button"
					onClick={() => onChange(suggestedUrl)}
					title={suggestedUrl}
					className="mt-2 rounded text-xs font-medium text-gray-800 hover:text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-500"
				>
					{t("useBaseUrlEndpoint")}
				</button>
			) : null}
		</div>
	);
}

function ProtocolFields({
	form,
	protocol,
	onChange,
}: {
	form: ProtocolEndpointForm;
	protocol: UpstreamProtocol;
	onChange: (next: ProtocolEndpointForm) => void;
}) {
	const t = useTranslations("providers.modal");
	const hasMixedConfig =
		!form.mode &&
		Boolean(form.base.trim()) &&
		protocolFormHasOverrides(protocol, form);
	const mode = hasMixedConfig ? "mixed" : getProtocolEndpointMode(protocol, form);
	const selectedCapabilities = getSelectedProtocolCapabilities(protocol, form);
	const updatePartial = (next: ProtocolEndpointForm) =>
		onChange({
			...next,
			mode,
			selectedCapabilities,
		});
	const panelId = useId();
	const baseNote =
		protocol === "gemini"
			? t("geminiHint")
			: protocol === "dashscope"
			? t("dashscopeHint")
			: protocol === "elevenlabs"
			? t("elevenlabsHint")
			: null;

	return (
		<div className="provider-endpoint-fields overflow-hidden rounded-xl border border-gray-200 bg-white">
			<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-gray-200 bg-gray-50/70 px-4 py-3">
				<fieldset className="min-w-0">
					<legend className="sr-only">{t("endpointMode")}</legend>
					<div className="inline-flex flex-wrap gap-1 rounded-lg bg-gray-100 p-1">
						{(["all", "mixed", "partial"] as const).map((value) => (
							<label
								key={value}
								className={`relative cursor-pointer rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
									mode === value
										? "bg-white text-gray-800 shadow-sm ring-1 ring-gray-200/80"
										: "text-gray-500 hover:text-gray-800"
								}`}
							>
								<input
									type="radio"
									name={`${panelId}-mode`}
									value={value}
									checked={mode === value}
									onChange={() =>
										onChange(switchProtocolEndpointMode(protocol, form, value))
									}
									className="peer sr-only"
									aria-describedby={`${panelId}-mode-hint`}
								/>
								<span
									className="absolute inset-0 rounded-md peer-focus-visible:ring-2 peer-focus-visible:ring-gray-500"
									aria-hidden
								/>
								{t(value === "all" ? "allCapabilities" : value === "mixed" ? "overrideUrls" : "partialCapabilities")}
							</label>
						))}
					</div>
				</fieldset>
				<p
					id={`${panelId}-mode-hint`}
					className="text-xs leading-5 text-gray-500"
				>
					{t(mode === "all" ? "baseUrlHint" : mode === "mixed" ? "mixedEndpointConfigHint" : "partialCapabilitiesHint")}
				</p>
			</div>
			{mode !== "partial" && (
				<div className="px-4 py-5">
					<label
						htmlFor={`${panelId}-base`}
						className="mb-2.5 block text-sm font-medium text-gray-800"
					>
						{t("baseUrl")}
					</label>
					<input
						id={`${panelId}-base`}
						type="url"
						value={form.base}
						onChange={(event) =>
							onChange({ ...form, base: event.target.value })
						}
						className="w-full rounded-lg border border-gray-200 bg-gray-50/30 px-3 py-2.5 font-mono text-[13px] leading-5 text-gray-900 placeholder:text-gray-400 focus:border-gray-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-gray-100"
						placeholder={t(`${protocol}Placeholder`)}
						autoComplete="off"
						spellCheck={false}
					/>
					{baseNote ? (
						<p className="mt-2 text-xs leading-5 text-gray-500">{baseNote}</p>
					) : null}
				</div>
			)}
			{mode !== "all" && (
				<div>
					<fieldset className="border-b border-gray-100 px-4 py-4">
						<legend className="sr-only">{t("selectCapabilities")}</legend>
						<div className="flex flex-wrap gap-2">
							{PROVIDER_ENDPOINT_FIELDS[protocol].map(
								({ capability, description }) => {
									const checked = selectedCapabilities.includes(capability);
									return (
										<label
											key={capability}
											title={t(`endpointCapabilities.${description}`)}
											className={`inline-flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
												checked
													? "border-gray-200 bg-gray-50 text-gray-800"
													: "border-gray-200 bg-white text-gray-600 hover:border-gray-300 hover:bg-gray-50"
											}`}
										>
											<input
												type="checkbox"
												checked={checked}
												onChange={(event) =>
													onChange(
														{ ...toggleProtocolCapability(
															protocol,
															form,
															capability,
															event.target.checked
														), mode }
													)
												}
												className="h-3.5 w-3.5 rounded border-gray-300 accent-gray-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gray-500"
											/>
											{t(`endpointCapabilityLabels.${description}`)}
										</label>
									);
								}
							)}
						</div>
					</fieldset>
					{selectedCapabilities.length === 0 ? (
						<p className="px-4 py-8 text-center text-sm text-gray-400">
							{t("noCapabilitiesSelected")}
						</p>
					) : null}
					<div className="divide-y divide-gray-100">
						{protocol === "gemini" &&
						form.legacyPerAction &&
						selectedCapabilities.includes("models.generate") ? (
							<>
								<p className="mx-4 my-3 rounded-md bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900">
									{t("legacyPerActionNotice")}
								</p>
								{(["generateContent", "streamGenerateContent"] as const).map(
									(action) => (
										<EndpointUrlField
											key={action}
											id={`${panelId}-${action}`}
											name={t(
												`endpointCapabilityLabels.${
													action === "generateContent"
														? "geminiGenerate"
														: "geminiStream"
												}`
											)}
											path={`/{model}:${action}`}
											description={t(
												`endpointCapabilities.${
													action === "generateContent"
														? "geminiGenerate"
														: "geminiStream"
												}`
											)}
											value={form.legacyPerAction?.[action] ?? ""}
											suggestedUrl={suggestProtocolEndpointUrl(
												protocol,
												form.base,
												"models.generate",
												action
											)}
											placeholder={t("endpointUrlPlaceholder")}
											onChange={(value) =>
												updatePartial({
													...form,
													legacyPerAction: {
														...form.legacyPerAction!,
														[action]: value,
													},
												})
											}
										/>
									)
								)}
							</>
						) : null}
						{PROVIDER_ENDPOINT_FIELDS[protocol]
							.filter(
								({ field, capability }) =>
									selectedCapabilities.includes(capability) &&
									!(
										protocol === "gemini" &&
										form.legacyPerAction &&
										field === "modelsGenerate"
									)
							)
							.map(({ field, capability, path, description, websocket }) => (
								<EndpointUrlField
									key={field}
									id={`${panelId}-${field}`}
									name={t(`endpointCapabilityLabels.${description}`)}
									path={path}
									description={t(`endpointCapabilities.${description}`)}
									value={form[field]}
									suggestedUrl={suggestProtocolEndpointUrl(
										protocol,
										form.base,
										capability
									)}
									placeholder={t("endpointUrlPlaceholder")}
									websocket={websocket}
									onChange={(value) =>
										updatePartial({ ...form, [field]: value })
									}
								/>
							))}
					</div>
				</div>
			)}
			{protocol === "gemini" ? (
				<div className="border-t border-gray-200 bg-gray-50/50 px-4 py-4">
					<div className="flex flex-wrap items-center gap-x-4 gap-y-2">
						<label
							htmlFor={`${panelId}-auth`}
							className="shrink-0 text-xs font-medium text-gray-700"
						>
							{t("geminiAuth")}
						</label>
						<select
							id={`${panelId}-auth`}
							value={form.auth}
							onChange={(event) =>
								onChange({
									...form,
									auth:
										event.target.value === "query-key" ||
										event.target.value === "bearer"
											? event.target.value
											: "auto",
								})
							}
							className="min-w-0 flex-1 rounded-md border border-gray-200 bg-white px-3 py-2 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-gray-100"
						>
							<option value="auto">{t("geminiAuthAuto")}</option>
							<option value="query-key">{t("geminiAuthQueryKey")}</option>
							<option value="bearer">{t("geminiAuthBearer")}</option>
						</select>
					</div>
					<p className="mt-2 text-xs leading-5 text-gray-500">
						{t("geminiAuthHint")}
					</p>
				</div>
			) : null}
		</div>
	);
}

/** 单协议的 Provider 级默认 `custom_params` 编辑区：headers 键值对列表 + body JSON 文本框。没有 force_override 控件（Provider 层没有这个概念）。 */
function CustomParamsFields({
	protocol,
	form,
	onChange,
}: {
	protocol: UpstreamProtocol;
	form: ProtocolCustomParamsForm;
	onChange: (next: ProtocolCustomParamsForm) => void;
}) {
	const t = useTranslations("providers.modal");
	const panelId = useId();
	return (
		<div className="provider-endpoint-fields overflow-hidden rounded-xl border border-gray-200 bg-white">
			<div className="border-b border-gray-200 bg-gray-50/70 px-4 py-3">
				<h4 className="text-sm font-medium text-gray-800">{t("paramsHeadersLabel")}</h4>
				<p className="mt-1 text-xs leading-5 text-gray-500">{t("paramsHeadersHint")}</p>
			</div>
			<div className="divide-y divide-gray-100">
				{form.headers.map((row, index) => (
					<div key={index} className="flex items-center gap-2 px-4 py-2.5">
						<input
							type="text"
							value={row.name}
							onChange={(event) => {
								const headers = [...form.headers];
								headers[index] = { ...headers[index], name: event.target.value };
								onChange({ ...form, headers });
							}}
							placeholder={t("paramsHeaderNamePlaceholder")}
							spellCheck={false}
							autoComplete="off"
							className="min-w-0 flex-1 rounded-md border border-gray-200 bg-white px-2.5 py-1.5 font-mono text-[13px] text-gray-900 placeholder:text-gray-400 focus:border-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-100"
						/>
						<input
							type="text"
							value={row.value}
							onChange={(event) => {
								const headers = [...form.headers];
								headers[index] = { ...headers[index], value: event.target.value };
								onChange({ ...form, headers });
							}}
							placeholder={t("paramsHeaderValuePlaceholder")}
							spellCheck={false}
							autoComplete="off"
							className="min-w-0 flex-[2] rounded-md border border-gray-200 bg-white px-2.5 py-1.5 font-mono text-[13px] text-gray-900 placeholder:text-gray-400 focus:border-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-100"
						/>
						<button
							type="button"
							onClick={() =>
								onChange({
									...form,
									headers: form.headers.filter((_, i) => i !== index),
								})
							}
							aria-label={t("paramsRemoveHeader")}
							title={t("paramsRemoveHeader")}
							className="shrink-0 rounded-md p-1.5 text-gray-400 hover:bg-gray-100 hover:text-red-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-500"
						>
							<XMarkIcon className="h-4 w-4" aria-hidden />
						</button>
					</div>
				))}
				<div className="px-4 py-2.5">
					<button
						type="button"
						onClick={() =>
							onChange({ ...form, headers: [...form.headers, { name: "", value: "" }] })
						}
						className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-gray-600 hover:bg-gray-50 hover:text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-500"
					>
						<PlusIcon className="h-3.5 w-3.5" aria-hidden />
						{t("paramsAddHeader")}
					</button>
				</div>
			</div>
			<div className="border-t border-gray-200 bg-gray-50/50 px-4 py-4">
				<label
					htmlFor={`${panelId}-body`}
					className="mb-2 block text-sm font-medium text-gray-800"
				>
					{t("paramsBodyLabel")}
				</label>
				<textarea
					id={`${panelId}-body`}
					rows={6}
					value={form.bodyText}
					onChange={(event) => onChange({ ...form, bodyText: event.target.value })}
					className="block w-full resize-y rounded-lg border border-gray-200 bg-white p-3 font-mono text-[13px] leading-5 text-gray-900 placeholder:text-gray-400 focus:border-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-100"
					placeholder={t("paramsBodyPlaceholder")}
					spellCheck={false}
				/>
				<p className="mt-2 text-xs leading-5 text-gray-500">{t("paramsBodyHint")}</p>
			</div>
		</div>
	);
}

export function ProviderModal(props: ProviderModalProps) {
	const {
		open,
		catalogRows,
		catalogLoading,
		catalogError,
		initialTab = "basic",
		initialAccount,
		initialResource,
		editingProvider,
		duplicateSourceId,
		formData,
		saveError,
		isSaving,
		isDeleting,
		onClose,
		onFormChange: changeForm,
		onSave,
		onDelete,
		onDuplicate,
		onRoutesChanged,
	} = props;

	const t = useTranslations("providers.modal");
	const tKind = useTranslations("providers.kind");
	const tCommon = useTranslations("common");
	const locale = useLocale();
	const permissions = useAdminPagePermissions();
	const canWrite = permissions.includes("providers.write");
	const canReadRoutes = permissions.includes("routes.read");
	const [activeTab, setActiveTab] = useState<
		"basic" | "endpoints" | "params" | "routes" | "supplier" | "mappings"
	>(initialTab);
	const { confirm } = useFeedback();
	const [supplierDraft, setSupplierDraft] = useState(false);
	const [providerDraft, setProviderDraft] = useState(false);
	const managingResources = activeTab === "supplier" || activeTab === "mappings";
	const routesState = useProviderRoutes(
		open && !managingResources ? editingProvider?.id ?? null : null,
		canReadRoutes,
		onRoutesChanged
	);
	const [supplierBusy, setSupplierBusy] = useState(false);
	const tSupplier = useTranslations("providers.supplier");
	const busy = supplierBusy || isSaving || isDeleting || routesState.isDeleting;
	const usage = routesState.provider?.usage;
	const legacyCount = Math.max(routesState.routes.length, routesState.provider?.routes_count ?? 0);
	const deleteDisabledReason = routesState.error
		? t("relatedRoutes.loadFailed")
		: !routesState.ready
		? tCommon("loading")
		: usage?.endpoint_ref_count
		? tSupplier("providerEndpointInUse")
		: usage?.has_wallet
		? tSupplier("providerWalletHistoryRetained")
		: legacyCount > 0
		? t("routesBlocked", { count: legacyCount })
		: isSaving
		? tCommon("saving")
		: isDeleting || routesState.isDeleting
		? tCommon("deleting")
		: undefined;
	const deleteDisabled = busy || Boolean(deleteDisabledReason);
	const dialogRef = useRef<HTMLDivElement>(null);
	const titleId = useId();
	const tabsId = useId();
	const [endpointDraft, setEndpointDraft] = useState(false);
	const [paramsTab, setParamsTab] = useState(() => initialParamsTab(formData.customParams));
	const [showEndpointsJson, setShowEndpointsJson] = useState(false);
	const mainTabs: Array<{
		key: "basic" | "endpoints" | "params" | "routes" | "supplier" | "mappings";
		label: string;
		Icon: typeof InformationCircleIcon;
	}> = [
		{ key: "basic", label: t("basicInfo"), Icon: InformationCircleIcon },
		{
			key: "endpoints",
			label: t("endpointSettings"),
			Icon: AdjustmentsHorizontalIcon,
		},
		...(editingProvider ? [{ key: "supplier" as const, label: tSupplier("title"), Icon: KeyIcon }, { key: "mappings" as const, label: tSupplier("mappingTab"), Icon: AdjustmentsHorizontalIcon }] : []),
		{
			key: "params",
			label: t("paramsSettings"),
			Icon: Cog6ToothIcon,
		},
		...(editingProvider
			? [
					{
						key: "routes" as const,
						label: t("relatedRoutes.title"),
						Icon: ShareIcon,
					},
			  ]
			: []),
	];
	const kindChoices = useMemo(() => {
		return catalogRows.map((row) => ({
			...row,
			label: providerImportCatalogCopy(row, locale).name,
		})).sort((a, b) => a.label.localeCompare(b.label, locale));
	}, [catalogRows, locale]);
	const selectedKind = kindChoices.find((choice) => choice.name === formData.kind);
	const showUnclassified =
		Boolean(editingProvider) && !String(editingProvider?.kind ?? "").trim();
	const savedKind = editingProvider?.kind === formData.kind ? editingProvider : null;
	const catalogIntro = savedKind?.kind_descriptions
		? pickProviderCatalogText(savedKind.kind_descriptions, locale)
		: selectedKind && providerImportCatalogCopy(selectedKind, locale).description;
	const catalogLinks = savedKind?.catalog_links ?? selectedKind?.links;

	useEffect(() => {
		if (!open) return;
		const previous =
			document.activeElement instanceof HTMLElement
				? document.activeElement
				: null;
		const previousOverflow = document.body.style.overflow;
		document.body.style.overflow = "hidden";
		dialogRef.current?.focus();
		return () => {
			document.body.style.overflow = previousOverflow;
			previous?.focus();
		};
	}, [open]);

	useEffect(() => {
		// Shared confirmation dialogs remove their focused button when dismissed.
		if (open && !busy && document.activeElement === document.body) {
			dialogRef.current?.focus();
		}
	}, [open, busy]);

	if (!open) return null;

	function onFormChange(next: ProviderFormData) {
		setProviderDraft(true);
		changeForm(next);
	}
	async function canDiscardDrafts() {
		return (!providerDraft && !supplierDraft) || await confirm({
			title: tSupplier("discardTitle"), message: tSupplier("discardHint"),
			confirmLabel: tSupplier("discardTitle"), danger: true,
		});
	}
	async function closeDialog() {
		if (!busy && await canDiscardDrafts()) onClose();
	}
	async function saveProvider(keepOpen = false) {
		const created = !editingProvider;
		if (!await onSave(keepOpen || supplierDraft)) return;
		setProviderDraft(false);
		setEndpointDraft(false);
		if (created) setActiveTab("supplier");
	}
	function enabled(key: UpstreamProtocol) {
		return formData[key].enabled ?? protocolFormIsConfigured(key, formData[key]);
	}
	function changeEndpoint(key: UpstreamProtocol, next: ProtocolEndpointForm) {
		setEndpointDraft(true);
		onFormChange({ ...formData, [key]: next });
	}
	function incomplete(key: UpstreamProtocol) {
		const form = formData[key];
		if (!enabled(key)) return false;
		if (!protocolFormIsConfigured(key, form)) return true;
		if (form.mode === "mixed" && !form.base.trim()) return true;
		if (form.mode === "all") return false;
		return PROVIDER_ENDPOINT_FIELDS[key].some(({ field, capability }) =>
			form.selectedCapabilities?.includes(capability) && !form[field].trim() &&
			!(field === "modelsGenerate" && (form.legacyPerAction?.generateContent.trim() || form.legacyPerAction?.streamGenerateContent.trim()))
		);
	}
	const invalidEndpoint = PROTOCOL_TABS.some(({ key }) => incomplete(key));
	const unsavedEndpoints = editingProvider && JSON.stringify(formDataToEndpointsMap(formData)) !==
		JSON.stringify(formDataToEndpointsMap({ ...formData, ...endpointForms(editingProvider.endpoints) }));
	const needsEndpoint = !editingProvider && !Object.keys(formDataToEndpointsMap(formData)).length;

	const deleteButton = editingProvider ? (
		<button
			type="button"
			onClick={() => {
				if (!deleteDisabled && !supplierDraft) void onDelete(editingProvider.id);
			}}
			disabled={deleteDisabled || supplierDraft}
			className="inline-flex items-center gap-1.5 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm font-medium text-red-700 hover:bg-red-100 disabled:pointer-events-none disabled:opacity-50"
		>
			<TrashIcon className="h-4 w-4" aria-hidden />
			{isDeleting ? tCommon("deleting") : t("deleteProvider")}
		</button>
	) : null;

	return (
		<div
			className="providers-design-workspace fixed inset-0 z-50 flex items-center justify-center bg-gray-950/40 p-3 sm:p-6"
			onMouseDown={(e) => {
				if (e.target === e.currentTarget && !busy) {
					void closeDialog();
				}
			}}
		>
			<div
				ref={dialogRef}
				tabIndex={-1}
				onKeyDown={(event) => {
					// Portaled child dialogs handle their own Escape and Tab keys.
					if (!event.currentTarget.contains(event.target as Node)) return;
					if (
						event.key === "Escape" &&
						!busy &&
						!document.querySelector('[role="alertdialog"]')
					) {
						event.stopPropagation();
						void closeDialog();
					}
					if (
						event.key !== "Tab" ||
						document.querySelector('[role="alertdialog"]')
					)
						return;
					const focusable = Array.from(
						event.currentTarget.querySelectorAll<HTMLElement>(
							'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex="0"]'
						)
					).filter((element) => (element.tabIndex >= 0 || element.matches("summary")) && element.getClientRects().length > 0);
					const first = focusable[0];
					const last = focusable[focusable.length - 1];
					if (
						event.shiftKey &&
						(document.activeElement === first ||
							document.activeElement === event.currentTarget)
					) {
						event.preventDefault();
						last?.focus();
					} else if (
						!event.shiftKey &&
						(document.activeElement === last ||
							document.activeElement === event.currentTarget)
					) {
						event.preventDefault();
						first?.focus();
					}
				}}
				className="provider-dialog flex max-h-[min(720px,90dvh)] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-panel outline-none"
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
			>
				<div className="provider-dialog-heading flex shrink-0 items-start justify-between gap-4 px-5 pb-5 pt-6 sm:px-7">
					<div>
						<h2 id={titleId} className="flex items-center gap-3 text-lg font-medium text-gray-900">
							<span className="provider-dialog-symbol" aria-hidden><ServerStackIcon className="h-5 w-5" /></span>
							{editingProvider ? t("editTitle") : t("newTitle")}
						</h2>
						<p className="mt-1.5 text-sm text-gray-500">
							{editingProvider ? editingProvider.name : duplicateSourceId ? t("duplicateHint") : t("newHint")}
						</p>
					</div>
					<button
						type="button"
						onClick={() => {
							void closeDialog();
						}}
						className="rounded-lg p-2 text-gray-400 hover:bg-gray-100 hover:text-gray-600"
						disabled={busy}
						aria-label={tCommon("close")}
					>
						<XMarkIcon className="h-5 w-5" aria-hidden />
					</button>
				</div>

				<div className="provider-main-tabs flex shrink-0 flex-wrap items-start justify-between gap-x-4 px-5 sm:px-7">
					<div
						role="tablist"
						aria-label={t("modalTabs")}
						className="provider-tablist flex flex-wrap gap-1"
					>
						{mainTabs.map(({ key, label, Icon }) => (
							<button
								key={key}
								type="button"
								role="tab"
								id={`${tabsId}-${key}`}
								aria-selected={activeTab === key}
								aria-controls={key === "mappings" ? `${tabsId}-supplier-panel` : `${tabsId}-${key}-panel`}
								disabled={busy}
								onClick={() => {
									setActiveTab(key);
									setShowEndpointsJson(false);
								}}
								onKeyDown={navigateTabs}
								tabIndex={activeTab === key ? 0 : -1}
								className={`inline-flex items-center gap-2 whitespace-nowrap border-b-2 pb-3 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-500 ${
									activeTab === key
										? "border-gray-600 text-gray-800"
										: "border-transparent text-gray-500 hover:text-gray-900"
								}`}
							>
								<Icon className="hidden h-4 w-4 sm:block" aria-hidden />
								{label}
							</button>
						))}
					</div>
					{activeTab === "endpoints" ? (
						<button
							type="button"
							onClick={() => setShowEndpointsJson((value) => !value)}
							aria-pressed={showEndpointsJson}
							className="mb-2 inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-gray-500 hover:bg-gray-50 hover:text-gray-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-500"
						>
							<CodeBracketIcon className="h-4 w-4" aria-hidden />
							{t(
								showEndpointsJson ? "backToEndpointForm" : "viewEndpointsJson"
							)}
						</button>
					) : null}
				</div>
				<div className="provider-dialog-body flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-5 py-6 sm:px-7">
					{saveError && (
						<div role="alert" className="mb-4 shrink-0 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-600">
							{saveError}
						</div>
					)}

					<div className="flex min-h-0 flex-1 flex-col">
						<section
							className="min-h-0 flex-1"
							hidden={activeTab !== "basic"}
							role="tabpanel"
							id={`${tabsId}-basic-panel`}
							aria-labelledby={`${tabsId}-basic`}
						>
							<div className="grid items-start gap-6 md:grid-cols-[1fr_0.9fr]">
								<div className="provider-credentials min-w-0 space-y-5">
									<div>
										<label
											htmlFor={`${tabsId}-kind`}
											className="mb-1 block text-sm font-medium text-gray-700"
										>
											{editingProvider ? t("kind") : t("kindRequired")}
										</label>
										<div className="flex items-center gap-2">
											<select
												id={`${tabsId}-kind`}
												value={formData.kind}
												onChange={(e) => {
													const nextKind = e.target.value;
													const template = kindChoices.find(choice => choice.name === nextKind);
													if (editingProvider || duplicateSourceId || endpointDraft) {
														onFormChange({ ...formData, kind: nextKind });
														return;
													}
													onFormChange({
														...formData,
														...endpointForms(template?.endpoints),
														name: formData.name && formData.name !== selectedKind?.label ? formData.name : template?.label ?? "",
														kind: nextKind,
														id:
															nextKind === CUSTOM_PROVIDER_KIND
																? formData.id.trim() || generateCustomProviderId()
																: "",
													});
												}}
												className="h-10 min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-gray-500"
												required={!editingProvider}
												aria-busy={catalogLoading}
											>
												<option value="" disabled={!showUnclassified}>
													{showUnclassified
														? tKind("unclassified")
														: t("kindPlaceholder")}
												</option>
												<option value={CUSTOM_PROVIDER_KIND}>
													{tKind("custom")}
												</option>
												{formData.kind && formData.kind !== CUSTOM_PROVIDER_KIND && !selectedKind && (
													<option value={formData.kind}>
														{savedKind?.kind_labels ? pickProviderKindLabel(savedKind.kind_labels, locale) : formData.kind}
													</option>
												)}
												{kindChoices.map((choice) => (
													<option key={choice.name} value={choice.name}>
														{choice.label}
													</option>
												))}
											</select>
											{formData.kind === CUSTOM_PROVIDER_KIND ? (
												<>
													<VendorIcon
														vendor="other"
														iconKey="other"
														customSeed={formData.id || editingProvider?.id}
														size="default"
														className="!h-10 !w-10 [&>span:first-child]:!h-6 [&>span:first-child]:!w-6"
													/>
													{!editingProvider && (
														<button
															type="button"
															disabled={busy || !canWrite}
															onClick={() =>
																onFormChange({
																	...formData,
																	id: rerollCustomProviderId(formData.id),
																})
															}
															title={t("randomizeIcon")}
															aria-label={t("randomizeIcon")}
															className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-gray-300 bg-white text-gray-600 transition-colors hover:bg-gray-50 hover:text-gray-900 focus:outline-none focus:ring-2 focus:ring-gray-500 disabled:cursor-not-allowed disabled:opacity-50"
														>
															<ArrowPathIcon className="h-4 w-4" aria-hidden />
														</button>
													)}
												</>
											) : selectedKind || savedKind?.vendor_key ? (
												<VendorIcon
													vendor={selectedKind?.vendor_key ?? savedKind?.vendor_key ?? "other"}
													iconKey={selectedKind?.icon_key ?? savedKind?.icon_key}
													customSeed={formData.id || editingProvider?.id}
													size="default"
													className="!h-10 !w-10 [&>span:first-child]:!h-6 [&>span:first-child]:!w-6"
												/>
											) : null}
										</div>
										<p className="mt-1.5 text-xs text-gray-500">
											{t("kindHint")}
										</p>
										{catalogError && <p className="mt-1.5 text-xs text-red-700" role="status">{catalogError}</p>}
									</div>
									<div>
										<label
											htmlFor={`${tabsId}-name`}
											className="mb-1 block text-sm font-medium text-gray-700"
										>
											{t("nameRequired")}
										</label>
										<input
											type="text"
											id={`${tabsId}-name`}
											value={formData.name}
											onChange={(e) =>
												onFormChange({ ...formData, name: e.target.value })
											}
											className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-gray-500"
											placeholder={t("namePlaceholder")}
											autoComplete="off"
											required
										/>
									</div>
									<label className="flex items-center gap-2 text-sm">
										<input type="checkbox" checked={formData.status === "active"}
											onChange={event => onFormChange({ ...formData, status: event.target.checked ? "active" : "disabled" })} />
										{t("enableSite")}
									</label>
									<ProviderCatalogOutboundLink links={catalogLinks} className="inline-flex items-center gap-1 text-xs text-blue-700" />
								</div>
								<div className="flex min-w-0 flex-col gap-5">
									{catalogIntro ? (
										<div className="provider-catalog-intro rounded-xl bg-gray-50 p-4">
											<h3 className="provider-section-title shrink-0 text-xs font-medium text-gray-500">
												<InformationCircleIcon className="h-4 w-4" aria-hidden />
												{t("catalogIntro")}
											</h3>
											<p
												tabIndex={0}
												className="mt-2 max-h-40 overflow-y-auto overscroll-contain whitespace-pre-wrap break-words text-sm leading-6 text-gray-700 outline-none focus-visible:ring-2 focus-visible:ring-gray-200 md:max-h-32"
											>
												{catalogIntro}
											</p>
										</div>
									) : null}
									<div className="provider-note shrink-0">
										<label
											htmlFor={`${tabsId}-note`}
											className="provider-section-title mb-3 text-xs font-medium text-gray-700"
										>
											<ChatBubbleLeftEllipsisIcon className="h-4 w-4" aria-hidden />{t("note")}
										</label>
										<textarea
											id={`${tabsId}-note`}
											rows={4}
											value={formData.note}
											onChange={(e) =>
												onFormChange({ ...formData, note: e.target.value })
											}
											className="block h-32 max-h-32 w-full resize-none overflow-y-auto overscroll-contain rounded-lg border border-gray-200 bg-white p-3 text-sm leading-6 outline-none focus:border-gray-500 focus:ring-2 focus:ring-gray-500/10"
											placeholder={t("notePlaceholder")}
											autoComplete="off"
										/>
									</div>
								</div>
							</div>
						</section>

						<section
							hidden={activeTab !== "endpoints"}
							role="tabpanel"
							id={`${tabsId}-endpoints-panel`}
							aria-labelledby={`${tabsId}-endpoints`}
						>
							{showEndpointsJson ? (
								<ProviderEndpointsJsonPreview form={formData} />
							) : (
								<div className="space-y-4 pb-5">
									<p className="text-sm text-gray-600">{t("callEndpoints")}</p>
									{needsEndpoint && !invalidEndpoint && <p role="status" className="text-sm text-amber-800">{tSupplier("address")}</p>}
									<fieldset className="flex min-w-0 flex-wrap gap-2">
										<legend className="sr-only">{t("endpointsTabsAria")}</legend>
										{PROTOCOL_TABS.map(({ key, labelKey }) => (
											<label key={key} className="inline-flex cursor-pointer items-center gap-2 rounded-lg border bg-white px-3 py-2 text-sm has-checked:border-slate-500">
												<input type="checkbox" checked={enabled(key)} disabled={!canWrite || busy}
													onChange={event => changeEndpoint(key, { ...formData[key], enabled: event.target.checked })} />
												{t(labelKey)}
											</label>
										))}
									</fieldset>
									{PROTOCOL_TABS.filter(({ key }) => enabled(key)).map(({ key, labelKey }) => (
										<fieldset key={key} className="min-w-0" disabled={!canWrite || busy}>
											<legend className="mb-2 inline-flex items-center gap-2 text-sm font-medium">
												<span className="h-4 w-4" aria-hidden><ProviderProtocolIcon protocol={key} /></span>
												{t(labelKey)}
											</legend>
											<ProtocolFields protocol={key} form={formData[key]} onChange={next => changeEndpoint(key, next)} />
											{incomplete(key) && <p role="status" className="mt-1 text-xs text-amber-800">{tSupplier("address")}</p>}
										</fieldset>
									))}
								</div>
							)}
						</section>

						<section
							hidden={activeTab !== "params"}
							role="tabpanel"
							id={`${tabsId}-params-panel`}
							aria-labelledby={`${tabsId}-params`}
						>
							<p className="mb-4 text-xs leading-5 text-gray-500">
								{t("paramsSettingsHint")}
							</p>
							<div className="grid items-start gap-5 md:grid-cols-[160px_minmax(0,1fr)]">
								<div
									className="provider-endpoint-tabs flex flex-wrap gap-1 rounded-xl bg-gray-50 p-2 md:flex-col"
									role="tablist"
									aria-label={t("paramsTabsAria")}
								>
									{PROTOCOL_TABS.map(({ key, labelKey }) => {
										const selected = paramsTab === key;
										const entry = formData.customParams[key];
										const configured = Boolean(
											entry && (entry.headers.length > 0 || entry.bodyText.trim())
										);
										return (
											<button
												key={key}
												type="button"
												role="tab"
												id={`provider-params-tab-${key}`}
												aria-selected={selected}
												aria-controls={`provider-params-panel-${key}`}
												aria-label={t(labelKey)}
												onClick={() => setParamsTab(key)}
												onKeyDown={navigateTabs}
												tabIndex={selected ? 0 : -1}
												className={`inline-flex items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-500 ${
													selected
														? "bg-white text-gray-900 shadow-sm ring-1 ring-gray-200"
														: "text-gray-600 hover:bg-white/70 hover:text-gray-900"
												}`}
											>
												<span className="h-4 w-4 shrink-0" aria-hidden>
													<ProviderProtocolIcon protocol={key} />
												</span>
												{t(labelKey)}
												{configured ? (
													<span
														className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500"
														title={t("configured")}
														aria-label={t("configured")}
													/>
												) : null}
											</button>
										);
									})}
								</div>
								<div
									key={paramsTab}
									className="min-w-0"
									role="tabpanel"
									id={`provider-params-panel-${paramsTab}`}
									aria-labelledby={`provider-params-tab-${paramsTab}`}
								>
									<CustomParamsFields
										protocol={paramsTab}
										form={formData.customParams[paramsTab] ?? EMPTY_PROTOCOL_CUSTOM_PARAMS_FORM}
										onChange={(next) =>
											onFormChange({
												...formData,
												customParams: { ...formData.customParams, [paramsTab]: next },
											})
										}
									/>
								</div>
							</div>
						</section>

						{editingProvider && (
							<section hidden={!managingResources} role="tabpanel"
								id={`${tabsId}-supplier-panel`} aria-labelledby={`${tabsId}-${activeTab === "mappings" ? "mappings" : "supplier"}`}>
								{unsavedEndpoints && <div className="mb-4 flex flex-wrap items-center gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
									<p role="status" className="min-w-0 flex-1 basis-52">{tSupplier("unsavedEndpoints")}</p>
									<button type="button" className="rounded-md border border-amber-300 bg-white px-3 py-2 text-xs"
										disabled={busy || !canWrite} onClick={() => {
											if (invalidEndpoint) { setActiveTab("endpoints"); setShowEndpointsJson(false); }
											else void saveProvider(true);
										}}>{tSupplier(invalidEndpoint ? "fixEndpoints" : "saveEndpointsAndContinue")}</button>
								</div>}
								<fieldset className="min-w-0" disabled={isSaving || Boolean(unsavedEndpoints && canWrite)}>
								<SupplierResources keyManager onDraftChange={setSupplierDraft} onOpenKeys={() => setActiveTab("supplier")}
									canReadRoutes={canReadRoutes} key={editingProvider.id} siteId={editingProvider.id} endpoints={editingProvider.endpoints} providerVersion={editingProvider.version}
									initialAccount={initialAccount}
									initialResource={initialResource}
									visible={managingResources} mapping={activeTab === "mappings"}
									onOpenMapping={() => setActiveTab("mappings")} canWrite={canWrite} setBusy={busy => {
										setSupplierBusy(busy);
										if (!busy) void onRoutesChanged();
									}} />
								</fieldset>
							</section>
						)}
						{editingProvider ? (
							<section
								hidden={activeTab !== "routes"}
								role="tabpanel"
								id={`${tabsId}-routes-panel`}
								aria-labelledby={`${tabsId}-routes`}
							>
								<ProviderRelatedRoutes
									key={editingProvider.id}
									state={routesState}
									canReadRoutes={canReadRoutes}
									disabled={busy || !permissions.includes("routes.write")}
								/>
							</section>
						) : null}
					</div>
				</div>

				<div className="provider-dialog-footer flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-gray-200 bg-gray-50 px-5 py-4 sm:px-7">
					<div className="flex flex-wrap items-center gap-2">
						{!managingResources && editingProvider && canWrite &&
							(deleteDisabledReason ? (
								<InfoHintPopover
									label={t("deleteProvider")}
									disabledTrigger={deleteButton}
									openOnHover
									openOnFocus
									portal
									align="start"
								>
									<p className="leading-5">{deleteDisabledReason}</p>
								</InfoHintPopover>
							) : (
								deleteButton
							))}
					</div>
					<div className="ml-auto flex flex-wrap justify-end gap-2">
						<button
							type="button"
							onClick={() => {
								void closeDialog();
							}}
							className="rounded-md border border-gray-300 px-4 py-2 text-gray-700 hover:bg-gray-50"
							disabled={busy}
						>
							{tCommon(managingResources ? "close" : "cancel")}
						</button>
						{!managingResources && editingProvider && canWrite && (
							<button
								type="button"
								onClick={async () => {
									if (!await canDiscardDrafts()) return;
									setSupplierDraft(false);
									setProviderDraft(false);
									setActiveTab("basic");
									setEndpointDraft(false);
									setParamsTab(initialParamsTab(providerCustomParamsToFormData(editingProvider)));
									setShowEndpointsJson(false);
									onDuplicate(editingProvider);
								}}
								disabled={busy}
								className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
							>
								<DocumentDuplicateIcon className="h-4 w-4" aria-hidden />
								{tCommon("duplicate")}
							</button>
						)}
						{!managingResources && canWrite && <button
							type="button"
							onClick={() => {
								if (needsEndpoint || invalidEndpoint) {
									setActiveTab("endpoints");
									setShowEndpointsJson(false);
								} else void saveProvider();
							}}
							disabled={busy || (activeTab === "endpoints" && (invalidEndpoint || needsEndpoint))}
							className="rounded-md admin-primary px-4 py-2 text-white hover:bg-gray-800 disabled:cursor-not-allowed disabled:opacity-50"
						>
							{isSaving
								? tCommon("saving")
								: (needsEndpoint || invalidEndpoint) && activeTab !== "endpoints"
								? t("endpointSettings")
								: editingProvider
								? tCommon("save")
								: tCommon("create")}
						</button>}
					</div>
				</div>
			</div>
		</div>
	);
}
