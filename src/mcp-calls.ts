import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  RememberedApprovals,
  type ApprovalTarget,
  type RememberedApproval,
} from "./remembered-approvals.js";
import type {
  ElicitRequest,
  ElicitResult,
  CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import {
  McpGateway,
  McpError,
  McpNotSentError,
  McpUrlElicitationRequiredError,
  mcpCallTimeoutMs,
  validateMcpUrlElicitation,
  PolicyError,
} from "./mcp.js";
import type { Store } from "./store.js";
import {
  authRedirects,
  executorBodies,
  executorPauseKind,
} from "./executor-result.js";
import {
  globMatch,
  loadHarnessConfig,
  executorDecidesApproval,
  mcpServerPolicy,
  type HarnessConfig,
} from "./harness-config.js";
import { APPROVAL_EXPIRE_MS, SCHEDULED_APPROVAL_REFUSAL } from "./guards.js";
import { turnTelemetry } from "./turn-telemetry.js";

export interface McpCall {
  id: string;
  conversationId: string;
  server: string;
  tool: string;
  args: string;
  state: string;
  result: string | null;
  binding: string;
  updatedAt: number;
  /** Set just before the request is handed to the transport. Null means it never left. */
  dispatchedAt?: number | null;
}
export interface McpInteraction {
  id: string;
  callId: string;
  conversationId: string;
  server: string;
  kind: "form" | "url" | "resume";
  payload: string;
  state: string;
  response: string | null;
}

export function mcpTaskCallId(conversationId: string, taskId: number) {
  return createHash("sha256")
    .update(`mcp:${conversationId}:${taskId}`)
    .digest("hex")
    .slice(0, 24);
}
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
/** Executor meta tools. Protocol, not a provider name list. */
const READ_ONLY = new Set([
  "search",
  "describe",
  "skills",
  "list-artifacts",
  "show-artifact",
]);
const NOT_A_READ = new Set([
  "call",
  "execute",
  "resume",
  "tools.call",
  "tools.execute",
]);
/** Read verbs that count anywhere as their own camelCase word in the leaf. */
const READ_WORDS = new Set([
  "get",
  "list",
  "fetch",
  "search",
  "read",
  "describe",
  "extract",
  "query",
  "find",
  "status",
  "usage",
  "metrics",
]);
/** A leaf that contains one of these words stays a write, ahead of READ_WORDS. */
const WRITE_WORDS = new Set([
  "create",
  "update",
  "delete",
  "send",
  "post",
  "publish",
  "remove",
  "exec",
  "run",
  "start",
  "stop",
  "upload",
  "write",
  "set",
  "put",
  "patch",
  "merge",
  "purge",
  "revoke",
]);

function camelWords(leaf: string) {
  return leaf
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

/** When globs miss: a read word in the leaf is a read, unless a write word is there too.
 * A trailing `Post` is the HTTP method (`v1ExtractPost`), not a write, when a read word is present. */
function leafWordRead(leaf: string) {
  const words = camelWords(leaf);
  const read = words.some((word) => READ_WORDS.has(word));
  const write = words.some((word, index) => {
    if (!WRITE_WORDS.has(word)) return false;
    if (word === "post" && index === words.length - 1 && read) return false;
    return true;
  });
  if (write) return false;
  if (read) return true;
  return undefined;
}

function pathIsRead(
  path: string,
  context:
    | {
        server?: string;
        readOnlyHint?: boolean;
        config?: HarnessConfig;
      }
    | undefined,
  allowHint: boolean,
  byName = true,
) {
  const normalized = path.trim();
  if (!normalized || NOT_A_READ.has(normalized)) return false;
  const leaf = normalized.split(".").pop() ?? normalized;
  const config = context?.config ?? loadHarnessConfig();
  // The meta tools are Executor protocol. A server with its own list must name them.
  if (
    (READ_ONLY.has(normalized) || READ_ONLY.has(leaf)) &&
    (byName || executorDecidesApproval(config, context?.server))
  )
    return true;
  const policy = mcpServerPolicy(config, context?.server);
  if (policy.write.some((pattern) => globMatch(pattern, normalized)))
    return false;
  if (policy.read.some((pattern) => globMatch(pattern, normalized)))
    return true;
  if (byName) {
    const byWord = leafWordRead(leaf);
    if (byWord !== undefined) return byWord;
  }
  return allowHint && policy.trusted && context?.readOnlyHint === true;
}

interface InnerCall {
  target: string;
  args: unknown;
}

const DELEGATED = new Set(["call", "execute", "tools.call", "tools.execute"]);

function matchBrace(code: string, start: number) {
  let depth = 0;
  for (let index = start; index < code.length; index += 1) {
    const char = code[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

const CODE_IDENT = "[A-Za-z_$][\\w$]*";
const TOOLS_PATH = `tools(?:\\.${CODE_IDENT})+`;

function argsAfterParen(code: string, paren: number) {
  let index = paren + 1;
  while (code[index] === " " || code[index] === "\n" || code[index] === "\t")
    index += 1;
  if (code[index] !== "{") return undefined;
  const end = matchBrace(code, index);
  if (end <= index) return undefined;
  const raw = code.slice(index, end);
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function blankRanges(code: string, ranges: Array<[number, number]>) {
  if (!ranges.length) return code;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  let out = "";
  let cursor = 0;
  for (const [start, end] of sorted) {
    if (end <= cursor) continue;
    const from = Math.max(start, cursor);
    out += code.slice(cursor, from) + " ".repeat(end - from);
    cursor = end;
  }
  return out + code.slice(cursor);
}

function escapeIdent(name: string) {
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface AliasBinding {
  name: string;
  path: string;
  start: number;
  end: number;
}
interface DestructBinding {
  names: string[];
  path: string;
  start: number;
  end: number;
}

/** `const|let|var X = tools.a.b` and `const { method } = tools.a.b`. A call on the right stays a direct call. */
function collectBindings(code: string) {
  const aliases: AliasBinding[] = [];
  const destructures: DestructBinding[] = [];
  const claimed = new Set<string>();
  let ok = true;
  const claim = (name: string) => {
    if (claimed.has(name)) ok = false;
    claimed.add(name);
  };
  const aliasRe = new RegExp(
    `(?:const|let|var)\\s+(${CODE_IDENT})\\s*=\\s*(${TOOLS_PATH})\\b(?!\\s*[.(,])`,
    "g",
  );
  for (const match of code.matchAll(aliasRe)) {
    const name = match[1];
    const path = match[2];
    if (!name || !path || match.index === undefined) continue;
    claim(name);
    aliases.push({
      name,
      path,
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  const destructRe = new RegExp(
    `(?:const|let|var)\\s*\\{\\s*(${CODE_IDENT}(?:\\s*,\\s*${CODE_IDENT})*)\\s*,?\\s*\\}\\s*=\\s*(${TOOLS_PATH})\\b(?!\\s*[.(,])`,
    "g",
  );
  for (const match of code.matchAll(destructRe)) {
    const list = match[1];
    const path = match[2];
    if (!list || !path || match.index === undefined) continue;
    const names = list
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    for (const name of names) claim(name);
    destructures.push({
      names,
      path,
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return { ok, aliases, destructures };
}

function takeCalls(
  original: string,
  masked: string,
  pattern: RegExp,
  targetFor: (match: RegExpMatchArray) => string,
  into: InnerCall[],
) {
  const spans: Array<[number, number]> = [];
  for (const match of masked.matchAll(pattern)) {
    const start = match.index ?? 0;
    into.push({
      target: targetFor(match),
      args: argsAfterParen(original, start + match[0].lastIndexOf("(")),
    });
    spans.push([start, start + match[0].length]);
  }
  return blankRanges(masked, spans);
}

/** `X.method(` and `X.c.method(`. A deeper chain or any other use of X does not resolve. */
function applyAlias(
  original: string,
  masked: string,
  binding: AliasBinding,
  into: InnerCall[],
) {
  const ident = escapeIdent(binding.name);
  let next = takeCalls(
    original,
    masked,
    new RegExp(`\\b${ident}\\.(${CODE_IDENT})\\.(${CODE_IDENT})\\s*\\(`, "g"),
    (match) => `${binding.path}.${match[1]}.${match[2]}`,
    into,
  );
  next = takeCalls(
    original,
    next,
    new RegExp(`\\b${ident}\\.(${CODE_IDENT})\\s*\\(`, "g"),
    (match) => `${binding.path}.${match[1]}`,
    into,
  );
  return { masked: next, ok: !new RegExp(`\\b${ident}\\b`).test(next) };
}

function applyDestructure(
  original: string,
  masked: string,
  binding: DestructBinding,
  into: InnerCall[],
) {
  let next = masked;
  let ok = true;
  for (const name of binding.names) {
    const ident = escapeIdent(name);
    next = takeCalls(
      original,
      next,
      new RegExp(`\\b${ident}\\s*\\(`, "g"),
      () => `${binding.path}.${name}`,
      into,
    );
    if (new RegExp(`\\b${ident}\\b`).test(next)) ok = false;
  }
  return { masked: next, ok };
}

/** Direct `tools.a.b(`, `pick("path")`, and simple aliases. Unresolved `tools` stays unaccounted. */
function scanCode(code: string): { calls: InnerCall[]; accounted: boolean } {
  const calls: InnerCall[] = [];
  const covered: Array<[number, number]> = [];
  for (const match of code.matchAll(
    new RegExp(`\\b(${TOOLS_PATH})\\s*\\(`, "g"),
  )) {
    const target = match[1];
    if (!target || match.index === undefined) continue;
    calls.push({
      target,
      args: argsAfterParen(code, match.index + match[0].length - 1),
    });
    covered.push([match.index, match.index + match[0].length]);
  }
  for (const match of code.matchAll(/pick\(\s*(["'`])([^"'`]+)\1\s*\)/g)) {
    calls.push({ target: match[2] ?? "", args: undefined });
    // The path inside pick("tools…") is that call, not a second unresolved word.
    if (match.index !== undefined)
      covered.push([match.index, match.index + match[0].length]);
  }
  const bindings = collectBindings(code);
  if (!bindings.ok) return { calls, accounted: false };
  for (const binding of [...bindings.aliases, ...bindings.destructures])
    covered.push([binding.start, binding.end]);
  let masked = blankRanges(code, covered);
  let ok = true;
  for (const binding of bindings.aliases) {
    const used = applyAlias(code, masked, binding, calls);
    if (!used.ok) ok = false;
    masked = used.masked;
  }
  for (const binding of bindings.destructures) {
    const used = applyDestructure(code, masked, binding, calls);
    if (!used.ok) ok = false;
    masked = used.masked;
  }
  if (/\btools\b/.test(masked)) ok = false;
  return { calls, accounted: ok };
}

/** Targets of a delegated `call`/`execute`. A parameter named `path` is not a tool. */
function collectInner(value: unknown, into: InnerCall[], depth = 0) {
  if (depth > 8 || value == null) return;
  if (typeof value === "string") {
    if (/\bawait\b|\bpick\s*\(|\btools\./.test(value))
      into.push(...scanCode(value).calls);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectInner(item, into, depth + 1);
    return;
  }
  if (!object(value)) return;
  const target =
    typeof value.path === "string"
      ? value.path
      : typeof value.address === "string"
        ? value.address
        : typeof value.tool === "string"
          ? value.tool
          : undefined;
  if (target) into.push({ target, args: "input" in value ? value.input : {} });
  else if (value.kind === "query")
    into.push({ target: "query", args: "input" in value ? value.input : {} });
  if ("calls" in value) collectInner(value.calls, into, depth + 1);
  if ("execution" in value) collectInner(value.execution, into, depth + 1);
  if ("code" in value) collectInner(value.code, into, depth + 1);
  if ("body" in value) collectInner(value.body, into, depth + 1);
  // `input` of a targeted call is the tool's parameters, not another tool.
  if (!target && "input" in value) collectInner(value.input, into, depth + 1);
}

function innerCalls(args: unknown): InnerCall[] {
  const into: InnerCall[] = [];
  collectInner(args, into);
  return into.filter((item) => item.target.trim());
}

/** What this invocation actually runs. Delegated calls expand to each inner target. */
export function effectiveToolCalls(
  server: string,
  tool: string,
  args: unknown,
): { server: string; target: string; args: unknown }[] {
  if (DELEGATED.has(tool)) {
    const inner = innerCalls(args);
    if (inner.length)
      return inner.map((item) => ({
        server,
        target: item.target,
        args: item.args,
      }));
  }
  return [{ server, target: tool, args }];
}

/** The configured long-task tool name (empty when none is configured). */
export function configuredSandboxTool() {
  const raw = loadHarnessConfig().sandboxTask;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "";
  const name = (raw as { tool?: unknown }).tool;
  return typeof name === "string" ? name.trim() : "";
}

/** Points a timed-out call at the configured long-task tool, without naming a backend. */
function longJobHint() {
  const name = configuredSandboxTool();
  if (!name) return "";
  const seconds = Math.round(mcpCallTimeoutMs() / 1000);
  return ` For anything that may take longer than about ${seconds} seconds or needs a completion notice, use ${name}.`;
}

function timeoutTail(read: boolean) {
  return read
    ? "The read failed and the lock was released."
    : "The MCP outcome is uncertain. Verify it before taking another action on this server.";
}

function readTimeoutText(label: string, read: boolean) {
  const seconds = Math.round(mcpCallTimeoutMs() / 1000);
  return `The call to ${label} exceeded the ${seconds}-second deadline and was stopped. ${timeoutTail(read)}${longJobHint()}`;
}

/** Every `tools` word is a direct call or a simple alias that fully resolved. Brackets stay a write. */
function codeIsAccounted(value: unknown, depth = 0): boolean {
  if (depth > 8 || value == null) return true;
  if (typeof value === "string") {
    if (!/\btools\b|\bpick\s*\(/.test(value)) return true;
    return scanCode(value).accounted;
  }
  if (Array.isArray(value))
    return value.every((item) => codeIsAccounted(item, depth + 1));
  if (!object(value)) return true;
  const target =
    typeof value.path === "string" ||
    typeof value.address === "string" ||
    typeof value.tool === "string";
  for (const key of ["calls", "execution", "code", "body"] as const) {
    if (key in value && !codeIsAccounted(value[key], depth + 1)) return false;
  }
  if (!target && "input" in value && !codeIsAccounted(value.input, depth + 1))
    return false;
  return true;
}

/** Result texts, current and older, that mean the call ended without a known outcome. */
const LOST_RESULT =
  /estourou o prazo|Resultado MCP incerto|não terminou dentro do prazo|MCP response timed out|MCP connection or operation failed|session expired|was not resent|não será repetida automaticamente|Não foi possível salvar|check the result in the service|exceeded .* seconds without a response|exceeded the .* deadline|did not finish before the deadline|outcome is uncertain|will not be retried automatically/i;

/** True only when a write ended without a known result. A returned tool error,
 * a read, and a scheduled approval skip do not ask the person. */
export function mcpUncertainNeedsNotice(call: {
  state: string;
  tool: string;
  args: string;
  result: string | null;
}) {
  // Only a call classified as a write when it was sent is ever recorded as
  // `uncertain`. Classifying it again would let a config change hide the notice.
  if (call.state !== "uncertain") return false;
  if (!call.result) return true;
  try {
    const body = JSON.parse(call.result) as {
      isError?: boolean;
      content?: { type?: string; text?: string }[];
    };
    const text = (Array.isArray(body.content) ? body.content : [])
      .map((item) => (item?.type === "text" ? (item.text ?? "") : ""))
      .join("\n");
    if (LOST_RESULT.test(text)) return true;
    if (body.isError) return false;
  } catch {
    return true;
  }
  return true;
}

export function mcpCallIsReadOnly(
  tool: string,
  args?: Record<string, unknown>,
  context?: {
    server?: string;
    /** `annotations.readOnlyHint` from the latest tools/list for this tool. */
    readOnlyHint?: boolean;
    config?: HarnessConfig;
  },
) {
  if (tool === "resume") return false;
  const safeArgs = object(args) ? args : {};
  if (DELEGATED.has(tool)) {
    const inner = innerCalls(safeArgs);
    // Brackets and an alias use that did not resolve stay a write.
    if (!codeIsAccounted(safeArgs)) return false;
    // Inner targets use config globs. The outer tool's readOnlyHint is not theirs.
    return (
      inner.length > 0 &&
      inner.every((item) => pathIsRead(item.target, context, false))
    );
  }
  return pathIsRead(tool, context, true);
}

/** Targets named by fields of a delegated `call`. Any code or unnamed step returns undefined. */
function namedTargets(
  value: unknown,
  into: InnerCall[],
  depth = 0,
): InnerCall[] | undefined {
  if (depth > 8) return undefined;
  if (value == null) return into;
  if (Array.isArray(value)) {
    for (const item of value)
      if (!namedTargets(item, into, depth + 1)) return undefined;
    return into;
  }
  // A string reached here is a program or an expression, not a tool name.
  if (!object(value)) return undefined;
  if ("code" in value || "execution" in value) return undefined;
  const target = [value.path, value.address, value.tool].find(
    (item): item is string => typeof item === "string" && !!item.trim(),
  );
  if (target) into.push({ target, args: value.input });
  if ("calls" in value && !namedTargets(value.calls, into, depth + 1))
    return undefined;
  if ("body" in value && !namedTargets(value.body, into, depth + 1))
    return undefined;
  if (
    !target &&
    "input" in value &&
    !namedTargets(value.input, into, depth + 1)
  )
    return undefined;
  return into;
}

/**
 * A read the operator declared: a `read` glob of this server's list (and no
 * `write` glob), or `readOnlyHint` on a trusted server. Name words, `execute`
 * programs and anything else this cannot prove stay writes. This authorizes
 * calls nobody approves (subagents, scheduled runs) and decides a resend.
 */
export function mcpCallIsDeclaredRead(
  tool: string,
  args?: Record<string, unknown>,
  context?: {
    server?: string;
    readOnlyHint?: boolean;
    config?: HarnessConfig;
  },
) {
  if (tool === "resume") return false;
  if (tool === "execute" || tool === "tools.execute") return false;
  if (DELEGATED.has(tool)) {
    const inner = namedTargets(object(args) ? args : {}, []);
    return (
      !!inner &&
      inner.length > 0 &&
      inner.every((item) => pathIsRead(item.target, context, false, false))
    );
  }
  return pathIsRead(tool, context, true, false);
}

/** Executor hosted resume often uses executionId + action instead of requestId + response. */
export function executorUsesExecutionIdResume(
  payload: Record<string, unknown>,
) {
  const executionId =
    typeof payload.executionId === "string" ? payload.executionId.trim() : "";
  const requestId =
    typeof payload.requestId === "string" ? payload.requestId.trim() : "";
  return (
    (executionId.length > 0 && executionId.startsWith("exec_")) ||
    requestId.startsWith("exec_")
  );
}
function executorResumeContent(content: ElicitResult["content"]): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  if (typeof content === "object" && content !== null)
    return Object.keys(content).length ? JSON.stringify(content) : "";
  return String(content);
}
function buildExecutorResumeArgs(
  payload: Record<string, unknown>,
  response: ElicitResult,
) {
  if (executorUsesExecutionIdResume(payload)) {
    const executionId =
      (typeof payload.executionId === "string" && payload.executionId.trim()) ||
      (typeof payload.requestId === "string" && payload.requestId.trim()) ||
      "";
    const args: Record<string, unknown> = {
      executionId,
      action: response.action,
    };
    if (response.action === "accept")
      args.content = executorResumeContent(response.content);
    return args;
  }
  return { requestId: payload.requestId, response };
}
// A scheduled run cannot wait for a human click: the step is skipped and the model
// is told so. It must never be combined with an approval request, and it tells the
// model not to summarize the step it skipped.
const APPROVAL_SKIPPED =
  "Step skipped: scheduled runs cannot wait for human approval. No automatic resume request was sent. Do not report this step as completed.";

function namedTool(value: Record<string, unknown>) {
  const invocation = object(value.invocation) ? value.invocation : undefined;
  const fromInvocation =
    invocation && typeof invocation.tool === "string"
      ? invocation.tool.trim()
      : "";
  if (fromInvocation) return fromInvocation;
  return typeof value.tool === "string" ? value.tool.trim() : "";
}

/** The action Executor held, or the tool this call actually ran. */
function approvalToolPath(
  tool: string,
  args: Record<string, unknown>,
  paused: Record<string, unknown> | undefined,
  bodies: Record<string, unknown>[],
) {
  const pausedName = paused ? namedTool(paused) : "";
  if (pausedName) return pausedName;
  for (const body of bodies) {
    const name = namedTool(body);
    if (name) return name;
  }
  const inner = effectiveToolCalls("", tool, args)
    .map((item) => item.target.trim())
    .filter((target) => target && target !== tool);
  return inner[0] || tool;
}
const REJECTION = new Set(["InputInvalid", "InvalidToolInput", "UnknownTool"]);

function walkPayload(
  value: unknown,
  visit: (body: Record<string, unknown>) => boolean,
  depth = 0,
): boolean {
  if (depth > 8 || value == null) return false;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed[0] !== "{" && trimmed[0] !== "[") return false;
    try {
      return walkPayload(JSON.parse(trimmed), visit, depth + 1);
    } catch {
      return false;
    }
  }
  if (value instanceof Error)
    return walkPayload(value.message, visit, depth + 1);
  if (Array.isArray(value))
    return value.some((item) => walkPayload(item, visit, depth + 1));
  if (!object(value)) return false;
  if (visit(value)) return true;
  return Object.values(value).some((item) =>
    walkPayload(item, visit, depth + 1),
  );
}

function hasSuccessfulToolCall(value: unknown) {
  return walkPayload(
    value,
    (body) =>
      Array.isArray(body.toolCalls) &&
      body.toolCalls.some(
        (call) =>
          object(call) &&
          (call.outcome === "success" ||
            (call.outcome !== "failure" && "result" in call)),
      ),
  );
}

/** InputInvalid / UnknownTool (including HTTP 422) and no successful toolCalls. */
export function refusedBeforeDispatch(value: unknown) {
  const rejected = walkPayload(value, (body) => {
    const response = object(body.response) ? body.response : undefined;
    const codes = [body.kind, body.code, body.status, response?.code];
    if (
      codes.some(
        (code) =>
          code === 422 || (typeof code === "string" && REJECTION.has(code)),
      )
    )
      return true;
    return [body.message, response?.message].some(
      (message) =>
        typeof message === "string" &&
        (/Input failed validation/i.test(message) ||
          /\bNo tool at\b/i.test(message)),
    );
  });
  return rejected && !hasSuccessfulToolCall(value);
}

function noDispatchNotice(value: unknown) {
  if (!refusedBeforeDispatch(value)) return undefined;
  const unknown = walkPayload(value, (body) => {
    const response = object(body.response) ? body.response : undefined;
    return (
      body.kind === "UnknownTool" ||
      body.code === "UnknownTool" ||
      response?.code === "UnknownTool" ||
      [body.message, response?.message].some(
        (message) =>
          typeof message === "string" && /\bNo tool at\b/i.test(message),
      )
    );
  });
  const generic = "The server's generic recovery message does not apply here.";
  return unknown
    ? `Tool not found. The call was rejected before dispatch; nothing ran. Do not retry this call; correct the tool path. ${generic}`
    : `Validation failed before dispatch; nothing ran. Do not retry this call; correct its input. ${generic}`;
}

function toCallToolResult(result: unknown): CallToolResult {
  const body =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : undefined;
  if (body && Array.isArray(body.content)) return result as CallToolResult;
  return {
    content: [
      {
        type: "text",
        text:
          typeof result === "string" ? result : JSON.stringify(result ?? {}),
      },
    ],
    ...(body ? { structuredContent: body } : {}),
  };
}
export interface McpReleaseNotice {
  conversationId: string;
  callId: string;
  text: string;
}

export function deadlineFailure(error: unknown) {
  if (error instanceof Error && error.name === "AbortError") return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /estourou o prazo|Request timed out|timed out|aborted|Tempo de resposta MCP excedido/i.test(
    message,
  );
}

function notifyPending(onPending?: () => void) {
  if (!onPending) return;
  // Defer so Telegram flush does not run reentrantly inside MCP I/O or SQLite work.
  setImmediate(() => {
    try {
      onPending();
    } catch {
      /* delivery must not block MCP */
    }
  });
}

type DeferredDispatch = {
  state: "done" | "failed";
  text: string;
};

/** A call that keeps pausing stops being answered from memory and shows a card. */
const REMEMBERED_RESUMES_PER_CALL = 10;

export class McpCalls {
  private tails = new Map<string, Promise<unknown>>();
  private deferredDispatch?: (
    spec: Record<string, unknown>,
  ) => Promise<DeferredDispatch>;
  private waiters = new Map<string, (value: ElicitResult) => void>();
  private controllers = new Set<AbortController>();
  private callControllers = new Map<string, AbortController>();
  private inflight = new Set<Promise<CallToolResult>>();
  private closed = false;
  private rememberedTarget?: (
    call: McpCall,
    kind: "form" | "resume",
    payload: Record<string, unknown>,
  ) => ApprovalTarget | undefined;
  /** Reads the user chose to always allow, on the volume. */
  readonly rememberedApprovals: RememberedApprovals;
  constructor(
    private store: Store,
    private gateway: McpGateway,
    private onPending?: () => void,
    private onReleased?: (notice: McpReleaseNotice) => void,
  ) {
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS mcp_calls(id TEXT PRIMARY KEY, conversationId TEXT NOT NULL, server TEXT NOT NULL, tool TEXT NOT NULL, args TEXT NOT NULL, state TEXT NOT NULL, result TEXT, binding TEXT NOT NULL, updatedAt INTEGER NOT NULL, dispatchedAt INTEGER);
      CREATE TABLE IF NOT EXISTS mcp_interactions(id TEXT PRIMARY KEY, callId TEXT NOT NULL, conversationId TEXT NOT NULL, server TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', response TEXT);
      CREATE INDEX IF NOT EXISTS mcp_calls_conversation ON mcp_calls(conversationId);
      CREATE INDEX IF NOT EXISTS mcp_interactions_conversation ON mcp_interactions(conversationId);
      UPDATE mcp_interactions SET state='expired' WHERE state='pending' AND kind!='resume'
        AND NOT (kind='url' AND json_valid(payload) AND json_extract(payload,'$.source')='url_required_error');
      DELETE FROM mcp_calls WHERE id LIKE 'mcp-stage:%';`);
    if (
      !store
        .all<{ name: string }>("PRAGMA table_info(mcp_calls)")
        .some((column) => column.name === "dispatchedAt")
    ) {
      store.db.exec("ALTER TABLE mcp_calls ADD COLUMN dispatchedAt INTEGER");
      // A running row from before this column may already have left.
      store.run(
        "UPDATE mcp_calls SET dispatchedAt=updatedAt WHERE state='running'",
      );
    }
    this.rememberedApprovals = new RememberedApprovals(store);
    for (const call of store.all<McpCall>(
      "SELECT * FROM mcp_calls WHERE state='running'",
    )) {
      // Never handed to the transport: nothing ran, for a read or a write.
      if (call.dispatchedAt == null) {
        store.run(
          "UPDATE mcp_calls SET state='failed' WHERE id=? AND state='running'",
          call.id,
        );
        continue;
      }
      let read = false;
      try {
        read = this.isRead(call.server, call.tool, JSON.parse(call.args));
      } catch {
        read = false;
      }
      store.run(
        "UPDATE mcp_calls SET state=? WHERE id=? AND state='running'",
        read ? "failed" : "uncertain",
        call.id,
      );
    }
  }
  /**
   * Records a pause that a direct `execute` already received, so the approval
   * card and `resume` can finish it. The command has not run yet.
   */
  noteExecutorPause(
    conversationId: string,
    server: string,
    tool: string,
    args: Record<string, unknown>,
    result: unknown,
  ): string | undefined {
    const callResult = toCallToolResult(result);
    const paused = this.pause(callResult);
    const requestId =
      paused && typeof paused.requestId === "string"
        ? paused.requestId.trim()
        : "";
    if (!paused || !requestId) return undefined;
    let binding = "";
    try {
      binding = this.binding(server);
    } catch {
      return requestId;
    }
    const callId = createHash("sha256")
      .update(`executor-pause:${conversationId}:${requestId}`)
      .digest("hex")
      .slice(0, 24);
    if (this.store.get("SELECT 1 FROM mcp_calls WHERE id=?", callId))
      return requestId;
    this.store.run(
      "INSERT INTO mcp_calls(id,conversationId,server,tool,args,state,result,binding,updatedAt) VALUES (?,?,?,?,?,'paused',?,?,?)",
      callId,
      conversationId,
      server,
      tool,
      JSON.stringify(args),
      JSON.stringify(callResult),
      binding,
      Date.now(),
    );
    this.store.run(
      "INSERT INTO mcp_interactions VALUES (?,?,?,?,?,?,'pending',NULL)",
      randomUUID(),
      callId,
      conversationId,
      server,
      "resume",
      JSON.stringify(paused),
    );
    notifyPending(this.onPending);
    return requestId;
  }
  /** The card's review decides which pauses a remembered read may answer. */
  setRememberedTarget(
    target: (
      call: McpCall,
      kind: "form" | "resume",
      payload: Record<string, unknown>,
    ) => ApprovalTarget | undefined,
  ) {
    this.rememberedTarget = target;
  }
  /** The read classifier the approval sweep already uses, with the server's read-only hint. */
  callIsRead(server: string, tool: string, args?: Record<string, unknown>) {
    return this.isRead(server, tool, args);
  }
  private rememberedFor(
    call: McpCall,
    kind: "form" | "resume",
    payload: Record<string, unknown>,
  ): RememberedApproval | undefined {
    let target: ApprovalTarget | undefined;
    try {
      target = this.rememberedTarget?.(call, kind, payload);
    } catch {
      return undefined;
    }
    return target ? this.rememberedApprovals.match(target) : undefined;
  }
  /** An interaction a remembered read answered: no card, already accepted. */
  private recordRemembered(
    call: McpCall,
    kind: "form" | "resume",
    payload: Record<string, unknown>,
    rule: RememberedApproval,
  ) {
    const response = { action: "accept" as const, content: {} };
    this.store.run(
      "INSERT INTO mcp_interactions VALUES (?,?,?,?,?,?,'responded',?)",
      randomUUID(),
      call.id,
      call.conversationId,
      call.server,
      kind,
      JSON.stringify(payload),
      JSON.stringify({ ...response, remembered: rule.id }),
    );
    return response;
  }
  setDeferredDispatch(
    handler: (spec: Record<string, unknown>) => Promise<DeferredDispatch>,
  ) {
    this.deferredDispatch = handler;
  }
  noteDeferredApproval(
    conversationId: string,
    server: string,
    tool: string,
    message: string,
    deferred: Record<string, unknown>,
  ): string | undefined {
    let binding = "";
    try {
      binding = this.binding(server);
    } catch {
      return undefined;
    }
    const requestId = `exec_local_${randomBytes(8).toString("hex")}`;
    const callId = createHash("sha256")
      .update(`deferred:${conversationId}:${requestId}`)
      .digest("hex")
      .slice(0, 24);
    const payload = {
      protocol: "executor",
      status: "approval-required",
      requestId,
      executionId: requestId,
      expiresAt: Date.now() + APPROVAL_EXPIRE_MS,
      elicitation: {
        mode: "form",
        message,
        requestedSchema: { type: "object", properties: {} },
      },
      invocation: {
        app: "executor",
        tool,
        input: { review: message },
      },
      deferred,
    };
    this.store.run(
      "INSERT INTO mcp_calls(id,conversationId,server,tool,args,state,result,binding,updatedAt) VALUES (?,?,?,?,?,'paused',NULL,?,?)",
      callId,
      conversationId,
      server,
      tool,
      JSON.stringify({ review: message }),
      binding,
      Date.now(),
    );
    this.store.run(
      "INSERT INTO mcp_interactions VALUES (?,?,?,?,?,?,'pending',NULL)",
      randomUUID(),
      callId,
      conversationId,
      server,
      "resume",
      JSON.stringify(payload),
    );
    notifyPending(this.onPending);
    return requestId;
  }
  list(conversationId: string) {
    return this.store.all<McpCall>(
      "SELECT * FROM mcp_calls WHERE conversationId=? ORDER BY rowid",
      conversationId,
    );
  }
  interactions(conversationId: string) {
    return this.store.all<McpInteraction>(
      "SELECT * FROM mcp_interactions WHERE conversationId=? ORDER BY rowid",
      conversationId,
    );
  }
  private binding(server: string) {
    return this.gateway.credentialBinding(server);
  }
  private pending(conversationId: string) {
    return this.store.get(
      "SELECT 1 FROM mcp_interactions WHERE conversationId=? AND state='pending'",
      conversationId,
    );
  }
  private pendingApprovalRequestId(conversationId: string) {
    const row = this.store.get<{ payload: string }>(
      "SELECT payload FROM mcp_interactions WHERE conversationId=? AND state='pending' ORDER BY rowid DESC LIMIT 1",
      conversationId,
    );
    if (!row) return undefined;
    try {
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      const direct =
        typeof payload.requestId === "string" ? payload.requestId.trim() : "";
      if (direct) return direct;
      const elicitation = payload.elicitation;
      if (elicitation && typeof elicitation === "object") {
        const nested = (elicitation as { requestId?: unknown }).requestId;
        if (typeof nested === "string" && nested.trim()) return nested.trim();
      }
    } catch {
      /* malformed card payload */
    }
    return undefined;
  }
  private pendingApprovalMessage(conversationId: string) {
    const requestId = this.pendingApprovalRequestId(conversationId);
    return requestId
      ? `Respond to the pending request from the MCP server (${requestId}) before continuing`
      : "Respond to the pending request from the MCP server before continuing";
  }
  private serialize<T>(conversationId: string, operation: () => Promise<T>) {
    const pending = (this.tails.get(conversationId) ?? Promise.resolve())
      .catch(() => {})
      .then(operation);
    this.tails.set(conversationId, pending);
    void pending
      .finally(() => {
        if (this.tails.get(conversationId) === pending)
          this.tails.delete(conversationId);
      })
      .catch(() => {});
    return pending;
  }
  execute(
    conversationId: string,
    taskId: number,
    server: string,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    /** True inside an admitted scheduled occurrence: approvals cannot be awaited there. */
    scheduled = false,
  ) {
    // Keep the ledger outcome and all elicitation cards committed before a
    // queued operation rechecks admission. The transport queue alone ends earlier.
    const queuedAt = turnTelemetry.clock();
    return this.serialize(conversationId, () => {
      const measured = turnTelemetry.mcpCallStarted(
        conversationId,
        server,
        tool,
        queuedAt,
      );
      const call = this.executeOnce(
        conversationId,
        taskId,
        server,
        tool,
        args,
        signal,
        scheduled,
      );
      call.then(
        () => measured(true),
        () => measured(false),
      );
      return call;
    });
  }
  /** The flag that blocks actions lives per conversation and needs no provider id. Clearing
   * it keeps the history: only the pending decision goes away. */
  clearUncertain(conversationId: string) {
    const rows = this.store.all<{ server: string; tool: string }>(
      "SELECT server,tool FROM mcp_calls WHERE conversationId=? AND state='uncertain'",
      conversationId,
    );
    if (!rows.length) return 0;
    this.store.run(
      "UPDATE mcp_calls SET state='skipped',updatedAt=? WHERE conversationId=? AND state='uncertain'",
      Date.now(),
      conversationId,
    );
    const now = new Date().toISOString();
    for (const row of rows)
      console.log(
        `Pi-Agent: uncertain MCP outcome dismissed: ${row.server}/${row.tool} (${now}).`,
      );
    return rows.length;
  }

  private async executeOnce(
    conversationId: string,
    taskId: number,
    server: string,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    scheduled = false,
  ) {
    if (this.closed) throw new PolicyError("Application is shutting down");
    if (signal?.aborted)
      throw new McpNotSentError("MCP call canceled before dispatch.");
    // Model-facing entry. A requestId is data, never permission to resume.
    if (tool === "resume")
      throw new PolicyError(
        "Resuming requires a human decision on the request shown in the conversation; use decide.",
      );
    const id = mcpTaskCallId(conversationId, taskId);
    const existing = this.store.get<McpCall>(
      "SELECT * FROM mcp_calls WHERE id=?",
      id,
    );
    // Overdue rows become uncertain before the next admission check.
    this.releaseOverdue(conversationId);
    if (existing) {
      if (
        existing.server !== server ||
        existing.tool !== tool ||
        existing.args !== JSON.stringify(args)
      )
        throw new PolicyError(
          "MCP identity already used with different content",
        );
      if (
        ["done", "failed", "paused", "skipped"].includes(existing.state) &&
        existing.result
      )
        return JSON.parse(existing.result) as CallToolResult;
      throw new PolicyError(
        "The MCP call is still running or its outcome is uncertain. The call will not be resent automatically.",
      );
    }
    // A pending decision blocks actions, not diagnosis: the Executor's read tools
    // still answer, so a stuck approval can be looked at instead of guessed about.
    if (this.pending(conversationId) && !this.isRead(server, tool, args))
      throw new McpNotSentError(this.pendingApprovalMessage(conversationId));
    // Per server, and before the tool allow-list, so a blocked server says so.
    // Reads stay open, because checking an uncertain result means reading.
    if (
      !this.isRead(server, tool, args) &&
      this.store.get(
        "SELECT 1 FROM mcp_calls WHERE conversationId=? AND server=? AND state='uncertain' AND id NOT LIKE 'mcp-stage:%'",
        conversationId,
        server,
      )
    )
      throw new McpNotSentError(
        `An earlier write to ${server} has an uncertain MCP outcome, so this call was not sent. Do not retry the earlier call; read-only calls to ${server} still work if you need to check the service. To unblock writes, ask the owner to either send /resume in this conversation (it dismisses the pending outcome; the earlier call may already have run), or, on Telegram, open the "Could not verify" card and press Record verification to record the outcome they checked.`,
      );
    if (
      !this.isRead(server, tool, args) &&
      this.store.get(
        "SELECT 1 FROM mcp_calls WHERE conversationId=? AND state IN ('running','paused') AND id NOT LIKE 'mcp-stage:%'",
        conversationId,
      )
    )
      throw new McpNotSentError(
        "Wait for the MCP call or resume to finish. No new tool call was sent.",
      );
    this.gateway.assertDirect(server, tool);
    const binding = await this.gateway.connectionBinding(server);
    if (this.closed) throw new PolicyError("Application is shutting down");
    if (signal?.aborted)
      throw new McpNotSentError("MCP call canceled before dispatch.");
    this.store.run(
      "INSERT INTO mcp_calls(id,conversationId,server,tool,args,state,result,binding,updatedAt) VALUES (?,?,?,?,?,'running',NULL,?,?)",
      id,
      conversationId,
      server,
      tool,
      JSON.stringify(args),
      binding,
      Date.now(),
    );
    return this.run(id, tool, args, signal, scheduled);
  }
  /**
   * A call that outlived its deadline, or a pause whose resume expired, must
   * not keep the conversation locked. The in-flight promise may still be wedged.
   */
  private releaseOverdue(conversationId: string) {
    const deadline = mcpCallTimeoutMs();
    const now = Date.now();
    const stuck = this.store.all<McpCall>(
      "SELECT * FROM mcp_calls WHERE conversationId=? AND state='running' AND updatedAt<=?",
      conversationId,
      now - deadline,
    );
    for (const call of stuck) {
      this.callControllers.get(call.id)?.abort();
      this.forceRelease(
        call,
        `The call to ${call.server}/${call.tool} exceeded ${Math.round(deadline / 1000)} seconds without a response. ${timeoutTail(this.callIsReadOnly(call))}${longJobHint()}`,
      );
      void this.gateway.releaseSession(call.server);
    }
    const paused = this.store.all<McpCall>(
      "SELECT * FROM mcp_calls WHERE conversationId=? AND state='paused'",
      conversationId,
    );
    for (const call of paused) {
      const interaction = this.store.get<McpInteraction>(
        "SELECT * FROM mcp_interactions WHERE callId=? AND kind='resume' AND state='pending' ORDER BY rowid DESC LIMIT 1",
        call.id,
      );
      if (!interaction) {
        this.forceRelease(
          call,
          `The call to ${call.server}/${call.tool} was paused without a pending resume. The lock was released.`,
          ["running", "paused"],
          "failed",
        );
        continue;
      }
      let expiresAt = 0;
      try {
        expiresAt = Number(
          (JSON.parse(interaction.payload) as { expiresAt?: unknown })
            .expiresAt,
        );
      } catch {
        expiresAt = 0;
      }
      if (!Number.isFinite(expiresAt) || expiresAt > now) continue;
      this.store.run(
        "UPDATE mcp_interactions SET state='expired' WHERE id=? AND state='pending'",
        interaction.id,
      );
      this.forceRelease(
        call,
        `Resuming ${call.server}/${call.tool} timed out. The lock was released; no new call was blocked.`,
        ["running", "paused"],
        "failed",
      );
    }
  }

  private isRead(
    server: string,
    tool: string,
    args?: Record<string, unknown>,
    declared = false,
  ) {
    const gateway = this.gateway as {
      toolReadOnlyHint?: (server: string, tool: string) => boolean | undefined;
    };
    const readOnlyHint =
      typeof gateway.toolReadOnlyHint === "function" &&
      gateway.toolReadOnlyHint(server, tool) === true
        ? true
        : undefined;
    return (declared ? mcpCallIsDeclaredRead : mcpCallIsReadOnly)(tool, args, {
      server,
      readOnlyHint,
    });
  }

  private callIsReadOnly(call: McpCall) {
    try {
      return this.isRead(call.server, call.tool, JSON.parse(call.args));
    } catch {
      return false;
    }
  }

  /** Reads fail closed. A tool result we actually received is a known outcome,
   * success or error, so it does not block the server. A scheduled approval
   * skip stays uncertain: the pause does not prove earlier steps had no effect.
   * A write that left without a result is marked uncertain by the catch path. */
  private recordedState(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    result: CallToolResult,
    paused: boolean,
    skipped: boolean,
    unsupported: boolean,
  ) {
    const read = this.isRead(server, tool, args);
    if (paused) return "paused";
    if (skipped) return read ? "skipped" : "uncertain";
    if (read) return result.isError || unsupported ? "failed" : "done";
    if (refusedBeforeDispatch(result)) return "failed";
    if (result.isError || unsupported) return "failed";
    return "done";
  }

  private forceRelease(
    call: McpCall,
    text: string,
    from: Array<"running" | "paused"> = ["running", "paused"],
    state: "failed" | "uncertain" = this.callIsReadOnly(call)
      ? "failed"
      : "uncertain",
  ) {
    const states = from.map((item) => `'${item}'`).join(",");
    const changed = this.store.run(
      `UPDATE mcp_calls SET state=?,result=?,updatedAt=? WHERE id=? AND state IN (${states})`,
      state,
      JSON.stringify({
        isError: true,
        content: [{ type: "text", text }],
      }),
      Date.now(),
      call.id,
    ).changes;
    if (!changed) return;
    this.onReleased?.({
      conversationId: call.conversationId,
      callId: call.id,
      text,
    });
  }

  private run(
    id: string,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    scheduled = false,
  ) {
    const pending = this.performRun(id, tool, args, signal, scheduled);
    this.inflight.add(pending);
    void pending.finally(() => this.inflight.delete(pending)).catch(() => {});
    return pending;
  }
  private async performRun(
    id: string,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    scheduled = false,
  ): Promise<CallToolResult> {
    const call = this.store.get<McpCall>(
      "SELECT * FROM mcp_calls WHERE id=?",
      id,
    )!;
    const controller = new AbortController();
    this.controllers.add(controller);
    this.callControllers.set(id, controller);
    const combined = signal
      ? AbortSignal.any([controller.signal, signal])
      : controller.signal;
    try {
      if (this.closed)
        throw new McpNotSentError(
          "Application is shutting down. No MCP call was sent.",
        );
      // The gateway deadline is the timeout. A second race here only duplicated it.
      const result = await this.gateway.callDirect(call.server, tool, args, {
        signal: combined,
        binding: call.binding,
        readOnly: this.isRead(call.server, tool, args, true),
        onDispatch: () => {
          this.store.run(
            "UPDATE mcp_calls SET dispatchedAt=? WHERE id=? AND dispatchedAt IS NULL",
            Date.now(),
            id,
          );
        },
        onElicitation: (params, elicitationSignal) =>
          this.elicit(
            call,
            params,
            elicitationSignal
              ? AbortSignal.any([combined, elicitationSignal])
              : combined,
          ),
      });
      const links = authRedirects(result);
      if (links.length)
        throw new McpUrlElicitationRequiredError(
          links.map((link) => ({
            mode: "url" as const,
            url: link.url,
            message: link.message,
            elicitationId: link.elicitationId,
          })),
        );
      const status = this.outcomeStatus(result);
      const browserMode = !!status && Object.hasOwn(status, "approvalUrl");
      if (browserMode) {
        // Browser-mode tickets are credentials, not Telegram review links.
        delete result.structuredContent;
        result.content = [
          {
            type: "text",
            text: "Executor Browser mode requires its secure external flow. Configure a compatible MODEL or NATIVE mode. No automatic resume or retry was sent.",
          },
        ];
      }
      // Executor terminal failures and contested/expired resumes are never success.
      if (
        status &&
        (["busy", "unavailable", "capacity-exceeded"].includes(
          String(status.status),
        ) ||
          (status.status === "completed" &&
            object(status.execution) &&
            status.execution.ok === false))
      ) {
        result.isError = true;
      }
      let paused = !result.isError ? this.pause(result) : undefined;
      let unsupportedPause =
        browserMode ||
        (!result.isError && !paused && this.hasPauseMarker(result));
      // A remembered read answers its own approval, scheduled or not; the same
      // resume a click sends goes out and nothing is shown.
      const rememberedRule =
        paused?.status === "approval-required" &&
        (this.store.get<{ total: number }>(
          "SELECT COUNT(*) AS total FROM mcp_interactions WHERE callId=? AND json_valid(response) AND json_extract(response,'$.remembered') IS NOT NULL",
          id,
        )?.total ?? 0) < REMEMBERED_RESUMES_PER_CALL
          ? this.rememberedFor(call, "resume", paused)
          : undefined;
      if (paused && rememberedRule) {
        const resumeArgs = buildExecutorResumeArgs(
          paused,
          this.store.savepoint("mcp_remembered", () => {
            const response = this.recordRemembered(
              call,
              "resume",
              paused!,
              rememberedRule,
            );
            this.store.run(
              "UPDATE mcp_calls SET state='running',result=?,updatedAt=? WHERE id=?",
              JSON.stringify(result),
              Date.now(),
              id,
            );
            return response;
          }),
        );
        return await this.performRun(
          id,
          "resume",
          resumeArgs,
          signal,
          scheduled,
        );
      }
      // A scheduled run cannot wait for a human click. Executor's own
      // approval-required pause is refused with the tool path: no card, no resume.
      // Any other scheduled pause keeps the existing skip instruction.
      const candidates = this.pauseCandidates(result);
      const executorApproval =
        executorDecidesApproval(loadHarnessConfig(), call.server) &&
        (paused?.status === "approval-required" ||
          candidates.some(
            (body) => executorPauseKind(body) === "approval-required",
          ));
      const skippedApproval = scheduled && (!!paused || unsupportedPause);
      if (skippedApproval) {
        const text = executorApproval
          ? `${approvalToolPath(tool, args, paused, candidates)}: ${SCHEDULED_APPROVAL_REFUSAL}`
          : APPROVAL_SKIPPED;
        paused = undefined;
        unsupportedPause = false;
        result.isError = true;
        if (executorApproval) {
          result.content = [{ type: "text", text }];
          delete result.structuredContent;
        } else result.content.push({ type: "text", text });
      } else if (unsupportedPause) {
        result.isError = true;
        result.content.push({
          type: "text",
          text: "The server reported a pause in an unsupported format. The run was not marked complete and will not be retried automatically.",
        });
      }
      this.store.db.exec("BEGIN IMMEDIATE");
      try {
        if (paused) {
          this.store.run(
            "INSERT INTO mcp_interactions VALUES (?,?,?,?,?,?,'pending',NULL)",
            randomUUID(),
            id,
            call.conversationId,
            call.server,
            "resume",
            JSON.stringify(paused),
          );
          notifyPending(this.onPending);
        }
        const state = this.recordedState(
          call.server,
          tool,
          args,
          result,
          !!paused,
          skippedApproval,
          unsupportedPause,
        );
        const notice =
          state === "failed" ? noDispatchNotice(result) : undefined;
        if (notice) result.content.push({ type: "text", text: notice });
        this.store.run(
          "UPDATE mcp_calls SET state=?,result=?,updatedAt=? WHERE id=?",
          state,
          JSON.stringify(result),
          Date.now(),
          id,
        );
        this.store.db.exec("COMMIT");
      } catch (error) {
        this.store.db.exec("ROLLBACK");
        throw error;
      }
      return result;
    } catch (error) {
      // A scheduled occurrence publishes no approval card and wakes no waiter, so the
      // turn ends by itself with the skip instruction instead of a pending request.
      const scheduledSkip =
        scheduled && error instanceof McpUrlElicitationRequiredError;
      const raw = error instanceof Error ? error.message : String(error ?? "");
      const timedOut = deadlineFailure(error);
      const readOnly = this.isRead(call.server, tool, args);
      const notSent =
        error instanceof PolicyError || error instanceof McpNotSentError;
      const validation = refusedBeforeDispatch(error);
      // A schema mismatch means a response arrived. Only a write that left
      // without one stays uncertain.
      const schemaMismatch = /does not match the tool output schema/.test(raw);
      const uncertain = !readOnly && !notSent && !validation && !schemaMismatch;
      // A read that we stopped is a plain timeout. Only a write stays uncertain.
      const timeoutText = timedOut
        ? /estourou o prazo/.test(raw)
          ? raw
          : readTimeoutText(tool, readOnly)
        : undefined;
      const result: CallToolResult = {
        isError: true,
        content: [
          {
            type: "text",
            text: scheduledSkip
              ? APPROVAL_SKIPPED
              : (timeoutText ??
                (error instanceof PolicyError || error instanceof McpError
                  ? error.message
                  : uncertain
                    ? "The MCP outcome is uncertain. Check the service before trying another run."
                    : "The MCP call failed before dispatch. The lock was released.")),
          },
        ],
      };
      const outgoing =
        timeoutText && timeoutText !== raw ? new McpError(timeoutText) : error;
      this.store.db.exec("BEGIN IMMEDIATE");
      try {
        if (error instanceof McpUrlElicitationRequiredError && !scheduledSkip) {
          for (const params of error.elicitations)
            this.store.run(
              "INSERT INTO mcp_interactions VALUES (?,?,?,?,?,?,'pending',NULL)",
              randomUUID(),
              id,
              call.conversationId,
              call.server,
              "url",
              JSON.stringify({ ...params, source: "url_required_error" }),
            );
          notifyPending(this.onPending);
        }
        if (!uncertain) {
          const notice = noDispatchNotice(error);
          if (notice) {
            result.content.push({ type: "text", text: notice });
            if (error instanceof Error)
              error.message = `${error.message}\n${notice}`;
          }
        }
        // A lost resume stays uncertain, and the topic still hears why.
        const gaveUp = timedOut || !uncertain || tool === "resume";
        this.store.run(
          "UPDATE mcp_calls SET state=?,result=?,updatedAt=? WHERE id=?",
          uncertain ? "uncertain" : "failed",
          JSON.stringify(result),
          Date.now(),
          id,
        );
        this.store.db.exec("COMMIT");
        if (gaveUp) {
          const text =
            result.content.find((item) => item.type === "text")?.text ??
            "The MCP call failed and the lock was released.";
          this.onReleased?.({
            conversationId: call.conversationId,
            callId: id,
            text,
          });
        }
      } catch (storageError) {
        this.store.db.exec("ROLLBACK");
        // A failed card publication must still block replay of the dispatched call.
        this.store.run(
          "UPDATE mcp_calls SET state=?,result=?,updatedAt=? WHERE id=?",
          uncertain ? "uncertain" : "failed",
          JSON.stringify({
            isError: true,
            content: [
              {
                type: "text",
                text: "Could not save the MCP requests. Check the result in the service. The call will not be retried automatically.",
              },
            ],
          }),
          Date.now(),
          id,
        );
        throw storageError;
      }
      if (scheduledSkip) return result;
      throw outgoing;
    } finally {
      // If the call never left `running` (the await wedged, or the ledger write
      // failed), the conversation must not stay locked.
      this.forceRelease(
        call,
        `The call to ${call.server}/${call.tool} did not finish before the deadline. ${timeoutTail(this.callIsReadOnly(call))}${longJobHint()}`,
        ["running"],
      );
      // SDK may finish a tools/call while a withdrawn elicitation handler is still pending.
      // Settle every local waiter before closing SQLite or accepting another invocation.
      controller.abort();
      this.controllers.delete(controller);
      this.callControllers.delete(id);
      this.store.run(
        "UPDATE mcp_interactions SET state='expired' WHERE callId=? AND kind!='resume' AND state='pending' AND NOT (kind='url' AND json_valid(payload) AND json_extract(payload,'$.source')='url_required_error')",
        id,
      );
    }
  }
  /** Every object a result carries, outermost first. Shared with the job poller. */
  private pauseCandidates(result: CallToolResult): Record<string, unknown>[] {
    return [
      ...executorBodies(result.structuredContent),
      ...result.content.flatMap((item) => executorBodies(item)),
    ];
  }
  private looksLikeExecutorPause(value: Record<string, unknown>) {
    return !!executorPauseKind(value);
  }
  /** Normalize MODEL-mode Executor pauses, including executionId aliases and partial payloads. */
  private normalizeExecutorPause(
    raw: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    let value = raw;
    if (object(value.execution)) value = { ...value.execution, ...value };
    const status = executorPauseKind(value);
    if (!status || Object.hasOwn(value, "approvalUrl")) return;
    const requestId =
      typeof value.requestId === "string" && value.requestId.trim()
        ? value.requestId.trim()
        : typeof value.executionId === "string" && value.executionId.trim()
          ? value.executionId.trim()
          : undefined;
    if (!requestId || requestId.length > 512) return;
    const expiresAt =
      typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt)
        ? value.expiresAt
        : Date.now() + 15 * 60_000;
    let elicitation = object(value.elicitation) ? value.elicitation : undefined;
    if (
      !elicitation ||
      elicitation.mode !== "form" ||
      typeof elicitation.message !== "string" ||
      !object(elicitation.requestedSchema)
    ) {
      elicitation = {
        mode: "form",
        message:
          typeof value.message === "string" && value.message.trim()
            ? value.message
            : "Confirm this action in Executor.",
        requestedSchema: { type: "object", properties: {} },
      };
    }
    let invocation = object(value.invocation) ? value.invocation : undefined;
    if (
      status === "approval-required" &&
      (!invocation ||
        typeof invocation.tool !== "string" ||
        !("input" in invocation)) &&
      typeof value.tool === "string" &&
      "input" in value
    )
      invocation = {
        app: typeof value.app === "string" ? value.app : "executor",
        tool: value.tool,
        input: value.input,
      };
    if (
      status === "approval-required" &&
      (!object(invocation) ||
        typeof invocation.tool !== "string" ||
        !("input" in invocation))
    ) {
      if (value.paused === true) return;
      invocation = {
        app: "executor",
        tool: "execute",
        input: { executionId: requestId },
      };
    }
    const executionId =
      typeof value.executionId === "string" && value.executionId.trim()
        ? value.executionId.trim()
        : requestId.startsWith("exec_")
          ? requestId
          : undefined;
    return {
      protocol: "executor",
      status,
      requestId,
      expiresAt,
      elicitation,
      ...(executionId ? { executionId } : {}),
      ...(status === "approval-required"
        ? { invocation }
        : { tool: value.tool }),
    };
  }
  private outcomeStatus(
    result: CallToolResult,
  ): Record<string, unknown> | undefined {
    return this.pauseCandidates(result).find(
      (value) => typeof value.status === "string" || value.paused === true,
    );
  }
  // Executor's actual wire contract: persist requestId; never replay execute/code.
  private pause(result: CallToolResult): Record<string, unknown> | undefined {
    for (const candidate of this.pauseCandidates(result)) {
      if (!this.looksLikeExecutorPause(candidate)) continue;
      const normalized = this.normalizeExecutorPause(candidate);
      if (normalized) return normalized;
    }
  }
  private hasPauseMarker(result: CallToolResult) {
    return this.pauseCandidates(result).some((candidate) =>
      this.looksLikeExecutorPause(candidate),
    );
  }
  private async elicit(
    call: McpCall,
    params: ElicitRequest["params"],
    signal: AbortSignal,
  ): Promise<ElicitResult> {
    signal.throwIfAborted();
    const kind = params.mode === "url" ? "url" : "form";
    const payload =
      kind === "url"
        ? validateMcpUrlElicitation(params)
        : { ...params, source: undefined };
    if (kind === "form") {
      const rule = this.rememberedFor(call, "form", payload);
      if (rule) return this.recordRemembered(call, "form", payload, rule);
    }
    const id = randomUUID();
    this.store.run(
      "INSERT INTO mcp_interactions VALUES (?,?,?,?,?,?,'pending',NULL)",
      id,
      call.id,
      call.conversationId,
      call.server,
      kind,
      JSON.stringify(payload),
    );
    notifyPending(this.onPending);
    return new Promise<ElicitResult>((resolve) => {
      const finish = (value: ElicitResult) => {
        signal.removeEventListener("abort", cancel);
        this.waiters.delete(id);
        resolve(value);
      };
      const cancel = () => {
        this.store.run(
          "UPDATE mcp_interactions SET state='expired' WHERE id=? AND state='pending'",
          id,
        );
        finish({ action: "cancel" });
      };
      this.waiters.set(id, finish);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
    });
  }
  async decide(
    conversationId: string,
    id: string,
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
  ) {
    if (this.closed) throw new PolicyError("Application is shutting down");
    if (!["accept", "decline", "cancel"].includes(action))
      throw new PolicyError("Invalid MCP decision");
    const interaction = this.store.get<McpInteraction>(
      "SELECT * FROM mcp_interactions WHERE id=? AND conversationId=?",
      id,
      conversationId,
    );
    if (!interaction) throw new PolicyError("MCP request not found");
    if (interaction.state !== "pending") return interaction;
    const payload = JSON.parse(interaction.payload) as Record<string, unknown>;
    const urlRequired =
      interaction.kind === "url" && payload.source === "url_required_error";
    if (
      interaction.kind === "resume" &&
      (payload.protocol !== "executor" ||
        typeof payload.requestId !== "string" ||
        typeof payload.expiresAt !== "number" ||
        payload.expiresAt <= Date.now())
    ) {
      this.store.savepoint("mcp_expire", () => {
        this.store.run(
          "UPDATE mcp_interactions SET state='expired' WHERE id=? AND state='pending'",
          id,
        );
        this.store.run(
          "UPDATE mcp_calls SET state='abandoned',updatedAt=? WHERE id=? AND state='paused'",
          Date.now(),
          interaction.callId,
        );
      });
      throw new PolicyError(
        "The request expired or the protocol is incompatible. No call was retried.",
      );
    }
    if (
      (interaction.kind === "form" || interaction.kind === "resume") &&
      action === "accept"
    ) {
      const schema =
        interaction.kind === "resume" && object(payload.elicitation)
          ? payload.elicitation.requestedSchema
          : payload.requestedSchema;
      if (!object(schema)) throw new PolicyError("Invalid MCP form");
      const validation = new AjvJsonSchemaValidator().getValidator(schema)(
        content ?? {},
      );
      if (!validation.valid)
        throw new PolicyError("Preencha os campos exigidos pelo servidor MCP");
    }
    const waiter = this.waiters.get(id);
    if (interaction.kind !== "resume" && !urlRequired && !waiter)
      throw new PolicyError(
        "This MCP request expired and cannot be accepted after a restart",
      );
    const call = this.store.get<McpCall>(
      "SELECT * FROM mcp_calls WHERE id=?",
      interaction.callId,
    )!;
    let sameBinding = false;
    try {
      sameBinding = this.binding(call.server) === call.binding;
    } catch {
      /* unavailable credential is a changed binding */
    }
    if (!sameBinding && action === "accept")
      throw new PolicyError(
        "The MCP endpoint or credentials changed. The call will not resume.",
      );
    if (!sameBinding && interaction.kind === "resume")
      return this.abandon(interaction, call, action);
    if (object(payload.deferred))
      return this.finishDeferred(
        conversationId,
        interaction,
        call,
        action,
        payload.deferred,
      );
    if (interaction.kind === "resume") {
      try {
        this.gateway.assertDirect(call.server, "resume");
      } catch {
        if (action === "accept")
          throw new PolicyError(
            "MCP restrictions blocked resuming. Decline or cancel the wait to adjust the connection.",
          );
        return this.abandon(interaction, call, action);
      }
    }
    // Only an accepted form or resume carries user input to the service.
    const sent =
      action === "accept" && interaction.kind !== "url" ? content : undefined;
    const response: ElicitResult = {
      action,
      ...(sent ? { content: sent as ElicitResult["content"] } : {}),
    };
    this.store.db.exec("BEGIN IMMEDIATE");
    let claimed: number | bigint;
    try {
      claimed = this.store.run(
        "UPDATE mcp_interactions SET state='responded',response=? WHERE id=? AND state='pending'",
        JSON.stringify(response),
        id,
      ).changes;
      if (claimed && interaction.kind === "resume")
        this.store.run(
          "UPDATE mcp_calls SET state='running',updatedAt=? WHERE id=?",
          Date.now(),
          call.id,
        );
      this.store.db.exec("COMMIT");
    } catch (error) {
      this.store.db.exec("ROLLBACK");
      throw error;
    }
    if (!claimed)
      return this.store.get<McpInteraction>(
        "SELECT * FROM mcp_interactions WHERE id=?",
        id,
      )!;
    if (waiter) waiter(response);
    else if (!urlRequired) {
      // Store the claim before I/O. A crash after resume is uncertain, never another accept.
      await this.serialize(conversationId, () =>
        this.run(call.id, "resume", buildExecutorResumeArgs(payload, response)),
      );
    }
    return this.store.get<McpInteraction>(
      "SELECT * FROM mcp_interactions WHERE id=?",
      id,
    )!;
  }
  private async finishDeferred(
    conversationId: string,
    interaction: McpInteraction,
    call: McpCall,
    action: "accept" | "decline" | "cancel",
    spec: Record<string, unknown>,
  ) {
    const response = { action };
    this.store.db.exec("BEGIN IMMEDIATE");
    let claimed: number | bigint;
    try {
      claimed = this.store.run(
        "UPDATE mcp_interactions SET state='responded',response=? WHERE id=? AND state='pending'",
        JSON.stringify(response),
        interaction.id,
      ).changes;
      // The handler starts the task outside this ledger, so the send point is
      // not visible here. Count it as dispatched from the accept.
      if (claimed && action === "accept")
        this.store.run(
          "UPDATE mcp_calls SET state='running',updatedAt=?,dispatchedAt=COALESCE(dispatchedAt,?) WHERE id=?",
          Date.now(),
          Date.now(),
          call.id,
        );
      if (claimed && action !== "accept")
        this.store.run(
          "UPDATE mcp_calls SET state='abandoned',result=?,updatedAt=? WHERE id=?",
          JSON.stringify({
            isError: true,
            content: [
              {
                type: "text",
                text: "The write task was not approved. Nothing started.",
              },
            ],
          }),
          Date.now(),
          call.id,
        );
      this.store.db.exec("COMMIT");
    } catch (error) {
      this.store.db.exec("ROLLBACK");
      throw error;
    }
    if (!claimed)
      return this.store.get<McpInteraction>(
        "SELECT * FROM mcp_interactions WHERE id=?",
        interaction.id,
      )!;
    if (action === "accept") {
      await this.serialize(conversationId, async () => {
        let state: "done" | "failed" = "failed";
        let text = "The write task did not start.";
        try {
          const result = this.deferredDispatch
            ? await this.deferredDispatch(spec)
            : undefined;
          if (result) {
            state = result.state;
            text = result.text;
          }
        } catch (error) {
          state = "failed";
          text = error instanceof Error ? error.message : String(error);
        }
        this.store.run(
          "UPDATE mcp_calls SET state=?,result=?,updatedAt=? WHERE id=? AND state='running'",
          state,
          JSON.stringify({
            isError: state === "failed",
            content: [{ type: "text", text: text.slice(0, 1500) }],
          }),
          Date.now(),
          call.id,
        );
      });
    }
    return this.store.get<McpInteraction>(
      "SELECT * FROM mcp_interactions WHERE id=?",
      interaction.id,
    )!;
  }
  cancelConversation(conversationId: string) {
    for (const call of this.list(conversationId))
      this.callControllers.get(call.id)?.abort();
    this.store.savepoint("mcp_stop", () => {
      for (const item of this.interactions(conversationId).filter(
        (i) => i.state === "pending",
      )) {
        this.store.run(
          "UPDATE mcp_interactions SET state='responded',response=? WHERE id=? AND state='pending'",
          JSON.stringify({ action: "cancel" }),
          item.id,
        );
        this.waiters.get(item.id)?.({ action: "cancel" });
      }
      this.store.run(
        "UPDATE mcp_calls SET state='abandoned',updatedAt=? WHERE conversationId=? AND state='paused'",
        Date.now(),
        conversationId,
      );
      this.store.run(
        "UPDATE meta SET value=json_set(value,'$.used',json('true')) WHERE key GLOB 'telegram:button:*' AND json_extract(value,'$.kind')='mcp' AND json_extract(value,'$.conversationId')=?",
        conversationId,
      );
    });
  }
  async close() {
    this.closed = true;
    for (const controller of this.controllers) controller.abort();
    await Promise.allSettled([...this.inflight, ...this.tails.values()]);
  }
  private abandon(interaction: McpInteraction, call: McpCall, action: string) {
    // Local cancellation never bypasses a deny or changes the service's paused execution.
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      const claimed = this.store.run(
        "UPDATE mcp_interactions SET state='responded',response=? WHERE id=? AND state='pending'",
        JSON.stringify({ action }),
        interaction.id,
      ).changes;
      if (claimed)
        this.store.run(
          "UPDATE mcp_calls SET state='abandoned',result=?,updatedAt=? WHERE id=?",
          JSON.stringify({
            content: [
              {
                type: "text",
                text: "The local wait ended. The run remains paused in the service; no resume call was sent.",
              },
            ],
          }),
          Date.now(),
          call.id,
        );
      this.store.db.exec("COMMIT");
    } catch (error) {
      this.store.db.exec("ROLLBACK");
      throw error;
    }
    return this.store.get<McpInteraction>(
      "SELECT * FROM mcp_interactions WHERE id=?",
      interaction.id,
    )!;
  }
  reconcile(conversationId: string, id: string, note: string) {
    if (this.closed) throw new PolicyError("Application is shutting down");
    if (!note.trim())
      throw new PolicyError(
        "Record the outcome verified in the external service",
      );
    if (
      this.store.get(
        "SELECT 1 FROM mcp_interactions WHERE conversationId=? AND callId=? AND state='pending'",
        conversationId,
        id,
      )
    )
      throw new PolicyError(
        "Complete, decline, or cancel the pending MCP requests before recording the verified outcome",
      );
    const current = this.store.get<McpCall>(
      "SELECT * FROM mcp_calls WHERE id=? AND conversationId=?",
      id,
      conversationId,
    );
    // The click note sits beside the original error. It does not replace it.
    if (current?.state === "uncertain")
      this.store.run(
        "UPDATE mcp_calls SET state='reconciled',result=?,updatedAt=? WHERE id=? AND conversationId=? AND state='uncertain'",
        verificationResult(current.result, note),
        Date.now(),
        id,
        conversationId,
      );
    return this.store.get<McpCall>(
      "SELECT * FROM mcp_calls WHERE id=? AND conversationId=?",
      id,
      conversationId,
    );
  }
}

/** Keep the stored payload and attach the verification note next to it. */
function verificationResult(prior: string | null, note: string) {
  let parsed: unknown = null;
  if (prior) {
    try {
      parsed = JSON.parse(prior);
    } catch {
      parsed = prior;
    }
  }
  if (object(parsed)) return JSON.stringify({ ...parsed, verification: note });
  return JSON.stringify({ verification: note, priorResult: parsed });
}
