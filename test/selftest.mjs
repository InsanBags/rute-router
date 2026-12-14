// Tes rute pakai upstream palsu (mock OpenAI + Anthropic). Tidak ada request keluar.
// Jalankan: node test/selftest.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { start, _internals as I } from '../rute.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function test(name, fn) {
  try { await fn(); results.push(['PASS', name]); }
  catch (e) { results.push(['FAIL', name, e.stack?.split('\n').slice(0, 3).join(' | ') || String(e)]); }
}
function ok(cond, msg) { if (!cond) throw new Error(msg); }
const readAll = (req) => new Promise((r) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => r(Buffer.concat(c).toString())); });
const keyOf = (req) => { const a = req.headers.authorization || ''; return (a.startsWith('Bearer ') ? a.slice(7) : req.headers['x-api-key']) || 'anon'; };

const seen = [];
const CATALOG = {
  cat1: ['deepseek/deepseek-v4.1-flash-1017-free', 'deepseek/deepseek-v4.1-flash-1017', 'text-embedding-3-small', 'vendor/m-only-1'],
  cat2: ['DeepSeek-V4.1-Flash-1017-Free'],
};
const lastSeen = (srv) => [...seen].reverse().find((x) => x.srv === srv);

async function oaiHandler(req, res) {
  if (req.url.endsWith('/models')) {
    const k = keyOf(req);
    if (k === 'badkey') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'invalid api key' } })); }
    const ids = CATALOG[k] || ['m1', 'up-m1'];
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) }));
  }
  const body = JSON.parse((await readAll(req)) || '{}');
  const key = keyOf(req);
  seen.push({ srv: 'oai', key, body, headers: req.headers, url: req.url });
  const j = (st, o, h = {}) => { res.writeHead(st, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(o)); };
  if (key === 'r429') return j(429, { error: { message: 'rate limited', type: 'rate_limit' } }, { 'retry-after': '2' });
  if (key === 'daily') return j(429, { error: { message: 'Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day', code: 429 } });
  if (key === 'hdr429') return j(429, { error: { message: 'Too many requests' } }, { 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '1m30s' });
  if (key === 'tryin') return j(429, { error: { message: 'Rate limit reached. Please try again in 20s.' } });
  if (key === 'nobal') return j(402, { error: { message: 'Insufficient credits. Add more using https://example.invalid/credits' } });
  if (key === 'last') res.setHeader('x-ratelimit-remaining', '0'), res.setHeader('x-ratelimit-reset', String(Date.now() + 45000));
  if (key === 'r401') return j(401, { error: { message: 'invalid api key' } });
  if (key === 'r500') { res.writeHead(500); return res.end('oops'); }
  if (key === 'nomodel') return j(503, { error: { code: 'model_not_found', message: 'No available channel for model ' + body.model } });
  if (key === 'bad400') return j(400, { error: { message: 'messages: field required', type: 'invalid_request_error' } });
  if (key === 'cap8k' && (body.max_tokens || 0) > 8192) return j(400, { error: { message: 'Invalid max_tokens value, the valid range of max_tokens is [1, 8192]', type: 'invalid_request_error' } });
  if (key === 'slow') await sleep(1500);
  if (key === 'streamerr' && body.stream) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(`data: ${JSON.stringify({ error: { message: 'upstream overloaded', code: 503 } })}\n\n`); return res.end(); }
  const wantTool = body.tools?.length && !body.messages.some((m) => m.role === 'tool');
  const usage = { prompt_tokens: 120, completion_tokens: 9, total_tokens: 129, prompt_tokens_details: { cached_tokens: 100 } };
  if (!body.stream || key === 'jsononly') {
    const msg = wantTool
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: body.tools[0].function.name, arguments: '{"city":"Jakarta"}' } }] }
      : { role: 'assistant', content: 'halo dari mock ' + key, reasoning_content: 'mikir dulu' };
    return j(200, { id: 'x', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message: msg, finish_reason: wantTool ? 'tool_calls' : 'stop' }], usage });
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
  const base = { id: 'x', object: 'chat.completion.chunk', created: 1, model: body.model };
  const d = (delta, fr = null) => send({ ...base, choices: [{ index: 0, delta, finish_reason: fr }] });
  res.write(': keep-alive\n\n');
  d({ role: 'assistant', content: '' });
  d({ reasoning_content: 'mikir ' });
  d({ reasoning_content: 'dulu' });
  if (wantTool) {
    d({ content: 'Cek cuaca.' });
    d({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'get_weather', arguments: '' } }] });
    d({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] });
    d({ tool_calls: [{ index: 0, function: { arguments: '"Jakarta"}' } }] });
    d({ tool_calls: [{ index: 1, id: 'functions.get_time:1', type: 'function', function: { name: 'get_time', arguments: '{}' } }] });
    d({}, 'tool_calls');
  } else {
    for (const w of ['halo ', 'dari ', 'mock ', key]) d({ content: w });
    d({}, 'stop');
  }
  if (body.stream_options?.include_usage) send({ ...base, choices: [], usage });
  res.write('data: [DONE]\n\n');
  if (key === 'linger') await sleep(1500); // upstream yang masih nahan koneksi setelah [DONE]
  res.end();
}

async function antHandler(req, res) {
  const body = JSON.parse((await readAll(req)) || '{}');
  const key = keyOf(req);
  seen.push({ srv: 'ant', key, body, headers: req.headers, url: req.url });
  const last = body.messages.at(-1);
  const wantTool = body.tools?.length && !(Array.isArray(last.content) && last.content.some((b) => b.type === 'tool_result'));
  const usage = { input_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 7 };
  if (!body.stream) {
    const content = wantTool
      ? [{ type: 'text', text: 'Cek.' }, { type: 'tool_use', id: 'toolu_1', name: body.tools[0].name, input: { city: 'Jakarta' } }]
      : [{ type: 'thinking', thinking: 'hmm', signature: 'abc' }, { type: 'text', text: 'halo dari anthropic mock' }];
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content, stop_reason: wantTool ? 'tool_use' : 'end_turn', stop_sequence: null, usage }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const ev = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
  ev('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } });
  ev('ping', {});
  ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'halo ' } });
  ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'anthropic' } });
  ev('content_block_stop', { index: 0 });
  if (wantTool) {
    ev('content_block_start', { index: 1, content_block: { type: 'tool_use', id: 'toolu_9', name: body.tools[0].name, input: {} } });
    ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: '{"city": "Ja' } });
    ev('content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: 'karta"}' } });
    ev('content_block_stop', { index: 1 });
  }
  ev('message_delta', { delta: { stop_reason: wantTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } });
  ev('message_stop', {});
  if (key === 'linger') await sleep(1500);
  res.end();
}

const listen = (h) => new Promise((r) => { const s = http.createServer((q, w) => h(q, w).catch((e) => { w.writeHead(500); w.end(String(e)); })); s.listen(0, '127.0.0.1', () => r(s)); });
const oaiSrv = await listen(oaiHandler);
const antSrv = await listen(antHandler);
const OAI = `http://127.0.0.1:${oaiSrv.address().port}/v1`;
const ANT = `http://127.0.0.1:${antSrv.address().port}/v1`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rute-test-'));
const cfgPath = path.join(dir, 'rute.config.json');
const cfg = {
  server: { host: '127.0.0.1', port: 0, apiKeys: ['tkey'], adminKey: 'akey', logDays: 2, queueTimeoutMs: 4000, firstByteTimeoutMs: 1000, nonStreamTimeoutMs: 1000 },
  providers: [
    { id: 'a', baseUrl: OAI, keys: ['ok'], models: ['m1'], rename: { m1: 'up-m1' }, price: { in: 1, cacheRead: 0.1, out: 2 } },
    { id: 'lim', baseUrl: OAI, keys: ['r429'] },
    { id: 'rot', baseUrl: OAI, keys: ['r401', 'ok'] },
    { id: 'nm', baseUrl: OAI, keys: ['nomodel'] },
    { id: 'b400', baseUrl: OAI, keys: ['bad400'] },
    { id: 'se', baseUrl: OAI, keys: ['streamerr'] },
    { id: 'two', baseUrl: OAI, keys: ['ok', 'ok2'] },
    { id: 'slow1', baseUrl: OAI, keys: ['slow'], limits: { concurrency: 1 }, timeoutMs: 5000 },
    { id: 'jo', baseUrl: OAI, keys: ['jsononly'] },
    { id: 'an', format: 'anthropic', baseUrl: ANT, keys: ['ok'] },
    { id: 'dead', baseUrl: 'http://127.0.0.1:9/v1', keys: ['x'] },
    { id: 'tmo', baseUrl: OAI, keys: ['slow'] },
    { id: 'capp', baseUrl: OAI, keys: ['cap8k'] },
    { id: 'dly', baseUrl: OAI, keys: ['daily'] },
    { id: 'h429', baseUrl: OAI, keys: ['hdr429'] },
    { id: 'tri', baseUrl: OAI, keys: ['tryin'] },
    { id: 'nob', baseUrl: OAI, keys: ['nobal'] },
    { id: 'lst', baseUrl: OAI, keys: ['last'] },
    { id: 'lng', baseUrl: OAI, keys: ['linger'] },
    { id: 'alng', format: 'anthropic', baseUrl: ANT, keys: ['linger'] },
    { id: 'drn', baseUrl: OAI, keys: ['slow'], timeoutMs: 5000 },
  ],
  combos: {
    fb: { targets: ['lim/m', 'a/m1'] },
    nmc: { targets: ['nm/m', 'a/m1'] },
    sec: { targets: ['se/m', 'a/m1'] },
    conc: { targets: ['slow1/m', 'a/m1'] },
    deadc: { targets: ['dead/m', 'a/m1'] },
    tmoc: { targets: ['tmo/m', 'a/m1'] },
    b4c: { targets: ['b400/m', 'a/m1'] },
  },
  aliases: { 'claude-*': 'fb', 'alias-exact': 'a/m1' },
};
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
const inst = await start({ config: cfgPath, quiet: true });
const BASE = `http://127.0.0.1:${inst.port}`;

const H = { 'content-type': 'application/json', authorization: 'Bearer tkey' };
const HA = { 'content-type': 'application/json', 'x-api-key': 'tkey', 'anthropic-version': '2023-06-01' };
const post = (p, body, headers = H) => fetch(BASE + p, { method: 'POST', headers, body: JSON.stringify(body) });
function parseSSE(text) {
  return text.split(/\r?\n\r?\n/).filter((x) => x.trim()).map((raw) => {
    let event = null; const data = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    return { event, data: data.join('\n') };
  }).filter((e) => e.data);
}
const user = (t) => [{ role: 'user', content: t }];
const TOOLS_OAI = [{ type: 'function', function: { name: 'get_weather', description: 'cuaca', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
const TOOLS_ANT = [{ name: 'get_weather', description: 'cuaca', input_schema: { type: 'object', properties: { city: { type: 'string' } } } }];

await test('openai -> openai non-stream + rename model', async () => {
  const r = await post('/v1/chat/completions', { model: 'a/m1', messages: user('hai') });
  ok(r.status === 200, 'status ' + r.status);
  const j = await r.json();
  ok(j.choices[0].message.content === 'halo dari mock ok', 'isi: ' + JSON.stringify(j));
  ok(lastSeen('oai').body.model === 'up-m1', 'model upstream ' + lastSeen('oai').body.model);
  ok(r.headers.get('x-rute-provider') === 'a/up-m1', 'header provider');
});

await test('model polos m1 ketemu provider a; alias exact jalan', async () => {
  const r = await post('/v1/chat/completions', { model: 'm1', messages: user('hai') });
  ok(r.status === 200 && r.headers.get('x-rute-provider') === 'a/up-m1', 'status ' + r.status);
  const r2 = await post('/v1/chat/completions', { model: 'alias-exact', messages: user('hai') });
  ok(r2.status === 200 && r2.headers.get('x-rute-provider') === 'a/up-m1', 'alias status ' + r2.status);
});

await test('openai stream tanpa include_usage: chunk usage disaring, usage tetap tercatat', async () => {
  const r = await post('/v1/chat/completions', { model: 'a/m1', stream: true, messages: user('hai stream') });
  ok(r.status === 200, 'status ' + r.status);
  const evs = parseSSE(await r.text());
  ok(evs.at(-1).data === '[DONE]', 'tidak diakhiri [DONE]');
  const chunks = evs.filter((e) => e.data !== '[DONE]').map((e) => JSON.parse(e.data));
  ok(!chunks.some((c) => c.usage && !c.choices?.length), 'chunk usage bocor ke client');
  const text = chunks.map((c) => c.choices?.[0]?.delta?.content || '').join('');
  ok(text === 'halo dari mock ok', 'teks: ' + text);
  ok(lastSeen('oai').body.stream_options?.include_usage === true, 'include_usage tidak disuntik');
  const st = await (await fetch(BASE + '/api/stats')).json();
  ok(st.total.cached >= 100, 'cached tidak tercatat: ' + st.total.cached);
});

await test('openai stream dengan include_usage: chunk usage diteruskan', async () => {
  const r = await post('/v1/chat/completions', { model: 'a/m1', stream: true, stream_options: { include_usage: true }, messages: user('hai') });
  const evs = parseSSE(await r.text()).filter((e) => e.data !== '[DONE]').map((e) => JSON.parse(e.data));
  ok(evs.some((c) => c.usage?.prompt_tokens === 120), 'usage tidak sampai');
});

await test('stream ditutup begitu upstream kirim [DONE]/message_stop; client yang nutup di [DONE] bukan 499', async () => {
  const cases = [
    ['/v1/chat/completions', 'lng/m', H, (e) => e.data === '[DONE]'],
    ['/v1/messages', 'lng/m', HA, (e) => e.event === 'message_stop'],
    ['/v1/chat/completions', 'alng/m', H, (e) => e.data === '[DONE]'],
    ['/v1/messages', 'alng/m', HA, (e) => e.event === 'message_stop'],
  ];
  for (const [p, model, hd, isEnd] of cases) {
    const t0 = Date.now();
    const r = await post(p, { model, max_tokens: 100, stream: true, messages: user('hai') }, hd);
    ok(r.status === 200, `${p} ${model} status ${r.status}`);
    const evs = parseSSE(await r.text());
    const ms = Date.now() - t0;
    ok(evs.length && isEnd(evs.at(-1)), `${p} ${model} akhir stream: ${JSON.stringify(evs.at(-1))}`);
    ok(ms < 1000, `${p} ${model}: respons baru ditutup setelah ${ms} ms (upstream nahan 1500 ms)`);
  }
  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: inst.port, path: '/v1/chat/completions', method: 'POST', headers: H }, (res) => {
      let buf = '';
      res.on('data', (d) => { buf += d; if (buf.includes('data: [DONE]')) { req.destroy(); resolve(); } });
      res.on('end', resolve);
      res.on('error', resolve);
    });
    req.on('error', resolve);
    req.end(JSON.stringify({ model: 'lng/m', stream: true, messages: user('tutup pas DONE') }));
  });
  await sleep(300);
  const st = await (await fetch(BASE + '/api/stats')).json();
  const last = st.recent[0];
  ok(last.model === 'lng/m' && last.status === 200, 'client nutup di [DONE] harusnya 200: ' + JSON.stringify({ model: last.model, status: last.status }));
});

await test('anthropic (Claude Code) -> openai stream + tools + thinking', async () => {
  const r = await post('/v1/messages', { model: 'a/m1', max_tokens: 1000, stream: true, system: [{ type: 'text', text: 'kamu asisten', cache_control: { type: 'ephemeral' } }], tools: TOOLS_ANT, tool_choice: { type: 'auto' }, messages: [{ role: 'user', content: 'cuaca jakarta?' }] }, HA);
  ok(r.status === 200, 'status ' + r.status);
  const evs = parseSSE(await r.text());
  const types = evs.map((e) => e.event);
  ok(types[0] === 'message_start' && types.at(-1) === 'message_stop', 'urutan: ' + types.join(','));
  const datas = evs.map((e) => JSON.parse(e.data));
  ok(datas.every((d, i) => d.type === evs[i].event), 'event != data.type');
  const starts = datas.filter((d) => d.type === 'content_block_start').map((d) => d.content_block.type);
  ok(JSON.stringify(starts) === JSON.stringify(['thinking', 'text', 'tool_use', 'tool_use']), 'blok: ' + starts);
  const idxs = datas.filter((d) => d.type === 'content_block_start').map((d) => d.index);
  ok(JSON.stringify(idxs) === '[0,1,2,3]', 'index blok ' + idxs);
  const args = datas.filter((d) => d.type === 'content_block_delta' && d.index === 2 && d.delta.type === 'input_json_delta').map((d) => d.delta.partial_json).join('');
  ok(JSON.parse(args).city === 'Jakarta', 'args ' + args);
  const tool2 = datas.find((d) => d.type === 'content_block_start' && d.index === 3).content_block;
  ok(tool2.name === 'get_time' && /^[A-Za-z0-9_-]+$/.test(tool2.id), 'id tool kedua: ' + tool2.id);
  const md = datas.find((d) => d.type === 'message_delta');
  ok(md.delta.stop_reason === 'tool_use', 'stop_reason ' + md.delta.stop_reason);
  ok(md.usage.input_tokens === 20 && md.usage.cache_read_input_tokens === 100 && md.usage.output_tokens === 9, 'usage ' + JSON.stringify(md.usage));
  const opens = new Set();
  for (const d of datas) {
    if (d.type === 'content_block_start') opens.add(d.index);
    if (d.type === 'content_block_stop') opens.delete(d.index);
    if (d.type === 'content_block_delta') ok(opens.has(d.index), 'delta ke blok yang tidak terbuka ' + d.index);
  }
  ok(opens.size === 0, 'ada blok yang tidak ditutup');
  const ub = lastSeen('oai').body;
  ok(ub.messages[0].role === 'system' && ub.messages[0].content === 'kamu asisten', 'system: ' + JSON.stringify(ub.messages[0]));
  ok(ub.tools[0].type === 'function' && ub.tools[0].function.parameters.properties.city, 'tools tidak dikonversi');
  ok(ub.tool_choice === 'auto' && ub.stream_options?.include_usage, 'tool_choice/stream_options');
});

await test('anthropic -> openai non-stream dengan riwayat tool_result', async () => {
  const r = await post('/v1/messages', {
    model: 'a/m1', max_tokens: 500, tools: TOOLS_ANT,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'cuaca?' }] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 'rute-sig' }, { type: 'text', text: 'cek dulu' }, { type: 'tool_use', id: 'toolu_x', name: 'get_weather', input: { city: 'Jakarta' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: [{ type: 'text', text: 'cerah' }] }, { type: 'text', text: 'lanjut' }] },
    ],
  }, HA);
  ok(r.status === 200, 'status ' + r.status);
  const j = await r.json();
  ok(j.type === 'message' && j.content.some((b) => b.type === 'text' && b.text === 'halo dari mock ok'), 'isi ' + JSON.stringify(j.content));
  ok(j.content[0].type === 'thinking', 'thinking hilang');
  ok(j.stop_reason === 'end_turn', 'stop ' + j.stop_reason);
  ok(j.usage.input_tokens === 20 && j.usage.cache_read_input_tokens === 100, 'usage ' + JSON.stringify(j.usage));
  const m = lastSeen('oai').body.messages;
  const roles = m.map((x) => x.role).join(',');
  ok(roles === 'user,assistant,tool,user', 'urutan role ' + roles);
  ok(m[1].tool_calls[0].id === 'toolu_x' && JSON.parse(m[1].tool_calls[0].function.arguments).city === 'Jakarta', 'tool_calls');
  ok(m[1].content === 'cek dulu' && !m[1].reasoning_content, 'assistant content');
  ok(m[2].tool_call_id === 'toolu_x' && m[2].content === 'cerah', 'tool msg');
  ok(m[3].content === 'lanjut', 'user lanjut');
});

await test('openai -> anthropic non-stream + tools', async () => {
  const r = await post('/v1/chat/completions', { model: 'an/claude-x', tools: TOOLS_OAI, tool_choice: 'required', messages: [{ role: 'system', content: 'sys' }, ...user('cuaca?')] });
  ok(r.status === 200, 'status ' + r.status);
  const j = await r.json();
  const m = j.choices[0].message;
  ok(j.choices[0].finish_reason === 'tool_calls' && JSON.parse(m.tool_calls[0].function.arguments).city === 'Jakarta', 'tool ' + JSON.stringify(j));
  ok(j.usage.prompt_tokens === 120 && j.usage.prompt_tokens_details.cached_tokens === 100, 'usage ' + JSON.stringify(j.usage));
  const b = lastSeen('ant').body;
  ok(b.system === 'sys' && b.max_tokens === 8192 && b.tools[0].input_schema && b.tool_choice.type === 'any', 'body anthropic ' + JSON.stringify(b));
  ok(lastSeen('ant').headers['anthropic-version'] === '2023-06-01', 'anthropic-version');
});

await test('openai -> anthropic stream + tools + usage', async () => {
  const r = await post('/v1/chat/completions', { model: 'an/claude-x', stream: true, stream_options: { include_usage: true }, tools: TOOLS_OAI, messages: user('cuaca?') });
  const evs = parseSSE(await r.text());
  ok(evs.at(-1).data === '[DONE]', 'tanpa [DONE]');
  const ch = evs.slice(0, -1).map((e) => JSON.parse(e.data));
  const text = ch.map((c) => c.choices?.[0]?.delta?.content || '').join('');
  ok(text === 'halo anthropic', 'teks ' + text);
  const tc = ch.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || []);
  ok(tc[0].id === 'toolu_9' && tc[0].function.name === 'get_weather', 'tool start');
  ok(JSON.parse(tc.map((t) => t.function.arguments || '').join('')).city === 'Jakarta', 'args');
  ok(ch.some((c) => c.choices?.[0]?.finish_reason === 'tool_calls'), 'finish_reason');
  const u = ch.find((c) => c.usage)?.usage;
  ok(u && u.prompt_tokens === 120 && u.prompt_tokens_details.cached_tokens === 100 && u.completion_tokens === 7, 'usage ' + JSON.stringify(u));
});

await test('fallback 429 lalu cooldown (Retry-After) dihormati', async () => {
  const r1 = await post('/v1/chat/completions', { model: 'fb', messages: user('a') });
  ok(r1.status === 200 && r1.headers.get('x-rute-provider') === 'a/up-m1' && r1.headers.get('x-rute-attempt') === '2', 'r1 ' + r1.status + ' ' + r1.headers.get('x-rute-attempt'));
  const r2 = await post('/v1/chat/completions', { model: 'fb', messages: user('b') });
  ok(r2.status === 200 && r2.headers.get('x-rute-attempt') === '1', 'r2 harus langsung ke a, attempt=' + r2.headers.get('x-rute-attempt'));
  const st = await (await fetch(BASE + '/api/stats')).json();
  const k = st.providers.find((p) => p.id === 'lim').keys[0];
  ok(k.state === 'cooldown' && k.cool >= 1 && k.cool <= 2, 'cooldown lim ' + JSON.stringify(k));
});

await test('rotasi key: key 401 di-cooldown, key lain dipakai', async () => {
  const r = await post('/v1/chat/completions', { model: 'rot/m', messages: user('a') });
  ok(r.status === 200, 'status ' + r.status);
  const st = await (await fetch(BASE + '/api/stats')).json();
  const keys = st.providers.find((p) => p.id === 'rot').keys;
  ok(keys.some((k) => k.state === 'cooldown' && /key ditolak 401/.test(k.why)), 'key 401 tidak cooldown ' + JSON.stringify(keys));
});

await test('model tidak tersedia (503 model_not_found) pindah target', async () => {
  const r = await post('/v1/chat/completions', { model: 'nmc', messages: user('a') });
  ok(r.status === 200 && r.headers.get('x-rute-provider') === 'a/up-m1', 'status ' + r.status);
  const st = await (await fetch(BASE + '/api/stats')).json();
  const k = st.providers.find((p) => p.id === 'nm').keys[0];
  ok(k.mcool.length === 1 && k.state === 'siap', 'harus cooldown per model saja ' + JSON.stringify(k));
});

await test('400 dari request sendiri diteruskan, tanpa fallback', async () => {
  const before = seen.length;
  const r = await post('/v1/chat/completions', { model: 'b400/m', messages: user('a') });
  ok(r.status === 400, 'status ' + r.status);
  const j = await r.json();
  ok(/field required/.test(j.error.message), 'pesan ' + JSON.stringify(j));
  ok(seen.length - before === 1, 'harusnya 1 request upstream, dapat ' + (seen.length - before));
});

await test('stream yang langsung error di event pertama diulang ke target lain', async () => {
  const r = await post('/v1/chat/completions', { model: 'sec', stream: true, messages: user('a') });
  ok(r.status === 200 && r.headers.get('x-rute-provider') === 'a/up-m1', 'status ' + r.status + ' ' + r.headers.get('x-rute-provider'));
  const evs = parseSSE(await r.text());
  ok(evs.at(-1).data === '[DONE]' && !evs.some((e) => e.data.includes('overloaded')), 'error bocor ke client');
});

await test('auth: tanpa key/key salah 401, API dashboard butuh admin key kalau bukan dari localhost', async () => {
  const r1 = await fetch(BASE + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  ok(r1.status === 401, 'tanpa key ' + r1.status);
  const r2 = await post('/v1/messages', { model: 'a/m1' }, { ...HA, 'x-api-key': 'salah' });
  ok(r2.status === 401 && (await r2.json()).type === 'error', 'key salah format anthropic');
  const r3 = await new Promise((res) => http.get({ host: '127.0.0.1', port: inst.port, path: '/api/stats', headers: { host: 'evil.example' } }, res));
  ok(r3.statusCode === 401, 'host asing ' + r3.statusCode);
  r3.resume();
  const r4 = await fetch(BASE + '/');
  ok(r4.status === 200 && (await r4.text()).includes('<title>rute</title>'), 'dashboard');
  const r5 = await new Promise((res) => http.get({ host: '127.0.0.1', port: inst.port, path: '/api/stats', headers: { host: 'evil.example', 'x-rute-admin': 'akey' } }, res));
  ok(r5.statusCode === 200, 'pakai admin key harus boleh ' + r5.statusCode);
  r5.resume();
  const r6 = await new Promise((res) => http.get({ host: '127.0.0.1', port: inst.port, path: '/api/stats', headers: { 'x-forwarded-for': '1.2.3.4' } }, res));
  ok(r6.statusCode === 401, 'lewat reverse proxy tanpa admin key harus ditolak ' + r6.statusCode);
  r6.resume();
  const r7 = await new Promise((res) => http.get({ host: '127.0.0.1', port: inst.port, path: '/api/stats', headers: { 'x-rute-admin': 'tkey', host: 'evil.example' } }, res));
  ok(r7.statusCode === 401, 'API key agent bukan admin key ' + r7.statusCode);
  r7.resume();
});

await test('sticky: percakapan yang sama tetap di key yang sama', async () => {
  const conv = (first) => ({ model: 'two/m', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: first }] });
  const keyFor = async (b) => { const r = await post('/v1/chat/completions', b); await r.text(); return lastSeen('oai').key; };
  const x1 = await keyFor(conv('percakapan X'));
  const y1 = await keyFor(conv('percakapan Y'));
  const x2 = await keyFor({ ...conv('percakapan X'), messages: [...conv('percakapan X').messages, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'lagi' }] });
  const x3 = await keyFor(conv('percakapan X'));
  ok(x1 === x2 && x2 === x3, `X pindah key: ${x1} ${x2} ${x3}`);
  ok(y1 !== x1, 'Y harusnya dapat key lain (LRU) ' + y1);
});

await test('limit concurrency: request kedua lari ke target berikutnya', async () => {
  const [a, b] = await Promise.all([post('/v1/chat/completions', { model: 'conc', messages: user('1') }), post('/v1/chat/completions', { model: 'conc', messages: user('2') })]);
  const provs = new Set([a.headers.get('x-rute-provider'), b.headers.get('x-rute-provider')]);
  ok(a.status === 200 && b.status === 200, 'status ' + a.status + ' ' + b.status);
  ok(provs.has('slow1/m') && provs.has('a/up-m1'), 'provider ' + [...provs]);
});

await test('count_tokens + path /v1/v1/messages', async () => {
  const r = await post('/v1/messages/count_tokens', { model: 'x', messages: user('halo semua') }, HA);
  const j = await r.json();
  ok(r.status === 200 && j.input_tokens > 0, 'count ' + JSON.stringify(j));
  const r2 = await post('/v1/v1/messages', { model: 'a/m1', max_tokens: 10, messages: user('hai') }, HA);
  ok(r2.status === 200 && (await r2.json()).type === 'message', 'v1/v1 ' + r2.status);
});

await test('client minta stream, upstream balas JSON: dibikin jadi stream', async () => {
  const r = await post('/v1/chat/completions', { model: 'jo/m', stream: true, messages: user('a') });
  const evs = parseSSE(await r.text());
  ok(evs.at(-1).data === '[DONE]' && JSON.parse(evs[0].data).choices[0].delta.content === 'halo dari mock jsononly', 'openai synth');
  const r2 = await post('/v1/messages', { model: 'jo/m', stream: true, max_tokens: 10, messages: user('a') }, HA);
  const e2 = parseSSE(await r2.text());
  ok(e2[0].event === 'message_start' && e2.at(-1).event === 'message_stop', 'anthropic synth ' + e2.map((e) => e.event));
  ok(e2.some((e) => e.data.includes('halo dari mock jsononly')), 'teks hilang');
});

await test('alias wildcard claude-* ke combo', async () => {
  const r = await post('/v1/messages', { model: 'claude-sonnet-9', max_tokens: 10, messages: user('a') }, HA);
  ok(r.status === 200 && r.headers.get('x-rute-provider') === 'a/up-m1', 'status ' + r.status);
});

await test('provider mati (koneksi ditolak) dan first-byte timeout pindah target', async () => {
  const r = await post('/v1/chat/completions', { model: 'deadc', messages: user('a') });
  ok(r.status === 200 && r.headers.get('x-rute-attempt') === '2', 'dead ' + r.status);
  const t0 = Date.now();
  const r2 = await post('/v1/chat/completions', { model: 'tmoc', messages: user('a') });
  ok(r2.status === 200 && r2.headers.get('x-rute-provider') === 'a/up-m1', 'tmo ' + r2.status);
  ok(Date.now() - t0 < 1500, 'timeout kelamaan ' + (Date.now() - t0));
});

await test('max_tokens kegedean: batas dipelajari dari error 400 lalu diulang', async () => {
  const r = await post('/v1/messages', { model: 'capp/m', max_tokens: 32000, messages: user('a') }, HA);
  ok(r.status === 200 && r.headers.get('x-rute-attempt') === '2', 'r1 ' + r.status + ' ' + r.headers.get('x-rute-attempt'));
  ok(lastSeen('oai').body.max_tokens === 8192, 'max_tokens ' + lastSeen('oai').body.max_tokens);
  const r2 = await post('/v1/chat/completions', { model: 'capp/m', max_tokens: 32000, messages: user('b') });
  ok(r2.status === 200 && r2.headers.get('x-rute-attempt') === '1', 'r2 harus langsung pakai batas ' + r2.headers.get('x-rute-attempt'));
});

await test('semua key cooldown: 429 + Retry-After, bukan 500', async () => {
  const r = await post('/v1/chat/completions', { model: 'lim/m', messages: user('a') });
  ok(r.status === 429 && Number(r.headers.get('retry-after')) >= 1, 'status ' + r.status + ' ra ' + r.headers.get('retry-after'));
});

await test('model tidak dikenal 404; /v1/models berisi combo', async () => {
  const r = await post('/v1/chat/completions', { model: 'ngawur', messages: user('a') });
  ok(r.status === 404, 'status ' + r.status);
  const m = await (await fetch(BASE + '/v1/models', { headers: H })).json();
  const ids = m.data.map((x) => x.id);
  ok(ids.includes('fb') && ids.includes('m1'), 'ids ' + ids.join(','));
});

await test('400 di combo: coba sekali ke platform lain dulu', async () => {
  const r = await post('/v1/chat/completions', { model: 'b4c', messages: user('a') });
  ok(r.status === 200 && r.headers.get('x-rute-provider') === 'a/up-m1' && r.headers.get('x-rute-attempt') === '2', 'status ' + r.status + ' ' + r.headers.get('x-rute-provider'));
});

const keyRow = async (pid) => (await (await fetch(BASE + '/api/stats')).json()).providers.find((p) => p.id === pid).keys[0];

await test('limit harian (pesan OpenRouter, ada kata credits): istirahat sampai 00:00 UTC, bukan dianggap saldo habis', async () => {
  const r = await post('/v1/chat/completions', { model: 'dly/m', messages: user('a') });
  ok(r.status === 429, 'status ' + r.status);
  const k = await keyRow('dly');
  const want = I.nextUtcMidnight(Date.now());
  ok(k.state === 'cooldown' && Math.abs(k.until - want) < 5000 && /harian/.test(k.why), 'harian ' + JSON.stringify(k));
});

await test('429 + header x-ratelimit-reset: istirahat sesuai header (1m30s)', async () => {
  await post('/v1/chat/completions', { model: 'h429/m', messages: user('a') });
  const k = await keyRow('h429');
  ok(k.state === 'cooldown' && k.cool >= 85 && k.cool <= 91, 'cool ' + JSON.stringify(k));
});

await test('429 "try again in 20s" di body: istirahat 20 dtk', async () => {
  await post('/v1/chat/completions', { model: 'tri/m', messages: user('a') });
  const k = await keyRow('tri');
  ok(k.state === 'cooldown' && k.cool >= 18 && k.cool <= 20, 'cool ' + JSON.stringify(k));
});

await test('402 saldo habis: cuma model itu yang istirahat, key-nya tetap siap', async () => {
  await post('/v1/chat/completions', { model: 'nob/m', messages: user('a') });
  const k = await keyRow('nob');
  ok(k.state === 'siap' && k.mcool.length === 1 && k.mcool[0].m === 'm' && /saldo/.test(k.mcool[0].why), 'nob ' + JSON.stringify(k));
});

await test('sukses tapi header bilang sisa kuota 0: key istirahat sampai reset', async () => {
  const r = await post('/v1/chat/completions', { model: 'lst/m', messages: user('a') });
  ok(r.status === 200, 'status ' + r.status);
  const k = await keyRow('lst');
  ok(k.state === 'cooldown' && k.cool >= 40 && k.cool <= 46 && /kuota habis/.test(k.why), 'lst ' + JSON.stringify(k));
});

await test('nama model diseragamkan', async () => {
  const same = ['deepseek/deepseek-v4.1-flash-1017-free', 'DeepSeek-V4.1-Flash-1017-Free', 'deepseek-ai/DeepSeek-V4.1-Flash-1017', 'deepseek-v4.1-flash-1017'];
  ok(new Set(same.map(I.normKey)).size === 1, 'beda: ' + same.map(I.normKey));
  ok(I.normKey('deepseek-v4.1-flash') !== I.normKey('deepseek-v4.1-flash-1017'), '1017 dan non-1017 harus beda');
  ok(I.normKey('glm-4-7-flash:free') === I.normKey('zai/glm-4.7-flash'), 'titik vs strip');
  ok(I.displayName(same) === 'deepseek-v4.1-flash-1017', 'display ' + I.displayName(same));
  ok(I.cleanBaseUrl(' https://api.x.com/v1/chat/completions/ ') === 'https://api.x.com/v1' && I.cleanBaseUrl('ftp://x') === '', 'cleanBaseUrl');
});

await test('filter model: versi minimal (glm>=5.2)', async () => {
  const f = I.parseFilter('DeepSeek,  GLM >= 5.2');
  ok(f.join('|') === 'deepseek|glm>=5.2', 'parse ' + f.join('|'));
  const lolos = ['glm-5.2', 'glm-5.3-flash', 'GLM-5.4', 'zai/glm-5.10', 'coding-glm-5.4-free', 'glm-6', 'glm5.3', 'deepseek-v4.1-flash-1017'];
  const ditolak = ['glm-5', 'glm-5.1', 'glm-4.7-flash', 'glm-4-7-flash:free', 'chatglm3-6b', 'glm-flash', 'glm-5-1017', 'kimi-k2.7'];
  for (const m of lolos) ok(I.passFilter(f, m), 'harusnya lolos: ' + m);
  for (const m of ditolak) ok(!I.passFilter(f, m), 'harusnya ditolak: ' + m);
  ok(I.passFilter([], 'apa-aja'), 'filter kosong = semua lolos');
});

const OAI_P1 = OAI.replace('/v1', '/p1/v1');
const OAI_P2 = OAI.replace('/v1', '/p2/v1');
const OAI_P4 = OAI.replace('/v1', '/p4/v1');
const admin = (path, body, headers = {}) => fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

await test('dashboard: tambah platform (base URL + key), model dibaca otomatis', async () => {
  const r = await admin('/api/platforms', { baseUrl: OAI_P1 + '/chat/completions', key: 'cat1', name: 'Alpha' });
  const j = await r.json();
  ok(r.status === 200 && j.ok && j.id === 'alpha' && j.added === 'platform', 'add1 ' + JSON.stringify(j));
  ok(j.baseUrl === OAI_P1 && j.nmodels === 3 && j.names.includes('deepseek-v4.1-flash-1017'), 'add1 isi ' + JSON.stringify(j));
  const r2 = await admin('/api/platforms', { baseUrl: OAI_P2, key: 'cat2' });
  const j2 = await r2.json();
  ok(r2.status === 200 && j2.id === 'lokal' && j2.names[0] === 'deepseek-v4.1-flash-1017', 'add2 ' + JSON.stringify(j2));
  const cfgNow = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  ok(cfgNow.providers.some((p) => p.id === 'alpha' && p.keys[0] === 'cat1'), 'tidak tersimpan di config');
  const g = (await (await fetch(BASE + '/api/models')).json()).groups.find((x) => x.name === 'deepseek-v4.1-flash-1017');
  ok(g && g.n === 2, 'grup ' + JSON.stringify(g));
  ok(g.platforms.find((x) => x.id === 'alpha').model === 'deepseek/deepseek-v4.1-flash-1017-free', 'harusnya pilih versi free');
});

await test('model gabungan dibagi gantian ke 2 platform, nama varian apa aja bisa dipanggil', async () => {
  const via = new Set();
  for (let i = 0; i < 6; i++) {
    const name = i % 2 ? 'DeepSeek-V4.1-Flash-1017' : 'deepseek-v4.1-flash-1017';
    const r = await post('/v1/chat/completions', { model: name, messages: user('percakapan rr ' + i) });
    ok(r.status === 200, 'status ' + r.status);
    via.add(r.headers.get('x-rute-provider').split('/')[0]);
    await r.text();
  }
  ok(via.has('alpha') && via.has('lokal'), 'cuma lewat ' + [...via]);
  const m = await (await fetch(BASE + '/v1/models', { headers: H })).json();
  ok(m.data.some((x) => x.id === 'deepseek-v4.1-flash-1017'), '/v1/models tanpa nama gabungan');
});

await test('dashboard: key ditolak (401) ga disimpan, key dobel ditolak, cuma-gratis jalan', async () => {
  const r = await admin('/api/platforms', { baseUrl: OAI.replace('/v1', '/p3/v1'), key: 'badkey' });
  const j = await r.json();
  ok(r.status === 400 && /ditolak/.test(j.error), 'badkey ' + r.status + ' ' + JSON.stringify(j));
  const r2 = await admin('/api/platforms', { baseUrl: OAI_P1, key: 'cat1' });
  ok(r2.status === 409, 'dobel ' + r2.status);
  const r3 = await admin('/api/platforms', { baseUrl: OAI_P4, key: 'cat1', name: 'gratisan', freeOnly: true });
  ok(r3.status === 200, 'free ' + r3.status);
  const groups = (await (await fetch(BASE + '/api/models')).json()).groups;
  ok(!groups.some((x) => x.platforms.some((p) => p.id === 'gratisan' && !/free/i.test(p.model))), 'gratisan dapat model berbayar');
  ok(groups.find((x) => x.name === 'deepseek-v4.1-flash-1017').n === 3, 'gratisan harus ikut grup');
});

await test('dashboard: API-nya butuh admin key dari luar, cek JSON, hapus key dan platform', async () => {
  const rx = await fetch(BASE + '/api/platforms', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' });
  ok(rx.status === 401, 'origin asing ' + rx.status);
  const rt = await fetch(BASE + '/api/platforms', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
  ok(rt.status === 415, 'harus JSON ' + rt.status);
  const st = await (await fetch(BASE + '/api/stats')).json();
  const alpha = st.providers.find((p) => p.id === 'alpha');
  const rd = await admin('/api/platforms/delete', { id: 'alpha', h: alpha.keys[0].h });
  const jd = await rd.json();
  ok(rd.status === 200 && jd.removed === 'platform', 'hapus key terakhir = hapus platform ' + JSON.stringify(jd));
  const rp = await admin('/api/platforms/delete', { id: 'gratisan' });
  ok(rp.status === 200, 'hapus platform ' + rp.status);
  const g = (await (await fetch(BASE + '/api/models')).json()).groups.find((x) => x.name === 'deepseek-v4.1-flash-1017');
  ok(g && g.n === 1 && g.platforms[0].id === 'lokal', 'sisa grup ' + JSON.stringify(g));
  const rr = await admin('/api/platforms/refresh', { id: 'lokal' });
  ok(rr.status === 200 && (await rr.json()).nmodels === 1, 'cek ulang');
});

await test('filter model: cuma model yang cocok yang muncul dan bisa dipakai', async () => {
  const r = await admin('/api/settings', { modelFilter: 'DeepSeek, glm ,deepseek' });
  const j = await r.json();
  ok(r.status === 200 && j.modelFilter.join() === 'deepseek,glm', 'simpan ' + JSON.stringify(j));
  const names = (await (await fetch(BASE + '/api/models')).json()).groups.map((g) => g.name);
  ok(names.length > 0 && names.every((n) => /deepseek|glm/.test(n)), 'masih ada model lain: ' + names);
  const m = await (await fetch(BASE + '/v1/models', { headers: H })).json();
  ok(!m.data.some((x) => x.id === 'm1') && m.data.some((x) => x.id === 'deepseek-v4.1-flash-1017'), '/v1/models ' + JSON.stringify(m.data.map((x) => x.id)));
  const blocked = await post('/v1/chat/completions', { model: 'a/m1', messages: user('filter') });
  const jb = await blocked.json();
  ok(blocked.status === 404 && /Filter model aktif/.test(jb.error.message), 'a/m1 harusnya ditolak ' + blocked.status + ' ' + JSON.stringify(jb));
  const good = await post('/v1/chat/completions', { model: 'deepseek-v4.1-flash-1017', messages: user('filter ok') });
  ok(good.status === 200, 'deepseek harusnya jalan ' + good.status);
  await good.text();
  ok(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).server.modelFilter.join() === 'deepseek,glm', 'ga tersimpan di config');
  const st = await (await fetch(BASE + '/api/stats')).json();
  ok(st.conn.modelFilter.join() === 'deepseek,glm', 'stats ' + JSON.stringify(st.conn.modelFilter));
  const r2 = await admin('/api/settings', { modelFilter: '' });
  ok(r2.status === 200 && (await r2.json()).modelFilter.length === 0, 'kosongin');
  ok(!('modelFilter' in JSON.parse(fs.readFileSync(cfgPath, 'utf8')).server), 'filter kosong harusnya kehapus dari config');
  const back = await post('/v1/chat/completions', { model: 'a/m1', messages: user('filter mati') });
  ok(back.status === 200, 'a/m1 harusnya jalan lagi ' + back.status);
  await back.text();
  const r3 = await admin('/api/settings', {});
  ok(r3.status === 400, 'body kosong harusnya 400: ' + r3.status);
  const r4 = await admin('/api/settings', { modelFilter: 'deepseek, glm>=lima' });
  ok(r4.status === 400 && /Format versi salah/.test((await r4.json()).error), 'versi ngaco harusnya 400: ' + r4.status);
});

await test('hot reload config: provider baru langsung bisa dipakai', async () => {
  const c2 = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  c2.providers.push({ id: 'neu', baseUrl: OAI, keys: ['ok'] });
  fs.writeFileSync(cfgPath, JSON.stringify(c2, null, 2));
  let st = 0;
  for (let i = 0; i < 30 && st !== 200; i++) { await sleep(200); st = (await post('/v1/chat/completions', { model: 'neu/m', messages: user('a') })).status; }
  ok(st === 200, 'status ' + st);
  fs.writeFileSync(cfgPath, '{ rusak');
  await sleep(1500);
  const r = await post('/v1/chat/completions', { model: 'neu/m', messages: user('a') });
  ok(r.status === 200, 'config rusak harusnya ditolak, server tetap jalan: ' + r.status);
});

await test('localAdmin false: dari localhost pun wajib admin key', async () => {
  // file config lagi rusak (sisa tes hot reload), jadi tulis ulang dari config awal
  const base = JSON.parse(JSON.stringify(cfg));
  base.server.localAdmin = false;
  fs.writeFileSync(cfgPath, JSON.stringify(base, null, 2));
  let st = 0;
  for (let i = 0; i < 30 && st !== 401; i++) { await sleep(200); st = (await fetch(BASE + '/api/stats')).status; }
  ok(st === 401, 'tanpa key harusnya 401: ' + st);
  const r = await fetch(BASE + '/api/stats', { headers: { 'x-rute-admin': 'akey' } });
  ok(r.status === 200, 'pakai admin key harusnya 200: ' + r.status);
});

await test('log JSONL tertulis', async () => {
  await sleep(200);
  const logs = fs.readdirSync(path.join(dir, 'data', 'logs'));
  ok(logs.length === 1, 'file log ' + logs);
  const lines = fs.readFileSync(path.join(dir, 'data', 'logs', logs[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  ok(lines.length > 15 && lines.some((l) => l.cost > 0) && lines.some((l) => l.path), 'isi log ' + lines.length);
});

await test('drain (restart mulus): request yang lagi jalan diselesaiin, koneksi baru ditolak', async () => {
  const slow = post('/v1/chat/completions', { model: 'drn/m', messages: user('lambat') });
  await sleep(300);
  const t0 = Date.now();
  const drained = inst.drain(5000);
  await sleep(150);
  const refused = await new Promise((res) => {
    const q = http.get({ host: '127.0.0.1', port: inst.port, path: '/health', agent: false }, (r) => { r.resume(); res(false); });
    q.on('error', () => res(true));
  });
  ok(refused, 'koneksi baru harusnya ditolak waktu drain');
  const r = await slow;
  ok(r.status === 200, 'request yang lagi jalan harusnya selesai 200: ' + r.status + ' ' + (r.status === 200 ? '' : (await r.text()).slice(0, 300)));
  const left = await drained;
  ok(left === 0 && Date.now() - t0 < 4000, `drain: sisa ${left}, ${Date.now() - t0} ms`);
});

await inst.close();
oaiSrv.close();
antSrv.close();
fs.rmSync(dir, { recursive: true, force: true });
let fail = 0;
for (const [s, n, e] of results) { console.log(`${s}  ${n}${e ? '\n      ' + e : ''}`); if (s === 'FAIL') fail++; }
console.log(`\n${results.length - fail}/${results.length} lulus`);
process.exit(fail ? 1 : 0);
