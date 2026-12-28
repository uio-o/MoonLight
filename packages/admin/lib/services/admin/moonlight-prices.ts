import { moonlightPricingUnit, type GatewayRepositories } from '@octafuse/core';
import type { CatalogEnv } from '@/lib/catalog/catalog-config';
import { fetchCatalog } from '@/lib/catalog/catalog-http';
import { loadModelCatalog, requireCurrentCatalog } from '@/lib/catalog/catalog-loader';
import { diffModelAgainstPreset } from '@/lib/model-sync-diff';
import { badRequest, conflict, notFound } from './errors';
import { readModelCatalogPricingConfig, resolveModelCatalogPricingProfile } from './models-service';
import { coerceModelPricingProfileInput } from './pricing-input';

function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('Missing or incompatible price data');
	return value as Record<string, unknown>;
}

function identifier(value: unknown) {
	if (typeof value !== 'string' || !value.trim() || value.length > 256) throw badRequest('Invalid model or provider ID');
	return value.trim();
}

async function modelsDev(provider: string, id: string) {
	const catalog = await fetchCatalog(new URL('https://models.dev/api.json'), 10000, null)
		.catch(() => { throw badRequest('models.dev unavailable'); });
	if (catalog.notModified) throw badRequest('Missing models.dev catalog');
	const models = record(record(record(catalog.payload)[provider]).models);
	const model = record(models[id]);
	if (model.id !== id) throw badRequest('Model ID mismatch');
	const cost = record(model.cost);
	const keys = ['input', 'output', 'cache_read', 'cache_write'];
	if (!('input' in cost && 'output' in cost) || Object.entries(cost).some(([key, value]) =>
		!keys.includes(key) || typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
		throw badRequest('Missing or unsupported models.dev pricing dimensions');
	}
	return { id, pricing: { usd: { tiers: [{ upto: null, input_price: cost.input, output_price: cost.output,
		cache_read_price: cost.cache_read, cache_write_price: cost.cache_write }] } } };
}

function pricingUnit(profile: string) {
	return moonlightPricingUnit(profile, true) ?? moonlightPricingUnit(profile, false);
}

export async function modelPrice(repos: GatewayRepositories, env: CatalogEnv, actor: string, input: unknown, action: 'preview' | 'apply') {
	const { client } = repos;
	if (client.driver !== 'postgres') throw badRequest('PostgreSQL required');
	const body = record(input);
	const modelId = identifier(body.model_id);
	const source = body.source;
	const provider = source === 'models.dev' ? identifier(body.provider) : null;
	const sourceId = source === 'manual' ? modelId : identifier(body.source_model_id ?? modelId);
	const { billing, rate } = await readModelCatalogPricingConfig(repos);
	let profile: string | null;
	let converted = false;
	if (source === 'manual') {
		profile = coerceModelPricingProfileInput(body.pricing_profile);
	} else {
		if (source !== 'octafuse' && source !== 'models.dev') throw badRequest('Invalid price source');
		const preset = provider ? await modelsDev(provider, sourceId) :
			requireCurrentCatalog(await loadModelCatalog(env)).find(row => row.id === sourceId);
		if (!preset) throw notFound('Catalog model not found');
		({ profile, converted } = resolveModelCatalogPricingProfile(preset, billing, rate));
	}
	const unit = profile && pricingUnit(profile);
	if (!unit) throw badRequest('Missing or incompatible pricing unit');
	const origin = { source, provider, source_model_id: sourceId, currency: billing, unit, converted };
	return client.raw.begin(async sql => {
		const [catalog] = await sql`SELECT pricing_profile FROM octafuse_gateway.models WHERE id = ${modelId} FOR SHARE`;
		const [model] = await sql`SELECT pricing_profile, price_source, updated_at::text AS version
			FROM octafuse_gateway.moonlight_gateway_models WHERE id = ${modelId} FOR UPDATE`;
		if (!model) throw notFound('Gateway model not found');
		const current = model.pricing_profile ?? catalog?.pricing_profile ?? null;
		if (current && pricingUnit(current) !== unit) throw badRequest('Incompatible pricing dimensions');
		const manual = model.pricing_profile != null && (!model.price_source || model.price_source.source === 'manual');
		const fields = diffModelAgainstPreset({ pricing_profile: current }, { pricing_profile: profile });
		const revision = JSON.stringify([modelId, model.version, current, origin, profile]);
		const preview = { model_id: modelId, current_source: model.price_source, manual, origin, fields, revision };
		if (action === 'preview' || body.selected !== true) return { ...preview, updated: false };
		if (revision !== body.revision) throw conflict('Price changed. Preview again');
		if (manual && source !== 'manual' && body.replace_manual !== true) throw conflict('Confirm manual price replacement');
		const [saved] = await sql`UPDATE octafuse_gateway.moonlight_gateway_models
			SET pricing_profile = ${profile}, updated_at = clock_timestamp(),
			price_source = ${JSON.stringify(origin)}::text::jsonb || jsonb_build_object('updated_at', clock_timestamp())
			WHERE id = ${modelId} RETURNING pricing_profile, price_source`;
		await sql`INSERT INTO octafuse_gateway.moonlight_admin_audit_logs
			(id, actor_id, action, subject_type, subject_id, before_state, after_state)
			VALUES (gen_random_uuid()::text, ${actor}, 'model_price', 'model', ${modelId},
				${JSON.stringify({ pricing_profile: current, price_source: model.price_source })}::text::jsonb, ${JSON.stringify(saved)}::text::jsonb)`;
		return { model_id: modelId, updated: true, ...saved };
	});
}
