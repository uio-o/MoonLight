// Use the production bundle and its Node HTTP adapter, bound only to loopback.
import { createAdaptorServer } from '@hono/node-server';
import { createNodeApp } from '../../packages/proxy/dist/runtime/node.js';

const app = createNodeApp();
createAdaptorServer({ fetch: app.fetch }).listen(Number(process.env.PORT), '127.0.0.1');
