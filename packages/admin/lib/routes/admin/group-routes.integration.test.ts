import { once } from "node:events";
import { createServer } from "node:http";
import type { TransactionSql } from "postgres";
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { createPostgresStorageContext } from "@octafuse/core";
import { createAdminApp } from "@/lib/admin-app";
import type { AdminPermission } from "@/lib/admin-principal";
import {
	blank,
	emptyRoute,
	matches,
	payload,
	type Draft,
	type Receipt,
} from "@/app/gateway/group-routes/editor";

const database = process.env.MOONLIGHT_TEST_DATABASE_URL;
test(
	"M4.1: atomic group routes, replay, legacy isolation and recovery",
	{ skip: !database },
	async (t) => {
		const storage = await createPostgresStorageContext(database!);
		const { client } = storage;
		assert.equal(client.driver, "postgres");
		const sql = client.raw;
		const app = createAdminApp();
		const site = randomUUID();
		const actor = "admin_key:" + site;
		const downstreamKey = randomUUID();
		const calls: string[] = [];
		const upstream = createServer(async (req, res) => {
			let body = "";
			for await (const chunk of req) body += chunk;
			calls.push(JSON.parse(body).model);
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					id: "mock",
					object: "chat.completion",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: "ok" },
							finish_reason: "stop",
						},
					],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				})
			);
		});
		t.after(() => {
			upstream.closeAllConnections();
			return new Promise<void>((resolve) => upstream.close(() => resolve()));
		});
		upstream.listen(0, "127.0.0.1");
		await once(upstream, "listening");
		const address = upstream.address();
		assert.ok(address && typeof address === "object");
		const endpoints = JSON.stringify({
			openai: { base: "http://127.0.0.1:" + address.port + "/v1" },
		});
		const price = JSON.stringify({
			tiers: [{ upto: null, input_price: 1, output_price: 1 }],
		});

		const [a, b, other, first, second, legacy] = Array.from({ length: 6 }, () =>
			randomUUID()
		);
		const request = (
			method: string,
			path: string,
			body?: unknown,
			permission: AdminPermission = method === "GET"
				? "routes.read"
				: "routes.write"
		) =>
			app.request(
				"/admin/moonlight/" + path,
				{
					method,
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				},
				{
					STORAGE_CONTEXT: storage,
					ADMIN_IDENTITY: {
						type: "api_key",
						id: actor,
						keyId: site,
						permissions: [permission],
					},
				}
			);
		async function read(id: string) {
			const res = await request("GET", "groups/" + id + "/routes");
			assert.equal(res.status, 200);
			return ((await res.json()) as { data: Draft }).data;
		}
		const ids: string[] = [legacy];
		t.after(async () => {
			try {
				await sql`DELETE FROM octafuse_gateway.api_key_request_logs WHERE user_id=${site}`;
				await sql`DELETE FROM octafuse_gateway.users WHERE id=${site}`;
				await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE id IN ${sql(
					ids
				)} OR name IN (${site},${site + "-2"})`;
				await sql`DELETE FROM octafuse_gateway.moonlight_resources WHERE supplier_account_id=${site}`;
				await sql`DELETE FROM octafuse_gateway.providers WHERE id=${site}`;
				await sql`DELETE FROM octafuse_gateway.moonlight_gateway_models WHERE id IN (${a},${b},${other})`;
				await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id=${actor}`;
			} finally {
				await sql.end();
			}
		});
		const secret = randomUUID();
		await sql`INSERT INTO octafuse_gateway.providers(id,name,kind,endpoints,api_key,status) VALUES(${site},${site},'openai',${endpoints},${secret},'active')`;
		await sql`INSERT INTO octafuse_gateway.moonlight_supplier_accounts(id,provider_id,name,account_kind) VALUES(${site},${site},'Studio','custom')`;
		for (const model of [a, b, other])
			await sql`INSERT INTO octafuse_gateway.moonlight_gateway_models(id,name,pricing_profile) VALUES(${model},${model},${price})`;
		for (const resource of [first, second]) {
			await sql`INSERT INTO octafuse_gateway.moonlight_resources(id,supplier_account_id,external_id,name,credential_ref) VALUES(${resource},${site},${resource},${resource},${site})`;
			for (const model of [a, b])
				await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings(id,resource_id,gateway_model_id,upstream_model_name,upstream_protocol) VALUES(${randomUUID()},${resource},${model},${
					model + resource
				},'openai')`;
		}
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups(id,name,selection_strategy) VALUES(${legacy},${legacy},'weighted')`;
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_group_resources(gateway_group_id,resource_id,weight,priority) VALUES(${legacy},${second},8,5)`;
		const old = await read(legacy);
		assert.equal(old.models.length, 2);
		assert.equal(old.models[0].targets[0].weight, 8);
		assert.equal(
			(await request("GET", "group-route-catalog", undefined, "providers.read"))
				.status,
			403
		);
		const catalog = await request("GET", "group-route-catalog");
		assert.equal(catalog.status, 200);
		const catalogText = await catalog.text();
		assert.ok(!catalogText.includes(secret));
		const mappings = JSON.parse(catalogText).data.mappings.filter(
			(m: { resource_id: string }) =>
				new Set<string>([first, second]).has(m.resource_id)
		);
		assert.equal(mappings.length, 4);
		assert.ok(
			mappings.every(
				(m: { endpoints: { source: string }[] }) =>
					m.endpoints[0].source === "protocol_default"
			)
		);
		const [mappedEndpoint] = await sql.unsafe(
			"SELECT id FROM octafuse_gateway.moonlight_resource_model_mappings WHERE resource_id=$1 AND gateway_model_id=$2",
			[first, a]
		);
		await sql.unsafe(
			"UPDATE octafuse_gateway.moonlight_resource_model_mappings SET capabilities=$1::jsonb WHERE id=$2",
			[
				JSON.stringify({
					endpoints: [
						{ protocol: "openai", operation: "chat" },
						{ protocol: "openai", operation: "responses" },
					],
				}),
				mappedEndpoint.id,
			]
		);
		const detailedCatalog = await request("GET", "group-route-catalog");
		const detailedRows = (
			(await detailedCatalog.json()) as {
				data: {
					mappings: {
						resource_id: string;
						gateway_model_id: string;
						endpoints: { source: string; operation: string; usable: boolean }[];
					}[];
				};
			}
		).data.mappings;
		const detailed = detailedRows.find(
			(m) => m.resource_id === first && m.gateway_model_id === a
		)!;
		assert.deepEqual(
			detailed.endpoints.map((e) => [e.source, e.operation, e.usable]),
			[
				["mapping_endpoints", "chat", true],
				["mapping_endpoints", "responses", true],
			]
		);
		const draft = blank();
		draft.name = site;
		draft.billing_multiplier = "0.8";
		draft.break_even_enabled = true;
		await sql`UPDATE octafuse_gateway.moonlight_resource_model_mappings SET upstream_pricing_profile = ${price} WHERE resource_id IN (${first}, ${second})`;
		const edge = (resource_id: string, priority: number) => ({
			resource_id,
			priority,
			weight: 2,
			enabled: true,
		});
		draft.models = [
			{
				...emptyRoute(a),
				sticky_enabled: true,
				sticky_idle_ttl_seconds: 50,
				prefer_request_protocol: false,
				tier_strategies: { 10: "weighted_random" },
				targets: [edge(first, 10), edge(second, 5)],
			},
			{
				...emptyRoute(b),
				allow_protocol_conversion: false,
				targets: [edge(second, 10), edge(first, 5)],
			},
			emptyRoute(other),
		];
		const body = payload(draft, randomUUID());
		const create = (data: unknown) => request("POST", "group-routes", data);
		assert.equal(
			(await request("POST", "group-routes", body, "routes.read")).status,
			403
		);
		assert.equal(
			(await create({ ...body, models: [...body.models, body.models[0]] }))
				.status,
			400
		);
		assert.equal(
			(
				await create({
					...body,
					models: [
						body.models[0],
						{ ...emptyRoute(other), targets: [edge(first, 1)] },
					],
				})
			).status,
			400
		);
		assert.equal(
			(
				await sql`SELECT id FROM octafuse_gateway.moonlight_gateway_groups WHERE name=${site}`
			).length,
			0
		);
		for (const invalid of [{ billing_multiplier: "-1" }, { billing_mode: "free" }, { break_even_enabled: 1 }]) {
			assert.equal((await create({ ...body, ...invalid })).status, 400);
		}
		const invalidOperation = await create({ ...body, request_id: randomUUID(), candidate_operations: [
			{ model_id: a, resource_id: first, operation: "images.edits" },
		] });
		assert.equal(invalidOperation.status, 400);
		assert.equal((await invalidOperation.json() as { code: string }).code, "group_route_save_rejected");
		const withCandidates = { ...body, candidate_operations: [
			{ model_id: a, resource_id: first, operation: "responses" },
			{ model_id: b, resource_id: second, operation: "chat" },
		] };
		const responses = await Promise.all([create(withCandidates), create(withCandidates)]);
		assert.deepEqual(
			responses.map((r) => r.status),
			[201, 201]
		);
		const [left, right] = await Promise.all(
			responses.map(async (r) => ((await r.json()) as { data: Receipt }).data)
		);
		assert.deepEqual(left, right);
		ids.push(left.id);
		const saved = await read(left.id);
		assert.equal(Number(saved.billing_multiplier), 0.8);
		assert.equal(saved.break_even_enabled, true);
		assert.ok(matches(saved, { body, receipt: left }));
		assert.equal((await create({ ...body, name: site + "-2" })).status, 409);
		const path = "groups/" + left.id + "/routes";
		const write = (d: Draft) => request("PUT", path, payload(d, randomUUID()));
		assert.equal((await request("PUT", path, body, "routes.read")).status, 403);

		const unpriced = randomUUID();
		await sql`INSERT INTO octafuse_gateway.moonlight_resources(id,supplier_account_id,external_id,name,credential_ref)
			VALUES(${unpriced},${site},${unpriced},${unpriced},${site})`;
		await sql`INSERT INTO octafuse_gateway.moonlight_resource_model_mappings(id,resource_id,gateway_model_id,upstream_model_name,upstream_protocol)
			VALUES(${randomUUID()},${unpriced},${a},${a + unpriced},'openai')`;
		const costGroup = randomUUID();
		ids.push(costGroup);
		await sql`INSERT INTO octafuse_gateway.moonlight_gateway_groups(id,name,billing_mode)
			VALUES(${costGroup},${costGroup},'upstream_cost')`;
		const decisions = [];
		for (const groupId of [left.id, costGroup]) {
			const current = await read(groupId);
			const { billing_mode, break_even_enabled, ...update } = payload(current, randomUUID());
			assert.ok(billing_mode === 'upstream_cost' || break_even_enabled);
			const route = current.models.find(model => model.gateway_model_id === a) ?? emptyRoute(a);
			const response = await request('PUT', 'groups/' + groupId + '/routes', {
				...update,
				models: [{ ...route, targets: [...route.targets, edge(unpriced, 1)] }],
				candidate_operations: [{ model_id: a, resource_id: unpriced, operation: 'chat' }],
			});
			const after = await read(groupId);
			decisions.push({ status: response.status, unchanged: JSON.stringify(after) === JSON.stringify(current) });
		}
		assert.deepEqual(decisions, [{ status: 400, unchanged: true }, { status: 400, unchanged: true }]);

		const { createProxyApp } = await import(
			new URL("../../../../proxy/src/app.ts", import.meta.url).href
		);
		await sql`INSERT INTO octafuse_gateway.users (id, email, budget_max) VALUES (${site}, ${
			site + "@example.test"
		}, 100)`;
		await sql`INSERT INTO octafuse_gateway.moonlight_user_group_authorizations (user_id, gateway_group_id) VALUES (${site}, ${left.id})`;
		await sql`INSERT INTO octafuse_gateway.api_keys (id, key, user_id, moonlight_enabled, moonlight_group_id) VALUES (${downstreamKey}, ${downstreamKey}, ${site}, TRUE, ${left.id})`;
		const proxy = createProxyApp(async () => storage);
		const headers = {
			Authorization: "Bearer " + downstreamKey,
			"content-type": "application/json",
		};
		function chat(app: typeof proxy, model: string) {
			return app.request("/v1/chat/completions", {
				method: "POST",
				headers,
				body: JSON.stringify({
					model,
					messages: [{ role: "user", content: "test" }],
				}),
			});
		}
		for (const [model, primary] of [
			[a, first],
			[b, second],
		]) {
			const res = await chat(proxy, model);
			assert.equal(res.status, 200, await res.text());
			assert.deepEqual(calls.splice(0), [model + primary]);
		}

		// Pin both readers after the key/group SELECT, then commit replacement topology.
		let arrived = 0;
		const ready = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const readerClient = {
			...client,
			raw: new Proxy(sql, {
				get(target, property, receiver) {
					if (property !== "begin")
						return Reflect.get(target, property, receiver);
					return (options: string | ((tx: TransactionSql) => unknown), read?: (tx: TransactionSql) => unknown) => {
						if (typeof options === 'function') return target.begin(options);
						if (!read) throw new Error('Reader transaction callback is required');
						return target.begin(options, (tx) =>
							read(
								new Proxy(tx, {
									apply(transaction, self, args) {
										const result = Reflect.apply(transaction, self, args);
										if (
											!Array.isArray(args[0]) ||
											!args[0].join("").includes("SELECT k.moonlight_enabled")
										)
											return result;
										return Promise.resolve(result).then(async (row) => {
											if (++arrived === 2) ready.resolve();
											await resume.promise;
											return row;
										});
									},
								})
							)
						);
					};
				},
			}),
		};
		const blocked = createProxyApp(async () => ({
			...storage,
			client: readerClient,
			repositories: { ...storage.repositories, client: readerClient },
		}));
		const inFlight = Promise.all([
			chat(blocked, a),
			blocked.request("/v1/models", { headers }),
		]);
		let barrierTimeout: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				ready.promise,
				new Promise<never>((_, reject) => {
					barrierTimeout = setTimeout(
						() => reject(new Error("Expected two pinned route snapshots")),
						5000
					);
				}),
			]);
			const next = {
				...saved,
				allow_protocol_conversion: false,
				models: saved.models.map((m) => ({ ...m, targets: [] })),
			};
			const updated = await write(next);
			assert.equal(updated.status, 200, await updated.text());
		} finally {
			clearTimeout(barrierTimeout);
			resume.resolve();
		}
		const [oldChat, oldList] = await inFlight;
		assert.equal(oldChat.status, 200, await oldChat.text());
		assert.deepEqual(calls.splice(0), [a + first]);
		assert.equal(oldList.status, 200);
		assert.ok(
			((await oldList.json()) as { data: { id: string }[] }).data.some(
				(model) => model.id === a
			)
		);
		const newChat = await chat(proxy, a);
		assert.ok(newChat.status >= 400);
		assert.deepEqual(calls, []);
		const newList = await proxy.request("/v1/models", { headers });
		assert.deepEqual(((await newList.json()) as { data: unknown[] }).data, []);
		const latest = await read(left.id);
		const changed = {
			...latest,
			enabled: false,
			models: saved.models.map((m) => ({ ...m, targets: [] })),
		};
		const concurrent = await Promise.all([write(changed), write(changed)]);
		assert.deepEqual(concurrent.map((r) => r.status).sort(), [200, 409]);
		const empty = await read(left.id);
		assert.equal(empty.enabled, false);
		assert.equal(empty.models.length, 3);
		assert.ok(empty.models.every((m) => !m.targets.length));
		assert.equal(
			(await write({ ...saved, policy_version: empty.policy_version })).status,
			200
		);
		assert.deepEqual(await read(legacy), old);
		await sql`DELETE FROM octafuse_gateway.moonlight_resources WHERE id IN (${first},${second})`;
		const removed = await read(left.id);
		assert.equal(removed.models.length, 3);
		assert.ok(removed.models.every((m) => !m.targets.length));
		assert.equal(
			removed.models.find((m) => m.gateway_model_id === a)
				?.sticky_idle_ttl_seconds,
			50
		);
		const logs =
			await sql`SELECT * FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id=${actor}`;
		assert.equal(logs.length, 4);
		assert.ok(!JSON.stringify(logs).includes(secret));
	}
);

test(
	"A17: transport interruption before and after commit",
	{ skip: !database },
	async (t) => {
		const storage = await createPostgresStorageContext(database!);
		assert.equal(storage.client.driver, "postgres");
		const sql = storage.client.raw;
		const app = createAdminApp();
		const name = "a17-" + randomUUID();
		const actor = "admin_key:" + randomUUID();
		const otherActor = "admin_key:" + randomUUID();
		t.after(async () => {
			try {
				await sql`DELETE FROM octafuse_gateway.moonlight_gateway_groups WHERE name = ${name}`;
				await sql`DELETE FROM octafuse_gateway.moonlight_admin_audit_logs WHERE actor_id IN (${actor}, ${otherActor})`;
			} finally {
				await sql.end();
			}
		});
		const send = (
			method: "POST" | "PUT" | "GET",
			path: string,
			body?: unknown,
			principal = actor
		) =>
			app.request(
				"/admin/moonlight/" + path,
				{
					method,
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				},
				{
					STORAGE_CONTEXT: storage,
					ADMIN_IDENTITY: {
						type: "api_key",
						id: principal,
						keyId: principal,
						permissions: [method === "GET" ? "routes.read" : "routes.write"],
					},
				}
			);
		const body = payload({ ...blank(), name }, randomUUID());
		const getCounts = async (groupId: string, requestId: string) => {
			const [row] = await sql`SELECT
			(SELECT count(*)::int FROM octafuse_gateway.moonlight_admin_audit_logs WHERE subject_id = ${groupId}) AS writes,
			(SELECT count(*)::int FROM octafuse_gateway.moonlight_group_route_receipts WHERE request_id = ${requestId}::uuid) AS receipts`;
			return { ...row };
		};
		async function interrupted(deliver?: () => Promise<unknown>) {
			if (deliver) await deliver();
			throw new TypeError("transport disconnected");
		}
		let receipt: Receipt;
		await t.test(
			"committed POST with lost response returns its original receipt once",
			async () => {
				await assert.rejects(
					interrupted(async () => {
						const res = await send("POST", "group-routes", body);
						assert.equal(res.status, 201);
						receipt = ((await res.json()) as { data: Receipt }).data;
					}),
					TypeError
				);
				const retry = await send("POST", "group-routes", body);
				assert.equal(retry.status, 201);
				assert.deepEqual(
					((await retry.json()) as { data: Receipt }).data,
					receipt
				);
				assert.deepEqual(await getCounts(receipt.id, body.request_id), {
					writes: 1,
					receipts: 1,
				});
				assert.equal(
					(
						await sql`SELECT id FROM octafuse_gateway.moonlight_gateway_groups WHERE name = ${name}`
					).length,
					1
				);
			}
		);
		await t.test(
			"undelivered PUT followed by a competing save returns a confirmed stale version",
			async () => {
				const path = "groups/" + receipt.id + "/routes";
				const lost = {
					...body,
					policy_version: receipt.policy_version,
					request_id: randomUUID(),
					description: "kept draft",
				};
				await assert.rejects(interrupted(), TypeError);
				const newer = {
					...lost,
					description: "current version",
					request_id: randomUUID(),
				};
				const advance = await send("PUT", path, newer, otherActor);
				assert.equal(advance.status, 200, await advance.text());
				const retry = await send("PUT", path, lost);
				assert.equal(retry.status, 409);
				assert.deepEqual(await retry.json(), {
					success: false,
					code: "group_route_version_conflict",
					request_id: lost.request_id,
					message:
						"Group configuration changed. Reload and compare your draft.",
				});
				assert.deepEqual(await getCounts(receipt.id, lost.request_id), {
					writes: 2,
					receipts: 0,
				});
				const read = await send("GET", path);
				const current = ((await read.json()) as { data: Draft }).data;
				assert.equal(current.description, newer.description);
				assert.equal(current.policy_version, receipt.policy_version + 1);
				const revised = {
					...lost,
					policy_version: current.policy_version,
					request_id: randomUUID(),
				};
				assert.equal((await send("PUT", path, revised)).status, 200);
				assert.deepEqual(await getCounts(receipt.id, revised.request_id), {
					writes: 3,
					receipts: 1,
				});
			}
		);
		await t.test(
			"undelivered POST followed by name collision returns a confirmed rejection",
			async () => {
				const lost = { ...body, request_id: randomUUID() };
				await assert.rejects(interrupted(), TypeError);
				const retry = await send("POST", "group-routes", lost);
				assert.equal(retry.status, 409);
				assert.deepEqual(await retry.json(), {
					success: false,
					code: "group_route_save_rejected",
					request_id: lost.request_id,
					message: "Group name already exists",
				});
				assert.deepEqual(await getCounts(receipt.id, lost.request_id), {
					writes: 3,
					receipts: 0,
				});
			}
		);
	}
);
