// OMP (oh-my-pi) entrypoint for @nonlog/central-memory-bridges.
// Reuses pi-extension/index.ts directly while bridging Pi 1.11's `context_with_system`
// onto OMP's `before_agent_start` and pruning `exposure: "deferred"` aliases from active tools.
import centralClaudeMem from "../pi-extension/index.ts";

const CONTEXT_TAG_RE = /\n\n(<claude-mem-context>[\s\S]*<\/claude-mem-context>)\s*$/;

export default function ompCentralClaudeMem(pi: any) {
  pi.setLabel?.("central-memory-bridges");

  const beforeHandlers: Array<(ev: any, ctx: any) => unknown> = [];
  const contextWithSystemHandlers: Array<(ev: any, ctx: any) => unknown> = [];
  const deferredInactiveTools = new Set<string>();
  let turnSeq = 0;

  const proxyPi = new Proxy(pi, {
    get(target, prop, receiver) {
      if (prop === "on") {
        return (event: string, handler: (ev: any, ctx: any) => unknown) => {
          if (event === "before_agent_start") {
            beforeHandlers.push(handler);
            return;
          }
          if (event === "context_with_system") {
            contextWithSystemHandlers.push(handler);
            return;
          }
          return target.on(event, handler);
        };
      }
      if (prop === "registerTool") {
        return (def: any) => {
          if (def?.exposure === "deferred" && def?.name !== "work_state_read" && def?.name !== "work_state_write") {
            deferredInactiveTools.add(String(def.name));
          }
          return target.registerTool({
            ...def,
            ...(def?.exposure === "direct" ? { loadMode: "essential" } : {}),
            ...(def?.exposure === "deferred" ? { deferrable: true } : {}),
          });
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  centralClaudeMem(proxyPi);

  const pruneDeferredTools = () => {
    if (deferredInactiveTools.size === 0) return;
    if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
    try {
      const active: string[] = pi.getActiveTools();
      if (!Array.isArray(active)) return;
      const filtered = active.filter((name) => !deferredInactiveTools.has(name));
      if (filtered.length !== active.length) pi.setActiveTools(filtered);
    } catch {}
  };

  pi.on("session_start", () => pruneDeferredTools());

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    pruneDeferredTools();
    for (const h of beforeHandlers) {
      await h(event, ctx);
    }
    if (contextWithSystemHandlers.length === 0) return;

    const promptText = typeof event?.prompt === "string" ? event.prompt : "";
    if (!promptText.trim()) return;

    const baseArray: string[] = Array.isArray(event?.systemPrompt)
      ? event.systemPrompt
      : typeof event?.systemPrompt === "string"
        ? [event.systemPrompt]
        : [];
    if (baseArray.some((s) => typeof s === "string" && s.includes("<claude-mem-context>"))) return;

    const baseJoined = baseArray.join("\n\n");
    const realBranch: any[] = (() => {
      try {
        const b = ctx?.sessionManager?.getBranch?.();
        return Array.isArray(b) ? b : [];
      } catch {
        return [];
      }
    })();

    const lastUser = [...realBranch].reverse().find((it) => it?.type === "message" && it?.message?.role === "user");
    const lastUserText = Array.isArray(lastUser?.message?.content)
      ? lastUser.message.content.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n")
      : typeof lastUser?.message?.content === "string"
        ? lastUser.message.content
        : "";

    const now = Date.now();
    const sid = String(ctx?.sessionManager?.getSessionId?.() ?? "omp").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "omp";
    const userEntry =
      lastUser && lastUserText === promptText && typeof lastUser.id === "string" && typeof lastUser.message?.timestamp === "number"
        ? lastUser
        : {
            type: "message",
            id: `omp-${sid}-${++turnSeq}-${now.toString(36)}`,
            message: {
              role: "user",
              timestamp: now,
              content: [{ type: "text", text: promptText }],
            },
          };

    const effectiveBranch = realBranch.includes(userEntry) ? realBranch : [...realBranch, userEntry];
    const bridgedSessionManager = ctx?.sessionManager
      ? new Proxy(ctx.sessionManager, {
          get(t, p, r) {
            if (p === "getBranch") return () => effectiveBranch;
            const v = Reflect.get(t, p, r);
            return typeof v === "function" ? v.bind(t) : v;
          },
        })
      : { getSessionId: () => sid, getBranch: () => effectiveBranch };

    const bridgedCtx = ctx ? Object.create(ctx, { sessionManager: { value: bridgedSessionManager } }) : { sessionManager: bridgedSessionManager };
    let messages = [
      { role: "system", content: baseJoined },
      userEntry.message,
    ];

    for (const h of contextWithSystemHandlers) {
      const out: any = await h({ type: "context_with_system", messages }, bridgedCtx);
      if (Array.isArray(out?.messages)) {
        messages = out.messages;
      }
    }

    const finalSys = String(messages[0]?.content ?? "");
    const m = CONTEXT_TAG_RE.exec(finalSys);
    if (m?.[1]) {
      return { systemPrompt: [...baseArray, m[1]] };
    }
  });
}
