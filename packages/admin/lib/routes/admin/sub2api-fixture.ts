import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

// Wei-Shaw/sub2api v0.2.32 user endpoints. The Key payload deliberately includes a secret.
export async function sub2ApiFixture() {
	const tokens = [randomUUID(), randomUUID()];
	const discarded = randomUUID();
	const calls: string[] = [];
	const login = { email: 'member@example.test', password: randomUUID(), temp: randomUUID(), code: String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0') };
	const state = { fault: '', retired: false, onlyFirst: false, inventories: 0, balance: 12.5 };
	const rotation = { refresh: randomUUID(), count: 0, subject: 1, after: '' };
	const server = createServer((req, res) => {
		const subject = tokens.findIndex(token => req.headers.authorization === 'Bearer ' + token) + 1;
		const url = new URL(req.url!, 'http://localhost');
		calls.push(req.method + ' ' + url.pathname + url.search);
		const { fault, retired } = state;
		function reply(data: unknown) {
			res.setHeader('Content-Type', 'application/json');
			res.end(JSON.stringify({ data, code: fault === 'business' ? 1 : 0, message: discarded }));
		}
		if (url.pathname === '/panel/api/v1/auth/login' || url.pathname === '/panel/api/v1/auth/login/2fa') {
			let body = '';
			req.on('data', chunk => { body += chunk; });
			req.on('end', () => {
				const fields = JSON.parse(body);
				function reject(status: number, reason: string) {
					res.writeHead(status).end(JSON.stringify({ code: status, reason, message: discarded }));
				}
				if (req.method !== 'POST' || req.headers.authorization || Object.keys(fields).length !== 2) return reject(400, 'INVALID');
				if (fault === 'captcha') return reject(400, 'TURNSTILE_VERIFICATION_FAILED');
				if (fault === 'inactive') return reject(403, 'USER_NOT_ACTIVE');
				if (fault === 'forbidden') return reject(403, 'BACKEND_MODE_ADMIN_ONLY');
				if (fault === 'throttled') return reject(429, 'RATE_LIMITED');
				if (fault === 'unsupported') return reject(404, 'UNSUPPORTED');
				if (url.pathname.endsWith('/2fa')) {
					if (fields.temp_token !== login.temp || fields.totp_code !== login.code) return reject(400, 'INVALID_CODE');
					login.temp = randomUUID();
				} else {
					if (fields.email !== login.email || fields.password !== login.password) return reject(401, 'INVALID_CREDENTIALS');
					if (fault === '2fa') return reply({ requires_2fa: true, temp_token: login.temp });
				}
				reply({ access_token: tokens[rotation.subject - 1], refresh_token: fault === 'single' || fault === 'singleShort' ? undefined : rotation.refresh,
					user: { id: fault === 'mismatch' ? 2 : rotation.subject }, expires_in: 3600 });
			});
			return;
		}
		if (url.pathname === '/panel/api/v1/auth/refresh') {
			rotation.count++;
			let body = '';
			req.on('data', chunk => { body += chunk; });
			req.on('end', () => {
				if (fault === 'refreshExpired') return res.writeHead(401).end(JSON.stringify({ code: 401, reason: 'REFRESH_TOKEN_EXPIRED' }));
				if (req.method !== 'POST' || req.headers.authorization || Object.keys(JSON.parse(body)).length !== 1 ||
					fault !== 'expired' || JSON.parse(body).refresh_token !== rotation.refresh) return res.writeHead(401).end();
				state.fault = rotation.after;
				rotation.refresh = randomUUID();
				const index = rotation.subject - 1;
				tokens[index] = randomUUID();
				reply({ access_token: tokens[index], refresh_token: rotation.refresh, expires_in: 3600 });
			});
			return;
		}
		if (fault === 'unsupported') return res.writeHead(405).end();
		if (fault === 'expired' || fault === 'refreshExpired') return res.writeHead(401).end();
		if (url.pathname === '/panel/v1/models' && subject) return res.end(JSON.stringify({ data: [{ id: 'visible' }] }));
		if (url.pathname === '/panel/v1/usage' && subject) {
			const usage = { mode: 'unrestricted', isValid: true, unit: 'USD' };
			if (fault === 'unrestricted') return res.end(JSON.stringify(usage));
			if (fault === 'wallet') return res.end(JSON.stringify({ ...usage, balance: 15, remaining: 15 }));
			if (fault === 'plan') return res.end(JSON.stringify({ ...usage, remaining: 0, planName: 'Basic',
				subscription: { expires_at: '2027-02-01T00:00:00Z' } }));
			return res.end(JSON.stringify({ mode: 'quota_limited', quota: { remaining: 0, unit: 'USD' } }));
		}
		if (!subject || fault === 'access') return res.writeHead(401).end(discarded);
		if (fault === 'timeout') return;
		if (fault === 'temporary401' && url.pathname.endsWith('/groups/available')) return res.writeHead(401).end();
		if (fault === 'temporary503') return res.writeHead(503).end();
		if (fault === 'offline') return req.socket.destroy();
		if (fault === 'inventoryTimeout' && url.pathname.endsWith('/settings/public')) return;
		if (fault === 'retry') {
			state.fault = '';
			return res.writeHead(429).end();
		}
		const noGroups = fault === 'closedEmpty' || fault === 'noGroups' || (fault === 'groupDrift' && state.inventories % 2 === 0);
		const groups = Array.from({ length: state.onlyFirst ? 1 : 12 }, (_, i) => ({
			id: i + 1, name: 'Team ' + String(i + 1).padStart(2, '0'), status: 'active', platform: i === 0 ? 'composite' : 'openai',
			rate_multiplier: 1.5, subscription_type: 'standard', peak_rate_enabled: true, peak_rate_multiplier: 2,
			peak_start: '09:00', peak_end: '18:00', image_rate_independent: true, image_rate_multiplier: 3,
			video_rate_independent: false,
		})).filter(group => !noGroups && (!retired || group.id !== 1));
		switch (url.pathname) {
			case '/panel/api/v1/subscriptions/summary':
				if (fault === 'missingPlan') return reply({ active_count: 0, subscriptions: [] });
				if (fault === 'summaryFailure') return res.writeHead(503).end();
				if (fault === 'summaryMissing') return reply({ active_count: 1 });
				if (fault === 'summaryPartial') return reply({ active_count: 1, subscriptions: [{ id: 5, group_name: 'Plan', daily_limit_usd: 5 }] });
				return reply({ active_count: 1, subscriptions: [{ id: 5, group_name: 'Plan', daily_used_usd: 5,
					daily_limit_usd: fault === 'missingLimit' ? undefined : 5,
					expires_at: fault === 'missingExpiry' ? undefined : '2027-01-01T00:00:00Z' }] });
			case '/panel/api/v1/user/profile':
				return reply({ id: subject, status: fault === 'revoked' ? 'disabled' : 'active', balance: state.balance * subject, frozen_balance: 2, email: discarded });
			case '/panel/api/v1/settings/public':
				state.inventories++;
				return reply({ version: fault === 'storage' ? '\ud800' : 'v0.2.32', available_channels_enabled: !['disabled', 'closedEmpty'].includes(fault) });
			case '/panel/api/v1/groups/available': return reply(groups);
			case '/panel/api/v1/groups/rates': return reply(fault === 'rates' ? null : noGroups || retired ? {} : { 1: subject - 1 });
			case '/panel/api/v1/channels/available': {
				// v0.2.32 filters inaccessible groups before expanding composite groups across platforms.
				if (fault === 'noCatalog') return reply([]);
				const channels = [];
				const ordinary = groups.filter(group => group.platform === 'openai');
				const composite = groups.filter(group => group.platform === 'composite');
				const models = [{ name: 'text-' + subject }, ...(!retired ? [{ name: 'old' }] : [])];
				if (ordinary.length && fault !== 'missingOrdinary') {
					channels.push({ platforms: [{ platform: 'openai', groups: ordinary, supported_models: fault === 'emptyModels' ? [] : models }] });
				}
				if (composite.length && fault !== 'partial') {
					const platforms = fault === 'platform' ? ['openai'] : ['anthropic', 'openai'];
					channels.push({ platforms: platforms.map(platform => ({ platform, groups: composite, supported_models: models })) });
				}
				return reply(channels);
			}
			case '/panel/api/v1/keys': {
				const page = Number(url.searchParams.get('page'));
				const total = noGroups ? 0 : state.onlyFirst ? 2 : retired ? 99 : 101;
				const items = Array.from({ length: total }, (_, index) => {
					const id = index + (retired ? 3 : 1);
					return { id, name: 'Key ' + id, user_id: fault === 'owner' ? subject + 1 : subject, key: discarded,
						status: 'active', group_id: id === 3 ? null : id <= 2 ? 1 : 2, expires_at: null,
						quota: id === 1 ? 0 : 100, quota_used: fault === 'quota' ? undefined : 2 };
				}).slice((page - 1) * 100, page * 100);
				if (page === 2 && (fault === 'short' || fault === 'singleShort')) items.pop();
				if (page === 2 && fault === 'duplicate') items[0].id = 1;
				if (page === 2 && fault === 'drift' && state.inventories % 2 === 0) items[0].group_id = 1;
				return reply({ items, page, page_size: 100, total, pages: fault === 'pages' ? 3 : Math.max(1, Math.ceil(total / 100)) });
			}
			default: return res.writeHead(404).end();
		}
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('No loopback listener');
	return { base: 'http://127.0.0.1:' + address.port + '/panel', tokens, discarded, state, calls, rotation, login,
		close() { server.closeAllConnections(); server.close(); } };
}
