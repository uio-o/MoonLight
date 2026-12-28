import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

export const target = new URL(process.env.MOONLIGHT_TEST_DATABASE_URL ?? '');
assert.ok(['postgres:', 'postgresql:'].includes(target.protocol));
assert.ok(target.username, 'Use an explicit PostgreSQL test role');
assert.ok(['localhost', '127.0.0.1'].includes(target.hostname) && !target.search && !target.hash);
export const options = { max: 1, connection: { search_path: 'octafuse_gateway,public', timezone: 'UTC' } };

export const host = '127.0.0.1';
export async function listen(server: Server) {
	server.listen(0, host);
	await once(server, 'listening');
	const address = server.address();
	assert.ok(address && typeof address === 'object');
	return address.port;
}

export async function withServices(
	url: string,
	verify: (services: { admin: string; proxy: string; cookie: string }) => Promise<void>,
	adminEnv: Record<string, string> = {}
) {
	const username = 'recovery';
	const password = randomUUID();
	const children: ChildProcess[] = [];
	async function start(entry: string, health: string, extra: Record<string, string> = {}) {
		const probe = createServer();
		const port = await listen(probe);
		await new Promise<void>((resolve) => probe.close(() => resolve()));
		const base = 'http://' + host + ':' + port;
		const child = spawn(process.execPath, [entry], {
			env: {
				PATH: process.env.PATH,
				NODE_ENV: 'production',
				HOSTNAME: host,
				PORT: String(port),
				DATABASE_DRIVER: 'postgres',
				DATABASE_URL: url,
				...extra,
			},
			stdio: 'ignore',
		});
		children.push(child);
		await once(child, 'spawn');
		for (let attempt = 0; attempt < 100; attempt++) {
			assert.equal(child.exitCode, null, entry + ' exited. Check the standalone and Proxy builds.');
			const ready = await fetch(base + health, { signal: AbortSignal.timeout(1000) }).catch(() => null);
			await ready?.body?.cancel();
			if (ready?.ok) return base;
			await delay(150);
		}
		throw new Error(entry + ' failed readiness');
	}

	try {
		const admin = await start('packages/admin/.next/standalone/packages/admin/node-server.mjs', '/', {
			...adminEnv,
			ADMIN_USERNAME: username,
			ADMIN_PASSWORD: password,
		});
		const proxy = await start('scripts/smoke/moonlight-recovery-proxy.mjs', '/health');
		const login = await fetch(admin + '/api/auth/login', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ username, password }),
			signal: AbortSignal.timeout(10000),
		});
		assert.equal(login.status, 200, 'Admin login');
		const cookie = login.headers.getSetCookie().find((value) => value.startsWith('admin_session='));
		assert.ok(cookie);

		await verify({ admin, proxy, cookie: cookie.split(';')[0] });
	} finally {
		await Promise.all(
			children.map(async (child) => {
				if (!child.pid || child.exitCode !== null || child.signalCode) return;
				const exited = once(child, 'exit');
				child.kill('SIGTERM');
				const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
				await exited;
				clearTimeout(timer);
			})
		);
	}
}
