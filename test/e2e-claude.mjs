// Tes ujung ke ujung: Claude Code asli -> rute (format Anthropic) -> mock upstream format OpenAI.
// Mock menyuruh Claude Code memanggil tool Read, lalu membalas isi tool_result.
// Jalankan: node test/e2e-claude.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { start } from '../rute.mjs';

const TOKEN = 'rute-e2e-' + Math.random().toString(36).slice(2, 8);
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rute-e2e-'));
const noteFile = path.join(work, 'catatan.txt');
fs.writeFileSync(noteFile, `kode rahasia: ${TOKEN}\n`);
const seen = [];

const mock = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const b = JSON.parse(raw || '{}');
  const toolMsg = (b.messages || []).find((m) => m.role === 'tool');
  const hasRead = (b.tools || []).some((t) => t.function?.name === 'Read');
  const allUser = JSON.stringify((b.messages || []).filter((m) => m.role === 'user'));
  seen.push({ model: b.model, tools: (b.tools || []).map((t) => t.function?.name).join(' '), roles: (b.messages || []).map((m) => m.role).join(','), stream: !!b.stream, users: (b.messages || []).filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).slice(0, 90)) });
  let delta;
  let finish = 'stop';
  if (toolMsg) delta = { content: `Kode rahasianya ${String(toolMsg.content).match(/rute-e2e-\w+/)?.[0] || '(tidak ketemu)'}.` };
  else if (hasRead && allUser.includes('catatan.txt')) {
    delta = { tool_calls: [{ index: 0, id: 'call_read_1', type: 'function', function: { name: 'Read', arguments: JSON.stringify({ file_path: noteFile }) } }] };
    finish = 'tool_calls';
  } else delta = { content: 'ok' };
  const usage = { prompt_tokens: 5000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 4000 } };
  if (!b.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 1, model: b.model, choices: [{ index: 0, message: { role: 'assistant', content: delta.content ?? null, tool_calls: delta.tool_calls }, finish_reason: finish }], usage }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (o) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: b.model, ...o })}\n\n`);
  send({ choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
  send({ choices: [{ index: 0, delta: { reasoning_content: 'Saya cek dulu.' }, finish_reason: null }] });
  if (delta.content) for (const w of delta.content.match(/.{1,6}/g)) send({ choices: [{ index: 0, delta: { content: w }, finish_reason: null }] });
  if (delta.tool_calls) {
    const a = delta.tool_calls[0].function.arguments;
    send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_read_1', type: 'function', function: { name: 'Read', arguments: '' } }] }, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: a.slice(0, 10) } }] }, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: a.slice(10) } }] }, finish_reason: null }] });
  }
  send({ choices: [{ index: 0, delta: {}, finish_reason: finish }] });
  if (b.stream_options?.include_usage) send({ choices: [], usage });
  res.write('data: [DONE]\n\n');
  res.end();
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));

const cfgPath = path.join(work, 'rute.config.json');
fs.writeFileSync(cfgPath, JSON.stringify({
  server: { host: '127.0.0.1', port: 0, apiKeys: ['e2e-key'] },
  providers: [{ id: 'mock', baseUrl: `http://127.0.0.1:${mock.address().port}/v1`, keys: ['k'] }],
  combos: { e2e: { targets: ['mock/fake-deepseek'] } },
  aliases: { 'claude-*': 'e2e' },
}));
const inst = await start({ config: cfgPath, quiet: true });

const env = {
  ...process.env,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${inst.port}`,
  ANTHROPIC_AUTH_TOKEN: 'e2e-key',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_AUTOUPDATER: '1',
};
delete env.ANTHROPIC_API_KEY;
const child = spawn('claude', ['-p', 'Baca file catatan.txt di folder ini, lalu sebutkan kode rahasianya.', '--allowedTools', 'Read', '--max-turns', '4', '--output-format', 'text'], { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
let err = '';
child.stdout.on('data', (d) => (out += d));
child.stderr.on('data', (d) => (err += d));
const code = await new Promise((r) => {
  const t = setTimeout(() => { child.kill(); r('timeout'); }, 150000);
  child.on('close', (c) => { clearTimeout(t); r(c); });
});
const stats = await (await fetch(`http://127.0.0.1:${inst.port}/api/stats`)).json();
await inst.close();
mock.close();
fs.rmSync(work, { recursive: true, force: true });

console.log('exit:', code);
console.log('stdout:', out.trim().slice(0, 500));
if (err.trim()) console.log('stderr:', err.trim().slice(0, 800));
console.log('request ke mock:', seen.length);
for (const s of seen) console.log('  ', JSON.stringify(s));
console.log('rute:', stats.total.req, 'request,', stats.total.ok, 'ok; terakhir:', stats.recent.slice(0, 4).map((r) => `${r.model}->${r.provider}/${r.upModel} ${r.status}${r.err ? ' ' + r.err : ''}`).join(' | '));
const pass = code === 0 && out.includes(TOKEN) && seen.some((s) => s.roles.includes('tool'));
console.log(pass ? `E2E LULUS: Claude Code memanggil Read lewat rute dan menyebut ${TOKEN}` : 'E2E GAGAL');
process.exitCode = pass ? 0 : 1;
