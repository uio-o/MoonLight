import { createServer } from 'node:http';

const expectedKey = 'synthetic-compose-upstream-key';
const server = createServer(async (request, response) => {
  if (request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    return;
  }

  if (request.url !== '/v1/chat/completions' || request.headers.authorization !== `Bearer ${expectedKey}`) {
    response.writeHead(403).end();
    return;
  }

  let body = '';
  for await (const chunk of request) body += chunk;
  const { model } = JSON.parse(body);
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({
    id: 'compose-gate-response',
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'synthetic compose response' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 5, total_tokens: 6 },
  }));
});

server.listen(Number(process.env.PORT ?? 18080));
