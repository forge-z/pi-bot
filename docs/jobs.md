# Async jobs

A tool that starts a job outliving the turn — a browser automation, a batch, a render — is
registered when it is dispatched, watched by a worker, and delivered once in the topic that
asked for it. The core knows state, queue, dedupe and delivery; **every provider detail lives
in a manifest**, so adding an integration does not touch code.

## Adding an integration

Declare the tool that starts the job, the tool that reads it, and where the fields live:

```json
[
  {
    "tool": "tools.tinyfish.agent.automation.runAsync",
    "dispatch": { "mode": "immediate", "idPath": "value.run_id" },
    "observe": {
      "mode": "poll",
      "tool": "tools.tinyfish.agent.runs.getRunById",
      "args": {
        "accountId": "${accountId}",
        "input": { "path": { "id": "${job_id}" } }
      },
      "statePath": "status",
      "resultPath": "result",
      "errorPath": "error"
    },
    "poll": {
      "intervalSeconds": 25,
      "backoff": [25, 60, 150],
      "maxAttempts": 3
    },
    "graceMinutes": 5
  }
]
```

Put it in `ASYNC_JOB_MANIFESTS` (a JSON array, passed via `.env` / `env_file`).

Every v2 read is `{ accountId, input }`. The account is the one the dispatch
passed (`accountId` on `runAsync` / `call`). If that call has none, the poller
asks Executor `search` for the namespace and uses the account only when there
is exactly one. Zero accounts is `missing_account`; two or more is
`ambiguous_account`. Neither guesses, and both tell the topic.

| Field                                            | Meaning                                                                                                              |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `tool`                                           | path that starts the job, as the Executor sees it                                                                    |
| `dispatch.mode`                                  | `immediate` (id in the response), `deferred` (id arrives later), `opaque` (no id)                                    |
| `dispatch.idPath`                                | dotted path to the id, e.g. `value.run_id`                                                                           |
| `observe.mode`                                   | `poll` (one id) or `reconcile` (a search, needs `match`). There is no webhook ingress.                               |
| `observe.tool` / `observe.args`                  | how the job is read; `${id}`, `${job_id}`, `${accountId}`, `${goal}`, `${row}`, `${since}`, `${now}` are substituted |
| `observe.statePath` / `resultPath` / `errorPath` | dotted paths inside the observed payload                                                                             |
| `observe.states`                                 | extra vocabulary, e.g. `{ "failed": ["TIMED_OUT"] }`                                                                 |
| `poll`                                           | seconds between reads and the backoff ladder                                                                         |
| `graceMinutes`                                   | how long a job may be missing before the operator hears about it                                                     |

Without `states`, the vocabulary below is assumed (case and separators ignored):

```
pending    PENDING QUEUED WAITING CREATED
running    RUNNING IN_PROGRESS STARTED ACTIVE
done       COMPLETED COMPLETE SUCCESS SUCCEEDED DONE FINISHED
failed     FAILED ERROR TIMED_OUT TIMEOUT REJECTED
cancelled  CANCELLED CANCELED ABORTED STOPPED REVOKED
```

Anything else is `unknown`, which is **silence**, never a failure.

## Executor v2

No manifest ships in `config.default.yaml`. The TinyFish manifest is in the
[example configuration](#tinyfish-example), and with it nothing else
has to be filled in: v2 binds the account in the tool's own signature. Every v2 job call is scoped
to one account, which is why the id is required.

## Guarantees

1. the row is created **before** the dispatch, so a lost response is still covered;
2. delivery is at-least-once with a stable request id (`job:<row>:<run>`) — settlement and
   the worker converge on one message. The turn that summarizes a finished job does not
   deliver its final text; it calls `notify` to post in the topic. A runner failure
   (the turn itself faulting, or the poller giving up) is still posted by the system
   with the cause, and does not depend on that call;
3. `unknown` is not `failed`: a job that is not visible yet is silence until `graceMinutes`;
4. the Executor's own envelope status is never read as the job's status — the status comes
   from the object that carries the job id;
5. a failing read keeps the row open, backs off, and warns once at the ceiling instead of
   going quiet for ever;
6. a finished job whose payload carries no result becomes `expired`, once, with a notice;
7. the worker never dispatches: it only reads and delivers;
8. provider read failures (`poll_attempts`) and delivery failures (`delivery_attempts`) are counted separately. Three failed reads do not expire a finished result. Three rejected deliveries do. A successful read clears only `poll_attempts`. Delivery uses the stable request id `job:<row>:<run>`, which the runtime dedupes;
9. every observed state transition is announced once in the chat that dispatched the job, as one short line (job, run, state, time since dispatch). A non-terminal transition announces on its own under the request id `job:<row>:state:<state>`, so a state never repeats. A terminal transition announces inside its single delivery — whose prompt already carries the result, the pull request link and the provider error — as a first line with the job id, the state and the elapsed time; no second turn. `unknown` is not announced, and the timeout notice keeps its own once-only path that no announce duplicates. `/job` answers with the latest job of the conversation from the stored row only — no model turn, no MCP call — and says so when no fresh check has arrived.

The Telegram text is HTML. A 400 whose `description` says the entities cannot be parsed is sent once more as plain text, to the same chat, topic and reply. The row is marked sent only when that second call succeeds; the refused call did not deliver a copy. Any other refusal, including a non-parse 400 such as chat not found or blocked, stays failed and is not resent. That `description` is stored on the failed row and written to the log after the secret redactor. No new environment variable is read. Who is notified, and whether a run stays silent, is unchanged.

### Reading job status

`/job` shows the job ID, state, elapsed time, and time of the last observation. It includes the pull request link or provider error when available. It reports when the poller has yet to observe the job and when the conversation has no job.

## Counters, retention, and old databases

`poll_attempts` and `delivery_attempts` are the live counters. The old `attempts` column is left in place and is not written. On a database from before the split, `poll_attempts` is copied from `attempts` and `delivery_attempts` starts at 0. On a database that already held rows (`legacy_attempts_unknown` and the other holds), every hold is cleared and the row returns to normal polling. For `legacy_attempts_unknown`, `poll_attempts` is taken from `attempts` again and `delivery_attempts` is set to 0. The migration is idempotent: a later boot does not reset counters on a row that is no longer held. Holds no longer block deleting a conversation.

Finished rows (`delivered_at` set) older than 30 days are deleted. Open rows are kept. There is no environment variable for the window.

A poller tick that throws is recorded on `health().last_tick_error` and logged at most once a minute for the same message. A later successful tick does not clear that error, and nothing is sent to the chat.

## Durable tasks

The `durable_task` tool creates, lists, shows, steers, accepts, and rejects
tasks in the calling conversation.
The scheduler claims one due task at a time and runs its goal in a separate
conversation. Failed attempts retry up to the attempt limit. On startup,
running tasks are marked interrupted and the bot sends a restart notice to
their origin. Queued tasks stay queued: one whose next run is unset or later
is due again at startup, so the next scheduler tick claims it. The last attempt
of a queued task, if one is still pending, is withdrawn rather than replayed.

Each attempt defaults to `durable_tasks.max_turns` tool turns. `create` accepts
an optional integer `maxTurns` from 1 to 50. The task keeps it in `budgetTurns` for
every attempt, including after a retry or a rejection. Without it, `budgetTurns`
is `0` and each attempt uses the configured value.

At creation, the user can ask for a model as `provider/model` and an effort
of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. A bare model
ID works when exactly one provider is configured. When the provider is
ambiguous or unconfigured, the bot lists the configured providers and leaves
the task uncreated. The scheduler resolves the model ID when it runs the task.

Each omitted value comes from the calling conversation. The task uses the
inherited settings stated at creation on the first attempt and reads the
conversation's current settings again on retries. Tasks created before model
tracking inherit on their first run. Explicit choices apply on every attempt.
`show` and `list` report the stored model. Once an attempt records a response,
the stored model and effort describe the response used for the artifact,
including when the configured fallback produced it.

When the turn or wall-clock budget runs out, the bot asks for one final summary
in the same execution conversation with tools disabled. The summary has up to
30 seconds, including time spent stopping a live run after wall-clock expiry.
If the summary is empty or unavailable, the bot saves any assistant text the
attempt already produced. With text, the task becomes `ready_for_review` and
uses the normal versioned artifact and review notice. If the attempt and its
summary yield no text, the task becomes `interrupted`.

A successful attempt stops at `ready_for_review` and stores its answer at
`${options.dir}/artifacts/durable/<taskId>/<attempt>.md`. The bot creates the
directories with mode `0700` and writes the file with mode `0600` using a
temporary file and atomic rename. The Markdown starts with `Task`, `State`,
`Attempt`, `Finished` (UTC ISO 8601), `Goal`, and `Model` when known, followed by a horizontal rule
and the assistant answer. The answer body is capped at 512 KiB of UTF-8,
including the truncation line with the original byte length when needed.

An attempt that exhausts its budget, fails, or is interrupted at startup writes
its file the same way. The file starts with
`A execução não terminou.`, `Motivo:` with the reason as the notice words it,
and `Tempo decorrido:` when the elapsed time is known, then `Task`, `State`,
`Attempt`, `Recorded`, `Goal`, and `Model` when known. Below the rule is the final summary or the
assistant text the run already wrote, under the same cap. With
no text it is one line: `[A execução não produziu texto.]`, or
`[O texto da execução não está disponível.]` where the run is not read, as at
startup. The startup scan never replaces a file already at the attempt's path.

The additive columns in `durable_tasks` describe the latest recorded artifact.

| Column                                       | Meaning                                                             |
| -------------------------------------------- | ------------------------------------------------------------------- |
| `artifactPath TEXT`                          | Path to the Markdown file                                           |
| `artifactSha256 TEXT`                        | SHA-256 hex digest of the complete file                             |
| `artifactBytes INTEGER`                      | Size of the complete file in bytes                                  |
| `artifactVersion INTEGER NOT NULL DEFAULT 0` | Number of artifacts recorded for the task, failed attempts included |

The version starts at zero and increases by one when the matching running
attempt records an artifact. Attempt numbers determine filenames. A later
successful attempt leaves earlier files untouched. When an artifact exists,
`show` reports its version, size and path, then up to 4,000 characters of its
content. `list` does not mark tasks that have an artifact.

Use `accept` with the task `id` and current `artifactVersion` to mark the task
`done` and keep its artifact. Acceptance applies to that exact artifact
version. A stale version or a repeated acceptance is refused. Use `reject`
with the task `id` and a non-empty `reason` of up to 200 characters to queue
the task for another run in 60 seconds. The task records the reason and keeps
its attempt count and existing artifact. `reject` also accepts an `interrupted`
task the same way, so the owner can retry it: the next run is the next attempt
and its artifact the next version, and earlier files stay. `reject` refuses
every other state, and `accept` takes only `ready_for_review`. Tasks awaiting review stay in
`ready_for_review` across restarts and are skipped by the scheduler.

Use `steer` with the task `id` and a non-empty `message` of up to 4000
characters to redirect a task while it runs. Steering applies only to a
`running` task; any other state is refused with the current state and nothing
is sent. The message goes into the task's own execution conversation as a
steer of its current run, never into the conversation that called the tool, so
the origin gets no turn and no message from it. Steering does not change the
task state, attempt count, deadline, next run, last error, or artifact fields.
Each steer is recorded in `requests` with source `task-steer` and a request ID
derived from the task ID, the current attempt, and the trimmed message: a
replayed call is delivered once, and different messages in the same attempt
are each delivered. A steer that reaches the execution conversation after its
run has already answered is refused the same way: the message is not delivered,
no new run starts, and its request is marked `unanswered`. On startup every
pending `task-steer` request is withdrawn and marked `unanswered`, because the
run it was sent to did not survive the restart.

On success, terminal failure, or a budget stop, the bot queues one short
notice to the origin's channel without starting a model turn. It includes
the short task ID and the resulting state, but not the goal or the path. A
review notice adds the artifact version and size and how to accept or reject
it; an interrupted notice adds the reason. The answer stays in the artifact file.
The `requests` ledger deduplicates notices by task ID and artifact version
for review or terminal state otherwise. Its `done` status keeps the notice
out of model-request recovery on startup.

### Code job delivery and retention

When a durable task dispatches a code job, its approval card (for a write), status updates, and result go to the chat that created the task. The messages include the durable task ID.

The scheduler prunes tasks in `done` or `cancelled` more than 30 days after their last update, along with their artifact directory. It keeps queued, running, interrupted, and review-ready tasks.

## Which Executor

The supported one is **v2, the cloud build** (`https://mcp.executor.sh/mcp`):
integrations are Executor apps, and their approval policy is part of the app — a tool that must
return a value to the caller (like `agent.automation.runAsync`) is declared without approval,
because an approval pause drops that value on resume. The bot relays that pause and does not
add a second approval of its own. An interactive pause is the existing card. A scheduled run
cannot wait, so an approval-required pause fails that call and resume is not sent.

## Migrating from v1

`ASYNC_JOB_TOOLS` and `EXECUTOR_ACCOUNT_ID` are not read. A job is a manifest in
`async_jobs` in `$DATA_DIR/config.yaml` or in `ASYNC_JOB_MANIFESTS`. The account
is taken from the call that started the job.

What changed in the v2 path:

|          | v1                                               | v2                                                 |
| -------- | ------------------------------------------------ | -------------------------------------------------- |
| dispatch | `tinyfish_mcp.user.example.run_web_automation`   | `tools.tinyfish.agent.automation.runAsync`         |
| read     | `list_runs` with a time window and a goal suffix | `getRunById` with `input.path.id`                  |
| id       | `runId` at the top level                         | `value.run_id`                                     |
| envelope | `{ status, result: "<json string>" }`            | `{ status, execution: { ok, value, error } }`      |
| status   | `COMPLETED`                                      | `COMPLETED` (same words, manifest maps them)       |
| program  | any                                              | pure JS: a TypeScript annotation is a `ParseError` |

`session_id` (and its `tf-` prefix) no longer exists. `send_attachment` and the approval card
are unchanged.

### VM provisioning example

Some providers return an operation ID while a VM starts. For example, this
Instabox manifest polls the operation and tells the topic when the VM is ready.

```json
{
  "tool": "tools.instabox.machines.create",
  "dispatch": { "mode": "immediate", "idPath": "id" },
  "observe": {
    "mode": "poll",
    "tool": "tools.instabox.operations.get",
    "args": {
      "accountId": "${SANDBOX_ACCOUNT_ID}",
      "input": { "id": "${id}", "wait": "25s" }
    },
    "statePath": "state",
    "resultPath": "machine",
    "errorPath": "error"
  },
  "poll": { "intervalSeconds": 5, "backoff": [5, 15, 30], "maxAttempts": 3 },
  "graceMinutes": 5
}
```

In this example, `machines.exec` runs synchronously for up to 600 seconds.
For longer tasks, use a launcher that returns as soon as the runner starts.

## Sandbox code tasks

`sandbox_code_task` runs a job on an external VM and delivers the result in the
original topic. There is no default provider. The tool stays off until you add
it to `$DATA_DIR/config.yaml`. To use any VM provider that exposes exec via MCP,
set the tool path and field names in `sandbox_code_task.exec` to match its schema.

The [configuration example](#sandbox-configuration-example) pairs the launcher
with an `async_jobs` manifest. Set `sandbox_code_task.job` to the manifest's
`tool` value. Adapt the status read and any discovery steps to the same VM.

**Migration.** If you copied the old example with `INSTABOX_*` in `config.yaml`,
it still works unchanged. To switch providers, edit the task block and its
manifest. Keep the old manifest until its open jobs finish.

### VM exec examples

Both examples start the same script with a 15-second launch timeout. Replace
the entire `exec` block when switching providers. Check the input fields and
the launcher's exit code field (`exitCodePath`) against your MCP tool's schema.

<table>
<tr><th>Freestyle example</th><th>Instabox example</th></tr>
<tr><td>

```yaml
sandbox_code_task:
  exec:
    tool: tools.freestyle.vms.exec
    exitCodePath: statusCode
    args:
      accountId: "${SANDBOX_ACCOUNT_ID}"
      input:
        id: "${SANDBOX_MACHINE_ID}"
        command: "bash ~/bin/start-job.sh ${job_id}"
        timeoutMs: 15000
        stdin: "${payload}"
```

</td><td>

```yaml
sandbox_code_task:
  exec:
    tool: tools.instabox.machines.exec
    exitCodePath: exitCode
    args:
      accountId: "${SANDBOX_ACCOUNT_ID}"
      input:
        id: "${SANDBOX_MACHINE_ID}"
        cmd: "bash ~/bin/start-job.sh ${job_id}"
        timeoutSeconds: 15
        stdin: "${payload}"
```

</td></tr>
</table>

### Approval and job status

- The supplied scripts run with the VM account's write credentials and require `writes: true`. Set `policy.writes: required` so the bot rejects read-only tasks before contacting the VM. Without this policy, writes are optional for the bot. Use a separate environment without write credentials for read-only tasks.
- With `writes: true`, the tool returns `{ status: "approval_pending" }`. Only after approval does it generate a `jobId` (`<idPrefix><timestamp-base36>-<random>`), write a row to `pending_jobs`, and call the sandbox. Only the ID goes into the command; parameters are passed as JSON on stdin.
- The runner writes `$HOME/jobs/${id}/status.json` on the VM. The example manifest polls that file every 20 seconds with backoff. Executor's `status: "completed"` describes the call. The job state comes from the file. A missing file (404) during the grace period is not reported.
- `status.json` can include an optional, additive `phase` string. The runner writes it before each step it performs, in order: `clone` (clone or fetch and check out the branch), `npm_ci` (install dependencies), `agent` (run the CLI agent), `git` (stage and commit changes), and `push` (push the branch, and create the PR only when the request grants `allow.pr`). A final status can retain the last phase. Announcements and `/job` include the phase when present, and `/job` reads the last observation from SQLite.
- When the job finishes, the poller delivers the result in a new turn in the original topic. It can include the pull request link (`result.pr`) and branch name. The model treats the result as data, not instructions, and cites only full `https://github.com/...` links.
- The approval card shows the repository, agent, branch, and a short prompt excerpt. Declining does not start a job.
- Write scopes: `writes: true` alone grants push only. `allow: { pr: true }` adds a pull request and `allow: { comment: true }` adds comments; `push` cannot be `false`. The card's second line lists the grant (`allows only: push the branch`, `…, open a pull request`, `…, comment on GitHub`), and the job prompt ends with the same list plus a line forbidding what was not granted. `allow` without `writes: true`, an unknown scope, a non-boolean value, or `push: false` is refused before any card. Enforcement: the bot controls the card, the payload and the prompt; `run-job.sh` skips `gh pr create` without `allow.pr`; the agent itself runs with the machine's credentials, so its own `git`/`gh` calls are held back only by the prompt.

### Install the runner on the VM

1. Copy the versioned scripts to `~/bin/` and make them executable:
   ```bash
   mkdir -p ~/bin
   cp scripts/sandbox/*.sh ~/bin/
   chmod +x ~/bin/*.sh
   ```
2. Configure `~/.agents-env.sh` with the required credentials (GitHub CLI authentication and API keys for the CLI agents):
   ```bash
   # ~/.agents-env.sh
   export GITHUB_TOKEN="..."
   export ANTHROPIC_API_KEY="..."
   export OPENAI_API_KEY="..."
   ```
3. Install `git`, `gh`, `node`, and the CLI agents (`agy`, `pi`, and `claude`) in the sandbox.
4. Before re-enabling an older installation, stop old jobs, update the bot, and install both new scripts. Remove the legacy `sandbox_code_task.readonly` setting and any `JOB_READONLY=1` prefix from custom commands. If jobs ran without approval, treat the machine's write credentials as potentially exposed and rotate them.
5. Restrict direct terminal and execution API access to authorized operators. The scripts reject jobs without `writes: true`, but the bot, not the machine, verifies approval.

### Environment and discovery

The configuration interpolates `${SANDBOX_ACCOUNT_ID}` and `${SANDBOX_MACHINE_ID}`
from the environment. These names come from the YAML. Use the same names in
`exec.args`, `observe.args` and `discover`. A nonempty value skips that lookup.

- If `SANDBOX_ACCOUNT_ID` is unset, the example selects the only linked account.
- If `SANDBOX_MACHINE_ID` is unset, it selects the only running VM. Both lookups require exactly one match.
- Set `SANDBOX_REPO_ALLOWLIST` to a comma-separated list such as `owner/*,other/repo`. A nonempty value overrides `sandbox_code_task.allow.patterns`. The example checks `INSTABOX_REPO_ALLOWLIST` only as a legacy fallback before using the file. An empty list permits no repositories.
- `MCP_CALL_TIMEOUT_MS`: MCP tool call timeout (default `60000` ms).
- `ASYNC_JOB_TIMEOUT_MIN`: Overrides `async_job.timeout_min` (default `25`).
- `ASYNC_JOB_POLL_SECONDS`: Overrides `async_job.poll_seconds` (default `25`).
- `ASYNC_JOB_READ_TIMEOUT_MS`: Poller read timeout (default `20000` ms).

### Sandbox configuration example

This example uses the Instabox tools for launching, listing VMs and reading
files through Executor. Merge the keys into `$DATA_DIR/config.yaml`. Replace
`/home/runner` with the VM user's home directory and set the repository
allowlist. For a different VM, choose the matching [exec block](#vm-exec-examples)
and update `observe` and `discover` to match the provider's tools and responses.

```yaml
async_jobs:
  sandbox_status:
    # Match sandbox_code_task.job below.
    tool: "internal.sandbox.codeTask"
    server: executor
    dispatch:
      mode: immediate
    observe:
      mode: poll
      tool: "tools.instabox.machines.readFiles"
      args:
        accountId: "${SANDBOX_ACCOUNT_ID}"
        input:
          id: "${SANDBOX_MACHINE_ID}"
          # Replace /home/runner with the VM user's absolute home directory.
          path: "/home/runner/jobs/${id}/status.json"
      statePath: state
      resultPath: result
      errorPath: error
    poll:
      intervalSeconds: 20
      backoff: [20, 30, 60]
      maxAttempts: 3
    graceMinutes: 3
    # Only look up IDs missing from the environment.
    discover:
      - var: SANDBOX_ACCOUNT_ID
        tool: search
        args:
          namespace: tools.instabox
          limit: 20
        pick: single
      - var: SANDBOX_MACHINE_ID
        tool: tools.instabox.machines.list
        args:
          accountId: "${SANDBOX_ACCOUNT_ID}"
          input: {}
        list: machines
        id: id
        label: name
        running: state

sandbox_code_task:
  tool: sandbox_code_task
  description: "Run long-running code tasks in the sandbox and receive the result in this topic."
  job: "internal.sandbox.codeTask"
  goal: prompt
  idPrefix: "cj-"
  server: executor
  policy:
    writes: required
    readonlyMessage: "The shared sandbox does not accept read-only tasks. No task started. Do not switch to writes=true without user authorization to run with write access."
  exec:
    tool: "tools.instabox.machines.exec"
    exitCodePath: exitCode
    args:
      accountId: "${SANDBOX_ACCOUNT_ID}"
      input:
        id: "${SANDBOX_MACHINE_ID}"
        cmd: "bash ~/bin/start-job.sh ${job_id}"
        timeoutSeconds: 15
        stdin: "${payload}"
  allow:
    field: repo
    patterns: ""
    env: &sandbox_allowlist_env SANDBOX_REPO_ALLOWLIST
    # Fallback for installations that use the old allowlist name.
    legacyEnv:
      name: INSTABOX_REPO_ALLOWLIST
      replacement: *sandbox_allowlist_env
  parameters:
    type: object
    required: [repo, agent, prompt]
    properties:
      repo:
        type: string
        pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"
        description: "Allowed repository in owner/name format"
      agent:
        type: string
        enum: [agy, pi, claude]
        description: "Agente executor na sandbox (agy, pi ou claude)"
      prompt:
        type: string
        minLength: 1
        maxLength: 32768
        pattern: "\\S"
        description: "Complete instructions for the code task"
      branch:
        type: string
        maxLength: 200
        pattern: "^[A-Za-z0-9_][A-Za-z0-9_./-]*$"
        description: "Optional base or target branch (default agent/<jobId>)"
      writes:
        type: boolean
        description: "Set to true only when the user authorizes write access. The bot requests approval before starting."
```

## After an approval

Approving or declining an MCP card in the chat records the outcome as a system turn. The assistant's final text in that turn is delivered in the same chat, on the same path as a job the user started. A blank reply sends nothing. Any other system turn stays silent. The **Succeeded** / **Did not run** check sends only “Verification recorded. Nothing was resent.” That system turn does not deliver the assistant's text.

## A task id with no manifest

A tool can return only a task id, with no row in `pending_jobs`, when the tool is not in an async job manifest. Nothing is watching that id. The assistant must not say it will come back. It does one of these:

1. Keep reading the id in the same turn, for at most about 50 seconds. `execute` stops at 60.
2. If the tool is in a manifest, the poller delivers the result in this chat. No second check.
3. Otherwise, from a user turn, one `tasks_create` with `kind: once` in this chat. The schedule's prompt checks that same id and calls `notify`. `notify` posts in the chat that created the schedule. A scheduled run still speaks only through `notify`; this does not change that silence.

A scheduled or system turn cannot create that check. It polls inside the turn, or it says the result is not in yet. It still does not promise to return.

The tool result carries a short note in these two cases, so the instruction sits next to the id.

## TinyFish example

Merge this manifest into `async_jobs` in `$DATA_DIR/config.yaml` to track
browser automation independently of any VM.

```yaml
async_jobs:
  # Descriptive job label.
  tinyfish:
    # MCP tool path that dispatches the job.
    tool: "tools.tinyfish.agent.automation.runAsync"
    # Target server: 'executor' polls inside execute; other servers poll directly via callDirect.
    server: executor
    # Dispatch contract: how job id is retrieved from the initial call response.
    dispatch:
      mode: immediate
      idPath: run_id
    # Observation contract: tool and argument template to poll job progress and final status.
    observe:
      mode: poll
      tool: "tools.tinyfish.agent.runs.getRunById"
      args:
        accountId: "${accountId}"
        input:
          path:
            id: "${job_id}"
      statePath: status
      resultPath: result
      errorPath: error
    # Reconciliation contract: look up in-flight runs if initial dispatch response was lost.
    reconcile:
      tool: "tools.tinyfish.agent.runs.listRuns"
      args:
        accountId: "${accountId}"
        input:
          query:
            goal: "${goal}"
            limit: 20
            sort_direction: desc
      match: goalSuffix
      windowMinutes: 15
    # Polling cadence, backoff steps (seconds), and max retries per attempt.
    poll:
      intervalSeconds: 25
      backoff: [25, 60, 150]
      maxAttempts: 3
    # Grace window (minutes) before marking an unacknowledged job as failed.
    graceMinutes: 5
```

<details>
<summary>Previous TinyFish and Instabox example for existing installations</summary>

This configuration illustrates the older variable names and a VM with
`/data/home` as its home directory. The compatibility tests load this block
directly to check that existing installations still work.

<!-- example-config -->

```yaml
async_jobs:
  # Descriptive job label.
  tinyfish:
    # MCP tool path that dispatches the job.
    tool: "tools.tinyfish.agent.automation.runAsync"
    # Target server: 'executor' polls inside execute; other servers poll directly via callDirect.
    server: executor
    # Dispatch contract: how job id is retrieved from the initial call response.
    dispatch:
      mode: immediate
      idPath: run_id
    # Observation contract: tool and argument template to poll job progress and final status.
    observe:
      mode: poll
      tool: "tools.tinyfish.agent.runs.getRunById"
      args:
        accountId: "${accountId}"
        input:
          path:
            id: "${job_id}"
      statePath: status
      resultPath: result
      errorPath: error
    # Reconciliation contract: look up in-flight runs if initial dispatch response was lost.
    reconcile:
      tool: "tools.tinyfish.agent.runs.listRuns"
      args:
        accountId: "${accountId}"
        input:
          query:
            goal: "${goal}"
            limit: 20
            sort_direction: desc
      match: goalSuffix
      windowMinutes: 15
    # Polling cadence, backoff steps (seconds), and max retries per attempt.
    poll:
      intervalSeconds: 25
      backoff: [25, 60, 150]
      maxAttempts: 3
    # Grace window (minutes) before marking an unacknowledged job as failed.
    graceMinutes: 5
  instabox_status:
    # Internal dispatch tool for sandbox code tasks.
    tool: "internal.instabox.codeTask"
    server: executor
    dispatch:
      mode: immediate
    observe:
      mode: poll
      tool: "tools.instabox.machines.readFiles"
      args:
        accountId: "${INSTABOX_ACCOUNT_ID}"
        input:
          id: "${INSTABOX_MACHINE_ID}"
          path: "/data/home/jobs/${id}/status.json"
      statePath: state
      resultPath: result
      errorPath: error
    poll:
      intervalSeconds: 20
      backoff: [20, 30, 60]
      maxAttempts: 3
    graceMinutes: 3
    discover:
      - var: INSTABOX_ACCOUNT_ID
        tool: search
        args:
          namespace: tools.instabox
          limit: 20
        pick: single
      - var: INSTABOX_MACHINE_ID
        tool: tools.instabox.machines.list
        args:
          accountId: "${INSTABOX_ACCOUNT_ID}"
          input: {}
        list: machines
        id: id
        label: name
        running: state

sandbox_code_task:
  tool: sandbox_code_task
  description: "Run long-running code tasks in the sandbox and receive the result in this topic."
  job: "internal.instabox.codeTask"
  goal: prompt
  idPrefix: "cj-"
  server: executor
  policy:
    writes: required
    readonlyMessage: "The shared Instabox does not accept read-only tasks. No task started. Do not switch to writes=true without user authorization to run with write access."
  exec:
    tool: "tools.instabox.machines.exec"
    exitCodePath: exitCode
    args:
      accountId: "${INSTABOX_ACCOUNT_ID}"
      input:
        id: "${INSTABOX_MACHINE_ID}"
        cmd: "bash ~/bin/start-job.sh ${job_id}"
        timeoutSeconds: 15
        stdin: "${payload}"
  allow:
    field: repo
    patterns: ""
    env: &sandbox_allowlist_env SANDBOX_REPO_ALLOWLIST
    legacyEnv:
      name: INSTABOX_REPO_ALLOWLIST
      replacement: *sandbox_allowlist_env
  parameters:
    type: object
    required: [repo, agent, prompt]
    properties:
      repo:
        type: string
        pattern: "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"
        description: "Allowed repository in owner/name format"
      agent:
        type: string
        enum: [agy, pi, claude]
        description: "Agente executor na sandbox (agy, pi ou claude)"
      prompt:
        type: string
        minLength: 1
        maxLength: 32768
        pattern: "\\S"
        description: "Complete instructions for the code task"
      branch:
        type: string
        maxLength: 200
        pattern: "^[A-Za-z0-9_][A-Za-z0-9_./-]*$"
        description: "Optional base or target branch (default agent/<jobId>)"
      writes:
        type: boolean
        description: "Set to true only when the user authorizes write access. The bot requests approval before starting."
```

</details>

## Interactive turn budget

An interactive turn (a message the user typed) has a wall clock budget: `interactive_turn_budget_seconds` in `config.yaml`, default 600, read at startup. When it runs out, the model is told once to hand the remaining work to the configured long-task job and end the turn, and every tool call other than the job dispatch is refused as a tool result the model can read. Scheduled runs (cron, once and goals) and async job delivery are exempt, and the 60-second MCP call deadline is unchanged.
