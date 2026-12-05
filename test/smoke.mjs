import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = join(__dirname, '..', 'src', 'server.mjs');

// Create tiny valid 1x1 PNG + 0.1s 16-bit PCM WAV for self-contained smoke testing
const tempDir = mkdtempSync(join(tmpdir(), 'mcp-media-smoke-'));
const pngPath = join(tempDir, 'frame.png');
const wavPath = join(tempDir, 'voice.wav');

const png1x1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
writeFileSync(pngPath, png1x1);

const sampleRate = 8000;
const samples = 800; // 0.1s
const dataBytes = samples * 2;
const wavBuf = Buffer.alloc(44 + dataBytes);
wavBuf.write('RIFF', 0);
wavBuf.writeUInt32LE(36 + dataBytes, 4);
wavBuf.write('WAVE', 8);
wavBuf.write('fmt ', 12);
wavBuf.writeUInt32LE(16, 16);
wavBuf.writeUInt16LE(1, 20); // PCM
wavBuf.writeUInt16LE(1, 22); // Mono
wavBuf.writeUInt32LE(sampleRate, 24);
wavBuf.writeUInt32LE(sampleRate * 2, 28);
wavBuf.writeUInt16LE(2, 32);
wavBuf.writeUInt16LE(16, 34);
wavBuf.write('data', 36);
wavBuf.writeUInt32LE(dataBytes, 40);
for (let i = 0; i < samples; i++) {
  const s = Math.round(Math.sin((i / sampleRate) * 440 * Math.PI * 2) * 16000);
  wavBuf.writeInt16LE(s, 44 + i * 2);
}
writeFileSync(wavPath, wavBuf);

const child = spawn(process.execPath, [SERVER_PATH], { stdio: ['pipe', 'pipe', 'pipe'] });

const responses = new Map();
let lineBuf = '';
child.stdout.on('data', (chunk) => {
  lineBuf += chunk.toString('utf8');
  let idx;
  while ((idx = lineBuf.indexOf('\n')) >= 0) {
    const line = lineBuf.slice(0, idx).trim();
    lineBuf = lineBuf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined) {
      const resolveFn = responses.get(msg.id);
      if (resolveFn) resolveFn(msg);
    }
  }
});

let nextId = 1;
function callRpc(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve) => {
    responses.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

try {
  const init = await callRpc('initialize', { protocolVersion: '2025-03-26' });
  assert.ok(init.result.capabilities.resources, 'declares resources capability');
  assert.ok(init.result.capabilities.tools, 'declares tools capability');

  const tools = await callRpc('tools/list');
  assert.equal(tools.result.tools.length, 3);
  assert.equal(tools.result.tools[0].name, 'preview_media');
  assert.equal(tools.result.tools[0]._meta.ui.resourceUri, 'ui://media-preview/player.html');
  assert.equal(tools.result.tools[0].inputSchema.properties.title, undefined);

  const resRead = await callRpc('resources/read', { uri: 'ui://media-preview/player.html' });
  const content = resRead.result.contents[0];
  assert.equal(content.mimeType, 'text/html;profile=mcp-app');
  assert.ok(content._meta.ui.csp.resourceDomains[0].startsWith('http://127.0.0.1:'));
  assert.ok(content.text.includes('mp-wave-bar'), 'UI includes waveform bar styles');
  assert.ok(content.text.includes('decodeFallbackPeaks'), 'UI includes WebAudio fallback');

  const preview = await callRpc('tools/call', {
    name: 'preview_media',
    arguments: { paths: [pngPath, wavPath], mode: 'peek' },
  });
  const sc = preview.result.structuredContent;
  const items = sc.items;
  assert.equal(sc.displayMode, 'peek');
  assert.equal(items.length, 2);
  assert.equal(items[0].width, 1);
  assert.equal(items[0].height, 1);
  assert.equal(items[1].peaks.length, 72);

  // Verify open_modal rejects non-media files
  const badModal = await callRpc('tools/call', {
    name: 'open_modal',
    arguments: { mode: 'image', paths: [SERVER_PATH] },
  });
  assert.equal(badModal.result.structuredContent.modalOpened, false);

  // Test HTTP 206 Range streaming + token enforcement
  const rangeRes = await fetch(items[1].url, { headers: { Range: 'bytes=0-31' } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
  const slice = new Uint8Array(await rangeRes.arrayBuffer());
  assert.equal(slice.byteLength, 32);

  const forbiddenRes = await fetch(`${sc.origin}/media/badtoken/${items[1].id}/voice.wav`);
  assert.equal(forbiddenRes.status, 403);

  // Malformed file:// URI must produce a tool error, not a hang or crash
  const badUri = await callRpc('tools/call', {
    name: 'preview_media',
    arguments: { paths: ['file://tmp/out.mp4'] },
  });
  assert.equal(badUri.result.isError, true);
  assert.match(badUri.result.content[0].text, /Invalid path or file URI/);

  const badModalUri = await callRpc('tools/call', {
    name: 'open_modal',
    arguments: { mode: 'image', paths: ['file://tmp/x.png'] },
  });
  assert.equal(badModalUri.result.structuredContent.modalOpened, false);

  console.log('PASS: MCP stdio + ui:// resource + WAV peaks + HTTP 206 Range streaming verified.');
} finally {
  child.stdin.end();
  rmSync(tempDir, { recursive: true, force: true });
}
