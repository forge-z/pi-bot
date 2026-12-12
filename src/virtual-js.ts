import { defineTool, section } from "@earendil-works/pi-durable";
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSWASMModule,
} from "quickjs-emscripten-core";
import { Type } from "typebox";

export const JS_GUIDE =
  "When counting, summing, filtering, deduplicating, sorting, rounding or comparing dates across more than ~10 values, always call js first, even if it looks easy. Never calculate mentally. Copy only the data rows verbatim into code. Never retype or summarize values. Before answering, check the requested format (total vs. list, field order, decimal places) and verify that division, rounding and remainder rules were applied exactly as written. Return the code’s result, never an estimate.";

const LIMIT = 16 * 1024;
const WARNING = "\n[output truncated at 16 KiB]";
const MEMORY = 32 * 1024 * 1024;
const TIMEOUT_MS = 3000;

// Loaded once on first use; a failed load is retried on the next call.
let engine: Promise<QuickJSWASMModule> | undefined;
function loadEngine() {
  return (engine ??= newQuickJSWASMModuleFromVariant(
    import("@jitl/quickjs-wasmfile-release-sync"),
  ).catch((error: unknown) => {
    engine = undefined;
    throw error;
  }));
}

// Runs inside the guest: console.log collects bounded text and the returned
// function appends the last value or error. Only one string crosses back.
const SETUP = `(() => {
  let out = "";
  const stringify = JSON.stringify, str = String;
  const slice = Function.call.bind(String.prototype.slice);
  const format = (x) => {
    if (typeof x === "object" && x !== null) {
      try { return stringify(x) ?? str(x); } catch {}
    }
    return str(x);
  };
  const log = (...args) => {
    if (out.length <= ${LIMIT + 1})
      out += slice(args.map(format).join(" ") + "\\n", 0, ${LIMIT + 2} - out.length);
  };
  globalThis.console = { log };
  return (value, failed) => {
    if (failed || value !== undefined) log(failed ? str(value) : value);
    return slice(out, 0, -1);
  };
})()`;

function truncate(text: string) {
  const bytes = Buffer.from(text);
  if (bytes.length <= LIMIT) return text;
  let end = LIMIT - Buffer.byteLength(WARNING);
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString("utf8", 0, end) + WARNING;
}

/** Evaluates `code` in a fresh QuickJS context with no host APIs. */
export async function runJS(code: string) {
  using vm = (await loadEngine()).newContext();
  vm.runtime.setMemoryLimit(MEMORY);
  vm.runtime.setMaxStackSize(512 * 1024);
  const deadline = performance.now() + TIMEOUT_MS;
  vm.runtime.setInterruptHandler(() => performance.now() >= deadline);
  using finish = vm.evalCode(SETUP).unwrap();
  using result = vm.evalCode(code, "js", { type: "global" });
  if (performance.now() >= deadline)
    return { text: "Time limit exceeded (3 s)", isError: true };
  if (vm.runtime.hasPendingJob())
    return { text: "Async code and import are unavailable", isError: true };
  const isError = !!result.error;
  using output = vm.callFunction(
    finish,
    vm.undefined,
    result.error ?? result.value,
    isError ? vm.true : vm.false,
  );
  if (output.error)
    return { text: "Could not format the result", isError: true };
  return { text: truncate(vm.getString(output.value)), isError };
}

export function createVirtualJS() {
  return {
    sections: [section("js-guide", () => JS_GUIDE, { tag: false })],
    tools: [
      defineTool({
        name: "js",
        description:
          "JavaScript (QuickJS) com Date, sem internet nem arquivos. Use sempre que a resposta depender de contar, somar, filtrar, comparar datas ou calcular sobre mais de ~10 valores. Copie apenas as linhas de dados (sem instruções nem cabeçalhos) para uma template string (`...`) no código e calcule em JS. Retorna console.log e a última expressão. Cada chamada começa do zero.",
        parameters: Type.Object({ code: Type.String({ minLength: 1 }) }),
        // Pure computation with no side effects: rerunning gives the same result.
        replay: "safe",
        execute: async ({ code }) => {
          const { text, isError } = await runJS(code);
          return { output: [{ type: "text" as const, text }], isError };
        },
      }),
    ],
  };
}
