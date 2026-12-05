#!/usr/bin/env node
/**
 * mcp-media-preview-app — Zero-dependency MCP App server for inline media previews.
 *
 * Renders interactive 9:16 / 16:9 video players, waveform audio players, and
 * image filmstrips directly inside MCP Apps-compatible chat clients
 * (Google Antigravity, Claude Desktop, etc.) with near-zero LLM token overhead.
 *
 * License: MIT
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  openSync,
  readSync,
  closeSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = join(__dirname, 'ui.html');
const MODAL_PY_PATH = join(__dirname, 'modal.py');
const PLUGIN_JSON_PATH = join(dirname(__dirname), 'plugin.json');

const APP_URI = 'ui://media-preview/player.html';
const SESSION_TOKEN = randomBytes(16).toString('hex');

const SUPPORTED_MCP_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const DEFAULT_MCP_VERSION = '2025-03-26';

const MIME_BY_EXT = {
  // Video
  '.mp4': { mime: 'video/mp4', kind: 'video' },
  '.m4v': { mime: 'video/mp4', kind: 'video' },
  '.webm': { mime: 'video/webm', kind: 'video' },
  '.mov': { mime: 'video/quicktime', kind: 'video' },
  '.mkv': { mime: 'video/x-matroska', kind: 'video' },
  // Audio
  '.wav': { mime: 'audio/wav', kind: 'audio' },
  '.mp3': { mime: 'audio/mpeg', kind: 'audio' },
  '.ogg': { mime: 'audio/ogg', kind: 'audio' },
  '.opus': { mime: 'audio/ogg', kind: 'audio' },
  '.m4a': { mime: 'audio/mp4', kind: 'audio' },
  '.aac': { mime: 'audio/aac', kind: 'audio' },
  '.flac': { mime: 'audio/flac', kind: 'audio' },
  // Image
  '.png': { mime: 'image/png', kind: 'image' },
  '.jpg': { mime: 'image/jpeg', kind: 'image' },
  '.jpeg': { mime: 'image/jpeg', kind: 'image' },
  '.webp': { mime: 'image/webp', kind: 'image' },
  '.gif': { mime: 'image/gif', kind: 'image' },
  '.svg': { mime: 'image/svg+xml', kind: 'image' },
  '.avif': { mime: 'image/avif', kind: 'image' },
};

/** @type {Map<string, { absPath: string, mime: string, kind: string, name: string }>} */
const mediaRegistry = new Map();

function readServerVersion() {
  try {
    if (existsSync(PLUGIN_JSON_PATH)) {
      const parsed = JSON.parse(readFileSync(PLUGIN_JSON_PATH, 'utf8'));
      if (typeof parsed?.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    }
  } catch {
    // Fallback to default version
  }
  return '0.1.0';
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Fast, zero-dependency PNG dimension reader (reads first 24 bytes).
 */
function probePngDimensions(absPath) {
  let fd = -1;
  try {
    fd = openSync(absPath, 'r');
    const buf = Buffer.alloc(24);
    const n = readSync(fd, buf, 0, 24, 0);
    if (
      n >= 24 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
  } catch {
    // Ignore header probe errors
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch {}
  }
  return null;
}

/**
 * Fast, bounded-memory WAV header + 72-bar peak waveform sampler.
 * Reads at most ~288 KB even on multi-hundred-MB WAV files.
 */
function probeWavInfo(absPath, fileSize) {
  let fd = -1;
  try {
    fd = openSync(absPath, 'r');
    const headerBuf = Buffer.alloc(Math.min(4096, fileSize));
    const n = readSync(fd, headerBuf, 0, headerBuf.length, 0);
    if (n < 44) return null;
    if (
      headerBuf.toString('ascii', 0, 4) !== 'RIFF' ||
      headerBuf.toString('ascii', 8, 12) !== 'WAVE'
    ) {
      return null;
    }

    let offset = 12;
    let audioFormat = 1;
    let channels = 1;
    let sampleRate = 48000;
    let byteRate = 96000;
    let bitsPerSample = 16;
    let dataOffset = -1;
    let dataSize = 0;

    while (offset + 8 <= n) {
      const chunkId = headerBuf.toString('ascii', offset, offset + 4);
      const chunkSize = headerBuf.readUInt32LE(offset + 4);
      if (chunkId === 'fmt ' && offset + 8 + 16 <= n) {
        audioFormat = headerBuf.readUInt16LE(offset + 8);
        channels = Math.max(1, headerBuf.readUInt16LE(offset + 10));
        sampleRate = headerBuf.readUInt32LE(offset + 12);
        byteRate = headerBuf.readUInt32LE(offset + 16);
        bitsPerSample = headerBuf.readUInt16LE(offset + 22);
      } else if (chunkId === 'data') {
        dataOffset = offset + 8;
        dataSize = Math.min(chunkSize, Math.max(0, fileSize - dataOffset));
        break;
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }

    if (dataOffset < 0 || dataSize <= 0 || byteRate <= 0) return null;

    const durationSec = dataSize / byteRate;
    const bars = 72;
    const bytesPerSample = Math.max(1, bitsPerSample >> 3);
    const frameAlign = Math.max(1, channels * bytesPerSample);
    const peaks = [];

    const windowBytes = Math.min(4096, Math.max(frameAlign, Math.floor(dataSize / bars)));
    const alignedWindow = Math.max(frameAlign, windowBytes - (windowBytes % frameAlign));
    const sampleBuf = Buffer.alloc(alignedWindow);

    if (
      (audioFormat === 1 && (bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 8)) ||
      (audioFormat === 3 && bitsPerSample === 32)
    ) {
      for (let i = 0; i < bars; i++) {
        const rawPos = dataOffset + Math.floor((i / bars) * Math.max(0, dataSize - alignedWindow));
        const alignedPos = dataOffset + Math.floor((rawPos - dataOffset) / frameAlign) * frameAlign;
        const readLen = readSync(
          fd,
          sampleBuf,
          0,
          Math.min(alignedWindow, Math.max(0, dataOffset + dataSize - alignedPos)),
          alignedPos
        );
        let maxAmp = 0;
        for (let p = 0; p + bytesPerSample <= readLen; p += frameAlign) {
          let amp = 0;
          if (audioFormat === 1 && bitsPerSample === 16) {
            amp = Math.abs(sampleBuf.readInt16LE(p)) / 32768;
          } else if (audioFormat === 3 && bitsPerSample === 32) {
            const v = sampleBuf.readFloatLE(p);
            amp = Number.isFinite(v) ? Math.min(1, Math.abs(v)) : 0;
          } else if (audioFormat === 1 && bitsPerSample === 24) {
            const b0 = sampleBuf[p];
            const b1 = sampleBuf[p + 1];
            const b2 = sampleBuf[p + 2];
            const val = (b2 & 0x80 ? 0xff000000 : 0) | (b2 << 16) | (b1 << 8) | b0;
            amp = Math.abs(val) / 8388608;
          } else if (audioFormat === 1 && bitsPerSample === 8) {
            amp = Math.abs(sampleBuf[p] - 128) / 128;
          }
          if (amp > maxAmp) maxAmp = amp;
        }
        peaks.push(Math.round(Math.min(1, maxAmp) * 1000) / 1000);
      }

      // Normalize softly so quiet speech still renders clear contours while preserving dynamics
      const globalPeak = Math.max(0.05, ...peaks);
      const scale = globalPeak < 0.85 ? Math.min(2.2, 0.9 / globalPeak) : 1;
      for (let i = 0; i < peaks.length; i++) {
        peaks[i] = Math.max(0.04, Math.min(1, Math.round(peaks[i] * scale * 1000) / 1000));
      }
    }

    return {
      durationSec: Math.round(durationSec * 100) / 100,
      sampleRate,
      channels,
      peaks: peaks.length === bars ? peaks : null,
    };
  } catch {
    return null;
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch {}
  }
}

/**
 * Starts the 127.0.0.1-only HTTP Range streaming server on an ephemeral port.
 */
function startMediaHttpServer() {
  return new Promise((resolvePromise, rejectPromise) => {
    const commonHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range, Content-Type',
      'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };

    const server = createServer((req, res) => {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, commonHeaders);
        res.end();
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, commonHeaders);
        res.end('Method Not Allowed');
        return;
      }

      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      // Expected paths:
      //   /media/<token>/<id>/<filename>
      //   /modal-wait/<token>/<requestId>
      const parts = urlObj.pathname.split('/').filter(Boolean);
      if (parts.length >= 3 && parts[0] === 'modal-wait' && parts[1] === SESSION_TOKEN) {
        const reqId = parts[2];
        const done = modalResults.get(reqId);
        if (done) {
          modalResults.delete(reqId);
          res.writeHead(200, { ...commonHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(done));
          return;
        }
        const waiter = { res };
        modalWaiters.set(reqId, waiter);
        req.on('close', () => {
          if (modalWaiters.get(reqId) === waiter) modalWaiters.delete(reqId);
        });
        return;
      }

      if (parts.length < 3 || parts[0] !== 'media' || parts[1] !== SESSION_TOKEN) {
        res.writeHead(403, commonHeaders);
        res.end('Forbidden');
        return;
      }

      const item = mediaRegistry.get(parts[2]);
      if (!item || !existsSync(item.absPath)) {
        res.writeHead(404, commonHeaders);
        res.end('Not Found');
        return;
      }

      let st;
      try {
        st = statSync(item.absPath);
      } catch {
        res.writeHead(404, commonHeaders);
        res.end('Not Found');
        return;
      }

      const total = st.size;
      const rangeHeader = req.headers.range;

      if (rangeHeader && /^bytes=/i.test(rangeHeader) && total > 0) {
        const spec = rangeHeader.replace(/^bytes=/i, '').split(',')[0].trim();
        const [startStr, endStr] = spec.split('-');
        let start = 0;
        let end = total - 1;

        if (startStr === '' && endStr) {
          const suffixLen = parseInt(endStr, 10);
          if (!Number.isNaN(suffixLen) && suffixLen > 0) {
            start = Math.max(0, total - suffixLen);
          }
        } else {
          start = parseInt(startStr, 10);
          if (endStr) {
            const parsedEnd = parseInt(endStr, 10);
            if (!Number.isNaN(parsedEnd)) end = Math.min(total - 1, parsedEnd);
          }
        }

        if (Number.isNaN(start) || start < 0 || start >= total || start > end) {
          res.writeHead(416, {
            ...commonHeaders,
            'Content-Range': `bytes */${total}`,
          });
          res.end();
          return;
        }

        const chunkLen = end - start + 1;
        res.writeHead(206, {
          ...commonHeaders,
          'Content-Type': item.mime,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(chunkLen),
        });

        if (req.method === 'HEAD') {
          res.end();
          return;
        }

        const stream = createReadStream(item.absPath, { start, end });
        stream.on('error', () => res.destroy());
        res.on('close', () => stream.destroy());
        stream.pipe(res);
        return;
      }

      res.writeHead(200, {
        ...commonHeaders,
        'Content-Type': item.mime,
        'Content-Length': String(total),
      });

      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      const stream = createReadStream(item.absPath);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    });

    server.on('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolvePromise({ server, port });
    });
  });
}

function buildUiMeta(port) {
  const origins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  return {
    ui: {
      prefersBorder: false,
      csp: {
        resourceDomains: origins,
        connectDomains: origins,
      },
    },
  };
}

/**
 * Converts a plain path or file:// URI to an absolute path.
 * Returns null (instead of throwing) for malformed URIs such as `file://tmp/x.mp4`.
 */
function toLocalPath(raw) {
  try {
    const trimmed = String(raw).trim();
    return trimmed.startsWith('file://') ? fileURLToPath(trimmed) : resolve(trimmed);
  } catch {
    return null;
  }
}

function registerAndDescribePaths(rawPaths, port) {
  const origin = `http://127.0.0.1:${port}`;
  const items = [];
  const errors = [];

  for (const raw of rawPaths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const cleaned = toLocalPath(raw);
    if (!cleaned) {
      errors.push(`Invalid path or file URI: ${raw}`);
      continue;
    }

    if (!existsSync(cleaned)) {
      errors.push(`File not found: ${raw}`);
      continue;
    }

    let st;
    try {
      st = statSync(cleaned);
    } catch (err) {
      errors.push(`Cannot stat ${raw}: ${err?.message || err}`);
      continue;
    }
    if (!st.isFile()) {
      errors.push(`Not a regular file: ${raw}`);
      continue;
    }

    const ext = extname(cleaned).toLowerCase();
    const typeInfo = MIME_BY_EXT[ext];
    if (!typeInfo) {
      errors.push(`Unsupported media extension (${ext || 'none'}): ${basename(cleaned)}`);
      continue;
    }

    const id = createHash('sha1').update(cleaned).digest('hex').slice(0, 16);
    const name = basename(cleaned);
    mediaRegistry.set(id, {
      absPath: cleaned,
      mime: typeInfo.mime,
      kind: typeInfo.kind,
      name,
    });

    const ts = Math.floor(st.mtimeMs);
    const url = `${origin}/media/${SESSION_TOKEN}/${id}/${encodeURIComponent(name)}?v=${ts}`;

    const entry = {
      id,
      name,
      path: cleaned,
      fileUri: pathToFileURL(cleaned).href,
      kind: typeInfo.kind,
      mime: typeInfo.mime,
      sizeBytes: st.size,
      sizeHuman: formatBytes(st.size),
      origin,
      url,
    };

    if (ext === '.png') {
      const dims = probePngDimensions(cleaned);
      if (dims) {
        entry.width = dims.width;
        entry.height = dims.height;
      }
    } else if (ext === '.wav') {
      const wavInfo = probeWavInfo(cleaned, st.size);
      if (wavInfo) {
        entry.durationSec = wavInfo.durationSec;
        entry.sampleRate = wavInfo.sampleRate;
        entry.channels = wavInfo.channels;
        if (wavInfo.peaks) entry.peaks = wavInfo.peaks;
      }
    }

    items.push(entry);
  }

  return { items, errors, origin };
}

function buildToolsList() {
  return [
    {
      name: 'preview_media',
      title: 'Inline Media Preview',
      description:
        'Render an inline video player (9:16 or 16:9), waveform audio player, or image filmstrip directly inside chat for local media files.',
      inputSchema: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Absolute file paths to local video (.mp4, .webm, .mov), audio (.wav, .mp3, .ogg, .m4a, .flac), or image (.png, .jpg, .webp, .gif, .svg) files.',
          },
          mode: {
            type: 'string',
            enum: ['default', 'peek'],
            description:
              '"default" shows full inline previews (video-sized single image, 82px gallery strip for multiple images, compact video/audio). "peek" shows tiny right-aligned 30px micro-thumbnails when silently inspecting frames while working.',
          },
          loop: {
            type: 'boolean',
            description: 'Loop video/audio playback (useful for Shorts loop checks). Defaults to false.',
          },
          autoplay: {
            type: 'boolean',
            description: 'Autoplay on load (muted if required by browser policy). Defaults to false.',
          },
        },
        required: ['paths'],
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ['model', 'app'],
        },
        'ui/resourceUri': APP_URI,
      },
    },
    {
      name: 'resolve_media',
      title: 'Re-bind Media Stream URLs',
      description: 'App-only helper to refresh localhost stream URLs when reopening historical chats.',
      inputSchema: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
          },
        },
        required: ['paths'],
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    {
      name: 'open_modal',
      title: 'Open Native Overlay Modal',
      description: 'App-only helper to launch a frameless translucent desktop modal outside the chat iframe.',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['image', 'video'] },
          paths: { type: 'array', items: { type: 'string' } },
          startIndex: { type: 'number' },
          startTime: { type: 'number' },
          loop: { type: 'boolean' },
        },
        required: ['mode', 'paths'],
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
  ];
}

let modalChild = null;
let modalReady = false;
let modalUnavailable = false;
let modalReadyPromise = null;
let modalStdoutBuf = '';
let nextModalReqSeq = 1;
const modalWaiters = new Map();
const modalResults = new Map();

function resolveModalClose(evt) {
  const reqId = evt && typeof evt.id === 'string' ? evt.id : '';
  if (!reqId) return;
  const waiter = modalWaiters.get(reqId);
  if (waiter) {
    modalWaiters.delete(reqId);
    try {
      waiter.res.writeHead(200, {
        'Access-Control-Allow-Origin': '*',
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      waiter.res.end(JSON.stringify(evt));
    } catch {}
    return;
  }
  modalResults.set(reqId, evt);
  if (modalResults.size > 32) {
    const oldest = modalResults.keys().next().value;
    if (oldest) modalResults.delete(oldest);
  }
}

function flushAllModalWaiters() {
  for (const [reqId, waiter] of modalWaiters.entries()) {
    modalWaiters.delete(reqId);
    try {
      waiter.res.writeHead(200, {
        'Access-Control-Allow-Origin': '*',
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      waiter.res.end(JSON.stringify({ event: 'closed', id: reqId }));
    } catch {}
  }
}

function ensureNativeModalProcess() {
  if (modalChild && !modalChild.killed && modalChild.exitCode === null && modalReady) {
    return Promise.resolve(true);
  }
  if (modalReadyPromise) {
    return modalReadyPromise;
  }

  const pythonBin = existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';

  modalReadyPromise = new Promise((resolveReady) => {
    let settled = false;
    let bootTimer = null;

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (bootTimer) clearTimeout(bootTimer);
      modalReadyPromise = null;
      if (!ok) {
        modalUnavailable = true;
      }
      resolveReady(ok);
    };

    let child;
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
      const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
      child = spawn(pythonBin, ['-B', MODAL_PY_PATH], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          XDG_RUNTIME_DIR: runtimeDir,
          WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY || 'wayland-0',
          DISPLAY: process.env.DISPLAY || ':0',
        },
      });
    } catch {
      finish(false);
      return;
    }

    modalChild = child;
    modalReady = false;
    modalStdoutBuf = '';

    bootTimer = setTimeout(() => {
      if (!modalReady) {
        try { child.kill(); } catch {}
        if (modalChild === child) modalChild = null;
        finish(false);
      }
    }, 1500);
    bootTimer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      modalStdoutBuf += chunk;
      const lines = modalStdoutBuf.split('\n');
      modalStdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const evt = JSON.parse(trimmed);
          if (evt && evt.event === 'ready') {
            modalReady = true;
            finish(true);
          } else if (evt && evt.event === 'closed') {
            resolveModalClose(evt);
          }
        } catch {}
      }
    });

    const handleDown = () => {
      const wasReady = modalReady;
      if (modalChild === child) {
        modalChild = null;
        modalReady = false;
      }
      flushAllModalWaiters();
      if (!wasReady) finish(false);
    };

    child.on('exit', handleDown);
    child.on('error', handleDown);
  });

  return modalReadyPromise;
}

async function openNativeModal(payload) {
  if (process.platform !== 'linux' || modalUnavailable || !existsSync(MODAL_PY_PATH)) {
    return false;
  }
  try {
    const ready = await ensureNativeModalProcess();
    if (!ready || !modalChild || modalChild.killed || modalChild.exitCode !== null) {
      return false;
    }
    modalChild.stdin.write(JSON.stringify(payload) + '\n');
    return true;
  } catch {
    return false;
  }
}

async function handleRpc(msg, { serverVersion, port }) {
  if (!msg || typeof msg !== 'object') return null;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  if (!hasId) return null;

  const { id } = msg;
  const method = String(msg.method || '');

  if (method === 'initialize') {
    const requested = String(msg.params?.protocolVersion || '').trim();
    const protocolVersion = SUPPORTED_MCP_VERSIONS.has(requested)
      ? requested
      : DEFAULT_MCP_VERSION;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: 'media-preview',
          version: serverVersion,
        },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: buildToolsList() } };
  }

  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: APP_URI,
            name: 'Inline Media Preview Player',
            description: 'Inline video, waveform audio, and image strip UI',
            mimeType: 'text/html;profile=mcp-app',
            _meta: buildUiMeta(port),
          },
        ],
      },
    };
  }

  if (method === 'resources/templates/list') {
    return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
  }

  if (method === 'prompts/list') {
    return { jsonrpc: '2.0', id, result: { prompts: [] } };
  }

  if (method === 'resources/read') {
    const uri = String(msg.params?.uri || '');
    if (uri !== APP_URI) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown resource URI: ${uri}` },
      };
    }
    const rawHtml = readFileSync(UI_HTML_PATH, 'utf8');
    const bootConfig = JSON.stringify({
      origin: `http://127.0.0.1:${port}`,
    });
    const injectedHtml = rawHtml.replace(
      '/*__MEDIA_SERVER_BOOT__*/',
      `window.__MEDIA_SERVER__ = ${bootConfig};`
    );
    return {
      jsonrpc: '2.0',
      id,
      result: {
        contents: [
          {
            uri: APP_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: injectedHtml,
            _meta: buildUiMeta(port),
          },
        ],
      },
    };
  }

  if (method === 'tools/call') {
    const toolName = String(msg.params?.name || '');
    const args = msg.params?.arguments || {};

    if (toolName === 'preview_media' || toolName === 'resolve_media') {
      const rawPaths = Array.isArray(args.paths)
        ? args.paths
        : typeof args.path === 'string'
          ? [args.path]
          : [];

      const { items, errors, origin } = registerAndDescribePaths(rawPaths, port);

      if (items.length === 0) {
        const errText = errors.length > 0 ? errors.join('; ') : 'No valid media paths provided.';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: errText }],
            structuredContent: { items: [], errors, origin },
          },
        };
      }

      const summaryParts = items.map((it) => `${it.name} (${it.sizeHuman})`);
      const receipt =
        errors.length > 0
          ? `Displayed: ${summaryParts.join(', ')} [skipped: ${errors.join('; ')}]`
          : `Displayed: ${summaryParts.join(', ')}`;

      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: receipt }],
          structuredContent: {
            displayMode: args.mode === 'peek' ? 'peek' : 'default',
            loop: Boolean(args.loop),
            autoplay: Boolean(args.autoplay),
            origin,
            items,
            errors,
          },
        },
      };
    }

    if (toolName === 'open_modal') {
      const targetKind = args.mode === 'video' ? 'video' : 'image';
      const rawPaths = Array.isArray(args.paths) ? args.paths : [];
      const validPaths = rawPaths
        .filter((p) => typeof p === 'string' && p.trim())
        .map((p) => toLocalPath(p))
        .filter(Boolean)
        .filter((p) => {
          try {
            const ext = extname(p).toLowerCase();
            return MIME_BY_EXT[ext]?.kind === targetKind && statSync(p).isFile();
          } catch {
            return false;
          }
        });

      if (validPaths.length === 0) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: 'No valid paths' }],
            structuredContent: { modalOpened: false },
          },
        };
      }

      const requestId = `m${nextModalReqSeq++}`;
      const opened = await openNativeModal({
        requestId,
        mode: targetKind,
        paths: validPaths,
        startIndex: Number(args.startIndex) || 0,
        startTime: Number(args.startTime) || 0,
        loop: Boolean(args.loop),
      });

      const waitUrl = opened
        ? `http://127.0.0.1:${port}/modal-wait/${SESSION_TOKEN}/${requestId}`
        : null;

      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: opened ? 'Opened modal' : 'Fallback to inline modal' }],
          structuredContent: { modalOpened: opened, waitUrl },
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unknown tool: ${toolName}` },
    };
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

async function main() {
  const serverVersion = readServerVersion();
  const { server: httpServer, port } = await startMediaHttpServer();

  let shuttingDown = false;
  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    if (modalChild) {
      try {
        modalChild.stdin.end();
        modalChild.kill();
      } catch {}
      modalChild = null;
    }
    try {
      httpServer.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 300).unref();
    } catch {
      process.exit(0);
    }
  }

  let framingMode = 'line';
  let rawBuffer = Buffer.alloc(0);

  function writeOut(payload, mode) {
    const serialized = JSON.stringify(payload);
    if (mode === 'lsp') {
      const byteLen = Buffer.byteLength(serialized, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${serialized}`);
    } else {
      process.stdout.write(`${serialized}\n`);
    }
  }

  let rpcChain = Promise.resolve();

  // Never let a handler exception leave a request unanswered: reply with a JSON-RPC error.
  async function safeHandle(msg) {
    try {
      return await handleRpc(msg, { serverVersion, port });
    } catch (err) {
      process.stderr.write(`[media-preview] RPC error: ${err?.stack || err}\n`);
      if (msg && typeof msg === 'object' && msg.id !== undefined) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32603, message: `Internal error: ${err?.message || err}` },
        };
      }
      return null;
    }
  }

  function dispatch(parsed, mode) {
    rpcChain = rpcChain
      .then(async () => {
        if (Array.isArray(parsed)) {
          const out = (await Promise.all(parsed.map(safeHandle))).filter(Boolean);
          if (out.length > 0) writeOut(out, mode);
          return;
        }
        const resp = await safeHandle(parsed);
        if (resp) writeOut(resp, mode);
      })
      .catch((err) => {
        process.stderr.write(`[media-preview] dispatch error: ${err?.stack || err}\n`);
      });
  }

  function drain() {
    while (rawBuffer.length > 0) {
      const head = rawBuffer.subarray(0, Math.min(rawBuffer.length, 64)).toString('utf8');
      if (/^Content-Length:/i.test(head.trimStart())) {
        framingMode = 'lsp';
        const crlfIdx = rawBuffer.indexOf('\r\n\r\n');
        const lfIdx = crlfIdx < 0 ? rawBuffer.indexOf('\n\n') : -1;
        const headerEnd = crlfIdx >= 0 ? crlfIdx : lfIdx;
        const sepLen = crlfIdx >= 0 ? 4 : 2;
        if (headerEnd < 0) return;

        const headerStr = rawBuffer.subarray(0, headerEnd).toString('utf8');
        const match = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          rawBuffer = rawBuffer.subarray(headerEnd + sepLen);
          continue;
        }
        const contentLen = Number(match[1]);
        const frameLen = headerEnd + sepLen + contentLen;
        if (rawBuffer.length < frameLen) return;

        const body = rawBuffer.subarray(headerEnd + sepLen, frameLen).toString('utf8');
        rawBuffer = rawBuffer.subarray(frameLen);
        try {
          dispatch(JSON.parse(body), 'lsp');
        } catch {
          // Ignore malformed JSON frame
        }
        continue;
      }

      const nlIdx = rawBuffer.indexOf(0x0a);
      if (nlIdx < 0) return;
      const line = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
      rawBuffer = rawBuffer.subarray(nlIdx + 1);
      if (!line) continue;
      try {
        dispatch(JSON.parse(line), framingMode);
      } catch {
        // Ignore non-JSON lines
      }
    }
  }

  process.stdin.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    rawBuffer = rawBuffer.length === 0 ? buf : Buffer.concat([rawBuffer, buf]);
    drain();
  });

  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.stdin.resume();
}

main().catch((err) => {
  process.stderr.write(`[media-preview] Fatal error: ${err?.stack || err}\n`);
  process.exit(1);
});
