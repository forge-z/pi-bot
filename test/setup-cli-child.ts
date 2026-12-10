import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.endsWith("/scripts/setup-model.mjs") &&
      specifier.startsWith("../dist/src/")
    ) {
      specifier = specifier
        .replace("../dist/src/", "../src/")
        .replace(/\.js$/, ".ts");
    }
    return nextResolve(specifier, context);
  },
});

if (process.env.SETUP_TEST_EXECUTOR === "1") {
  const dnsPromises = await import("node:dns/promises");
  dnsPromises.default.lookup = (async () => [
    { address: "93.184.216.34", family: 4 },
  ]) as unknown as typeof dnsPromises.default.lookup;
  const resource = "https://executor.example/mcp?connection=bot";
  const issuer = "https://executor.example/auth";
  globalThis.fetch = async (input) => {
    const url = String(input);
    switch (url) {
      case "https://executor.example/.well-known/oauth-protected-resource/mcp?connection=bot":
        return Response.json({ resource, authorization_servers: [issuer] });
      case "https://executor.example/.well-known/oauth-authorization-server/auth":
        return Response.json({
          issuer,
          authorization_endpoint: issuer + "/authorize",
          token_endpoint: issuer + "/token",
          registration_endpoint: issuer + "/register",
        });
      case issuer + "/register":
        return Response.json({ client_id: "test-client" });
      case issuer + "/token":
        return Response.json({
          access_token: "test-access",
          refresh_token: "test-refresh",
          expires_in: 3600,
        });
      case "https://executor.example/mcp/whoami?connection=bot":
        return Response.json({
          organization: { id: "test-org" },
          access: { kind: "connection", id: "bot" },
          mode: "model",
        });
      default:
        throw new Error(`Unexpected setup test fetch: ${url}`);
    }
  };
}

if (process.env.SETUP_TEST_WA_AGENT === "1") {
  // The agent key check is one GET; the key in the header picks the answer.
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (
      url !==
      "https://api.whatsapp.com/agent/v1/updates?offset=0&limit=1&timeout=0"
    )
      throw new Error(`Unexpected setup test fetch: ${url}`);
    const error = (status: number, code: number, message: string) =>
      Response.json({ error: { code, message } }, { status });
    switch (new Headers(init?.headers).get("authorization")) {
      case "Bearer fixture-agent-valid":
        return new Response(null, { status: 204 });
      case "Bearer fixture-agent-invalid":
        return error(401, 190, "Invalid OAuth access token");
      case "Bearer fixture-agent-forbidden":
        return error(403, 10, "Not allowed");
      case "Bearer fixture-agent-busy":
        return error(409, 1752041, "Conflict");
      default:
        throw new TypeError("fetch failed");
    }
  };
}

await import(new URL("../scripts/setup-model.mjs", import.meta.url).href);
