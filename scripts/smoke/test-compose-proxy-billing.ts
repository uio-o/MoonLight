import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import postgres from 'postgres';

const databaseUrl = process.env.DATABASE_URL;
const proxyUrl = process.env.GATEWAY_BASE_URL?.replace(/\/$/, '');
assert.ok(databaseUrl, 'DATABASE_URL is required for the isolated Compose database');
assert.ok(proxyUrl, 'GATEWAY_BASE_URL is required for the isolated Proxy container');
const sql = postgres(databaseUrl, { max: 1, connection: { search_path: 'octafuse_gateway,public', timezone: 'UTC' } });
const clientKey = 'sk-compose-gate-' + randomUUID();

try {
  await sql.begin(async (tx) => {
    await tx`INSERT INTO users (id,email,budget_max,wallet_granted,wallet_spent)
      VALUES ('compose-gate-buyer','<AETHER:EMAIL:XTZYELI6EHWHI2ED56TQ>',0,25,0)
      ON CONFLICT (id) DO UPDATE SET wallet_granted=25,wallet_spent=0`;
    await tx`INSERT INTO moonlight_gateway_groups (id,name,model_routing_enabled,billing_multiplier)
      VALUES ('compose-gate-group','Compose fixture',true,0.8)
      ON CONFLICT (id) DO UPDATE SET model_routing_enabled=true,billing_multiplier=0.8`;
    await tx`INSERT INTO moonlight_user_group_authorizations (user_id,gateway_group_id)
      VALUES ('compose-gate-buyer','compose-gate-group') ON CONFLICT DO NOTHING`;
    await tx`INSERT INTO api_keys (id,key,user_id,moonlight_enabled,moonlight_group_id,moonlight_model_access_mode,moonlight_model_ids)
      VALUES ('compose-gate-client',${clientKey},'compose-gate-buyer',true,'compose-gate-group','allowlist','["compose-gate-model"]')
      ON CONFLICT (id) DO UPDATE SET key=EXCLUDED.key,moonlight_enabled=true,
        moonlight_group_id=EXCLUDED.moonlight_group_id,moonlight_model_access_mode='allowlist',
        moonlight_model_ids='["compose-gate-model"]'`;
    await tx`INSERT INTO providers (id,name,endpoints,api_key)
      VALUES ('compose-gate-provider','Compose synthetic upstream',${JSON.stringify({ openai: { base: 'http://mock-upstream:18080/v1' } })},'synthetic-compose-upstream-key')
      ON CONFLICT (id) DO UPDATE SET endpoints=EXCLUDED.endpoints,api_key=EXCLUDED.api_key`;
    await tx`INSERT INTO moonlight_supplier_accounts (id,provider_id,name,account_kind)
      VALUES ('compose-gate-account','compose-gate-provider','Synthetic account','custom')
      ON CONFLICT (id) DO NOTHING`;
    await tx`INSERT INTO moonlight_supplier_wallets (account_id,unit,balance,basis)
      VALUES ('compose-gate-account','USD',10,'{"USD":10}'::jsonb)
      ON CONFLICT (account_id,unit) DO UPDATE SET balance=10,basis='{"USD":10}'::jsonb`;
    await tx`INSERT INTO moonlight_upstream_groups (id,supplier_account_id,external_id,name)
      VALUES ('compose-gate-upstream-group','compose-gate-account','compose-gate-upstream-group','Synthetic upstream')
      ON CONFLICT (id) DO NOTHING`;
    await tx`INSERT INTO moonlight_resources (id,supplier_account_id,upstream_group_id,external_id,name,resource_kind)
      VALUES ('compose-gate-resource','compose-gate-account','compose-gate-upstream-group','compose-gate-resource','Synthetic resource','api_key')
      ON CONFLICT (id) DO NOTHING`;
    await tx`INSERT INTO moonlight_resource_credentials (resource_id,api_key)
      VALUES ('compose-gate-resource','synthetic-compose-upstream-key')
      ON CONFLICT (resource_id) DO UPDATE SET api_key=EXCLUDED.api_key`;
    await tx`INSERT INTO moonlight_gateway_models (id,name,pricing_profile)
      VALUES ('compose-gate-model','compose-gate-model','{"tiers":[{"upto":null,"input_price":0,"output_price":200000}]}')
      ON CONFLICT (id) DO UPDATE SET pricing_profile=EXCLUDED.pricing_profile`;
    await tx`INSERT INTO moonlight_resource_model_mappings
      (id,resource_id,gateway_model_id,upstream_model_name,upstream_protocol,capabilities,upstream_pricing_profile)
      VALUES ('compose-gate-mapping','compose-gate-resource','compose-gate-model','synthetic-chat','openai',
        '{"upstream_operation":"chat"}','{"tiers":[{"upto":null,"input_price":0,"output_price":60000}]}')
      ON CONFLICT (id) DO UPDATE SET upstream_model_name=EXCLUDED.upstream_model_name,
        capabilities=EXCLUDED.capabilities,upstream_pricing_profile=EXCLUDED.upstream_pricing_profile`;
    await tx`INSERT INTO moonlight_group_models (gateway_group_id,gateway_model_id)
      VALUES ('compose-gate-group','compose-gate-model') ON CONFLICT DO NOTHING`;
    await tx`INSERT INTO moonlight_group_model_resources (gateway_group_id,gateway_model_id,resource_id,priority,position,weight)
      VALUES ('compose-gate-group','compose-gate-model','compose-gate-resource',10,0,1)
      ON CONFLICT DO NOTHING`;
  });

  const response = await fetch(proxyUrl + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${clientKey}` },
    body: JSON.stringify({ model: 'compose-gate-model', messages: [{ role: 'user', content: 'synthetic test' }] }),
    signal: AbortSignal.timeout(15000),
  });
  const responseText = await response.text();
  assert.equal(response.status, 200, `Proxy chat request failed: ${response.status} ${responseText.slice(0, 500)}`);
  const payload = JSON.parse(responseText) as { choices?: Array<{ message?: { content?: string } }> };
  assert.equal(payload.choices?.[0]?.message?.content, 'synthetic compose response');
  const requestId = response.headers.get('x-octafuse-request-id');
  assert.ok(requestId, 'Proxy response must include x-octafuse-request-id');

  let rows;
  for (let attempt = 0; attempt < 100; attempt++) {
    rows = await sql`SELECT l.status,l.api_key_id,l.upstream_attempt_count,l.charged_cost::float AS charged,
        s.upstream_cost::float AS upstream,s.user_charge::float AS settled,
        (SELECT count(*)::int FROM moonlight_settlements exact WHERE exact.request_id=l.id) AS settlements
      FROM api_key_request_logs l JOIN moonlight_settlements s ON s.request_id=l.id WHERE l.id=${requestId}`;
    if (rows.length === 1) break;
    await delay(50);
  }
  assert.deepEqual([...(rows ?? [])], [{
    status: 'success', api_key_id: 'compose-gate-client', upstream_attempt_count: 1,
    charged: 0.8, upstream: 0.3, settled: 0.8, settlements: 1,
  }]);
  console.log(`proxy_request_id=${requestId} status=success charged=${rows[0].charged} upstream_cost=${rows[0].upstream} settlement_rows=${rows[0].settlements}`);
} finally {
  await sql.end();
}
