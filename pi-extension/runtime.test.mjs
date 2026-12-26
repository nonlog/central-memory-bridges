import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CLAUDE_MEM_WORKER_URL = "https://worker.test";
process.env.CLAUDE_MEM_SEMANTIC_INJECT = "false";
const initialRecallDir = mkdtempSync(join(tmpdir(), "pi-recall-init-"));
process.env.MEMORY_RECALL_CONFIG = join(initialRecallDir, "recall.json");
writeFileSync(process.env.MEMORY_RECALL_CONFIG, JSON.stringify({ mode: "off" }));

const calls = [];
let initMode = "normal";
let nativePromptCurrent = true;
let workerVersion = "14.0.1";
let workStatePayload = "";

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
  calls.push({ route: url.pathname, query: url.searchParams.toString(), method: String(init.method || "GET"), body });

  if (url.pathname === "/api/version") return Response.json({version:workerVersion});
  if (url.pathname === "/api/context/inject") return new Response("Useful project memory");
  if (url.pathname === "/api/sessions/native-prompt-capability") {
    return Response.json({ nativePromptId: 1 });
  }
  if (url.pathname === "/api/sessions/init") {
    if (initMode === "private") return Response.json({ sessionDbId: 42, skipped: true, reason: "private" });
    if (initMode === "error") return new Response("unavailable", { status: 503 });
    return Response.json({
      sessionDbId: 42,
      nativePromptId: body.nativePromptId,
      nativePromptCurrent,
      ...(initMode === "duplicate" ? { skipped: true, reason: "duplicate" } : {}),
    });
  }
  if (url.pathname === "/api/sessions/observations") return Response.json({ ok: true });
  if (url.pathname === "/api/sessions/summarize") return Response.json({ ok: true });
  if (url.pathname === "/api/mem-search") {
    return Response.json({
      content: [{
        type: "text",
        text: body?.continuation
          ? "mem-search step 2 of 3 — context"
          : "mem-search step 3 of 3 — selected details",
      }],
    });
  }
  if (url.pathname === "/api/dumb-search") return Response.json({content:[{type:"text",text:"dumb-search shallow detail"}]});
  if (url.pathname === "/api/search") return Response.json(
    url.searchParams.get("format") === "json" ? {
      observations:[{id:7,title:"Parser fixed",project:"project",narrative:"VERY_PRIVATE"}],
      sessions:[],prompts:[],totalResults:1,
    } : {content:[{type:"text",text:"MCP default response"}]}
  );
  if (url.pathname === "/api/timeline") return new Response("timeline");
  if (url.pathname === "/api/observations/batch") return Response.json({ content: [{ type: "text", text: "observation" }] });
  if (url.pathname === "/api/work-state") return new Response(workStatePayload);
  return Response.json({ ok: true });
};

const { default: extension } = await import("./.ci/index.mjs");

const handlers = new Map();
const tools = new Map();
let activeTools = ["mem_search", "claude_mem_remember"];
const pi = {
  on(name, handler) {
    handlers.set(name, handler);
  },
  registerTool(tool) {
    tools.set(tool.name, tool);
  },
  getActiveTools() {
    return [...activeTools];
  },
  setActiveTools(next) {
    activeTools = [...next];
  },
};

extension(pi);

let branch = [];
let timestamp = 100;
const ctx = {
  cwd: "/work/project",
  model: { id: "test-model" },
  sessionManager: {
    getSessionId: () => "real-pi-session",
    getBranch: () => branch,
  },
};

const emit = async (name, event = {}) => handlers.get(name)?.(event, ctx);

const ask = async (text, id, { leading = [], trailing = [], appendedText = "" } = {}) => {
  await emit("before_agent_start", { prompt: text });
  const user = {
    role: "user",
    content: [{ type: "text", text }],
    timestamp: ++timestamp,
  };
  branch.push({ type: "message", id, message: user });
  const requestUser = appendedText ? {
    ...user, content: [{type:"text",text:text + appendedText}],
  } : user;
  const messages = [...leading, { role: "system", content: "Base system", toolsAdded: [{ name: "read" }] }, requestUser, ...trailing];
  return {
    user,
    result: await emit("context_with_system", { messages }),
  };
};

await emit("session_start", { reason: "new" });
assert.equal(calls[0].route, "/api/context/inject");

const first = await ask("Fix the parser", "entry-a");
const firstInit = calls.find((call) => call.route === "/api/sessions/init");
assert.deepEqual(
  {
    contentSessionId: firstInit.body.contentSessionId,
    nativePromptId: firstInit.body.nativePromptId,
    platformSource: firstInit.body.platformSource,
  },
  {
    contentSessionId: "real-pi-session",
    nativePromptId: "entry-a",
    platformSource: "pi",
  },
);
assert.match(first.result.messages[0].content, /Useful project memory/);
assert.deepEqual(first.result.messages[0].toolsAdded, [{ name: "read" }]);

await emit("tool_result", {
  toolName: "read",
  toolCallId: "tool-1",
  input: { path: "a.ts" },
  content: [{ type: "text", text: "file text" }],
});
await emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Fixed." }] } });
await emit("agent_end", { messages: [{ role: "assistant", content: "Fixed." }] });

const firstWriteOrder = calls
  .filter((call) => call.body)
  .slice(0, 3)
  .map((call) => call.route);
assert.deepEqual(firstWriteOrder, [
  "/api/sessions/init",
  "/api/sessions/observations",
  "/api/sessions/summarize",
]);
const observation = calls.find((call) => call.route === "/api/sessions/observations");
assert.equal(observation.body.tool_use_id, "tool-1");

// Equal text in a distinct persisted Pi entry must be a distinct Worker prompt.
const second = await ask("Fix the parser", "entry-b");
assert.match(second.result.messages[0].content, /Useful project memory/);
await emit("message_end", { message: { role: "assistant", content: "Second." } });
await emit("agent_end", { messages: [{ role: "assistant", content: "Second." }] });
assert.deepEqual(
  calls.filter((call) => call.route === "/api/sessions/init").map((call) => call.body.nativePromptId),
  ["entry-a", "entry-b"],
);

// Multiple Pi extensions may prepend a message ahead of System, append extra
// text to the persisted user message, or append another synthetic user message.
const customPrefix = {role:"assistant",content:"extension prefix"};
const syntheticTail = {role:"user",content:[{type:"text",text:"extension context"}],timestamp:99999};
const multi = await ask("Fix combined extension hooks", "entry-multi", {
  leading:[customPrefix], appendedText:"\nExtension-only extra context", trailing:[syntheticTail],
});
const multiInit = calls.find(call=>call.route==="/api/sessions/init" && call.body.nativePromptId==="entry-multi");
assert.equal(multiInit.body.prompt,"Fix combined extension hooks");
assert.equal(multi.result.messages[0],customPrefix);
assert.match(multi.result.messages[1].content,/Useful project memory/);
assert.match(multi.result.messages[2].content[0].text,/Extension-only extra context/);
assert.equal(multi.result.messages[3],syntheticTail);

// Worker privacy/project admission must block memory injection and all capture.
initMode = "private";
const writesBeforePrivate = calls.filter((call) =>
  ["/api/sessions/observations", "/api/sessions/summarize"].includes(call.route),
).length;
const privateTurn = await ask("<private>secret</private>", "entry-private");
assert.equal(privateTurn.result, undefined);
await emit("tool_result", {
  toolName: "read",
  toolCallId: "private-tool",
  input: {},
  content: [{ type: "text", text: "private result" }],
});
await emit("message_end", { message: { role: "assistant", content: "Private." } });
await emit("agent_end", { messages: [{ role: "assistant", content: "Private." }] });
const writesAfterPrivate = calls.filter((call) =>
  ["/api/sessions/observations", "/api/sessions/summarize"].includes(call.route),
).length;
assert.equal(writesAfterPrivate, writesBeforePrivate);

// A duplicate that is not the Worker's current prompt must remain unanchored.
initMode = "duplicate";
nativePromptCurrent = false;
const writesBeforeStale = calls.filter((call) => call.route === "/api/sessions/observations").length;
const stale = await ask("Old branch retry", "entry-old");
assert.equal(stale.result, undefined);
await emit("tool_result", {
  toolName: "read",
  toolCallId: "stale-tool",
  input: {},
  content: [{ type: "text", text: "must not persist" }],
});
await emit("agent_end", { messages: [{ role: "assistant", content: "Old." }] });
assert.equal(
  calls.filter((call) => call.route === "/api/sessions/observations").length,
  writesBeforeStale,
);

// Init failure must fail open for Pi while leaving the turn unanchored.
initMode = "error";
nativePromptCurrent = true;
const failed = await ask("Worker outage", "entry-error");
assert.equal(failed.result, undefined);
const writesBeforeFailureTool = calls.filter((call) => call.route === "/api/sessions/observations").length;
await emit("tool_result", {
  toolName: "read",
  toolCallId: "failure-tool",
  input: {},
  content: [{ type: "text", text: "must not persist" }],
});
assert.equal(
  calls.filter((call) => call.route === "/api/sessions/observations").length,
  writesBeforeFailureTool,
);

const autoSearch = await tools.get("mem_search").execute("mem-auto", {
  query: "parser fix",
  mode: "auto",
  project: "project",
  limit: 8,
  maxDetails: 2,
  depthBefore: 1,
  depthAfter: 1,
});
const autoCall = [...calls].reverse().find((call) => call.route === "/api/mem-search");
assert.equal(autoCall.method, "POST");
assert.deepEqual(autoCall.body, {
  mode: "auto",
  query: "parser fix",
  project: "project",
  limit: 8,
  maxDetails: 2,
  depthBefore: 1,
  depthAfter: 1,
});
assert.match(autoSearch.content[0].text, /mem-search step 3 of 3/);

const continuation = "ms_123456789012345678901234";
const guidedSearch = await tools.get("mem_search").execute("mem-guided", {
  mode: "guided",
  continuation,
  selectedIds: ["S10", 20],
});
const guidedCall = [...calls].reverse().find((call) =>
  call.route === "/api/mem-search" && call.body?.continuation === continuation
);
assert.equal(guidedCall.method, "POST");
assert.deepEqual(guidedCall.body, {
  mode: "guided",
  continuation,
  selectedIds: ["S10", 20],
});
assert.match(guidedSearch.content[0].text, /mem-search step 2 of 3/);

const dumb14 = await tools.get("dumb_search").execute("dumb-14",{query:"parser",limit:5});
const dumb14Call = [...calls].reverse().find(call=>call.route==="/api/mem-search");
assert.equal(dumb14Call.body.mode,"auto");
assert.match(dumb14.content[0].text,/mem-search/);

// Each invocation resolves the Worker's version, so live upgrades cannot reuse
// a cached obsolete /api/mem-search route.
workerVersion = "15.0.1";
const smart15 = await tools.get("mem_search").execute("smart-15",{
  query:"parser fix",project:"project",limit:8,mode:"guided",
});
const smartCall = [...calls].reverse().find(call=>call.route==="/api/search");
assert.equal(smartCall.method,"GET");
assert.equal(new URLSearchParams(smartCall.query).get("format"),"json");
assert.match(smart15.content[0].text,/Parser fixed/);
assert.ok(!smart15.content[0].text.includes('VERY_PRIVATE'));
assert.equal(smartCall.body,undefined);
const badBefore = calls.length;
const oldContinuation = await tools.get("mem_search").execute("old-15",{
  mode:"guided", continuation:"ms_123456789012345678901234",selectedIds:[20],
});
assert.match(oldContinuation.content[0].text,/removed guided continuation/);
assert.equal(calls.filter(call=>call.route==="/api/mem-search").length,3);
const shallow15 = await tools.get("dumb_search").execute("dumb-15",{query:"parser",maxDetails:2});
assert.match(shallow15.content[0].text,/dumb-search shallow detail/);
const auto15 = await tools.get("mem_search").execute("auto-15",{query:"parser",mode:"auto",maxDetails:1});
assert.match(auto15.content[0].text,/dumb-search shallow detail/);
assert.equal(calls.filter(call=>call.route==="/api/dumb-search").length,2);

assert.ok(tools.has("mem_search"));
assert.ok(tools.has("dumb_search"));
assert.ok(tools.has("mem_timeline"));
assert.ok(tools.has("mem_get_observations"));
assert.ok(tools.has("claude_mem_search"));
assert.ok(tools.has("claude_mem_recent"));
assert.ok(tools.has("claude_mem_remember"));
assert.ok(tools.has("work_state_read"));
assert.ok(tools.has("work_state_write"));

// Verify tool consolidation: only mem_search and claude_mem_remember are direct by default;
// auxiliary/redundant tools are deferred under central_memory namespace.
assert.equal(tools.get("mem_search").exposure, "direct");
assert.equal(tools.get("claude_mem_remember").exposure, "direct");
for (const deferredName of [
  "claude_mem_search",
  "dumb_search",
  "mem_timeline",
  "mem_get_observations",
  "claude_mem_recent",
  "work_state_read",
  "work_state_write",
]) {
  assert.equal(tools.get(deferredName).exposure, "deferred", `${deferredName} should be deferred`);
  assert.equal(tools.get(deferredName).namespace?.name, "central_memory");
}

// Verify unified mem_search handles ids batch fetch and anchor timeline directly.
const directObs = await tools.get("mem_search").execute("mem-ids", { ids: [7, 8] });
assert.equal(directObs.details.searchStep, "observations");
assert.match(directObs.content[0].text, /observation/);
const directTimeline = await tools.get("mem_search").execute("mem-anchor", {
  anchor: 7,
  depthBefore: 2,
  depthAfter: 3,
  project: "project",
});
assert.equal(directTimeline.details.searchStep, "timeline");
assert.match(directTimeline.content[0].text, /timeline/);

// The official Worker rejects non-finite/unsafe numeric values, and the Pi
// bridge must refuse those before issuing an HTTP write.
const wsBefore = calls.filter((call) => call.route === "/api/work-state/entries").length;
const invalidWs = await tools.get("work_state_write").execute(
  "ws-invalid-number",
  {list: "tasks", fields: {count: Number.MAX_SAFE_INTEGER + 1}},
  undefined, undefined, ctx,
);
assert.match(invalidWs.content[0].text, /safe finite numeric/);
const oversizedWs = await tools.get("work_state_write").execute(
  "ws-too-large",
  {list: "tasks", fields: {note: "x".repeat(2100)}},
  undefined, undefined, ctx,
);
assert.match(oversizedWs.content[0].text, /2000/);
assert.equal(
  calls.filter((call) => call.route === "/api/work-state/entries").length,
  wsBefore,
  "invalid Work State requests must not reach the Worker",
);

const recallDirectory = mkdtempSync(join(tmpdir(), 'pi-recall-test-'));
const oldConfig = process.env.MEMORY_RECALL_CONFIG;
const oldToken = process.env.HINDSIGHT_API_TOKEN;
try {
  process.env.MEMORY_RECALL_CONFIG = join(recallDirectory, 'recall.json');
  process.env.HINDSIGHT_API_TOKEN = 'test-only-token';
  writeFileSync(process.env.MEMORY_RECALL_CONFIG, JSON.stringify({mode:'inject'}));
  initMode = 'normal';
  nativePromptCurrent = true;
  workStatePayload = "Nothing open for /work/project. Pass includeClosed to see closed items.";
  await emit('session_start');
  assert.equal(activeTools.includes('work_state_read'), false, 'work_state stays inactive when Nothing open');
  workStatePayload = '- [ ] Finish cleanup';
  await emit('session_start');
  assert.equal(activeTools.includes('work_state_read'), true, 'work_state_read activates when checkout has state');
  assert.equal(activeTools.includes('work_state_write'), true, 'work_state_write activates when checkout has state');
  workStatePayload = '';
  await emit('session_start');
  assert.equal(activeTools.includes('work_state_read'), false, 'work_state deactivates when checkout has no state');
  const searchCount = () => calls.filter(call => call.route === '/api/search').length;
  const recalled = await ask('Find past parser decisions', 'recall-first');
  const afterFirst = searchCount();
  assert.match(recalled.result.messages[0].content, /Parser fixed/);
  const repeat = await ask('Find past parser decisions', 'recall-repeat');
  assert.equal(searchCount(), afterFirst);
  assert.match(repeat.result.messages[0].content, /Parser fixed/, 'ephemeral memory remains visible');
  const acknowledgment = await ask('继续', 'recall-acknowledgment');
  assert.equal(searchCount(), afterFirst);
  assert.match(acknowledgment.result.messages[0].content, /Parser fixed/);
  await emit('session_tree');
  await ask('Find past parser decisions', 'recall-after-tree');
  assert.equal(searchCount(), afterFirst + 1, 'branch changes invalidate recall cache');
} finally {
  if (oldConfig === undefined) delete process.env.MEMORY_RECALL_CONFIG;
  else process.env.MEMORY_RECALL_CONFIG = oldConfig;
  if (oldToken === undefined) delete process.env.HINDSIGHT_API_TOKEN;
  else process.env.HINDSIGHT_API_TOKEN = oldToken;
  rmSync(recallDirectory,{recursive:true,force:true});
  rmSync(initialRecallDir,{recursive:true,force:true});
}

console.log("Pi extension runtime lifecycle tests passed.");
