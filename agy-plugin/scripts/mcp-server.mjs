/**
 * tandem-codex MCP Server (零依赖 stdio JSON-RPC 2.0)
 * 桥接 dsh-tandem/index.js 的 5 个工具（通过环境变量 AGY_TANDEM_DIR 或父目录自动解析）：
 *   tandem_status / tandem_delegate / tandem_consult / tandem_check / tandem_reject
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

// 防止上游模块任何 console.log 污染 MCP stdout
const origStdoutWrite = process.stdout.write.bind(process.stdout);
console.log = (...a) => console.error(...a);
console.info = (...a) => console.error(...a);
console.warn = (...a) => console.error(...a);

const toolsMap = new Map();

function loadUserTandemConfig() {
  let base = {};
  const dshCfgPath = path.join(os.homedir(), '.dsh', 'tandem.json');
  try { base = JSON.parse(fs.readFileSync(dshCfgPath, 'utf8')); } catch {}
  const roots = new Set(Array.isArray(base.workRoots) ? base.workRoots : []);
  if (process.env.AGY_TANDEM_WORK_ROOTS) {
    for (const r of process.env.AGY_TANDEM_WORK_ROOTS.split(/[;,]/).map((s) => s.trim()).filter(Boolean)) {
      roots.add(r);
    }
  }
  roots.add(process.cwd());
  return {
    ...base,
    workRoots: [...roots],
    // AGY 下不走 DSH 宿主 user-role 注入，保留工具本身的会审标记与账本能力
    reviewGuardNotice: 'off',
    autoRescue: false,
  };
}

function makeCordisMockCtx() {
  const logger = {
    info: (...a) => console.error('[tandem]', ...a),
    warn: (...a) => console.error('[tandem WARN]', ...a),
    error: (...a) => console.error('[tandem ERR]', ...a),
    debug: () => {},
  };
  const toolsService = {
    register(def) {
      if (def && def.name) toolsMap.set(def.name, def);
      return () => { toolsMap.delete(def?.name); };
    },
  };
  const services = { tools: toolsService };
  return {
    logger,
    tools: toolsService,
    get(key) { return services[key]; },
    on() { return () => {}; },
    effect(fn) { try { return fn(); } catch { return () => {}; } },
    sessions: { get() { return undefined; } },
    agents: { turnBoundaryOf() { return undefined; } },
    reflect: { get() { return undefined; } },
  };
}

function normalizeSchema(params) {
  if (!params || typeof params !== 'object') {
    return { type: 'object', properties: {} };
  }
  if (params.type === 'object') return params;
  return { type: 'object', properties: params };
}

function renderResult(tool, args, value) {
  try {
    if (tool.output && typeof tool.output.render === 'function') {
      const blocks = tool.output.render(args, value);
      if (Array.isArray(blocks) && blocks.length) {
        return blocks.map((b) => {
          if (b && b.type === 'text') return { type: 'text', text: String(b.text ?? '') };
          return { type: 'text', text: JSON.stringify(b) };
        });
      }
    }
  } catch {}
  if (typeof value === 'string') return [{ type: 'text', text: value }];
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

let bootPromise = null;
async function ensureBooted() {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    const upstreamDir = process.env.AGY_TANDEM_DIR || path.resolve(PLUGIN_ROOT, '..');
    const upstreamEntry = path.join(upstreamDir, 'index.js');
    if (!fs.existsSync(upstreamEntry)) {
      throw new Error(`Missing dsh-tandem/index.js at ${upstreamEntry}. Set AGY_TANDEM_DIR to your dsh-tandem directory.`);
    }
    const mod = await import(pathToFileURL(upstreamEntry).href);
    const ctx = makeCordisMockCtx();
    const cfg = loadUserTandemConfig();
    await mod.apply(ctx, cfg);
  })();
  return bootPromise;
}

function send(msg) {
  origStdoutWrite(JSON.stringify(msg) + '\n');
}

async function handleMessage(raw) {
  let req;
  try { req = JSON.parse(raw); } catch { return; }
  const { id, method, params } = req;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'tandem-codex-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'notifications/initialized' || id === undefined) return;
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  try {
    await ensureBooted();
  } catch (e) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: `tandem boot failed: ${e?.stack || e?.message || e}` },
    });
    return;
  }

  if (method === 'tools/list') {
    const tools = [...toolsMap.values()].map((t) => ({
      name: t.name,
      description: t.description || '',
      inputSchema: normalizeSchema(t.parameters),
    }));
    send({ jsonrpc: '2.0', id, result: { tools } });
    return;
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments || {};
    const tool = toolsMap.get(toolName);
    if (!tool) {
      send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: `Unknown tandem tool: ${toolName}` }] },
      });
      return;
    }
    try {
      const ac = new AbortController();
      const execCtx = {
        sessionId: process.env.ANTIGRAVITY_CONVERSATION_ID || 'agy-session',
        signal: ac.signal,
        cwd: process.cwd(),
      };
      const value = await tool.execute(args, execCtx);
      const content = renderResult(tool, args, value);
      send({ jsonrpc: '2.0', id, result: { content } });
    } catch (e) {
      send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: String(e?.stack || e?.message || e) }] },
      });
    }
    return;
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  while (buf.length > 0) {
    if (buf.startsWith('Content-Length:')) {
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const m = buf.slice(0, headerEnd).match(/Content-Length:\s*(\d+)/i);
      const len = m ? parseInt(m[1], 10) : 0;
      const total = headerEnd + 4 + len;
      if (Buffer.byteLength(buf, 'utf8') < total) return;
      const body = buf.slice(headerEnd + 4, total);
      buf = buf.slice(total);
      handleMessage(body);
    } else {
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) handleMessage(line);
    }
  }
});
