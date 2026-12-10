import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  BACKGROUND_CONTEXT as context,
  type Context,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  ConversationIdle,
  InboxDoc,
  type AgentState,
  type Conversation,
  type ConversationId,
  type EntryId,
  type Submission,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import { migrateDurableTaskModel } from "./durable-task-model-migration.js";
import {
  DURABLE_TASK_MAX_TURNS,
  type DurableTaskConfig,
} from "./harness-config.js";
import { logFailure } from "./log.js";
import { suppressProactive } from "./proactivity.js";
import { elapsedText, formatDayClock } from "./pending-jobs.js";
import {
  settleFailureReason,
  type AssistantOutput,
  type Runtime,
} from "./runtime.js";
import { hash, type Store } from "./store.js";
import { wrapUntrustedToolResult } from "./untrusted.js";

export const DURABLE_TASK_GOAL_MAX = 4000;
export const DURABLE_TASK_REJECTION_REASON_MAX = 200;

const STATES = [
  "queued",
  "running",
  "interrupted",
  "ready_for_review",
  "done",
  "cancelled",
] as const;
type DurableTaskState = (typeof STATES)[number];

const TRANSITIONS: Record<DurableTaskState, readonly DurableTaskState[]> = {
  queued: ["running", "interrupted"],
  running: ["done", "queued", "interrupted", "ready_for_review"],
  interrupted: ["queued"],
  ready_for_review: ["done", "queued", "cancelled"],
  done: [],
  cancelled: [],
};

const COLUMNS = {
  creationKey: "TEXT",
  runConversationId: "TEXT",
  attempts: "INTEGER NOT NULL DEFAULT 0",
  maxAttempts: "INTEGER NOT NULL DEFAULT 3",
  nextRun: "INTEGER",
  deadlineAt: "INTEGER",
  pendingInput: "TEXT",
  budgetTurns: "INTEGER NOT NULL DEFAULT 0",
  artifactPath: "TEXT",
  artifactSha256: "TEXT",
  artifactBytes: "INTEGER",
  artifactVersion: "INTEGER NOT NULL DEFAULT 0",
};
const MAX_TIMER_MS = 2_147_483_647;
const BUDGET_TIMEOUT = "budget_timeout";
const BUDGET_SUMMARY_MS = 30_000;
const MAX_ARTIFACT_TEXT_BYTES = 512 * 1024;
/** Body of a failed run's artifact when its entries were read and held no assistant text. */
const NO_RUN_TEXT = "[A execução não produziu texto.]";
/** Body of a failed run's artifact when its entries cannot be read there, as at boot. */
const RUN_TEXT_UNAVAILABLE = "[O texto da execução não está disponível.]";
/** Characters of artifact content show prints. */
const SHOW_ARTIFACT_CHARS = 4000;
/** UTF-8 is at most 4 bytes per character: this many bytes hold one character past the cap. */
const SHOW_ARTIFACT_READ_BYTES = (SHOW_ARTIFACT_CHARS + 1) * 4;
/**
 * Age of updatedAt after which a finished task is pruned: its row and its whole
 * artifacts/durable/<id> directory. Only done and cancelled tasks are finished.
 * queued, running and ready_for_review are live work, and interrupted is the
 * only evidence of a failure: none of them is ever pruned, and interrupted
 * stays until the owner rejects it, which queues it for another attempt.
 */
export const DURABLE_TASK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** At most one prune pass per hour of the scheduler clock. */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const PRUNABLE_STATES = ["done", "cancelled"] as const;
/** Request source of a steer: task input that is not the execution admission. */
export const DURABLE_TASK_STEER_SOURCE = "task-steer";

type Execution = {
  runtime: Pick<
    Runtime,
    | "create"
    | "conversation"
    | "submit"
    | "harness"
    | "withProviderAdmission"
    | "readAssistantOutput"
    | "readRunOutput"
    | "queueTopicNotice"
    | "flushTelegramPending"
    | "settings"
  >;
  config: DurableTaskConfig;
  dir: string;
};
type Attempt = DurableTask & { deadlineAt: number };
type TaskModelSelection = {
  model?: string;
  effort?: ModelThinkingLevel;
  inherited: { model: string; effort: ModelThinkingLevel };
};
/**
 * `text` of a budget stop or failure is the assistant text the run wrote: ""
 * when it wrote none, undefined when it cannot be read where the run ended.
 */
type Outcome = (
  | { kind: "done"; text: string }
  | { kind: "budget"; error: string; text?: string }
  | { kind: "failure"; error: string; text?: string }
) &
  Pick<AssistantOutput, "model" | "effort">;

/** One tick's retention pass: rows deleted, rows kept because their directory is
 * not their own under the artifacts root, and failures (rows kept). */
export type DurableTaskPruneResult = {
  pruned: number;
  skipped: number;
  failed: number;
};

/** A path strictly below root, the check the artifact read and prune share. */
function insideRoot(root: string, path: string) {
  const inside = relative(root, path);
  return !!inside && !inside.startsWith("..") && !isAbsolute(inside);
}

function requestIdFor(task: Pick<DurableTask, "id" | "attempts">) {
  return `durable-task:${task.id}:${task.attempts}`;
}

/** Same task, attempt and trimmed message: one request; anything else is new input. */
function steerRequestIdFor(
  task: Pick<DurableTask, "id" | "attempts">,
  text: string,
) {
  return `durable-task-steer:${hash(JSON.stringify([task.id, task.attempts, text]))}`;
}

/** Header lines, a rule, then `text` capped at MAX_ARTIFACT_TEXT_BYTES. */
function artifactContent(headerLines: string[], text: string) {
  const header = [...headerLines, "", "---", "", ""].join("\n");
  const bytes = Buffer.byteLength(text);
  if (bytes <= MAX_ARTIFACT_TEXT_BYTES) {
    const newline = bytes < MAX_ARTIFACT_TEXT_BYTES ? "\n" : "";
    return Buffer.from(`${header}${text}${newline}`);
  }
  const marker = Buffer.from(
    `\n[Output truncated. Original length: ${bytes} bytes.]\n`,
  );
  const body = Buffer.alloc(MAX_ARTIFACT_TEXT_BYTES - marker.length);
  // Buffer.write stops before any UTF-8 character that would straddle the cap.
  const written = body.write(text, "utf8");
  return Buffer.concat([
    Buffer.from(header),
    body.subarray(0, written),
    marker,
  ]);
}

function doneArtifact(task: Attempt, finished: number, text: string) {
  return artifactContent(
    [
      `Task: ${task.id}`,
      "State: done",
      `Attempt: ${task.attempts}`,
      `Finished: ${new Date(finished).toISOString()}`,
      `Goal: ${task.goal}`,
      ...(task.model ? [`Model: ${task.model}`] : []),
    ],
    text,
  );
}

/**
 * Artifact of an attempt that did not finish within its budget or failed.
 * The reason uses the notice's wording, followed by the summary or saved text.
 */
function failedArtifact(
  task: DurableTask,
  recorded: number,
  failure: { error: string; elapsedMs?: number; text?: string },
) {
  return artifactContent(
    [
      "A execução não terminou.",
      `Motivo: ${reasonText(failure.error)}`,
      ...(failure.elapsedMs === undefined
        ? []
        : [`Tempo decorrido: ${elapsedText(failure.elapsedMs)}`]),
      `Task: ${task.id}`,
      `State: ${task.state}`,
      `Attempt: ${task.attempts}`,
      `Recorded: ${new Date(recorded).toISOString()}`,
      `Goal: ${task.goal}`,
      ...(task.model ? [`Model: ${task.model}`] : []),
    ],
    failure.text === undefined
      ? RUN_TEXT_UNAVAILABLE
      : failure.text || NO_RUN_TEXT,
  );
}

function sha256(data: Buffer) {
  return createHash("sha256").update(data).digest("hex");
}

function writeArtifact(path: string, data: Buffer) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.write-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

const STATE_LABELS: Record<DurableTaskState, string> = {
  queued: "na fila",
  running: "em execução",
  ready_for_review: "pronta para revisão",
  done: "concluída",
  interrupted: "interrompida",
  cancelled: "cancelada",
};
/** Stored lastError codes the user reads as a reason; any other value is shown as is. */
const REASON_LABELS: Record<string, string> = {
  [BUDGET_TIMEOUT]: "tempo limite esgotado",
  budget_turns: "limite de turnos esgotado",
  restart: "reinício do serviço",
};
/** Code points of a task goal shown in a one-line listing. */
export const LIST_GOAL_MAX = 60;
/** Shortest id prefix the durable_task tool resolves; the full id is 36 characters. */
export const DURABLE_TASK_ID_PREFIX_MIN = 4;

/** The id prefix shown to the user; the full id is 36 characters. */
export function shortId(id: string) {
  return id.slice(0, 8);
}

export function durableTaskJobPrefix(id: string) {
  return `Tarefa ${shortId(id)} · `;
}

/** Kilobytes with one decimal and a comma separator: 1126 -> "1,1 KB". */
function artifactSizeText(bytes: number) {
  return `${(bytes / 1024).toFixed(1).replace(".", ",")} KB`;
}

function reasonText(lastError: string) {
  return REASON_LABELS[lastError] ?? lastError;
}

/** Tool result of create: one line, no structured value for the model to echo. */
export function durableTaskCreatedText(task: DurableTask, originModel: string) {
  const created = `Tarefa ${shortId(task.id)} criada, ${STATE_LABELS[task.state]}`;
  if (task.modelOverride)
    return `${created}, com ${task.modelOverride}. O agendador a executa em uma conversa própria.`;
  const inherited =
    task.attempts === 0 ? (task.model ?? originModel) : originModel;
  return `${created}, com o mesmo modelo desta conversa (${inherited}).`;
}

export function resolveDurableTaskModel(
  requested: string,
  providers: string[],
) {
  const model = requested.trim();
  const slash = model.indexOf("/");
  if (!model || /\s/.test(model) || slash === 0 || slash === model.length - 1)
    throw new DurableTaskError(
      "Tarefa não criada: informe o modelo no formato provedor/modelo.",
    );
  if (!providers.length)
    throw new DurableTaskError(
      "Tarefa não criada: nenhum provedor está configurado.",
    );
  if (slash === -1) {
    if (providers.length === 1) return `${providers[0]}/${model}`;
    const count = providers.length === 2 ? "dois" : providers.length;
    throw new DurableTaskError(
      `Tarefa não criada: informe o provedor, porque há ${count} configurados (${providers.join(", ")}). Use provedor/modelo.`,
    );
  }
  const provider = model.slice(0, slash);
  if (!providers.includes(provider))
    throw new DurableTaskError(
      `Tarefa não criada: o provedor "${provider}" não está configurado. Provedores configurados: ${providers.join(", ")}. Use provedor/modelo.`,
    );
  return model;
}

export function durableTaskListText(tasks: DurableTask[], now: number) {
  if (!tasks.length) return "Nenhuma tarefa durável nesta conversa.";
  const lines = tasks.map((task) => {
    const goal = [...task.goal.replace(/\s+/g, " ").trim()];
    const excerpt =
      goal.length > LIST_GOAL_MAX
        ? `${goal.slice(0, LIST_GOAL_MAX).join("")}…`
        : goal.join("");
    const model = task.model ? ` · ${task.model}` : "";
    return `${shortId(task.id)} ${STATE_LABELS[task.state]}, há ${elapsedText(now - task.createdAt)}, ${excerpt}${model}`;
  });
  const count = tasks.length === 1 ? "1 tarefa" : `${tasks.length} tarefas`;
  return [`${count} nesta conversa:`, ...lines].join("\n");
}

/** Prefix of an artifact file; null when it could not be read. */
export type DurableTaskArtifactRead = {
  text: string;
  bytes: number;
  truncated: boolean;
} | null;

export function durableTaskShowText(
  task: DurableTask,
  artifactPath: string | null,
  env: Record<string, string | undefined>,
  artifact: DurableTaskArtifactRead = null,
) {
  const lines = [
    `Tarefa ${shortId(task.id)}, ${STATE_LABELS[task.state]}`,
    `Objetivo: ${task.goal}`,
    `Criada em ${formatDayClock(task.createdAt, env)}, atualizada em ${formatDayClock(task.updatedAt, env)}`,
  ];
  if (task.model) lines.push(`Modelo: ${task.model}`);
  if (task.lastError) lines.push(`Último erro: ${reasonText(task.lastError)}`);
  if (artifactPath)
    lines.push(
      `Artefato versão ${task.artifactVersion}, ${artifactSizeText(task.artifactBytes ?? 0)}, ${artifactPath}`,
    );
  if (task.state === "ready_for_review")
    lines.push('Para fechar, responda "aceito".');
  if (shortId(task.id) !== task.id) lines.push(`ID completo: ${task.id}`);
  if (artifactPath) {
    lines.push("");
    if (!artifact) lines.push("Não foi possível ler o conteúdo do artefato.");
    else {
      lines.push(artifact.text);
      if (artifact.truncated)
        lines.push(
          `[mostrando os primeiros ${SHOW_ARTIFACT_CHARS} caracteres de ${artifactSizeText(artifact.bytes)}]`,
        );
    }
  }
  return lines.join("\n");
}

export function durableTaskAcceptedText(task: DurableTask) {
  return `Tarefa ${shortId(task.id)} ${STATE_LABELS[task.state]}.`;
}

export function durableTaskRejectedText(task: DurableTask) {
  return `Tarefa ${shortId(task.id)} de volta à fila; ela roda de novo em cerca de um minuto e o motivo fica registrado.`;
}

export function durableTaskSteeredText(task: DurableTask) {
  return `Mensagem entregue à tarefa ${shortId(task.id)}.`;
}

/**
 * Chat notice of a settled task: a heading line and an action or reason line.
 * No goal, full id or path; show gives those.
 */
export function durableTaskTerminalNoticeText(task: DurableTask) {
  const heading = `Tarefa ${shortId(task.id)} ${STATE_LABELS[task.state]}`;
  if (task.state === "ready_for_review" && task.artifactBytes !== null)
    return [
      `${heading} (v${task.artifactVersion}, ${artifactSizeText(task.artifactBytes)})`,
      'Responda "aceito" para fechar, ou "refaça: <motivo>" para eu rodar de novo.',
    ].join("\n");
  if (task.state === "interrupted")
    return [
      heading,
      `Motivo: ${task.lastError ? reasonText(task.lastError) : "não informado"}`,
    ].join("\n");
  return heading;
}

/** Chat notice after boot interrupted the running tasks of one conversation. */
export function durableTaskRestartNoticeText(ids: string[]) {
  return [
    ids.length === 1
      ? `Tarefa ${shortId(ids[0]!)} interrompida`
      : `${ids.length} tarefas interrompidas`,
    `Motivo: ${REASON_LABELS.restart}`,
  ].join("\n");
}

export class DurableTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DurableTaskError";
  }
}

export interface DurableTask {
  id: string;
  conversationId: string;
  goal: string;
  state: DurableTaskState;
  createdAt: number;
  updatedAt: number;
  lastError: string | null;
  creationKey: string | null;
  runConversationId: string | null;
  attempts: number;
  maxAttempts: number;
  nextRun: number | null;
  deadlineAt: number | null;
  pendingInput: string | null;
  budgetTurns: number;
  model: string | null;
  effort: ModelThinkingLevel | null;
  modelOverride: string | null;
  effortOverride: ModelThinkingLevel | null;
  artifactPath: string | null;
  artifactSha256: string | null;
  artifactBytes: number | null;
  artifactVersion: number;
}

export class DurableTasks {
  private shutdown = new AbortController();
  private settlement?: Promise<void>;
  private activeRun?: { taskId: string; conversation: Conversation };
  private lastPruneAt?: number;

  constructor(
    private store: Store,
    private clock = () => Date.now(),
    private execution?: Execution,
  ) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS durable_tasks (
        id TEXT PRIMARY KEY,
        conversationId TEXT NOT NULL,
        goal TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('${STATES.join("','")}')),
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        lastError TEXT,
        creationKey TEXT
      );
    `);
    const columns = new Set(
      store
        .all<{ name: string }>("PRAGMA table_info(durable_tasks)")
        .map(({ name }) => name),
    );
    for (const [name, definition] of Object.entries(COLUMNS))
      if (!columns.has(name))
        store.db.exec(
          `ALTER TABLE durable_tasks ADD COLUMN ${name} ${definition}`,
        );
    migrateDurableTaskModel(store);
    store.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS durable_tasks_creation ON durable_tasks(conversationId, creationKey);
      CREATE INDEX IF NOT EXISTS durable_tasks_conversation ON durable_tasks(conversationId, createdAt);
    `);
  }

  /** Artifact path relative to the runtime directory: artifacts/durable/<id>/<n>.md. */
  artifactDisplayPath(path: string | null) {
    if (!path || !this.execution || !isAbsolute(path)) return path;
    const shown = relative(this.execution.dir, path);
    return shown.startsWith("..") || isAbsolute(shown)
      ? path
      : shown.split(sep).join("/");
  }

  /**
   * At most SHOW_ARTIFACT_CHARS characters of an artifact under the runtime's
   * artifacts/durable root. Symlinks are resolved before the root check, and
   * only a bounded prefix is read. Never throws and never touches the row.
   */
  readArtifact(path: string | null): DurableTaskArtifactRead {
    if (!path || !this.execution) return null;
    let fd: number | undefined;
    try {
      const root = realpathSync(
        join(this.execution.dir, "artifacts", "durable"),
      );
      const file = realpathSync(resolve(this.execution.dir, path));
      if (!insideRoot(root, file)) return null;
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stats = fstatSync(fd);
      if (!stats.isFile()) return null;
      const buffer = Buffer.alloc(SHOW_ARTIFACT_READ_BYTES);
      let length = 0;
      while (length < buffer.length) {
        const read = readSync(fd, buffer, length, buffer.length - length, null);
        if (!read) break;
        length += read;
      }
      // A partial character at a full buffer's end decodes past the cap.
      const chars = [...buffer.toString("utf8", 0, length)];
      const truncated =
        length === buffer.length || chars.length > SHOW_ARTIFACT_CHARS;
      return {
        text: chars.slice(0, SHOW_ARTIFACT_CHARS).join(""),
        bytes: stats.size,
        truncated,
      };
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  /**
   * `maxTurns` is the task's own turn budget for every attempt, kept in
   * `budgetTurns`. The configured `durable_tasks.max_turns` is only the
   * default and applies when the omitted budget is stored as 0.
   */
  create(
    conversationId: string,
    goal: string,
    creationKey?: string,
    maxTurns?: number,
    selection?: TaskModelSelection,
  ) {
    if (
      typeof goal !== "string" ||
      !goal.trim() ||
      goal.length > DURABLE_TASK_GOAL_MAX
    )
      throw new DurableTaskError(
        `Goal must be non-empty and at most ${DURABLE_TASK_GOAL_MAX} characters`,
      );
    if (
      maxTurns !== undefined &&
      !(
        Number.isSafeInteger(maxTurns) &&
        maxTurns >= 1 &&
        maxTurns <= DURABLE_TASK_MAX_TURNS
      )
    )
      throw new DurableTaskError(
        `maxTurns must be an integer from 1 to ${DURABLE_TASK_MAX_TURNS}, the per-task ceiling`,
      );
    const budgetTurns = maxTurns ?? 0;
    const modelOverride = selection?.model ?? null;
    const effortOverride = selection?.effort ?? null;
    const model = modelOverride ?? selection?.inherited.model ?? null;
    const effort = effortOverride ?? selection?.inherited.effort ?? null;
    const now = this.clock();
    const created = this.store.get<DurableTask>(
      `INSERT INTO durable_tasks(id,conversationId,goal,state,createdAt,updatedAt,creationKey,budgetTurns,
         model,effort,modelOverride,effortOverride)
       VALUES (?,?,?,'queued',?,?,?,?,?,?,?,?)
       ON CONFLICT(conversationId,creationKey) DO NOTHING RETURNING *`,
      randomUUID(),
      conversationId,
      goal,
      now,
      now,
      creationKey ?? null,
      budgetTurns,
      model,
      effort,
      modelOverride,
      effortOverride,
    );
    if (created) return created;
    const prior = this.store.get<DurableTask>(
      "SELECT * FROM durable_tasks WHERE conversationId=? AND creationKey=?",
      conversationId,
      creationKey ?? null,
    );
    if (
      !prior ||
      prior.goal !== goal ||
      prior.budgetTurns !== budgetTurns ||
      prior.modelOverride !== modelOverride ||
      prior.effortOverride !== effortOverride
    )
      throw new DurableTaskError(
        "Creation key already used with different content",
      );
    return prior;
  }

  list(conversationId: string, limit = -1) {
    return this.store.all<DurableTask>(
      "SELECT * FROM durable_tasks WHERE conversationId=? ORDER BY createdAt DESC, rowid DESC LIMIT ?",
      conversationId,
      limit,
    );
  }

  /**
   * Id, state and goal of this conversation's tasks in `states`, newest first.
   * The state filter runs in SQL, so finished history is never read.
   */
  listInStates(conversationId: string, states: readonly DurableTaskState[]) {
    if (!states.length) return [];
    return this.store.all<Pick<DurableTask, "id" | "state" | "goal">>(
      `SELECT id,state,goal FROM durable_tasks WHERE conversationId=? AND state IN (${states.map(() => "?").join(",")})
       ORDER BY createdAt DESC, rowid DESC`,
      conversationId,
      ...states,
    );
  }

  get(conversationId: string, id: string) {
    return this.store.get<DurableTask>(
      "SELECT * FROM durable_tasks WHERE conversationId=? AND id=?",
      conversationId,
      id,
    );
  }

  /**
   * Full id of the task in this conversation that `ref` names: the exact id, or
   * a prefix of at least DURABLE_TASK_ID_PREFIX_MIN characters that only one of
   * its tasks starts with. Comparison is exact (case-sensitive), like get().
   * When nothing matches, `ref` is returned unchanged so the caller's own lookup
   * answers "Durable task not found" in its usual order.
   */
  resolveId(conversationId: string, ref: string) {
    if (
      ref.length < DURABLE_TASK_ID_PREFIX_MIN ||
      this.get(conversationId, ref)
    )
      return ref;
    const matches = this.store.all<{ id: string }>(
      "SELECT id FROM durable_tasks WHERE conversationId=? AND substr(id,1,length(?))=?",
      conversationId,
      ref,
      ref,
    );
    if (matches.length > 1)
      throw new DurableTaskError(
        `Task id ${ref} matches ${matches.length} tasks in this conversation. Use more characters of the id.`,
      );
    return matches[0]?.id ?? ref;
  }

  transition(
    conversationId: string,
    id: string,
    state: DurableTaskState,
    lastError: string | null = null,
  ) {
    const prior = this.get(conversationId, id);
    if (!prior) throw new DurableTaskError("Durable task not found");
    if (!TRANSITIONS[prior.state]?.includes(state))
      throw new DurableTaskError(
        `Invalid durable task transition ${prior.state} -> ${state}`,
      );
    const updated = this.store.get<DurableTask>(
      "UPDATE durable_tasks SET state=?,updatedAt=?,lastError=? WHERE conversationId=? AND id=? AND state=? AND artifactVersion=? RETURNING *",
      state,
      this.clock(),
      lastError,
      conversationId,
      id,
      prior.state,
      prior.artifactVersion,
    );
    if (!updated)
      throw new DurableTaskError("Durable task changed before transition");
    return updated;
  }

  accept(
    conversationId: string,
    id: string,
    artifactVersion: number | undefined,
  ) {
    if (artifactVersion === undefined || !Number.isInteger(artifactVersion))
      throw new DurableTaskError("An integer artifactVersion is required");
    return this.review(conversationId, id, { artifactVersion });
  }

  reject(conversationId: string, id: string, reason: string) {
    if (
      typeof reason !== "string" ||
      !reason.trim() ||
      reason.length > DURABLE_TASK_REJECTION_REASON_MAX
    )
      throw new DurableTaskError(
        `Rejection reason must be non-empty and at most ${DURABLE_TASK_REJECTION_REASON_MAX} characters`,
      );
    return this.review(conversationId, id, { reason });
  }

  /**
   * Delivers a message into the running task's own conversation as a steer of
   * its current run. The row and the origin conversation are left untouched.
   */
  async steer(conversationId: string, id: string, message: string) {
    if (
      typeof message !== "string" ||
      !message.trim() ||
      message.length > DURABLE_TASK_GOAL_MAX
    )
      throw new DurableTaskError(
        `Steer message must be non-empty and at most ${DURABLE_TASK_GOAL_MAX} characters`,
      );
    const task = this.get(conversationId, id);
    if (!task) throw new DurableTaskError("Durable task not found");
    if (task.state !== "running")
      throw new DurableTaskError(
        `Durable task is ${task.state}. Steering requires running.`,
      );
    const runId = task.runConversationId;
    if (!this.execution || !runId || runId === task.conversationId)
      throw new DurableTaskError(
        "Durable task has no execution conversation yet",
      );
    const text = message.trim();
    const requestId = steerRequestIdFor(task, text);
    try {
      await this.execution.runtime.submit(
        runId,
        requestId,
        text,
        DURABLE_TASK_STEER_SOURCE,
        null,
        undefined,
        undefined,
        true,
      );
    } catch (error) {
      if (!(error instanceof ConversationIdle)) throw error;
      // The run answered before the row left running. The harness wrote nothing;
      // settle the request row too, so boot never replays it into a new run.
      this.store.run(
        `UPDATE requests SET status='unanswered'
         WHERE conversationId=? AND requestId=? AND source=? AND status='pending'`,
        runId,
        requestId,
        DURABLE_TASK_STEER_SOURCE,
      );
      throw new DurableTaskError(
        "Durable task run has already finished. Steering requires running. The message was not delivered.",
      );
    }
    return task;
  }

  /**
   * The task a review decision applies to. Accept takes only ready_for_review;
   * reject also takes interrupted, the owner's retry after a failure or a
   * restart. Any other state is refused with the same text either way.
   */
  private taskForReview(
    conversationId: string,
    id: string,
    artifactVersion?: number,
    states: readonly DurableTaskState[] = ["ready_for_review"],
  ) {
    const task = this.get(conversationId, id);
    if (!task) throw new DurableTaskError("Durable task not found");
    if (!states.includes(task.state))
      throw new DurableTaskError(
        `Durable task is ${task.state}. Review requires ready_for_review.`,
      );
    if (
      artifactVersion !== undefined &&
      task.artifactVersion !== artifactVersion
    )
      throw new DurableTaskError(
        `Artifact version does not match. Current version is ${task.artifactVersion}.`,
      );
    return task;
  }

  private review(
    conversationId: string,
    id: string,
    decision: { artifactVersion: number } | { reason: string },
  ) {
    const rejecting = "reason" in decision;
    // Rejecting queues the task again: attempts is left as it is, so the next
    // claim runs attempt attempts+1 and its artifact is the next version.
    const states: readonly DurableTaskState[] = rejecting
      ? ["ready_for_review", "interrupted"]
      : ["ready_for_review"];
    const task = this.taskForReview(
      conversationId,
      id,
      rejecting ? undefined : decision.artifactVersion,
      states,
    );
    const now = this.clock();
    const updated = this.store.get<DurableTask>(
      `UPDATE durable_tasks
       SET state=?, updatedAt=?, lastError=?, nextRun=COALESCE(?,nextRun)
       WHERE conversationId=? AND id=? AND state=? AND artifactVersion=?
       RETURNING *`,
      rejecting ? "queued" : "done",
      now,
      rejecting ? `rejected: ${decision.reason}` : null,
      rejecting ? now + 60_000 : null,
      conversationId,
      id,
      task.state,
      task.artifactVersion,
    );
    if (updated) return updated;
    this.taskForReview(conversationId, id, task.artifactVersion, states);
    throw new DurableTaskError("Durable task changed during review");
  }

  receiveJobResult(id: string, text: string) {
    if (!this.execution) return;
    const now = this.clock();
    const input = text.slice(0, DURABLE_TASK_GOAL_MAX);
    // A review artifact can predate the job result. Done and cancelled are
    // terminal. Interrupted preserves failure evidence for the owner's decision.
    // Time spent waiting for the external job does not spend the next run's budget.
    const requeued = this.store.run(
      `UPDATE durable_tasks SET state='queued', pendingInput=?, nextRun=?, updatedAt=?, deadlineAt=?
       WHERE id=? AND state IN ('running','ready_for_review')`,
      input,
      now,
      now,
      Math.min(
        now + this.execution.config.wallClockMs,
        Number.MAX_SAFE_INTEGER,
      ),
      id,
    );
    if (requeued.changes) return;
    // If another completion already queued a result, keep only the latest input.
    this.store.run(
      `UPDATE durable_tasks SET pendingInput=?
       WHERE id=? AND state='queued' AND pendingInput IS NOT NULL`,
      input,
      id,
    );
  }

  private async attemptSettings(task: Attempt, runtime: Execution["runtime"]) {
    const first = task.attempts === 1;
    const model = task.modelOverride ?? (first ? task.model : null);
    const effort = task.effortOverride ?? (first ? task.effort : null);
    if (model !== null && effort !== null) return { model, effort };

    // A task can outlive its origin's availability to interactive callers.
    const origin = await runtime.harness.conversation(
      Number(task.conversationId) as ConversationId,
      context,
    );
    const agent = await origin?.agent(context);
    const ref = agent?.model ?? runtime.settings.defaults();
    return {
      model: model ?? `${ref.provider}/${ref.modelId}`,
      effort:
        effort ?? agent?.thinkingLevel ?? runtime.settings.defaults().effort,
    };
  }

  /**
   * Prunes first (at most once an hour), then claims. The prune is synchronous
   * and never throws, so it cannot delay or fail the claim; running it ahead of
   * the settlement guard keeps one long run from postponing retention, and it
   * never holds provider admission. Returns the prune counts, or undefined
   * when no prune ran.
   */
  async tick(): Promise<DurableTaskPruneResult | undefined> {
    if (!this.execution || this.shutdown.signal.aborted) return;
    const pruned = this.prune();
    if (this.store.credentialMutation) return pruned;
    if (this.settlement) {
      const { taskId, conversation } = this.activeRun!;
      if (
        !this.store.get(
          "SELECT 1 FROM durable_tasks WHERE id=? AND state='queued' AND pendingInput IS NOT NULL",
          taskId,
        )
      )
        return pruned;
      // The result superseded this attempt. Free its private conversation for
      // the next claim even if the old submission is still waiting.
      const settlement = this.settlement;
      await conversation.abort(withAbortSignal(this.shutdown.signal, context), {
        background: true,
      });
      await settlement;
    }
    const { runtime, config } = this.execution;
    await runtime.withProviderAdmission(async () => {
      const now = this.clock();
      const task = this.store.get<Attempt & { claimedInput: string | null }>(
        `WITH candidate AS MATERIALIZED (
           SELECT rowid, pendingInput FROM durable_tasks
           WHERE state='queued' AND (nextRun IS NULL OR nextRun<=?)
           ORDER BY COALESCE(nextRun, createdAt), rowid LIMIT 1
         )
         UPDATE durable_tasks
         SET state='running', attempts=attempts+1, updatedAt=?, deadlineAt=?, pendingInput=NULL
         WHERE state='queued' AND rowid=(SELECT rowid FROM candidate)
           AND NOT EXISTS (SELECT 1 FROM durable_tasks WHERE state='running')
         RETURNING *, (SELECT pendingInput FROM candidate) AS claimedInput`,
        now,
        now,
        Math.min(now + config.wallClockMs, Number.MAX_SAFE_INTEGER),
      );
      if (!task) return;
      let attempt: Attempt = { ...task, model: null, effort: null };
      try {
        if (this.clock() >= task.deadlineAt) {
          // Nothing was submitted in this attempt, so it wrote no text.
          this.settle(attempt, {
            kind: "budget",
            error: BUDGET_TIMEOUT,
            text: "",
          });
          return;
        }
        const runId =
          task.runConversationId ?? (await runtime.create("Durable task"));
        if (runId === task.conversationId)
          throw new DurableTaskError(
            "Execution conversation matches the origin",
          );
        if (
          !task.runConversationId &&
          !this.store.run(
            `UPDATE durable_tasks SET runConversationId=?
           WHERE id=? AND state='running' AND attempts=?`,
            runId,
            task.id,
            task.attempts,
          ).changes
        )
          return;
        const conversation = await runtime.conversation(runId);
        const { model, effort } = await this.attemptSettings(task, runtime);
        const slash = model.indexOf("/");
        await conversation.configure(
          {
            maxTurns: task.budgetTurns
              ? Math.min(task.budgetTurns, DURABLE_TASK_MAX_TURNS)
              : config.maxTurns,
            model: {
              provider: model.slice(0, slash),
              modelId: model.slice(slash + 1),
            },
            thinkingLevel: effort,
          },
          context,
        );
        if (this.clock() >= task.deadlineAt) {
          // Nothing was submitted in this attempt, so it wrote no text.
          this.settle(attempt, {
            kind: "budget",
            error: BUDGET_TIMEOUT,
            text: "",
          });
          return;
        }
        if (
          !this.store.run(
            `UPDATE durable_tasks SET model=?, effort=?
             WHERE id=? AND state='running' AND attempts=?`,
            model,
            effort,
            task.id,
            task.attempts,
          ).changes
        )
          return;
        attempt = { ...task, model, effort };
        const { submissionId } = await runtime.submit(
          runId,
          requestIdFor(task),
          task.claimedInput === null
            ? task.goal
            : `${task.goal}\n\nResult of the job you dispatched:\n${wrapUntrustedToolResult("dispatched job", task.claimedInput)}`,
          "task",
          null,
        );
        this.activeRun = { taskId: task.id, conversation };
        this.settlement = this.watch(
          attempt,
          conversation,
          submissionId,
          runtime,
        )
          .catch((error: unknown) =>
            logFailure("Durable task settlement failed", error),
          )
          .finally(() => {
            this.activeRun = undefined;
            this.settlement = undefined;
          });
      } catch (error) {
        this.settle(attempt, this.failure(attempt, error));
      }
    });
    return pruned;
  }

  /**
   * Deletes finished tasks (PRUNABLE_STATES) last updated more than
   * DURABLE_TASK_RETENTION_MS ago: the task's artifact directory first, the row
   * last, so a crash between them leaves an orphan file and never a row naming
   * a missing file. Each failure is counted and the row kept for the next
   * pass. Undefined, with nothing read, within PRUNE_INTERVAL_MS of the last.
   */
  private prune(): DurableTaskPruneResult | undefined {
    const now = this.clock();
    if (
      this.lastPruneAt !== undefined &&
      now - this.lastPruneAt < PRUNE_INTERVAL_MS
    )
      return undefined;
    this.lastPruneAt = now;
    const result = { pruned: 0, skipped: 0, failed: 0 };
    try {
      const states = PRUNABLE_STATES.map((state) => `'${state}'`).join(",");
      const cutoff = now - DURABLE_TASK_RETENTION_MS;
      for (const task of this.store.all<DurableTask>(
        `SELECT * FROM durable_tasks WHERE state IN (${states}) AND updatedAt<?`,
        cutoff,
      ))
        try {
          if (!this.removeArtifactDir(task)) {
            result.skipped += 1;
            continue;
          }
          this.store.run(
            `DELETE FROM durable_tasks WHERE id=? AND state IN (${states}) AND updatedAt<?`,
            task.id,
            cutoff,
          );
          result.pruned += 1;
        } catch {
          result.failed += 1;
        }
    } catch {
      result.failed += 1;
    }
    return result;
  }

  /**
   * Removes artifacts/durable/<id>, resolved like readArtifact: symlinks first,
   * then the root check. False, with nothing removed, when the stored path is
   * not in that directory or the directory resolves anywhere else. A missing
   * directory is already removed.
   */
  private removeArtifactDir(task: DurableTask) {
    const { dir } = this.execution!;
    const root = join(dir, "artifacts", "durable");
    const own = join(root, task.id);
    if (task.artifactPath && dirname(resolve(dir, task.artifactPath)) !== own)
      return false;
    let real: string;
    try {
      real = realpathSync(own);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
    const realRoot = realpathSync(root);
    if (!insideRoot(realRoot, real) || relative(realRoot, real) !== task.id)
      return false;
    rmSync(real, { recursive: true, force: true });
    return true;
  }

  private async watch(
    task: Attempt,
    conversation: Conversation,
    submissionId: SubmissionId,
    runtime: Execution["runtime"],
  ) {
    const timeout = new AbortController();
    const { signal } = this.shutdown;
    const runContext = withAbortSignal(signal, context);
    const waitContext = withAbortSignal(
      AbortSignal.any([signal, timeout.signal]),
      context,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      const remaining = task.deadlineAt - this.clock();
      if (remaining <= 0) timeout.abort();
      else
        timer = setTimeout(
          remaining > MAX_TIMER_MS ? arm : () => timeout.abort(),
          Math.min(remaining, MAX_TIMER_MS),
        ).unref();
    };
    arm();
    let outcome: Outcome;
    let submission: Submission | undefined;
    let entry: EntryId | undefined;
    try {
      submission = await runtime.harness.submission(submissionId, runContext);
      if (!submission)
        throw new DurableTaskError("Missing execution submission");
      const result = await submission.wait(waitContext);
      entry = result.entry;
      if (result.status === "done") {
        if (result.answer === undefined)
          throw new DurableTaskError("Missing execution answer");
        outcome = {
          kind: "done",
          ...(await runtime.readAssistantOutput(
            conversation,
            result.answer,
            waitContext,
          )),
        };
      } else if (result.reason === "turn_limit")
        outcome = { kind: "budget", error: "budget_turns" };
      else outcome = { kind: "failure", error: settleFailureReason(result) };
    } catch (error) {
      outcome = this.failure(task, error);
    } finally {
      clearTimeout(timer);
    }
    if (signal.aborted) return;
    const timedOut = timeout.signal.aborted || this.clock() >= task.deadlineAt;
    if (!timedOut && outcome.kind !== "budget") {
      const result =
        outcome.kind === "done"
          ? outcome
          : {
              ...outcome,
              ...(await this.runOutput(
                runtime,
                conversation,
                submission,
                entry,
              )),
            };
      if (!signal.aborted) this.settle(task, result);
      return;
    }

    const summarySignal = AbortSignal.any([
      signal,
      AbortSignal.timeout(BUDGET_SUMMARY_MS),
    ]);
    const summaryContext = withAbortSignal(summarySignal, context);
    // Free the conversation for the final input and let the abort commit any
    // streamed text before reading the original attempt's evidence.
    if (timedOut) await this.abortBudgetRun(conversation, summaryContext, true);
    const output =
      outcome.kind === "done"
        ? outcome
        : await this.runOutput(runtime, conversation, submission, entry);
    if (signal.aborted) return;

    const error =
      !timedOut && outcome.kind === "budget" ? outcome.error : BUDGET_TIMEOUT;
    const summary =
      submission && !summarySignal.aborted
        ? await this.budgetSummary(
            task,
            conversation,
            runtime,
            submissionId,
            summaryContext,
          )
        : undefined;
    if (!signal.aborted)
      this.settle(task, {
        ...(summary?.text ? summary : output),
        kind: "budget",
        error,
      });
  }

  private async abortBudgetRun(
    conversation: Conversation,
    callContext: Context,
    background: boolean,
  ) {
    await conversation
      .abort(callContext, { background })
      .catch((error: unknown) => {
        if (!this.shutdown.signal.aborted)
          logFailure("Durable task abort failed", error);
      });
  }

  private async budgetSummary(
    task: Attempt,
    conversation: Conversation,
    runtime: Execution["runtime"],
    submissionId: SubmissionId,
    summaryContext: Context,
  ) {
    try {
      const admitted = await conversation.commit(async (tx) => {
        // The summary belongs to this attempt, never to queued chat or job inputs.
        const inbox = await tx.doc(InboxDoc, conversation.id);
        if (
          (await tx.submission(submissionId))?.entry === undefined ||
          inbox.items.some((item) => item.mode !== "write") ||
          !this.store.get(
            "SELECT 1 FROM durable_tasks WHERE id=? AND state='running' AND attempts=?",
            task.id,
            task.attempts,
          )
        )
          return;
        const id = await conversation.admit(tx, {
          type: "input",
          whenBusy: "reject",
          content:
            "The task budget is spent. No tool calls will be accepted. Reply with the final summary of what you found so far, in prose based only on the work already in this conversation. If you have no findings to report, leave the reply empty.",
        });
        const agent = await tx.doc(AgentDoc, conversation.id);
        const previous = copyJson(
          {
            modelTools: agent.modelTools,
            maxTurns: agent.maxTurns,
            compaction: agent.compaction,
          },
          { omitUndefinedProperties: true },
        ) as Pick<AgentState, "modelTools" | "maxTurns" | "compaction">;
        // Pi rejects calls it did not offer. If the model tries anyway, the
        // refused round exhausts maxTurns before any further generation.
        agent.modelTools = [];
        agent.maxTurns = 1;
        agent.compaction = { enabled: false };
        return { id, previous };
      }, summaryContext);
      if (!admitted) return;

      let submission: Submission | undefined;
      let result: Awaited<ReturnType<Submission["wait"]>> | undefined;
      try {
        submission = await runtime.harness.submission(
          admitted.id,
          summaryContext,
        );
        if (!submission)
          throw new DurableTaskError("Missing budget summary submission");
        result = await submission.wait(summaryContext);
      } catch (error) {
        await this.abortBudgetRun(
          conversation,
          withAbortSignal(AbortSignal.timeout(BUDGET_SUMMARY_MS), context),
          false,
        );
        if (!summaryContext.abortSignal?.aborted)
          logFailure("Durable task budget summary failed", error);
      } finally {
        // Restore only the settings the summary changed, including unset filters.
        await conversation.commit(async (tx) => {
          const agent = await tx.doc(AgentDoc, conversation.id);
          delete agent.modelTools;
          delete agent.maxTurns;
          delete agent.compaction;
          Object.assign(agent, admitted.previous);
        }, context);
      }
      return result?.status === "done" && result.answer !== undefined
        ? await runtime.readAssistantOutput(
            conversation,
            result.answer,
            withAbortSignal(this.shutdown.signal, context),
          )
        : await this.runOutput(
            runtime,
            conversation,
            submission,
            result?.entry,
          );
    } catch (error) {
      if (!summaryContext.abortSignal?.aborted)
        logFailure("Durable task budget summary failed", error);
      return undefined;
    }
  }

  /**
   * Assistant text the attempt's run wrote after its input entry: "" when it
   * wrote none or the input was never placed, undefined when the submission or
   * its entries cannot be read. Never throws.
   */
  private async runOutput(
    runtime: Execution["runtime"],
    conversation: Conversation,
    submission: Submission | undefined,
    entry: EntryId | undefined,
  ) {
    if (!submission) return undefined;
    const { signal } = this.shutdown;
    const readContext = withAbortSignal(signal, context);
    try {
      const from = entry ?? (await submission.status(readContext)).entry;
      return from === undefined
        ? { text: "" }
        : await runtime.readRunOutput(conversation, from, readContext);
    } catch (error) {
      if (!signal.aborted)
        logFailure("Durable task run text read failed", error);
      return undefined;
    }
  }

  private failure(task: Attempt, error: unknown, text?: string): Outcome {
    if (this.clock() >= task.deadlineAt)
      return { kind: "budget", error: BUDGET_TIMEOUT, text };
    const message = (error instanceof Error ? error.message : String(error))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 300);
    return { kind: "failure", error: message || "Execution failed", text };
  }

  /** artifacts/durable/<id>/<attempt>.md under the runtime directory. */
  private artifactFile(task: Pick<DurableTask, "id" | "attempts">) {
    return join(
      this.execution!.dir,
      "artifacts",
      "durable",
      task.id,
      `${task.attempts}.md`,
    );
  }

  /**
   * Every attempt that settles writes its artifact: the answer, or the failure
   * header and the text the run wrote. `evidence` false settles a failure
   * without a file, after its artifact could not be written.
   */
  private settle(task: Attempt, outcome: Outcome, evidence = true) {
    if (!this.execution) return;
    const { runtime } = this.execution;
    const now = this.clock();
    const retry =
      outcome.kind === "failure" && task.attempts < task.maxAttempts;
    const ready =
      outcome.kind === "done" ||
      (outcome.kind === "budget" && evidence && !!outcome.text?.trim());
    const state = ready ? "ready_for_review" : retry ? "queued" : "interrupted";
    const recorded = {
      ...task,
      model: outcome.model ?? task.model,
      effort: outcome.effort ?? task.effort,
    };
    const path = evidence ? this.artifactFile(task) : null;
    const data = !path
      ? null
      : outcome.kind === "done"
        ? doneArtifact(recorded, now, outcome.text)
        : failedArtifact({ ...recorded, state }, now, {
            error: outcome.error,
            // The claim set updatedAt, and nothing else changes it while running.
            elapsedMs: now - task.updatedAt,
            text: outcome.text,
          });
    let wroteArtifact = false;
    let queuedNotice: boolean;
    try {
      queuedNotice = this.store.savepoint("durable_task_settlement", () => {
        // Validate the attempt before writing a file, and commit the row and notice only after rename.
        const row = this.store.get<DurableTask>(
          `UPDATE durable_tasks SET state=?, updatedAt=?, lastError=?, nextRun=?,
           deadlineAt=CASE WHEN ? THEN NULL ELSE deadlineAt END,
           artifactPath=COALESCE(?,artifactPath),
           artifactSha256=COALESCE(?,artifactSha256),
           artifactBytes=COALESCE(?,artifactBytes),
           artifactVersion=artifactVersion+?,
           model=COALESCE(?,model), effort=COALESCE(?,effort)
           WHERE id=? AND state='running' AND attempts=? RETURNING *`,
          state,
          now,
          outcome.kind === "done" ? null : outcome.error,
          retry ? now + Math.min(60_000 * task.attempts, 3_600_000) : null,
          ready ? 1 : 0,
          path,
          data ? sha256(data) : null,
          data?.byteLength ?? null,
          data ? 1 : 0,
          recorded.model,
          recorded.effort,
          task.id,
          task.attempts,
        );
        if (!row) return false;
        const queued =
          !retry &&
          this.queueTerminalNotice(
            row,
            runtime,
            outcome.kind === "done" ? outcome.text : undefined,
          );
        if (path && data) {
          writeArtifact(path, data);
          wroteArtifact = true;
        }
        return queued;
      });
    } catch (error) {
      if (wroteArtifact && path) rmSync(path, { force: true });
      if (outcome.kind === "done") {
        this.settle(recorded, this.failure(recorded, error, outcome.text));
        return;
      }
      if (!path) throw error;
      // The evidence must not keep a failed attempt running.
      logFailure("Durable task failure artifact failed", error);
      this.settle(recorded, outcome, false);
      return;
    }
    if (queuedNotice) runtime.flushTelegramPending?.();
  }

  private queueTerminalNotice(
    task: DurableTask,
    runtime: Execution["runtime"],
    answer?: string,
  ) {
    if (this.store.conversationDeleted(task.conversationId)) return false;
    const reviewing = task.state === "ready_for_review";
    const versionOrState = reviewing ? task.artifactVersion : task.state;
    const requestId = `durable-task-terminal:${hash(JSON.stringify([task.id, versionOrState]))}`;
    // Nothing is recorded, so no later pass picks the notice up again.
    if (suppressProactive(this.store, task.conversationId, requestId, answer))
      return false;
    const text = durableTaskTerminalNoticeText(task);
    const notice = this.store.run(
      "INSERT OR IGNORE INTO requests(conversationId,requestId,text,source,status) VALUES (?,?,?,'system','done')",
      task.conversationId,
      requestId,
      text,
    );
    return (
      !!notice.changes &&
      runtime.queueTopicNotice(task.conversationId, requestId, text)
    );
  }

  async close() {
    this.shutdown.abort();
    await this.settlement;
  }

  /**
   * Boot sweep. A running task's attempt died with the process, so it is
   * interrupted with lastError 'restart' and returned for the restart notice.
   * A queued task never started an attempt, so it stays queued: a nextRun that
   * is unset or in the future is re-armed to now, so the next tick claims it.
   * A second sweep changes nothing.
   */
  resumeOnBoot() {
    const now = this.clock();
    this.store.run(
      `UPDATE durable_tasks SET nextRun=?
       WHERE state='queued' AND (nextRun IS NULL OR nextRun>?)`,
      now,
      now,
    );
    return this.store
      .all<DurableTask>(
        `UPDATE durable_tasks SET state='interrupted',updatedAt=?,lastError='restart'
         WHERE state='running' RETURNING *`,
        now,
      )
      .map((task) => this.recordRestart(task, now));
  }

  /**
   * The restart scan's evidence for a task it interrupted: the failure artifact
   * of its current attempt, versioned like a settled one. The run's entries are
   * not read at boot, so the body says its text is not available. A file
   * already at that path is never replaced. Best effort: the task stays
   * interrupted either way.
   */
  private recordRestart(task: DurableTask, now: number) {
    if (!this.execution) return task;
    const path = this.artifactFile(task);
    if (existsSync(path)) return task;
    const admitted =
      task.runConversationId &&
      this.store.get(
        "SELECT 1 FROM requests WHERE conversationId=? AND requestId=?",
        task.runConversationId,
        requestIdFor(task),
      );
    const data = failedArtifact(
      admitted ? task : { ...task, model: null },
      now,
      {
        error: task.lastError ?? "restart",
      },
    );
    let wroteArtifact = false;
    try {
      return this.store.savepoint("durable_task_restart_artifact", () => {
        const row = this.store.get<DurableTask>(
          `UPDATE durable_tasks SET artifactPath=?, artifactSha256=?, artifactBytes=?,
           artifactVersion=artifactVersion+1
           WHERE id=? AND state='interrupted' AND artifactVersion=? RETURNING *`,
          path,
          sha256(data),
          data.byteLength,
          task.id,
          task.artifactVersion,
        );
        if (!row) return task;
        writeArtifact(path, data);
        wroteArtifact = true;
        return row;
      });
    } catch (error) {
      if (wroteArtifact) rmSync(path, { force: true });
      logFailure("Durable task restart artifact failed", error);
      return task;
    }
  }

  async stopRestartedRuns() {
    if (!this.execution) return;
    const tasks = this.store.all<{
      id: string;
      attempts: number;
      runConversationId: string;
    }>(
      `SELECT id, attempts, runConversationId FROM durable_tasks
       WHERE (state='queued'
              OR (state='interrupted' AND lastError IN ('restart', 'budget_timeout')))
         AND runConversationId<>conversationId`,
    );
    // A queued task keeps its row across the restart, but its last attempt does
    // not: a job result can requeue a task while that attempt is still live, so
    // withdraw it here and let the next claim start a fresh one.
    // A steer only joins the run it was sent to, and no run survives a restart:
    // the boot scan has interrupted every running task. Withdraw each pending
    // steer here, so the boot loop over pending requests never places it.
    const steers = this.store.all<{
      conversationId: string;
      requestId: string;
    }>(
      "SELECT conversationId, requestId FROM requests WHERE source=? AND status='pending'",
      DURABLE_TASK_STEER_SOURCE,
    );
    if (!tasks.length && !steers.length) return;
    const { harness } = this.execution.runtime;
    const { tasks: live, submissions } = await harness.inspect(context);
    const runs = new Map(
      tasks.map((task) => [task.runConversationId, requestIdFor(task)]),
    );
    const steered = new Set(
      steers.map((row) => JSON.stringify([row.conversationId, row.requestId])),
    );
    // Mark and withdraw before anything can enable the harness scheduler.
    for (const submission of submissions)
      if (
        submission.requestId &&
        (runs.get(String(submission.conversationId)) === submission.requestId ||
          steered.has(
            JSON.stringify([
              String(submission.conversationId),
              submission.requestId,
            ]),
          ))
      )
        await harness.abortSubmission(
          submission.id,
          context,
          submission.conversationId,
        );
    for (const { record } of live)
      if (runs.has(String(record.conversationId)))
        await harness.abortTask(record.id, context);
    for (const [runId, requestId] of runs)
      this.store.run(
        `UPDATE requests SET status='unanswered'
         WHERE conversationId=? AND requestId=? AND source='task' AND status='pending'`,
        runId,
        requestId,
      );
    for (const { conversationId, requestId } of steers)
      this.store.run(
        `UPDATE requests SET status='unanswered'
         WHERE conversationId=? AND requestId=? AND source=? AND status='pending'`,
        conversationId,
        requestId,
        DURABLE_TASK_STEER_SOURCE,
      );
  }
}
