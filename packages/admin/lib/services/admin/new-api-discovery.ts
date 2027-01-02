import {
	discoveryClient, DiscoveryError, identifier, label, numeric, record, readKeyPages,
	type DiscoveryItem, type DiscoverySnapshot,
} from './discovery-client';

// QuantumNous/new-api v1.0.0-rc.53. Never call the token reveal or inference endpoints.
type Read = (path: string, scope: string) => Promise<unknown>;

function balance(status: Record<string, unknown>, quota: number) {
	const display = label(status.quota_display_type, 'status.quota_display_type');
	const source = '/api/user/self.quota + /api/status';
	if (display === 'TOKENS') return { quota, value: quota, unit: display, source };
	if (!['USD', 'CNY', 'CUSTOM'].includes(display)) throw new DiscoveryError('status.quota_display_type', 'unsupported');
	const perUnit = numeric(status.quota_per_unit, 'status.quota_per_unit');
	if (perUnit <= 0) throw new DiscoveryError('status.quota_per_unit');
	const unit = display === 'CUSTOM' ? label(status.custom_currency_symbol, 'status.custom_currency_symbol') : display;
	const field = display === 'CNY' ? 'usd_exchange_rate' : 'custom_currency_exchange_rate';
	const rate = display === 'USD' ? 1 : numeric(status[field], 'status.' + field);
	if (rate <= 0) throw new DiscoveryError('status.' + field);
	return { quota, value: numeric(quota / perUnit * rate, 'balance'), unit, display, perUnit, rate, source };
}

function strings(value: unknown, scope: string) {
	if (!Array.isArray(value)) throw new DiscoveryError(scope);
	return [...new Set(value.map(entry => label(entry, scope)))].sort();
}

async function groups(read: Read, legacy: boolean) {
	const data = record(await read('/api/user/self/groups', 'groups'), 'groups');
	const items: DiscoveryItem[] = [];
	const names = Object.keys(data).sort();
	if (names.length > 256) throw new DiscoveryError('groups', 'limit');
	for (const name of names) {
		const group = label(name, 'groups.name');
		const scope = 'groups.' + group;
		const info = record(data[group], scope);
		const ratio = info.ratio === 'auto' || (legacy && info.ratio === '自动') ? 'auto' : numeric(info.ratio, scope + '.ratio');
		if (ratio !== 'auto' && ratio < 0) throw new DiscoveryError(scope + '.ratio');
		// v0.11.8 ignores ?group and returns the union across all groups.
		const models = legacy ? [] : strings(await read('/api/user/models?group=' + encodeURIComponent(group), scope + '.models'), scope + '.models');
		items.push({ kind: 'group', external_id: group, group_key: group, scope: '', metadata: {
			name: label(info.desc ?? '', scope + '.desc', true) || group, ratio, ratioSource: '/api/user/self/groups.ratio',
			modelSource: legacy ? null : '/api/user/models', modelState: legacy ? 'unsupported' : undefined, modelCount: models.length || null,
			// New API may return an empty list on query failure.
			modelScopes: models.length ? [group] : [],
		} });
		for (const model of models) {
			items.push({ kind: 'model', external_id: model, group_key: group, scope: group, metadata: {} });
		}
		if (items.length > 50000) throw new DiscoveryError(scope, 'limit');
	}
	return items;
}

// v0.11 has no override field. rc.53 also serializes an empty override as null.
function autoGroups(value: unknown, legacy: boolean) {
	if (value === null || (legacy && value === undefined)) return { autoGroups: [], autoGroupsState: 'known' };
	try {
		return { autoGroups: strings(value, 'auto_groups'), autoGroupsState: 'known' };
	} catch (error) {
		if (!(error instanceof DiscoveryError)) throw error;
		return { autoGroups: [], autoGroupsState: 'unknown' };
	}
}

function keyItem(raw: unknown, scope: string, subject: string, fallback: string, legacy: boolean): DiscoveryItem {
	const item = record(raw, scope);
	if (identifier(item.user_id, scope + '.user_id') !== subject) throw new DiscoveryError(scope + '.user_id', 'identity');
	const id = identifier(item.id, scope + '.id');
	const group = label(item.group, scope + '.group', true);
	const status = numeric(item.status, scope + '.status', true);
	if (![1, 2, 3, 4].includes(status)) throw new DiscoveryError(scope + '.status');
	const expires = numeric(item.expired_time, scope + '.expired_time', true);
	if (expires < -1 || expires > 8640000000000) throw new DiscoveryError(scope + '.expired_time');
	if (typeof item.unlimited_quota !== 'boolean') throw new DiscoveryError(scope + '.unlimited_quota');
	if (typeof item.model_limits_enabled !== 'boolean') throw new DiscoveryError(scope + '.model_limits_enabled');
	const limits = item.model_limits_enabled ? item.model_limits : item.model_limits ?? '';
	if (typeof limits !== 'string' || limits.includes('\0')) throw new DiscoveryError(scope + '.model_limits');
	return { kind: 'key', external_id: id, group_key: group || fallback, scope: '', metadata: {
		name: label(item.name, scope + '.name', true), status: ['active', 'disabled', 'expired', 'quota_exhausted'][status - 1],
		expires, inherited: !group,
		...autoGroups(item.auto_groups, legacy),
		remaining: numeric(item.remain_quota, scope + '.remain_quota', true), unlimited: item.unlimited_quota,
		modelLimitsEnabled: item.model_limits_enabled, modelLimits: limits,
	} };
}

// Some sites return HTTP 200 on failure. Only match known codes and exact legacy messages.
function businessFailure(scope: string, { code, message }: Record<string, unknown>) {
	if (code === 401 || ['AUTH_TOKEN_EXPIRED', 'AUTH_SESSION_REVOKED', 'AUTH_UNAUTHORIZED', 'AUTH_USER_DISABLED',
		'AUTH_USER_INVALID', 'ACCESS_TOKEN_EXPIRED', 'ACCESS_TOKEN_LEGACY_RETIRED'].some(value => value === code) ||
		message === '无权进行此操作，access token 无效' || message === 'Unauthorized, invalid access token' ||
		(scope === 'self' && message === '无权进行此操作，未登录且未提供 access token')) return new DiscoveryError(scope, 'access');
	if (code === 403 || ['AUTH_INSUFFICIENT_PRIVILEGE', 'AUTH_SESSION_REQUIRED', 'ACCESS_TOKEN_ROUTE_UNDECLARED',
		'ACCESS_TOKEN_SCOPE_DENIED'].some(value => value === code) || message === '无权进行此操作，权限不足' ||
		message === 'Unauthorized, insufficient privileges' || message === '无权进行此操作，未提供 New-Api-User' ||
		message === '无权进行此操作，New-Api-User 格式错误' || message === '无权进行此操作，New-Api-User 与登录用户不匹配') {
		return new DiscoveryError(scope, 'forbidden');
	}
	if (code === 404 || code === 405) return new DiscoveryError(scope, 'unsupported');
	if (code === 429) return new DiscoveryError(scope, 'throttled');
	return new DiscoveryError(scope, 'fetchFailed');
}

function newApiReader(base: string, token: string, legacyUserId?: string): Read {
	const get = discoveryClient(base, token, { userId: legacyUserId });
	return async (path, scope) => {
		const envelope = await get(path, scope);
		if (envelope.success === false) throw businessFailure(scope, envelope);
		if (envelope.success !== true) throw new DiscoveryError(scope);
		return envelope.data;
	};
}

async function readSelf(read: Read, expected: string | null) {
	const self = record(await read('/api/user/self', 'self'), 'self');
	const subject = identifier(self.id, 'self.id');
	if (expected && expected !== subject) throw new DiscoveryError('self.id', 'identity');
	if (numeric(self.status, 'self.status', true) !== 1) throw new DiscoveryError('self.status', 'access');
	return { self, subject };
}

export async function verifyNewApi(base: string, token: string, expected: string | null, legacyUserId?: string) {
	const { self, subject } = await readSelf(newApiReader(base, token, legacyUserId), expected);
	const name = self.username;
	const username = typeof name === 'string' && /^[\p{L}\p{N}_.-]{1,64}$/u.test(name) && !name.includes(token) ? name : null;
	return { subject, username };
}

export async function discoverNewApi(base: string, token: string, expected: string | null, legacyUserId?: string): Promise<DiscoverySnapshot> {
	const read = newApiReader(base, token, legacyUserId);
	async function profile() {
		const { self, subject } = await readSelf(read, expected);
		return { subject, group: label(self.group, 'self.group'), quota: numeric(self.quota, 'self.quota', true) };
	}
	const first = await profile();
	const status = record(await read('/api/status', 'status'), 'status');
	const version = label(status.version, 'status.version');
	const legacy = /^v?0\./.test(version);
	const inventory = async () => {
		const catalog = await groups(read, legacy);
		const tokens = await readKeyPages(read, 'new_api', (raw, scope) => keyItem(raw, scope, first.subject, first.group, legacy));
		const visible = new Set(catalog.filter(i => i.kind === 'group').map(i => i.external_id));
		for (const item of tokens) {
			// Tokens can outlive access to a group. Preserve the reported binding without granting access.
			item.metadata.bindingVisible = visible.has(item.group_key!);
		}
		return [...catalog, ...tokens];
	};
	// There is no snapshot cursor. Re-read membership and bindings before committing any removals.
	const before = await inventory();
	const items = await inventory();
	const last = await profile();
	if (first.subject !== last.subject || first.group !== last.group) throw new DiscoveryError('self', 'identity');
	if (items.length !== before.length) throw new DiscoveryError('inventory', 'drift');
	for (const [index, item] of items.entries()) {
		const prior = before[index];
		if (item.kind !== prior.kind || item.external_id !== prior.external_id || item.group_key !== prior.group_key ||
			item.metadata.ratio !== prior.metadata.ratio || item.metadata.status !== prior.metadata.status ||
			item.metadata.expires !== prior.metadata.expires || item.metadata.modelLimits !== prior.metadata.modelLimits ||
			item.metadata.modelLimitsEnabled !== prior.metadata.modelLimitsEnabled || item.metadata.inherited !== prior.metadata.inherited ||
			item.metadata.autoGroupsState !== prior.metadata.autoGroupsState ||
			JSON.stringify(item.metadata.autoGroups) !== JSON.stringify(prior.metadata.autoGroups)) {
			throw new DiscoveryError(item.kind + '.' + item.external_id, 'drift');
		}
	}
	const summary = { version, group: last.group, balance: balance(status, last.quota), adapter: legacy ? 'new_api@0.x' : 'new_api@v1.0.0-rc.53' };
	// Reject reflected credentials even in a nominally public field.
	if (JSON.stringify({ items, summary }).includes(JSON.stringify(token).slice(1, -1))) throw new DiscoveryError('inventory');
	return { subject: last.subject, items, summary };
}
