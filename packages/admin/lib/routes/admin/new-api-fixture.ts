import { createServer } from 'node:http';
import { once } from 'node:events';

// Contract fixture for QuantumNous/new-api v1.0.0-rc.53. Synthetic PATs only.
export async function newApiFixture() {
	const tokens = [crypto.randomUUID(), crypto.randomUUID()];
	const discarded = crypto.randomUUID();
	const calls: string[] = [];
	const started = Promise.withResolvers<void>();
	const state = { fault: '', display: 'USD', retired: false, inventories: 0, modelNames: null as string[] | null, hold: null as Promise<void> | null };
	const modelCalls: { path: string; model: string }[] = [];
	const server = createServer(async (req, res) => {
		const id = tokens.findIndex(token => req.headers.authorization === 'Bearer ' + token) + 1;
		const url = new URL(req.url!, 'http://localhost');
		if (url.pathname.endsWith('/v1/chat/completions')) {
			let body = '';
			for await (const chunk of req) body += chunk;
			const model = String((JSON.parse(body) as { model?: unknown }).model ?? '');
			modelCalls.push({ path: url.pathname, model });
			res.setHeader('Content-Type', 'application/json');
			return res.end(JSON.stringify({ id: 'mock-chat', object: 'chat.completion', model,
				choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
		}
		calls.push(req.method + ' ' + url.pathname + url.search);
		const { fault, retired } = state;
		function reply(data: unknown) {
			res.setHeader('Content-Type', 'application/json');
			res.end(JSON.stringify({ data, success: fault !== 'business', message: discarded }));
		}
		if (!id || fault === 'access') return res.writeHead(403).end(discarded);
		if (fault === 'redirect') return res.writeHead(302, { Location: '/unexpected' }).end();
		if (fault === 'timeout') return;
		if (fault === 'retry') {
			state.fault = '';
			return res.writeHead(503).end();
		}
		switch (url.pathname) {
			case '/panel/api/user/self':
				if (state.hold) {
					started.resolve();
					await state.hold;
				}
				return reply({ id, status: 1, group: 'team / A', quota: 1000000 * id, email: discarded });
			case '/panel/api/status':
				return reply({ version: fault === 'storage' ? '\ud800' : 'v1.0.0-rc.53', quota_per_unit: 500000,
					quota_display_type: fault === 'unit' ? undefined : state.display, usd_exchange_rate: 7,
					custom_currency_exchange_rate: 3, custom_currency_symbol: 'pt' });
			case '/panel/api/user/self/groups':
				state.inventories++;
				return reply({ 'team / A': { ratio: fault === 'ratio' ? undefined : id - 1, desc: 'Team' },
					...(!retired && { auto: { ratio: 'auto', desc: 'Auto' } }) });
			case '/panel/api/user/models':
				if (fault === 'empty') return reply([]);
				if (fault === 'models') return reply(null);
				if (url.searchParams.get('group') === 'auto') return reply(state.modelNames ?? ['auto-model']);
				return reply(retired ? ['active'] : ['active', 'model-' + id, 'active']);
			case '/panel/api/token/': {
				const page = Number(url.searchParams.get('p'));
				const total = retired ? 100 : 101;
				const items = Array.from({ length: total }, (_, i) => ({
					id: 101 - i, user_id: fault === 'owner' ? id + 1 : id, name: 'Key ' + i, key: discarded,
					status: i % 4 + 1, expired_time: -1, remain_quota: 10, unlimited_quota: i % 2 === 0,
					group: i === 100 ? 'auto' : i ? 'team / A' : '', auto_groups: i === 100 ? ['team / A'] : null,
					model_limits_enabled: false, model_limits: '',
				})).slice((page - 1) * 100, page * 100);
				if (page === 2 && fault === 'short') items.pop();
				if (page === 2 && fault === 'duplicate') items[0].id = 101;
				if (page === 2 && fault === 'drift' && state.inventories % 2 === 0) items[0].group = 'team / A';
				return reply({ items, page: fault === 'page' ? 1 : page, page_size: 100,
					total: page === 2 && fault === 'total' ? 102 : total, total_is_lower_bound: fault === 'estimate' });
			}
			default: return res.writeHead(404).end();
		}
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('No loopback listener');
	return { base: 'http://127.0.0.1:' + address.port + '/panel', tokens, discarded, state, calls, modelCalls, waiting: started.promise,
		close() { server.closeAllConnections(); server.close(); } };
}
