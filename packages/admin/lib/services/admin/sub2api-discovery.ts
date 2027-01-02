import {
	discoveryClient, DiscoveryError, sub2AuthError, identifier, label, numeric, readKeyPages, record,
	type DiscoveryItem, type DiscoveryRead, type DiscoverySnapshot,
} from './discovery-client';

function list(value: unknown, scope: string): unknown[] {
	if (!Array.isArray(value)) throw new DiscoveryError(scope);
	return value;
}

function nonnegative(value: unknown, scope: string) {
	const result = numeric(value, scope);
	if (result < 0) throw new DiscoveryError(scope);
	return result;
}

function key(raw: unknown, scope: string, subject: string, visible: Set<string>): DiscoveryItem {
	const data = record(raw, scope);
	if (identifier(data.user_id, scope + '.user_id') !== subject) throw new DiscoveryError(scope, 'identity');
	const group = data.group_id === null ? null : identifier(data.group_id, scope + '.group_id');
	const status = label(data.status, scope + '.status');
	if (!['active', 'disabled', 'expired', 'quota_exhausted'].includes(status)) throw new DiscoveryError(scope + '.status');
	let expires = -1;
	if (data.expires_at !== null) {
		const timestamp = label(data.expires_at, scope + '.expires_at');
		expires = Date.parse(timestamp) / 1000;
		if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(timestamp) || !Number.isFinite(expires) || expires < 0) {
			throw new DiscoveryError(scope + '.expires_at');
		}
	}
	const quota = nonnegative(data.quota, scope + '.quota');
	const used = nonnegative(data.quota_used, scope + '.quota_used');
	return { kind: 'key', external_id: identifier(data.id, scope + '.id'), group_key: group, scope: '', metadata: {
		name: label(data.name, scope + '.name', true), status, expires, quota, used, unit: 'USD', unlimited: quota === 0,
		remaining: quota === 0 ? null : quota - used, bindingVisible: group !== null && visible.has(group),
	} };
}

function group(raw: unknown, rates: Record<string, unknown>, channels: boolean): DiscoveryItem {
	const data = record(raw, 'groups');
	const id = identifier(data.id, 'groups.id');
	const scope = 'groups.' + id;
	if (data.status !== 'active') throw new DiscoveryError(scope + '.status');
	const baseRatio = nonnegative(data.rate_multiplier, scope + '.rate_multiplier');
	const personal = Object.hasOwn(rates, id);
	const metadata: Record<string, unknown> = {
		name: label(data.name, scope + '.name'), platform: label(data.platform, scope + '.platform'), status: data.status,
		subscription: label(data.subscription_type, scope + '.subscription_type'), baseRatio,
		ratio: personal ? nonnegative(rates[id], 'rates.' + id) : baseRatio,
		ratioSource: personal ? '/api/v1/groups/rates' : '/api/v1/groups/available.rate_multiplier',
		modelSource: '/api/v1/channels/available', modelCount: null, modelState: channels ? 'unknown' : 'unsupported',
	};
	for (const kind of ['peak', 'image', 'video']) {
		const flag = kind === 'peak' ? 'peak_rate_enabled' : kind + '_rate_independent';
		if (typeof data[flag] !== 'boolean') throw new DiscoveryError(scope + '.' + flag);
		if (data[flag]) metadata[kind] = nonnegative(data[kind + '_rate_multiplier'], scope + '.' + kind + '_rate_multiplier');
	}
	if (data.peak_rate_enabled) {
		metadata.start = label(data.peak_start, scope + '.peak_start');
		metadata.end = label(data.peak_end, scope + '.peak_end');
	}
	return { kind: 'group', external_id: id, group_key: id, scope: '', metadata };
}

function catalog(raw: unknown, groups: Map<string, DiscoveryItem>) {
	const models = new Map<string, DiscoveryItem>();
	const scopes = new Map<string, Set<string>>();
	let pairs = 0;
	for (const channel of list(raw, 'channels')) {
		for (const section of list(record(channel, 'channels').platforms, 'channels.platforms')) {
			const data = record(section, 'channels.platforms');
			const platform = label(data.platform, 'channels.platform');
			const names = list(data.supported_models, 'channels.supported_models').map(model =>
				label(record(model, 'channels.model').name, 'channels.model.name'));
			for (const entry of list(data.groups, 'channels.groups')) {
				const id = identifier(record(entry, 'channels.group').id, 'channels.group.id');
				const item = groups.get(id);
				if (!item) continue;
				const scope = JSON.stringify([id, platform]);
				// An explicit empty supported_models covers this partition just like a populated array.
				if (!scopes.has(id)) scopes.set(id, new Set());
				scopes.get(id)!.add(scope);
				item.metadata.modelState = 'visible';
				item.metadata.modelCount ??= 0;
				for (const name of names) {
					if (++pairs > 50000) throw new DiscoveryError('channels', 'limit');
					const identity = scope + ':' + name;
					if (models.has(identity)) continue;
					models.set(identity, { kind: 'model', external_id: name, scope, group_key: id,
						metadata: { platform, source: '/api/v1/channels/available' } });
					item.metadata.modelCount = Number(item.metadata.modelCount) + 1;
				}
			}
		}
	}
	for (const [id, partitions] of scopes) groups.get(id)!.metadata.modelScopes = [...partitions].sort();
	return [...models.keys()].sort().map(identity => models.get(identity)!);
}

async function subscriptions(read: DiscoveryRead) {
	const path = '/subscriptions/summary';
	try {
		const summary = record(await read(path, 'subscriptions'), 'subscriptions');
		const entries = list(summary.subscriptions, 'subscriptions');
		if (entries.length !== summary.active_count || entries.length > 256) throw new DiscoveryError('subscriptions', 'drift');
		return entries.map(entry => {
			const item = record(entry, 'subscription');
			const id = identifier(item.id, 'subscription.id');
			const name = label(item.group_name, 'subscription.group_name', true);
			const expires = item.expires_at == null ? null : label(item.expires_at, 'subscription.expires_at');
			if (expires && !Number.isFinite(Date.parse(expires))) throw new DiscoveryError('subscription.expires_at');
			const periods = ['daily', 'weekly', 'monthly'].flatMap(period => {
				const limit = item[period + '_limit_usd'];
				const used = item[period + '_used_usd'];
				if (limit == null) return [];
				const remaining = used == null ? null : nonnegative(limit, 'limit') - nonnegative(used, 'used');
				return [{ period, remaining }];
			});
			return { id, name, expires, periods };
		});
	} catch (error) {
		if (error instanceof DiscoveryError && error.code === 'unsupported') return null;
		throw error;
	}
}

export type Sub2Login = { email: string; password: string } | { temp_token: string; totp_code: string };

export async function loginSub2Api(base: string, login: Sub2Login) {
	const second = 'totp_code' in login;
	const scope = second ? 'login2fa' : 'login';
	const path = second ? '/api/v1/auth/login/2fa' : '/api/v1/auth/login';
	const result = await discoveryClient(base)(path, scope, login);
	if (typeof result.code !== 'number') throw new DiscoveryError(scope);
	if (result.code !== 0) throw sub2AuthError(scope, result.code, result.reason ?? result.error ?? result.message);
	const data = record(result.data, scope);
	if (data.requires_2fa === true) {
		if (second || !isSub2Token(data.temp_token)) throw new DiscoveryError(scope);
		return { challenge: data.temp_token };
	}
	const user = record(data.user, scope);
	const refresh = data.refresh_token ?? null;
	if (!isSub2Token(data.access_token) || (refresh !== null && !isSub2Token(refresh))) throw new DiscoveryError(scope);
	return { token: data.access_token, refresh, subject: identifier(user.id, scope) };
}

export function isSub2Token(value: unknown): value is string {
	return typeof value === 'string' && /^[!-~]{8,8192}$/.test(value);
}

export async function refreshSub2Api(base: string, refresh: string) {
	const result = await discoveryClient(base)('/api/v1/auth/refresh', 'refresh', { refresh_token: refresh });
	if (typeof result.code !== 'number') throw new DiscoveryError('refresh');
	if (result.code !== 0) throw sub2AuthError('refresh', result.code, result.reason ?? result.error ?? result.message);
	const data = record(result.data, 'refresh');
	const token = data.access_token;
	const rotated = data.refresh_token ?? refresh;
	if (!isSub2Token(token) || !isSub2Token(rotated)) {
		throw new DiscoveryError('refresh');
	}
	return { token, refresh: rotated };
}

export async function discoverSub2Api(base: string, token: string, expected: string | null): Promise<DiscoverySnapshot> {
	const get = discoveryClient(base + '/api/v1', token);
	const read: DiscoveryRead = async (path, scope) => {
		const result = await get(path, scope);
		if (typeof result.code !== 'number') throw new DiscoveryError(scope);
		if (result.code === 403) throw new DiscoveryError(scope, 'subForbidden');
		if (result.code !== 0) throw new DiscoveryError(scope, result.code === 401 ? 'access' : 'fetchFailed');
		return result.data;
	};
	async function profile() {
		const data = record(await read('/user/profile', 'profile'), 'profile');
		const subject = identifier(data.id, 'profile.id');
		if (expected && expected !== subject) throw new DiscoveryError('profile.id', 'identity');
		if (data.status === 'disabled' || data.status === 'banned') throw new DiscoveryError('profile.status', 'revoked');
		if (data.status !== 'active') throw new DiscoveryError('profile.status', 'access');
		return { subject, balance: { value: numeric(data.balance, 'profile.balance'), unit: 'USD',
			frozen: numeric(data.frozen_balance, 'profile.frozen_balance'), source: '/api/v1/user/profile.balance · Sub2API v0.2.32' } };
	}
	const first = await profile();
	async function inventory() {
		const settings = record(await read('/settings/public', 'settings'), 'settings');
		const version = label(settings.version, 'settings.version');
		const channels = settings.available_channels_enabled;
		if (typeof channels !== 'boolean') throw new DiscoveryError('settings.available_channels_enabled');
		const entries = list(await read('/groups/available', 'groups'), 'groups');
		if (entries.length > 256) throw new DiscoveryError('groups', 'limit');
		const rates = record(await read('/groups/rates', 'rates'), 'rates');
		const groups = new Map<string, DiscoveryItem>();
		for (const entry of entries) {
			const item = group(entry, rates, channels);
			if (groups.has(item.external_id)) throw new DiscoveryError('groups', 'drift');
			groups.set(item.external_id, item);
		}
		const models = catalog(channels ? await read('/channels/available', 'channels') : [], groups);
		const visible = new Set(groups.keys());
		const keys = await readKeyPages(read, 'sub2api', (raw, scope) => key(raw, scope, first.subject, visible));
		const items = [...[...visible].sort().map(id => groups.get(id)!), ...models, ...keys];
		return { version, channels, items };
	}
	const before = await inventory();
	const after = await inventory();
	const plans = await subscriptions(read);
	const last = await profile();
	if (first.subject !== last.subject) throw new DiscoveryError('profile.id', 'identity');
	if (before.version !== after.version || before.channels !== after.channels || before.items.length !== after.items.length) {
		throw new DiscoveryError('inventory', 'drift');
	}
	for (const [index, item] of after.items.entries()) {
		const prior = before.items[index];
		if (item.kind === 'key' && prior.kind === 'key') {
			prior.metadata.used = item.metadata.used;
			prior.metadata.remaining = item.metadata.remaining;
		}
		if (JSON.stringify(item) !== JSON.stringify(prior)) throw new DiscoveryError(item.kind + '[' + index + ']', 'drift');
	}
	const summary = { adapter: 'sub2api@v0.2.32', version: after.version, channels: after.channels, balance: last.balance, plans };
	const snapshot = { subject: last.subject, items: after.items, summary };
	if (JSON.stringify(snapshot).includes(JSON.stringify(token).slice(1, -1))) throw new DiscoveryError('inventory');
	return snapshot;
}
