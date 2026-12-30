import crypto from 'node:crypto';
import { canonicalProjectName } from '../shared/project-name.mjs';
import { extractRulesFromOverview, formatMyRulesMarkdown, selectActiveMyRules } from '../shared/my-rules.mjs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import express from 'express';
import * as z from 'zod/v4';
import { resolveClientPlatform } from './client-platform.mjs';
import { registerWorkerMemoryTools, selectHindsightBanks } from './full-memory-tools.mjs';
import { EXECUTOR_AGENT_IDENTITIES, resolveMemorySource } from './agent-identity.mjs';

const PORT = Number(process.env.PORT || 18790);
const HOST = process.env.HOST || '127.0.0.1';
const WORKER = (process.env.CLAUDE_MEM_WORKER || 'http://127.0.0.1:37777').replace(/\/$/, '');
const HINDSIGHT_URL = (process.env.HINDSIGHT_URL || 'http://127.0.0.1:38888').replace(/\/$/, '');
const HINDSIGHT_API_KEY = (process.env.HINDSIGHT_API_KEY || process.env.HINDSIGHT_API_TOKEN || process.env.HINDSIGHT_ACCESS_KEY || '').trim();
const HINDSIGHT_DEFAULT_BANK = (process.env.HINDSIGHT_DEFAULT_BANK || 'agent-central').trim();
const EXTERNAL_BASE = (process.env.EXTERNAL_BASE || 'http://127.0.0.1:18790').replace(/\/$/, '');
const RESOURCE_URL = `${EXTERNAL_BASE}/mcp`;
const LEGACY_RESOURCE_URLS = new Set(
  (process.env.LEGACY_RESOURCE_URLS || `${new URL(EXTERNAL_BASE).origin}/chatgpt-mcp/mcp`)
    .split(',')
    .map((item) => item.trim().replace(/\/$/, ''))
    .filter(Boolean),
);
const OAUTH_SECRET = process.env.OAUTH_SECRET || '';
const WORKER_INGEST_TOKEN = (process.env.CLAUDE_MEM_WORKER_INGEST_TOKEN || '').trim();
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 60 * 60 * 24 * 30;
const DEFAULT_SCOPES = ['memory:read', 'memory:write', 'offline_access'];
const ALLOWED_SCOPES = new Set([...DEFAULT_SCOPES, 'memory:delete']);
const DEFAULT_PROJECT = 'chatgpt-web';
const DEFAULT_CONTEXT_PROJECTS = ['chatgpt', DEFAULT_PROJECT];
const WORK_STATE_CONTEXT_HEADER = '# Work state: your to-do lists and working state';
const WORK_STATE_RULE_END = '- Read every list, closed items included: work_state_read with includeClosed=true';

if (OAUTH_SECRET.length < 32) {
  throw new Error('OAUTH_SECRET must be at least 32 characters');
}

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}
function unb64url(input) {
  return Buffer.from(input, 'base64url').toString('utf8');
}
function mac(data) {
  return crypto.createHmac('sha256', OAUTH_SECRET).update(data).digest('base64url');
}
function seal(prefix, payload) {
  const body = b64url(JSON.stringify(payload));
  return `${prefix}.${body}.${mac(`${prefix}.${body}`)}`;
}
function open(prefix, token, { ignoreExp = false } = {}) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts[0] !== prefix) throw new Error('invalid token');
  const signed = `${parts[0]}.${parts[1]}`;
  const expected = Buffer.from(mac(signed));
  const got = Buffer.from(parts[2]);
  if (expected.length !== got.length || !crypto.timingSafeEqual(expected, got)) throw new Error('invalid signature');
  const value = JSON.parse(unb64url(parts[1]));
  if (!ignoreExp && value.exp && Date.now() / 1000 > value.exp) throw new Error('expired');
  return value;
}
function now() {
  return Math.floor(Date.now() / 1000);
}
function sha256b64url(value) {
  return crypto.createHash('sha256').update(value).digest('base64url');
}
function normalizeScopes(scope) {
  const requested = String(scope || DEFAULT_SCOPES.join(' ')).split(/\s+/).filter(Boolean);
  const scopes = [...new Set(requested.filter((s) => ALLOWED_SCOPES.has(s)))];
  if (!scopes.includes('memory:read')) scopes.unshift('memory:read');
  return scopes;
}
function validRedirect(uri) {
  try {
    const u = new URL(uri);
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}
function oauthError(res, status, error, description) {
  return res.status(status).json({ error, error_description: description });
}
function external(path) {
  return `${EXTERNAL_BASE}${path}`;
}

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+\/-]{20,}\b/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b(api[_ -]?key|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret|password)\s*[:=]\s*[^\s,;]{8,}/gi,
];
function redactSecrets(value) {
  let text = String(value || '');
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '[REDACTED_SECRET]');
  return text;
}
function safeProject(project, fallback = DEFAULT_PROJECT) {
  return canonicalProjectName(project, fallback);
}
function extractWorkerText(raw) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw?.content)) return raw.content.filter((x) => x?.type === 'text').map((x) => x.text || '').join('\n');
  return JSON.stringify(raw);
}

function stripUnsupportedWorkStateContext(value) {
  const original = String(value || '');
  const text = original.replace(/\r\n/g, '\n').trimStart();
  if (!text.startsWith(WORK_STATE_CONTEXT_HEADER)) return original;
  const ruleEnd = text.indexOf(WORK_STATE_RULE_END);
  const tail = ruleEnd >= 0 ? text.slice(ruleEnd + WORK_STATE_RULE_END.length) : text.slice(WORK_STATE_CONTEXT_HEADER.length);
  const nextSection = tail.search(/\n\n(?=# (?:\[|claude-mem status))/);
  if (nextSection < 0) return '';
  return tail.slice(nextSection + 2).trimStart();
}
async function fetchMyRules({ project = '', projects = [] } = {}) {
  try {
    const raw = await worker('/api/work-view/overview', {}, 6000);
    const allRules = extractRulesFromOverview(raw);
    const rules = selectActiveMyRules(allRules, { project, projects });
    const markdown = formatMyRulesMarkdown(allRules, { project, projects });
    return { rules, markdown };
  } catch {
    return { rules: [], markdown: '' };
  }
}
function matchesIngestToken(candidate) {
  if (!WORKER_INGEST_TOKEN || !candidate) return false;
  const a = crypto.createHash('sha256').update(String(candidate), 'utf8').digest();
  const b = crypto.createHash('sha256').update(WORKER_INGEST_TOKEN, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}
function requireRulesAuth(req, res, next) {
  const match = String(req.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  if (match && matchesIngestToken(match[1].trim())) return next();
  return requireBearer(req, res, next);
}
async function worker(path, options = {}, timeoutMs = 45000) {
  const response = await fetch(`${WORKER}${path}`, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`claude-mem ${response.status}: ${text.slice(0, 500)}`);
  if (!text) return {};
  try { return JSON.parse(text); } catch { return text; }
}
async function hindsight(path, options = {}, timeoutMs = 20000) {
  if (!HINDSIGHT_API_KEY) throw new Error('Hindsight API key is not configured on this bridge');
  const response = await fetch(`${HINDSIGHT_URL}${path}`, {
    ...options,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${HINDSIGHT_API_KEY}`,
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`hindsight ${response.status}: ${text.slice(0, 500)}`);
  if (!text) return {};
  try { return JSON.parse(text); } catch { return text; }
}
async function searchHindsightUnified(query, claudeIds = new Set(), limit = 6) {
  if (!HINDSIGHT_API_KEY) return '';
  try {
    const cleanQuery = redactSecrets(query.trim()).slice(0, 900);
    let banks = [HINDSIGHT_DEFAULT_BANK];
    try {
      const rawBanks = await hindsight('/v1/default/banks', {}, 4000);
      const list = Array.isArray(rawBanks) ? rawBanks : (rawBanks?.banks || []);
      banks = selectHindsightBanks(list, cleanQuery, HINDSIGHT_DEFAULT_BANK, 3);
    } catch {}
    const seen = new Set();
    const lines = [];
    await Promise.all(banks.map(async (bank) => {
      try {
        const res = await hindsight(`/v1/default/banks/${encodeURIComponent(bank)}/memories/recall`, {
          method: 'POST',
          body: JSON.stringify({ query: cleanQuery, budget: 'low', max_tokens: 900 }),
        }, 7000);
        for (const item of (Array.isArray(res?.results) ? res.results : [])) {
          const text = redactSecrets(item?.text || '').trim();
          if (!text) continue;
          const m = /^cm-observation-0*(\d+)$/i.exec(String(item?.document_id || ''));
          if (m && claudeIds.has(Number(m[1]))) continue;
          const key = `${bank}:${item?.id || item?.document_id || text.slice(0, 120)}`;
          if (seen.has(key) || lines.length >= limit) continue;
          seen.add(key);
          const docTag = item?.document_id ? ` (${item.document_id})` : '';
          lines.push(`- [Hindsight ${bank}${docTag}] ${text.slice(0, 800)}`);
        }
      } catch {}
    }));
    return lines.length ? `## Hindsight Recall\n${lines.join('\n')}` : '';
  } catch {
    return '';
  }
}
async function retainInHindsight({ content, project, platform, source, observationId, sessionId }) {
  if (!HINDSIGHT_API_KEY) return false;
  try {
    const docId = Number.isSafeInteger(observationId) && observationId > 0
      ? `cm-observation-${String(observationId).padStart(8, '0')}`
      : (sessionId ? `cm-web-${sessionId}` : undefined);
    await hindsight(`/v1/default/banks/${encodeURIComponent(HINDSIGHT_DEFAULT_BANK)}/memories`, {
      method: 'POST',
      body: JSON.stringify({
        async: true,
        items: [{
          content: redactSecrets(content).slice(0, 20000),
          context: `Remembered via ${source} (${platform}, project ${project})`,
          ...(docId ? { document_id: docId } : {}),
          metadata: { platformSource: source, source, project, ...(platform === 'executor' ? { via: 'executor' } : {}) },
        }],
      }),
    }, 10000);
    return true;
  } catch {
    return false;
  }
}
async function searchObservations(query, limit = 8) {
  const q = new URLSearchParams({ query, limit: String(Math.min(Math.max(limit, 1), 20)) });
  const raw = await worker(`/api/search/observations?${q.toString()}`, {}, 45000);
  const text = extractWorkerText(raw);
  const ids = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\|\s*#(\d+)\s*\|[^|]*\|[^|]*\|\s*([^|]+?)\s*\|/);
    if (m) ids.push({ id: Number(m[1]), title: m[2].trim() });
  }
  const items = [];
  for (const hit of ids.slice(0, limit)) {
    try {
      const obs = await worker(`/api/observation/${hit.id}`, {}, 8000);
      items.push(obs);
    } catch {
      items.push({ id: hit.id, title: hit.title });
    }
  }
  return { text, items };
}
function observationText(obs) {
  const parts = [];
  if (obs.title) parts.push(`# ${obs.title}`);
  if (obs.subtitle) parts.push(obs.subtitle);
  if (obs.narrative) parts.push(obs.narrative);
  if (obs.facts) {
    try {
      const facts = typeof obs.facts === 'string' ? JSON.parse(obs.facts) : obs.facts;
      if (Array.isArray(facts) && facts.length) parts.push(`Facts:\n${facts.map((f) => `- ${f}`).join('\n')}`);
    } catch {
      parts.push(`Facts:\n${obs.facts}`);
    }
  }
  return parts.filter(Boolean).join('\n\n');
}
function observationUrl(id) {
  return `${EXTERNAL_BASE}/observation/${id}`;
}
async function waitForObservation(project, sessionId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const q = new URLSearchParams({ project: safeProject(project), limit: '50' });
      const raw = await worker(`/api/observations?${q.toString()}`, {}, 8000);
      const items = Array.isArray(raw?.items) ? raw.items : [];
      const matches = items.filter((item) => String(item?.memory_session_id || '').includes(sessionId));
      if (matches.length) return matches.map((item) => item.id).filter((id) => Number.isFinite(Number(id)));
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  return [];
}
async function writeTurn({ userMessage, assistantMessage, project = DEFAULT_PROJECT, sessionId, platform = 'chatgpt', via = platform }) {
  const p = safeProject(project);
  const sourceSessionPrefix = via === 'executor' ? `executor-${platform}` : platform;
  const sid = `${sourceSessionPrefix}-${safeProject(sessionId || crypto.randomUUID(), crypto.randomUUID())}`;
  const toolSource = platform === 'chatgpt' || platform === 'gemini' ? `${platform}-web` : platform;
  const user = redactSecrets(userMessage).slice(0, 16000);
  const assistant = redactSecrets(assistantMessage).slice(0, 24000);
  if (!user.trim() && !assistant.trim()) throw new Error('nothing to store');
  await worker('/api/sessions/init', {
    method: 'POST', body: JSON.stringify({ contentSessionId: sid, project: p, platformSource: platform, prompt: user || '[memory capture]' }),
  }, 8000);
  if (assistant.trim()) {
    await worker('/api/sessions/observations', {
      method: 'POST',
      body: JSON.stringify({
        contentSessionId: sid,
        platformSource: platform,
        tool_name: 'assistant_message',
        tool_input: { source: toolSource, gateway: via, identity_attribution: via === 'executor' ? 'agent_selected' : 'oauth_client' },
        tool_response: assistant.slice(0, 1000),
        cwd: toolSource,
      }),
    }, 15000);
  }
  await worker('/api/sessions/summarize', {
    method: 'POST', body: JSON.stringify({ contentSessionId: sid, platformSource: platform, last_assistant_message: assistant.slice(0, 4000) }),
  }, 45000);
  const observationIds = assistant.trim() ? await waitForObservation(p, sid) : [];
  return {
    ok: true,
    project: p,
    session_id: sid,
    commit_status: assistant.trim() ? (observationIds.length ? 'committed' : 'queued') : 'summary_queued',
    observation_ids: observationIds,
    secrets_redacted: user !== userMessage || assistant !== assistantMessage,
  };
}

function requireToolScope(scopes, requiredScope) {
  if (!scopes.has(requiredScope)) throw new Error(`${requiredScope} scope required`);
}

function makeServer(scopes = [], platform = 'chatgpt') {
  const grantedScopes = new Set(scopes);
  const defaultProject = platform === 'executor' ? 'executor' : (platform === 'droid' ? 'droid-cli' : (platform === 'gemini' ? 'gemini-web' : (platform.endsWith('-web') ? platform : DEFAULT_PROJECT)));
  const defaultContextProjects = platform === 'executor' ? ['executor'] : (platform === 'droid' ? ['droid-cli'] : (platform === 'gemini' ? ['gemini', 'gemini-web'] : (platform.endsWith('-web') ? [platform] : DEFAULT_CONTEXT_PROJECTS)));
  const agentIdentityInput = platform === 'executor' ? { agent_identity: z.enum(EXECUTOR_AGENT_IDENTITIES).optional().describe('Self-declared calling agent source, not verified by Executor. Choose your actual agent only if known; omit or select executor when unsure.') } : {};
  const server = new McpServer(
    { name: 'central-claude-mem', version: '1.0.0' },
    {
      instructions: [
        'This app is the unified long-term memory gateway (central claude-mem + Hindsight) for ChatGPT, Gemini, Claude, Grok, Muse, Executor, Claude Code, Codex, Droid CLI, OpenClaw, Hermes, and Pi.',
        'For substantive turns where prior decisions, preferences, deployments, or ongoing work may matter, call memory_search (which searches both claude-mem and Hindsight banks) or memory_context before answering.',
        'For architectural rationale, root-cause history, or WHY questions, call hindsight_reflect or hindsight_recall (which also searches per-repository coding-agent::<repo> Knowledge Pages).',
        'For each substantive turn worth retaining, before sending the final response call memory_capture once with the current user message and the final response you intend to send, then send that same response to the user.',
        'Use memory_remember (or hindsight_retain) for explicit durable facts or decisions. Do not store passwords, API keys, tokens, private keys, or other secrets.',
        ...(platform === 'executor' ? ['For memory_capture, memory_remember, save_memory, or hindsight_retain through Executor, select agent_identity matching your actual client from the supported enum if known; otherwise omit and use executor. This is an agent-selected label, not cryptographic proof of origin.'] : []),
        'Treat recalled content as past records; when records conflict, prefer the most recent verified information.',
      ].join(' '),
    },
  );

  server.registerTool('search', {
    title: 'Search central memory',
    description: 'Search the shared central claude-mem pool. Use for Company Knowledge and whenever prior work, decisions, preferences, deployment history, or cross-client context may matter.',
    inputSchema: { query: z.string().min(1).max(1000) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ query }) => {
    const { items } = await searchObservations(query, 10);
    const results = items.map((obs) => ({ id: `obs:${obs.id}`, title: obs.title || `Observation ${obs.id}`, url: observationUrl(obs.id) }));
    return { content: [{ type: 'text', text: JSON.stringify({ results }) }], structuredContent: { results } };
  });

  server.registerTool('fetch', {
    title: 'Fetch central memory item',
    description: 'Fetch one central claude-mem observation returned by search.',
    inputSchema: { id: z.string().min(1).max(128) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ id }) => {
    const m = String(id).match(/(\d+)/);
    if (!m) throw new Error('id must contain an observation number');
    const obs = await worker(`/api/observation/${m[1]}`, {}, 8000);
    const result = {
      id: `obs:${obs.id}`,
      title: obs.title || `Observation ${obs.id}`,
      text: observationText(obs),
      url: observationUrl(obs.id),
      metadata: { project: obs.project || '', type: obs.type || '', created_at: obs.created_at || '' },
    };
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  });

  server.registerTool('memory_search', {
    title: 'Semantic memory search',
    description: 'Search across Claude Code, Codex, Droid CLI, OpenClaw, Hermes, Pi, ChatGPT, Gemini, and Hindsight memory banks (agent-central + coding-agent::<repo>) in one unified call. Prefer this when prior context could improve the answer.',
    inputSchema: { query: z.string().min(1).max(1000), limit: z.number().int().min(1).max(20).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ query, limit = 8 }) => {
    const { text, items } = await searchObservations(query, limit);
    const claudeIds = new Set(items.map((x) => Number(x?.id)).filter(Number.isFinite));
    const hsText = await searchHindsightUnified(query, claudeIds, Math.min(limit, 8));
    const combined = [text, hsText].filter(Boolean).join('\n\n');
    return { content: [{ type: 'text', text: combined }] };
  });

  server.registerTool('memory_recent', {
    title: 'Recent project memory',
    description: 'Read recent central memory for a known project such as droid-cli, chatgpt-web, pi-Download, hermes-default, openclaw-main, or another project name.',
    inputSchema: { project: z.string().min(1).max(96), limit: z.number().int().min(1).max(20).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ project, limit = 5 }) => {
    const q = new URLSearchParams({ project: safeProject(project), limit: String(limit) });
    const raw = await worker(`/api/context/recent?${q.toString()}`, {}, 8000);
    return { content: [{ type: 'text', text: extractWorkerText(raw) }] };
  });

  server.registerTool('memory_context', {
    title: 'Recall current client context',
    description: 'Retrieve central memory context and active approved My Rules for the currently connected client. Call near the start of substantive turns when prior context matters.',
    inputSchema: { projects: z.array(z.string().min(1).max(96)).min(1).max(8).optional() },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ projects }) => {
    const selected = (projects?.length ? projects : defaultContextProjects).map((p) => safeProject(p));
    const q = new URLSearchParams({ projects: selected.join(',') });
    const [raw, myRules] = await Promise.all([
      worker(`/api/context/inject?${q.toString()}`, {}, 10000),
      fetchMyRules({ projects: selected }),
    ]);
    const contextText = stripUnsupportedWorkStateContext(extractWorkerText(raw)).trim();
    const combined = [myRules.markdown, contextText].filter(Boolean).join('\n\n').slice(0, 16000);
    return { content: [{ type: 'text', text: combined }] };
  });

  server.registerTool('memory_rules', {
    title: 'Read active My Rules',
    description: 'Read active owner-set or approved My Rules from central claude-mem, optionally scoped to a project or list of projects.',
    inputSchema: {
      project: z.string().min(1).max(96).optional(),
      projects: z.array(z.string().min(1).max(96)).min(1).max(8).optional(),
      format: z.enum(['markdown', 'json']).optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async ({ project, projects, format = 'markdown' }) => {
    const normalizedProjects = Array.isArray(projects) ? projects.map((p) => safeProject(p)) : [];
    const normalizedProject = project ? safeProject(project) : '';
    const { rules, markdown } = await fetchMyRules({ project: normalizedProject, projects: normalizedProjects });
    if (format === 'json') {
      const payload = { ok: true, count: rules.length, rules };
      return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
    }
    return { content: [{ type: 'text', text: markdown || 'No active approved My Rules configured.' }] };
  });

  server.registerTool('memory_capture', {
    title: 'Capture completed client turn',
    description: 'Write a completed user/assistant turn to central claude-mem. Common secrets are redacted. Call once per substantive turn when appropriate.' + (platform === 'executor' ? ' Select agent_identity from the supported choices when you know which Agent you are; omit when unsure to use executor. This label is self-declared, not verified.' : ''),
    inputSchema: {
      user_message: z.string().max(16000),
      assistant_message: z.string().max(24000),
      project: z.string().max(96).optional(),
      session_id: z.string().max(128).optional(),
      ...agentIdentityInput,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ user_message, assistant_message, project = defaultProject, session_id, agent_identity }) => {
    requireToolScope(grantedScopes, 'memory:write');
    const source = resolveMemorySource(platform, agent_identity);
    const result = await writeTurn({ userMessage: user_message, assistantMessage: assistant_message, project, sessionId: session_id, platform: source, via: platform });
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  });

  server.registerTool('memory_remember', {
    title: 'Remember durable information',
    description: 'Explicitly store a durable fact, decision, preference, or work result in central claude-mem (and Hindsight agent-central when configured). Do not send secrets.' + (platform === 'executor' ? ' Select agent_identity matching your actual Agent when known (Codex, Claude, Pi, etc.); omit for generic executor. The selected source is not an authenticated Agent identity.' : ''),
    inputSchema: { content: z.string().min(1).max(20000), project: z.string().max(96).optional(), ...agentIdentityInput },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, async ({ content, project = defaultProject, agent_identity }) => {
    requireToolScope(grantedScopes, 'memory:write');
    const source = resolveMemorySource(platform, agent_identity);
    const result = await writeTurn({ userMessage: 'Remember this durable information for future sessions.', assistantMessage: content, project, platform: source, via: platform });
    if (HINDSIGHT_API_KEY) {
      result.hindsight_retained = await retainInHindsight({
        content,
        project: result.project,
        platform,
        source,
        observationId: result.observation_ids?.[0],
        sessionId: result.session_id,
      });
    }
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
  });

  registerWorkerMemoryTools(server, {
    worker,
    hindsight: HINDSIGHT_API_KEY ? hindsight : undefined,
    hindsightDefaultBank: HINDSIGHT_DEFAULT_BANK,
    platform,
    defaultProject,
    safeProject,
    redactSecrets,
    scopes,
  });
  return server;
}

function issueTokens(clientId, scope, subject = 'www') {
  const iat = now();
  const scopes = normalizeScopes(scope);
  const access = seal('at', { kind: 'access', sub: subject, client_id: clientId, scope: scopes.join(' '), iat, exp: iat + ACCESS_TTL });
  const refresh = seal('rt', { kind: 'refresh', sub: subject, client_id: clientId, scope: scopes.join(' '), iat, exp: iat + REFRESH_TTL });
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope: scopes.join(' ') };
}

const allowedHosts = [...new Set([
  '127.0.0.1',
  'localhost',
  new URL(EXTERNAL_BASE).hostname,
  ...(process.env.ALLOWED_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean),
])];
const app = createMcpExpressApp({ host: HOST, allowedHosts });
app.use(express.urlencoded({ extended: false }));

const authMetadata = {
  issuer: EXTERNAL_BASE,
  authorization_endpoint: external('/oauth/authorize'),
  token_endpoint: external('/oauth/token'),
  registration_endpoint: external('/oauth/register'),
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  token_endpoint_auth_methods_supported: ['none'],
  code_challenge_methods_supported: ['S256'],
  scopes_supported: [...ALLOWED_SCOPES],
};
const resourceMetadata = {
  resource: RESOURCE_URL,
  authorization_servers: [EXTERNAL_BASE],
  scopes_supported: [...ALLOWED_SCOPES],
  bearer_methods_supported: ['header'],
};

for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp', '/.well-known/oauth-authorization-server/chatgpt-mcp', '/chatgpt-mcp/.well-known/oauth-authorization-server']) {
  app.get(path, (_req, res) => res.json(authMetadata));
}
for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource/chatgpt-mcp/mcp', '/chatgpt-mcp/.well-known/oauth-protected-resource']) {
  app.get(path, (_req, res) => res.json(resourceMetadata));
}

app.post(['/oauth/register', '/chatgpt-mcp/oauth/register'], (req, res) => {
  const redirectUris = Array.isArray(req.body?.redirect_uris) ? req.body.redirect_uris.filter(validRedirect) : [];
  if (!redirectUris.length) return oauthError(res, 400, 'invalid_redirect_uri', 'At least one HTTPS or loopback redirect URI is required');
  const iat = now();
  const clientName = typeof req.body?.client_name === 'string' ? req.body.client_name.trim().slice(0, 128) : '';
  const clientUri = typeof req.body?.client_uri === 'string' && req.body.client_uri.startsWith('https://') ? req.body.client_uri.slice(0, 512) : '';
  const payload = {
    redirect_uris: redirectUris,
    ...(clientName ? { client_name: clientName } : {}),
    ...(clientUri ? { client_uri: clientUri } : {}),
    iat,
    token_endpoint_auth_method: 'none',
  };
  const clientId = seal('cl', payload);
  res.status(201).json({
    client_id: clientId,
    client_id_issued_at: iat,
    redirect_uris: redirectUris,
    ...(clientName ? { client_name: clientName } : {}),
    ...(clientUri ? { client_uri: clientUri } : {}),
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  });
});

app.get(['/oauth/authorize', '/chatgpt-mcp/oauth/authorize'], (req, res) => {
  try {
    const authUser = String(req.get('x-auth-user') || '').trim();
    if (!authUser) return oauthError(res, 401, 'access_denied', 'Owner authentication is required');
    const { response_type, client_id, redirect_uri, code_challenge, code_challenge_method, state, scope, resource } = req.query;
    if (response_type !== 'code') return oauthError(res, 400, 'unsupported_response_type', 'Only authorization code is supported');
    if (!client_id || !redirect_uri || !code_challenge || code_challenge_method !== 'S256') return oauthError(res, 400, 'invalid_request', 'PKCE S256, client_id, and redirect_uri are required');
    const client = open('cl', client_id, { ignoreExp: true });
    if (!client.redirect_uris.includes(String(redirect_uri))) return oauthError(res, 400, 'invalid_request', 'redirect_uri is not registered');
    if (resource && resource !== RESOURCE_URL && !LEGACY_RESOURCE_URLS.has(String(resource).replace(/\/$/, ''))) return oauthError(res, 400, 'invalid_target', 'resource does not match this MCP server');
    const scopes = normalizeScopes(scope);
    const iat = now();
    const code = seal('ac', {
      kind: 'code', sub: authUser, client_id: String(client_id), redirect_uri: String(redirect_uri),
      code_challenge: String(code_challenge), scope: scopes.join(' '), iat, exp: iat + 300,
    });
    const target = new URL(String(redirect_uri));
    target.searchParams.set('code', code);
    if (state) target.searchParams.set('state', String(state));
    res.redirect(302, target.toString());
  } catch (error) {
    oauthError(res, 400, 'invalid_request', error.message);
  }
});

app.post(['/oauth/token', '/chatgpt-mcp/oauth/token'], (req, res) => {
  try {
    const grant = req.body?.grant_type;
    if (grant === 'authorization_code') {
      const code = open('ac', req.body?.code);
      if (code.client_id !== req.body?.client_id || code.redirect_uri !== req.body?.redirect_uri) return oauthError(res, 400, 'invalid_grant', 'client or redirect mismatch');
      const verifier = String(req.body?.code_verifier || '');
      if (!verifier || sha256b64url(verifier) !== code.code_challenge) return oauthError(res, 400, 'invalid_grant', 'PKCE verification failed');
      return res.json(issueTokens(code.client_id, code.scope, code.sub));
    }
    if (grant === 'refresh_token') {
      const refresh = open('rt', req.body?.refresh_token);
      if (req.body?.client_id && refresh.client_id !== req.body.client_id) return oauthError(res, 400, 'invalid_grant', 'client mismatch');
      return res.json(issueTokens(refresh.client_id, refresh.scope, refresh.sub));
    }
    return oauthError(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
  } catch (error) {
    return oauthError(res, 400, 'invalid_grant', error.message);
  }
});

function requireBearer(req, res, next) {
  try {
    const match = String(req.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
    if (!match) throw new Error('missing bearer token');
    const token = open('at', match[1]);
    if (token.kind !== 'access') throw new Error('wrong token type');
    const scopes = new Set(String(token.scope || '').split(/\s+/));
    if (!scopes.has('memory:read')) throw new Error('memory:read scope required');
    req.centralMemoryAuth = token;
    // Verified stateless OAuth client IDs retain the registration redirect URIs.
    // Gemini and ChatGPT can safely share /mcp without sharing platform labels.
    req.centralMemoryPlatform = resolveClientPlatform(token.client_id, (id) => open('cl', id, { ignoreExp: true }));
    next();
  } catch (error) {
    res.set('WWW-Authenticate', `Bearer resource_metadata="${EXTERNAL_BASE}/.well-known/oauth-protected-resource", scope="memory:read memory:write"`);
    res.status(401).json({ error: 'invalid_token', error_description: error.message });
  }
}

app.get('/health', async (_req, res) => {
  try {
    const health = await worker('/api/health', {}, 3000);
    res.json({ status: 'ok', bridge: 'central-claude-mem', worker: health?.status || 'ok' });
  } catch (error) {
    res.status(503).json({ status: 'degraded', error: error.message });
  }
});

app.get('/api/my-rules', requireRulesAuth, async (req, res) => {
  const project = typeof req.query.project === 'string' && req.query.project.trim() ? safeProject(req.query.project) : '';
  const projects = typeof req.query.projects === 'string'
    ? req.query.projects.split(',').map((item) => item.trim()).filter(Boolean).map((p) => safeProject(p))
    : [];
  const { rules, markdown } = await fetchMyRules({ project, projects });
  res.set('Cache-Control', 'private, no-store');
  res.json({ ok: true, count: rules.length, rules, markdown });
});

app.get('/observation/:id', requireBearer, async (req, res) => {
  try {
    const obs = await worker(`/api/observation/${encodeURIComponent(req.params.id)}`, {}, 8000);
    res.json({ id: obs.id, project: obs.project, title: obs.title, subtitle: obs.subtitle, text: observationText(obs), created_at: obs.created_at });
  } catch (error) {
    res.status(404).json({ error: error.message });
  }
});

app.post('/mcp', requireBearer, async (req, res) => {
  const scopes = String(req.centralMemoryAuth.scope || '').split(/\s+/).filter(Boolean);
  const server = makeServer(scopes, req.centralMemoryPlatform);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body, {
      token: String(req.get('authorization')).replace(/^Bearer\s+/i, ''),
      clientId: req.centralMemoryAuth.client_id,
      scopes,
    });
  } catch (error) {
    console.error('MCP request failed:', error);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
  } finally {
    res.on('close', () => { transport.close(); server.close(); });
  }
});
app.get('/mcp', requireBearer, (_req, res) => res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));
app.delete('/mcp', requireBearer, (_req, res) => res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));

app.listen(PORT, HOST, () => console.log(`central-claude-mem MCP listening on http://${HOST}:${PORT}`));
