import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { debuglog } from "node:util";
import { assertPublicNetworkUrl, type LookupHost } from "./web-local.js";

/**
 * OAuth 2.1 authorization-code + PKCE (S256) for a remote MCP with no API key
 * and no client secret. The verifier stays in the credentials row. The operator
 * pastes the redirect URL back; nothing listens on it. New logins use
 * http://127.0.0.1:33418/callback (the public MCP example). Port 80 is still
 * recognized so an in-flight paste is not dropped. ChatGPT/Codex login is separate.
 */
export const UPSY_SERVER_NAME = "upsy";
export const UPSY_MCP_URL = "https://upsy.ai/connect";
export const UPSY_OAUTH_CREDENTIAL = "mcp-upsy";
export const EXECUTOR_MCP_URL = "https://mcp.executor.sh/mcp";
export const EXECUTOR_OAUTH_CREDENTIAL = "mcp-executor-oauth";
export const MCP_OAUTH_REDIRECT_URI = "http://127.0.0.1:33418/callback";
const LEGACY_REDIRECT_URI = "http://127.0.0.1/callback";
export const UPSY_OAUTH_PROFILE = {
  name: "Upsy",
  resource: UPSY_MCP_URL,
  redirectUri: MCP_OAUTH_REDIRECT_URI,
};
export const EXECUTOR_OAUTH_PROFILE = {
  name: "Executor",
  resource: EXECUTOR_MCP_URL,
  redirectUri: MCP_OAUTH_REDIRECT_URI,
  executor: true,
};

const PENDING_MS = 15 * 60 * 1000;
const CLIENT_NAME = "pi-bot";
const NOT_WAITING = "That URL is not the sign-in this bot is waiting for.";
const EXCHANGE_FAILED =
  "Sign-in failed. Open the latest link and paste the redirect URL again.";
const COULD_NOT_START = "MCP sign-in could not start.";
const executorApprovalChoices =
  '"Automatic", "Through your agent", or "In your client"';
const executorOauthDebug = debuglog("executor-oauth");

export class McpOauthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpOauthError";
  }
}

export interface McpOauthCredential {
  type: "oauth";
  access?: string;
  refresh?: string;
  expires?: number;
  clientId?: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  issuer?: string;
  scope?: string;
  connectionId?: string;
  organizationId?: string;
  grantBinding?: string;
  resource?: string;
  executorUrl?: string;
  redirectUri?: string;
  pending?: { state: string; verifier: string; createdAt: number };
  refreshNotice?: boolean;
  notifiedPending?: number;
}

export interface OauthVault {
  read(provider: string): McpOauthCredential | undefined;
  write(provider: string, credential: McpOauthCredential): void;
}

type FetchImpl = typeof fetch;
type Random = (size: number) => Buffer;

const TEXT_KEYS = [
  "access",
  "refresh",
  "clientId",
  "authorizationEndpoint",
  "tokenEndpoint",
  "issuer",
  "scope",
  "connectionId",
  "organizationId",
  "grantBinding",
  "resource",
  "executorUrl",
  "redirectUri",
] as const;

const CLIENT_KEYS = TEXT_KEYS.filter(
  (key) => key !== "access" && key !== "refresh",
);

const chains = new Map<string, Promise<unknown>>();

function exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  chains.set(key, run);
  return run;
}

function singleLine(value: unknown) {
  return typeof value === "string" && value.length > 0 && !/[\r\n]/.test(value)
    ? value
    : undefined;
}

function sameHttps(left: string, right: string) {
  try {
    const a = new URL(left);
    const b = new URL(right);
    const path = (url: URL) => url.pathname.replace(/\/$/, "") || "/";
    return (
      a.protocol === b.protocol && a.host === b.host && path(a) === path(b)
    );
  } catch {
    return false;
  }
}

function httpsUrl(value: unknown) {
  const text = singleLine(value);
  if (!text) return undefined;
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" || url.username || url.password)
      return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

async function publicHttpsUrl(value: unknown, lookupHost?: LookupHost) {
  const href = httpsUrl(value);
  if (!href) return undefined;
  try {
    await assertPublicNetworkUrl(new URL(href), lookupHost);
  } catch {
    return undefined;
  }
  return href;
}

function executorApprovalLabel(mode: unknown) {
  switch (mode) {
    case "automatic":
      return '"Automatic"';
    case "model":
      return '"Through your agent"';
    case "native":
      return '"In your client"';
  }
}

export function executorOauthUrl(value: unknown) {
  const href = httpsUrl(value);
  if (!href) return undefined;
  const url = new URL(href);
  if (!/^\/mcp\/?$/.test(url.pathname) || url.hash) return undefined;
  const { searchParams } = url;
  if (
    [...searchParams.keys()].some(
      (key) => key !== "connection" && key !== "elicitation_mode",
    ) ||
    searchParams.getAll("connection").length > 1 ||
    searchParams.getAll("elicitation_mode").length > 1 ||
    (searchParams.has("connection") &&
      !/^[\w-]{1,64}$/.test(searchParams.get("connection")!)) ||
    (searchParams.has("elicitation_mode") &&
      !executorApprovalLabel(searchParams.get("elicitation_mode")))
  )
    return undefined;
  url.pathname = "/mcp";
  searchParams.sort();
  return url.href;
}

export function executorCredentialUrl(credential?: McpOauthCredential) {
  return (
    credential?.executorUrl ??
    (credential?.resource === EXECUTOR_MCP_URL ? EXECUTOR_MCP_URL : undefined)
  );
}

/** Non-secret identity of the verified scoped grant for this exact endpoint. */
export function executorGrantBinding(
  url: string,
  credential?: McpOauthCredential,
) {
  if (
    executorCredentialUrl(credential) !== url ||
    !credential?.connectionId ||
    !credential.organizationId ||
    !credential.grantBinding
  )
    return;
  const expected = new URL(url).searchParams.get("connection");
  if (expected !== null && expected !== credential.connectionId) return;
  return credential.grantBinding;
}

function executorAudience(value: unknown) {
  const href = executorOauthUrl(value);
  if (!href) return undefined;
  const url = new URL(href);
  if (url.searchParams.get("elicitation_mode") === "model")
    url.searchParams.delete("elicitation_mode");
  return url.href;
}

function startError(): never {
  throw new McpOauthError(COULD_NOT_START);
}

function parseOauthCredential(
  value: string | undefined,
): McpOauthCredential | undefined {
  let row: Record<string, unknown>;
  try {
    const parsed = value ? JSON.parse(value) : undefined;
    if (!parsed || typeof parsed !== "object") return undefined;
    row = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (row.type !== "oauth") return undefined;
  const credential: McpOauthCredential = { type: "oauth" };
  for (const key of TEXT_KEYS) {
    const item = singleLine(row[key]);
    if (item) credential[key] = item;
  }
  if (typeof row.expires === "number" && Number.isFinite(row.expires))
    credential.expires = row.expires;
  if (row.refreshNotice === true) credential.refreshNotice = true;
  if (typeof row.notifiedPending === "number")
    credential.notifiedPending = row.notifiedPending;
  const pending = row.pending;
  if (pending && typeof pending === "object") {
    const item = pending as Record<string, unknown>;
    const state = singleLine(item.state);
    const verifier = singleLine(item.verifier);
    if (state && verifier && typeof item.createdAt === "number")
      credential.pending = { state, verifier, createdAt: item.createdAt };
  }
  return credential;
}

interface Sqlite {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    run(...args: unknown[]): unknown;
  };
}

export function readOauthCredential(db: Sqlite, provider: string) {
  try {
    const row = db
      .prepare("SELECT value FROM credentials WHERE provider=?")
      .get(provider) as { value?: string } | undefined;
    return parseOauthCredential(row?.value);
  } catch {
    return undefined;
  }
}

export function writeOauthCredential(
  db: Sqlite,
  provider: string,
  credential: McpOauthCredential,
) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS credentials(provider TEXT PRIMARY KEY, value TEXT)",
  );
  db.prepare(
    "INSERT INTO credentials VALUES (?,?) ON CONFLICT(provider) DO UPDATE SET value=excluded.value",
  ).run(provider, JSON.stringify(credential));
}

export function vaultFromStore(store: {
  get<T>(sql: string, ...args: (string | number | null)[]): T | undefined;
  run(sql: string, ...args: (string | number | null)[]): unknown;
}): OauthVault {
  return {
    read(provider) {
      const row = store.get<{ value: string }>(
        "SELECT value FROM credentials WHERE provider=?",
        provider,
      );
      return parseOauthCredential(row?.value);
    },
    write(provider, credential) {
      store.run(
        "INSERT INTO credentials VALUES (?,?) ON CONFLICT(provider) DO UPDATE SET value=excluded.value",
        provider,
        JSON.stringify(credential),
      );
    },
  };
}

function clientFields(
  source: McpOauthCredential,
  dropClient = false,
): McpOauthCredential {
  const next: McpOauthCredential = { type: "oauth" };
  for (const key of CLIENT_KEYS)
    if (!(dropClient && key === "clientId") && source[key])
      next[key] = source[key];
  return next;
}

function loginShell(source: McpOauthCredential, dropClient = false) {
  const next = clientFields(source, dropClient);
  if (source.pending) next.pending = source.pending;
  if (source.notifiedPending !== undefined)
    next.notifiedPending = source.notifiedPending;
  return next;
}

function withTokens(
  credential: McpOauthCredential,
  tokens: { access: string; refresh?: string; expiresIn?: number },
  now: number,
): McpOauthCredential {
  return {
    ...clientFields(credential),
    access: tokens.access,
    refresh: tokens.refresh ?? credential.refresh,
    expires: now + (tokens.expiresIn ?? 60) * 1000,
  };
}

function authorizationUrl(input: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  resource: string;
  scope?: string;
}) {
  const url = new URL(input.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("code_challenge", input.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", input.state);
  url.searchParams.set("resource", input.resource);
  if (input.scope) url.searchParams.set("scope", input.scope);
  return url.href;
}

function bounded(value: string, max: number) {
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max && !/\s/.test(trimmed) ? trimmed : "";
}

function isCallback(url: URL) {
  const here = `${url.protocol}//${url.host}${url.pathname.replace(/\/$/, "")}`;
  return [MCP_OAUTH_REDIRECT_URI, LEGACY_REDIRECT_URI].some((redirect) => {
    const expected = new URL(redirect);
    const there = `${expected.protocol}//${expected.host}${expected.pathname.replace(/\/$/, "")}`;
    return here === there;
  });
}

type Pasted = { code?: string; state: string; callback: boolean; iss?: string };

function parsePastedRedirect(text: string): Pasted | undefined {
  const found: Pasted[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    let url: URL;
    try {
      url = new URL(match[0].replace(/[.,);]+$/, ""));
    } catch {
      continue;
    }
    const state = bounded(url.searchParams.get("state") ?? "", 256);
    const code = bounded(url.searchParams.get("code") ?? "", 512);
    const error = bounded(url.searchParams.get("error") ?? "", 64);
    if (!state || (!code && !error)) continue;
    const iss = bounded(url.searchParams.get("iss") ?? "", 256);
    found.push({
      state,
      callback: isCallback(url),
      ...(code ? { code } : {}),
      ...(iss ? { iss } : {}),
    });
  }
  return (
    found.find((item) => item.code && item.callback) ??
    found.find((item) => item.code) ??
    found.find((item) => item.callback) ??
    found[0]
  );
}

function oauthStateMatches(
  expected: string | undefined,
  actual: string | undefined,
) {
  if (!expected || !actual) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function accessTokenFresh(
  credential: McpOauthCredential | undefined,
  now: number,
  skewMs = 60_000,
) {
  return Boolean(
    credential?.access &&
    typeof credential.expires === "number" &&
    credential.expires - skewMs > now,
  );
}

function oauthLoginNotice(
  name: string,
  url: string,
  where: "chat" | "terminal",
) {
  const back =
    where === "chat"
      ? "paste the final browser URL back in this chat"
      : "paste the final browser URL here";
  return `${name} sign-in. Open this link, sign in, and ${back}. The page can fail to load; paste the address anyway.\n${url}`;
}

function pendingAuthorizationUrl(
  credential: McpOauthCredential | undefined,
  now: number,
) {
  const pending = credential?.pending;
  const authorizationEndpoint = httpsUrl(credential?.authorizationEndpoint);
  if (
    !pending ||
    !authorizationEndpoint ||
    !credential?.clientId ||
    !credential.redirectUri ||
    !credential.resource ||
    now - pending.createdAt > PENDING_MS
  )
    return undefined;
  return authorizationUrl({
    authorizationEndpoint,
    clientId: credential.clientId,
    redirectUri: credential.redirectUri,
    codeChallenge: createHash("sha256")
      .update(pending.verifier)
      .digest("base64url"),
    state: pending.state,
    resource: credential.resource,
    scope: credential.scope,
  });
}

function readTokenFields(body: unknown) {
  if (!body || typeof body !== "object") return undefined;
  const row = body as Record<string, unknown>;
  const access = singleLine(row.access_token);
  if (!access) return undefined;
  const raw = row.expires_in;
  const expiresIn = Number(raw);
  const ttl =
    (typeof raw === "number" || typeof raw === "string") &&
    Number.isFinite(expiresIn) &&
    expiresIn > 0
      ? expiresIn
      : undefined;
  const refresh = singleLine(row.refresh_token);
  return {
    access,
    ...(refresh ? { refresh } : {}),
    ...(ttl ? { expiresIn: ttl } : {}),
  };
}

async function readJson(url: string, fetchImpl: FetchImpl) {
  const response = await fetchImpl(url, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  }).catch(() => undefined);
  if (!response) return undefined;
  const final = response.url || url;
  let same = false;
  try {
    same =
      final.startsWith("https://") &&
      new URL(final).origin === new URL(url).origin;
  } catch {
    same = false;
  }
  if (!response.ok || !same) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  return response.json().catch(() => undefined);
}

function wellKnown(kind: string, resource: string) {
  const url = new URL(resource);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return `${url.origin}/.well-known/${kind}${path}`;
}

async function discoverMcpOauth(
  resource: string,
  fetchImpl: FetchImpl,
  executor?: boolean,
  lookupHost?: LookupHost,
) {
  const publicResource = await publicHttpsUrl(resource, lookupHost);
  if (!publicResource) startError();
  resource = publicResource;
  const audience = executor ? executorAudience(resource) : undefined;
  if (executor && !audience) startError();
  let doc = await readJson(
    wellKnown("oauth-protected-resource", resource) +
      (executor ? new URL(resource).search : ""),
    fetchImpl,
  );
  if (!doc || typeof doc !== "object") {
    let probe: Response;
    try {
      probe = await fetchImpl(resource, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: "{}",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      startError();
    }
    const link = await publicHttpsUrl(
      /resource_metadata="([^"]+)"/i.exec(
        probe.headers.get("www-authenticate") ?? "",
      )?.[1],
      lookupHost,
    );
    await probe.body?.cancel().catch(() => undefined);
    doc = link ? await readJson(link, fetchImpl) : undefined;
    if (!doc || typeof doc !== "object") startError();
  }
  const metadata = doc as {
    resource?: unknown;
    authorization_servers?: unknown[];
    scopes_supported?: unknown[];
  };
  const published = await publicHttpsUrl(metadata.resource, lookupHost);
  // RFC 9728: a published resource identifier must be the one we asked for.
  if (executor) {
    if (!published || executorAudience(published) !== audience) startError();
  } else if (
    metadata.resource !== undefined &&
    (!published || !sameHttps(published, resource))
  )
    startError();
  const issuer = await publicHttpsUrl(
    metadata.authorization_servers?.[0],
    lookupHost,
  );
  if (!issuer) startError();
  const as = (await readJson(
    wellKnown("oauth-authorization-server", issuer),
    fetchImpl,
  )) as Record<string, unknown> | undefined;
  const publishedIssuer = await publicHttpsUrl(as?.issuer, lookupHost);
  // RFC 8414: issuer in the metadata must be the issuer we fetched.
  if (!publishedIssuer || !sameHttps(publishedIssuer, issuer)) startError();
  const authorizationEndpoint = await publicHttpsUrl(
    as?.authorization_endpoint,
    lookupHost,
  );
  const tokenEndpoint = await publicHttpsUrl(as?.token_endpoint, lookupHost);
  if (!authorizationEndpoint || !tokenEndpoint) startError();
  const methods = as?.code_challenge_methods_supported;
  if (Array.isArray(methods) && !methods.includes("S256"))
    throw new McpOauthError("This MCP server does not offer PKCE S256.");
  const authMethods = as?.token_endpoint_auth_methods_supported;
  if (Array.isArray(authMethods) && !authMethods.includes("none"))
    throw new McpOauthError("This MCP server requires a client secret.");
  const registrationEndpoint = await publicHttpsUrl(
    as?.registration_endpoint,
    lookupHost,
  );
  if (as?.registration_endpoint !== undefined && !registrationEndpoint)
    startError();
  const scopes = Array.isArray(metadata.scopes_supported)
    ? metadata.scopes_supported.filter(
        (value): value is string =>
          typeof value === "string" &&
          /^[\x21\x23-\x5b\x5d-\x7e]+$/.test(value),
      )
    : [];
  return {
    authorizationEndpoint,
    tokenEndpoint,
    issuer: publishedIssuer,
    scope: scopes.join(" ") || undefined,
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    resource: audience ?? published ?? resource,
  };
}

async function registerPublicClient(
  endpoint: string,
  redirectUri: string,
  fetchImpl: FetchImpl,
  scope?: string,
) {
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        client_name: CLIENT_NAME,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        application_type: "native",
        ...(scope ? { scope } : {}),
      }),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new McpOauthError("MCP client registration failed.");
  }
  const body = await response.json().catch(() => undefined);
  const clientId =
    response.ok && body && typeof body === "object"
      ? singleLine((body as { client_id?: unknown }).client_id)
      : undefined;
  if (!clientId) throw new McpOauthError("MCP client registration failed.");
  return clientId;
}

async function postForm(
  url: string,
  body: URLSearchParams,
  fetchImpl: FetchImpl,
) {
  if (!httpsUrl(url)) startError();
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  return {
    status: response.status,
    ok: response.ok,
    json: await response.json().catch(() => undefined),
  };
}

function rejected(error: string | undefined) {
  return (
    !error ||
    error === "invalid_grant" ||
    error === "invalid_token" ||
    error === "invalid_client"
  );
}

export async function refreshOauthCredential(
  credential: McpOauthCredential,
  fetchImpl: FetchImpl,
  now = Date.now(),
): Promise<
  | { ok: true; credential: McpOauthCredential }
  | { ok: false; invalid: boolean; dropClient?: boolean }
> {
  const tokenEndpoint = httpsUrl(credential.tokenEndpoint);
  if (!credential.refresh || !tokenEndpoint || !credential.clientId)
    return { ok: false, invalid: true };
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: credential.refresh,
    client_id: credential.clientId,
  });
  if (credential.resource) body.set("resource", credential.resource);
  let result: { status: number; ok: boolean; json: unknown };
  try {
    result = await postForm(tokenEndpoint, body, fetchImpl);
  } catch {
    return { ok: false, invalid: false };
  }
  if (result.status === 400 || result.status === 401) {
    const error =
      result.json && typeof result.json === "object"
        ? singleLine((result.json as { error?: unknown }).error)
        : undefined;
    return {
      ok: false,
      invalid: rejected(error),
      ...(error === "invalid_client" ? { dropClient: true } : {}),
    };
  }
  const tokens = result.ok ? readTokenFields(result.json) : undefined;
  if (!tokens) return { ok: false, invalid: false };
  const executorUrl = executorCredentialUrl(credential);
  if (executorUrl) {
    const grant = await executorGrant(executorUrl, tokens.access, fetchImpl);
    if (!grant.ok) return { ok: false, invalid: grant.invalid === true };
    if (
      grant.connectionId !== credential.connectionId ||
      grant.organizationId !== credential.organizationId
    )
      return { ok: false, invalid: true };
  }
  return { ok: true, credential: withTokens(credential, tokens, now) };
}

async function executorGrant(
  resource: string,
  access: string,
  fetchImpl: FetchImpl,
) {
  const rejectedGrant = (reason: string, invalid = false) => {
    executorOauthDebug("GET /mcp/whoami rejected: %s", reason);
    return { ok: false as const, reason, invalid };
  };
  const endpoint = executorOauthUrl(resource);
  if (!endpoint) return rejectedGrant("The Executor MCP URL is invalid.");
  const url = new URL(endpoint);
  const connection = url.searchParams.get("connection");
  const mode = url.searchParams.get("elicitation_mode");
  url.pathname += "/whoami";
  const response = await fetchImpl(url.href, {
    headers: { accept: "application/json", authorization: `Bearer ${access}` },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  }).catch(() => undefined);
  if (!response) return rejectedGrant("GET /mcp/whoami could not be reached.");
  if (!response.ok)
    return rejectedGrant(
      `GET /mcp/whoami returned HTTP ${response.status}.`,
      response.status === 401 || response.status === 403,
    );
  const body = (await response.json().catch(() => undefined)) as
    | {
        access?: { kind?: unknown; id?: unknown };
        organization?: { id?: unknown };
        mode?: unknown;
      }
    | undefined;
  if (!body || typeof body !== "object" || Array.isArray(body))
    return rejectedGrant("GET /mcp/whoami did not return a JSON object.");
  const connectionId = singleLine(body?.access?.id);
  const organizationId = singleLine(body?.organization?.id);
  const accessKind =
    body.access?.kind === "connection" || body.access?.kind === "all"
      ? body.access.kind
      : body.access?.kind === undefined
        ? "missing"
        : "unrecognized";
  const approvalMode = body.mode;
  const reportedMode =
    approvalMode === "model" ||
    approvalMode === "native" ||
    approvalMode === "automatic" ||
    approvalMode === "browser"
      ? approvalMode
      : approvalMode === undefined
        ? "missing"
        : "unrecognized";
  executorOauthDebug("GET /mcp/whoami redacted body: %j", {
    access: { kind: accessKind, id: connectionId ? "[redacted]" : "missing" },
    organization: { id: organizationId ? "[redacted]" : "missing" },
    mode: reportedMode,
  });
  if (accessKind !== "connection")
    return rejectedGrant(
      accessKind === "all"
        ? "Executor granted full access. Choose a scoped connection during sign-in."
        : "GET /mcp/whoami did not report a scoped connection.",
    );
  if (!connectionId)
    return rejectedGrant(
      "GET /mcp/whoami did not report a scoped connection ID.",
    );
  if (!organizationId)
    return rejectedGrant("GET /mcp/whoami did not report an organization ID.");
  if (connection !== null && connection !== connectionId)
    return rejectedGrant(
      "The granted scoped connection does not match the MCP URL.",
      true,
    );
  if (!executorApprovalLabel(reportedMode))
    return rejectedGrant(
      reportedMode === "browser"
        ? `Executor granted "In your browser" approval. Sign in again and choose ${executorApprovalChoices}.`
        : `GET /mcp/whoami did not report a recognized approval mode. Sign in again and choose ${executorApprovalChoices}.`,
    );
  if (mode !== null && mode !== reportedMode)
    return rejectedGrant(
      `The granted approval mode does not match the MCP URL. Sign in again and choose ${executorApprovalLabel(mode)} for this URL.`,
    );
  return { ok: true as const, connectionId, organizationId };
}

export async function beginMcpOauthLogin(input: {
  resource: string;
  redirectUri: string;
  existing?: McpOauthCredential;
  fetchImpl?: FetchImpl;
  now?: number;
  random?: Random;
  executor?: boolean;
  lookupHost?: LookupHost;
}) {
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now();
  const existing =
    input.executor && executorCredentialUrl(input.existing) !== input.resource
      ? undefined
      : input.existing;
  const reused = pendingAuthorizationUrl(existing, now);
  if (existing && reused) return { credential: existing, url: reused };
  const endpoints = await discoverMcpOauth(
    input.resource,
    fetchImpl,
    input.executor,
    input.lookupHost,
  );
  const scope = input.executor ? "mcp offline_access" : endpoints.scope;
  let clientId = existing?.clientId;
  if (
    !clientId ||
    existing?.tokenEndpoint !== endpoints.tokenEndpoint ||
    existing?.redirectUri !== input.redirectUri
  ) {
    if (!endpoints.registrationEndpoint)
      throw new McpOauthError(
        "This MCP server has no dynamic client registration.",
      );
    clientId = await registerPublicClient(
      endpoints.registrationEndpoint,
      input.redirectUri,
      fetchImpl,
      scope,
    );
  }
  const random = input.random ?? randomBytes;
  const verifier = random(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = random(16).toString("base64url");
  const credential: McpOauthCredential = {
    type: "oauth",
    clientId,
    authorizationEndpoint: endpoints.authorizationEndpoint,
    tokenEndpoint: endpoints.tokenEndpoint,
    issuer: endpoints.issuer,
    scope,
    resource: endpoints.resource,
    executorUrl: input.executor ? input.resource : undefined,
    redirectUri: input.redirectUri,
    connectionId: existing?.connectionId,
    organizationId: existing?.organizationId,
    pending: { state, verifier, createdAt: now },
  };
  return {
    credential,
    url: authorizationUrl({
      authorizationEndpoint: endpoints.authorizationEndpoint,
      clientId,
      redirectUri: input.redirectUri,
      codeChallenge: challenge,
      state,
      resource: endpoints.resource,
      scope: credential.scope,
    }),
  };
}

function pasteFailed(message: string) {
  return { ok: false as const, message };
}

export async function completeOauthPaste(
  credential: McpOauthCredential,
  text: string,
  fetchImpl: FetchImpl = fetch,
  now = Date.now(),
): Promise<
  { ok: true; credential: McpOauthCredential } | { ok: false; message: string }
> {
  const parsed = parsePastedRedirect(text);
  const executorUrl = executorCredentialUrl(credential);
  if (!parsed || (executorUrl && !parsed.callback))
    return pasteFailed(
      "Paste the full redirect URL, including code and state.",
    );
  if (
    !credential.pending ||
    now - credential.pending.createdAt > PENDING_MS ||
    !oauthStateMatches(credential.pending.state, parsed.state)
  )
    return pasteFailed(NOT_WAITING);
  if (!parsed.code)
    return pasteFailed(
      "Sign-in was declined. Open the latest link to try again.",
    );
  const tokenEndpoint = httpsUrl(credential.tokenEndpoint);
  if (parsed.iss) {
    const issuer =
      credential.issuer ??
      (credential.resource === UPSY_MCP_URL && tokenEndpoint
        ? new URL(tokenEndpoint).origin
        : undefined);
    const expected = httpsUrl(issuer);
    if (!expected || httpsUrl(parsed.iss) !== expected)
      return pasteFailed(NOT_WAITING);
  }
  if (
    !tokenEndpoint ||
    !credential.clientId ||
    !credential.redirectUri ||
    !credential.resource
  )
    return pasteFailed("Sign-in expired. Start it again.");
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: parsed.code,
    redirect_uri: credential.redirectUri,
    client_id: credential.clientId,
    code_verifier: credential.pending.verifier,
    resource: credential.resource,
  });
  try {
    const result = await postForm(tokenEndpoint, body, fetchImpl);
    const tokens = result.ok ? readTokenFields(result.json) : undefined;
    if (!tokens) return pasteFailed(EXCHANGE_FAILED);
    const next = withTokens(credential, tokens, now);
    if (executorUrl) {
      const grant = await executorGrant(executorUrl, tokens.access, fetchImpl);
      if (!grant.ok)
        return pasteFailed(
          `Executor sign-in was not verified. ${grant.reason}`,
        );
      if (!tokens.refresh)
        return pasteFailed(
          "Executor sign-in was not verified. The token response did not include a refresh token.",
        );
      Object.assign(next, {
        connectionId: grant.connectionId,
        organizationId: grant.organizationId,
        grantBinding: randomBytes(16).toString("hex"),
      });
    }
    return { ok: true, credential: next };
  } catch {
    return pasteFailed(EXCHANGE_FAILED);
  }
}

export async function acceptStoredOauthPaste(
  vault: OauthVault,
  provider: string,
  text: string,
  fetchImpl?: FetchImpl,
): Promise<{ handled: true; message: string } | { handled: false }> {
  const parsed = parsePastedRedirect(text);
  if (!parsed) return { handled: false };
  return exclusive(provider, async () => {
    const current = vault.read(provider);
    if (!current?.pending)
      return parsed.callback
        ? { handled: true as const, message: NOT_WAITING }
        : { handled: false as const };
    const done = await completeOauthPaste(current, text, fetchImpl ?? fetch);
    if (!done.ok) return { handled: true as const, message: done.message };
    if (
      provider === EXECUTOR_OAUTH_CREDENTIAL &&
      current.connectionId &&
      (done.credential.connectionId !== current.connectionId ||
        done.credential.organizationId !== current.organizationId)
    )
      return {
        handled: true as const,
        message:
          "Choose the previous Executor scoped connection, or change it in npm run setup.",
      };
    vault.write(provider, done.credential);
    const name = provider === EXECUTOR_OAUTH_CREDENTIAL ? "Executor" : "Upsy";
    return { handled: true as const, message: `${name} is signed in.` };
  });
}

export async function acceptMcpOauthPaste(vault: OauthVault, text: string) {
  const parsed = parsePastedRedirect(text);
  if (!parsed) return { handled: false as const };
  for (const provider of [UPSY_OAUTH_CREDENTIAL, EXECUTOR_OAUTH_CREDENTIAL]) {
    if (oauthStateMatches(vault.read(provider)?.pending?.state, parsed.state))
      return acceptStoredOauthPaste(vault, provider, text);
  }
  return parsed.callback
    ? { handled: true as const, message: NOT_WAITING }
    : { handled: false as const };
}

export async function promptMcpOauthLogin(
  profile: {
    name: string;
    resource: string;
    redirectUri: string;
    executor?: boolean;
  },
  io: {
    log: (line: string) => void;
    ask: (prompt: string) => Promise<string>;
    save: (credential: McpOauthCredential) => void;
  },
  existing?: McpOauthCredential,
  fetchImpl: FetchImpl = fetch,
  lookupHost?: LookupHost,
) {
  if (existing?.refresh) {
    const answer = (
      await io.ask(
        `${profile.name} is signed in. Press Enter to keep it, or type login to sign in again: `,
      )
    )
      .trim()
      .toLowerCase();
    if (answer !== "login") return "kept" as const;
  }
  const started = await beginMcpOauthLogin({
    ...profile,
    existing,
    fetchImpl,
    lookupHost,
  });
  const keepExisting =
    existing &&
    (!profile.executor || executorCredentialUrl(existing) === profile.resource);
  const pending = keepExisting
    ? { ...existing, ...started.credential }
    : started.credential;
  io.save(pending);
  if (profile.executor)
    io.log(
      `In Executor, choose your scoped connection and select ${executorApprovalChoices} for approvals.`,
    );
  io.log(oauthLoginNotice(profile.name, started.url, "terminal"));
  const done = await completeOauthPaste(
    pending,
    await io.ask("Paste the final browser URL: "),
    fetchImpl,
  );
  if (!done.ok) throw new McpOauthError(done.message);
  io.save(done.credential);
  io.log(`${profile.name} is signed in.`);
  return "signed-in" as const;
}

export async function ensureMcpOauthAccess(input: {
  vault: OauthVault;
  provider: string;
  resource: string;
  redirectUri: string;
  name: string;
  executor?: boolean;
  fetchImpl?: FetchImpl;
  now?: number;
  lookupHost?: LookupHost;
  notify: (text: string, id: string) => void;
}) {
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now();
  return exclusive(input.provider, async () => {
    let current = input.vault.read(input.provider) ?? {
      type: "oauth" as const,
    };
    const executorUrl = executorCredentialUrl(current);
    if (input.executor && executorUrl && executorUrl !== input.resource)
      throw new McpOauthError(
        "Executor OAuth URL changed. Restart the gateway.",
      );
    if (input.executor) {
      if (
        !executorUrl ||
        ((current.access || current.refresh) &&
          (!current.connectionId ||
            !current.organizationId ||
            !current.grantBinding))
      ) {
        current = { type: "oauth" };
      }
    }
    if (accessTokenFresh(current, now) && current.access) return current.access;
    if (
      current.refresh &&
      httpsUrl(current.tokenEndpoint) &&
      current.clientId
    ) {
      const refreshed = await refreshOauthCredential(current, fetchImpl, now);
      if (refreshed.ok && refreshed.credential.access) {
        input.vault.write(input.provider, refreshed.credential);
        return refreshed.credential.access;
      }
      if (!refreshed.ok && !refreshed.invalid) {
        if (current.access && (current.expires ?? 0) > now)
          return current.access;
        if (!current.refreshNotice) {
          input.notify(
            `${input.name} could not refresh its sign-in. Sign in again: npm run setup, then choose ${input.name}.`,
            `refresh-${now}`,
          );
          input.vault.write(input.provider, {
            ...current,
            refreshNotice: true,
          });
        }
        throw new McpOauthError("MCP sign-in could not be refreshed.");
      }
      if (!refreshed.ok) {
        current = loginShell(current, refreshed.dropClient);
        input.vault.write(input.provider, current);
      }
    }
    let credential = loginShell(current);
    let url = pendingAuthorizationUrl(credential, now);
    if (!url) {
      const started = await beginMcpOauthLogin({
        resource: input.resource,
        executor: input.executor,
        redirectUri: input.redirectUri,
        existing: credential,
        fetchImpl,
        now,
        lookupHost: input.lookupHost,
      });
      credential = started.credential;
      url = started.url;
    }
    const created = credential.pending?.createdAt;
    if (created !== undefined && credential.notifiedPending !== created) {
      input.notify(oauthLoginNotice(input.name, url, "chat"), String(created));
      credential = { ...credential, notifiedPending: created };
    }
    input.vault.write(input.provider, credential);
    throw new McpOauthError(
      "MCP sign-in is waiting. Open the link and paste the final browser URL.",
    );
  });
}

export function withOauthBearer<
  T extends { name: string; url?: string; oauth?: "executor" },
>(
  servers: T[],
  vault: OauthVault,
  notify: (text: string, id: string) => void,
  fetchImpl?: FetchImpl,
  lookupHost?: LookupHost,
): Array<
  T & { resolveToken?: () => Promise<string>; oauthBinding?: () => string }
> {
  return servers.map((server) => {
    const executor =
      server.oauth === "executor" && server.name === "executor"
        ? executorOauthUrl(server.url)
        : undefined;
    const upsy =
      server.name === UPSY_SERVER_NAME && server.url === UPSY_MCP_URL;
    if (!executor && !upsy) return server;
    const profile = executor
      ? { ...EXECUTOR_OAUTH_PROFILE, resource: executor }
      : UPSY_OAUTH_PROFILE;
    const provider = executor
      ? EXECUTOR_OAUTH_CREDENTIAL
      : UPSY_OAUTH_CREDENTIAL;
    return {
      ...server,
      ...(executor
        ? {
            oauthBinding: () =>
              executorGrantBinding(executor, vault.read(provider)) ?? "",
          }
        : {}),
      resolveToken: () =>
        ensureMcpOauthAccess({
          ...profile,
          vault,
          provider,
          fetchImpl,
          lookupHost,
          notify,
        }),
    };
  });
}
