import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Runtime } from "../src/runtime.js";
import { McpGateway } from "../src/mcp.js";
import { Telegram, type TelegramUpdate } from "../src/telegram.js";
import { configureTelegram } from "../src/telegram-polling.js";
import { probePng } from "../src/vision.js";
import {
  decodeTextDocument,
  MAX_TEXT_DOCUMENT_BYTES,
  MAX_TEXT_DOCUMENT_CHARS,
  textDocumentVerdict,
} from "../src/text-document.js";
import { PDF_DOCUMENT_MAX_BYTES } from "../src/document-extract.js";

// ---------------------------------------------------------------- pure rules

test("allowlist accepts text documents by extension or by mime type", () => {
  for (const info of [
    { fileName: "notas.md" },
    { fileName: "NOTAS.MD", mimeType: "text/markdown" },
    { fileName: "dados.csv", mimeType: "text/csv" },
    { fileName: "config.json", mimeType: "application/json" },
    { fileName: "script.py" },
    { fileName: "fix.patch", mimeType: "text/x-diff" },
    { mimeType: "text/plain" },
    { mimeType: "text/plain; charset=utf-8" },
    { fileName: "sem-extensao", mimeType: "application/x-yaml" },
    { fileName: "feed", mimeType: "application/xml" },
  ])
    assert.deepEqual(
      textDocumentVerdict(info),
      { ok: true },
      JSON.stringify(info),
    );
});

test("allowlist refuses binary and unknown documents", () => {
  for (const info of [
    { fileName: "contrato.pdf", mimeType: "application/pdf" },
    { fileName: "contrato.pdf" },
    { fileName: "foto.png", mimeType: "image/png" },
    { fileName: "foto.png" },
    { fileName: "pacote.zip", mimeType: "application/zip" },
    {},
    { fileName: "sem-extensao" },
  ])
    assert.equal(textDocumentVerdict(info).ok, false, JSON.stringify(info));
});

test("a binary mime type wins over an allowed extension, and the refusal says so", () => {
  for (const mimeType of [
    "application/octet-stream",
    "application/pdf",
    "application/zip",
    "image/png",
    "audio/mpeg",
    "video/mp4",
  ]) {
    const verdict = textDocumentVerdict({
      fileName: "relatorio.txt",
      mimeType,
    });
    assert.equal(verdict.ok, false, mimeType);
    assert.ok(!verdict.ok && verdict.message.includes(mimeType), mimeType);
    assert.match(!verdict.ok ? verdict.message : "", /binary/);
  }
});

test("the 1 MiB ceiling accepts exactly 1048576 bytes and refuses one more", () => {
  assert.equal(MAX_TEXT_DOCUMENT_BYTES, 1048576);
  const exact = decodeTextDocument(new Uint8Array(1048576).fill(0x61));
  assert.equal(exact.ok, true);
  assert.equal(exact.ok && exact.bytes, 1048576);
  const over = decodeTextDocument(new Uint8Array(1048577).fill(0x61));
  assert.equal(over.ok, false);
  assert.match(!over.ok ? over.error : "", /1 MiB/);
});

test("invalid UTF-8 is refused as binary", () => {
  const decoded = decodeTextDocument(new Uint8Array([0xff, 0xfe, 0x00, 0x41]));
  assert.equal(decoded.ok, false);
  assert.match(
    !decoded.ok ? decoded.error : "",
    /I only read UTF-8 text files/,
  );
  assert.match(!decoded.ok ? decoded.error : "", /looks binary/);
});

test("valid UTF-8 with NUL bytes (UTF-16 without BOM) is refused as binary", () => {
  const decoded = decodeTextDocument(
    new Uint8Array(Buffer.from("o\0l\0a\0", "latin1")),
  );
  assert.equal(decoded.ok, false);
  assert.match(!decoded.ok ? decoded.error : "", /looks binary/);
});

test("a leading BOM is removed", () => {
  const decoded = decodeTextDocument(
    new Uint8Array([0xef, 0xbb, 0xbf, ...Buffer.from("olá\n")]),
  );
  assert.deepEqual(decoded, {
    ok: true,
    text: "olá\n",
    bytes: 8,
    chars: 4,
    truncated: false,
  });
});

test("content over 100 000 characters keeps the first 100 000", () => {
  assert.equal(MAX_TEXT_DOCUMENT_CHARS, 100_000);
  const source = "a".repeat(100_000) + "b".repeat(5);
  const decoded = decodeTextDocument(new Uint8Array(Buffer.from(source)));
  assert.ok(decoded.ok);
  assert.equal(decoded.truncated, true);
  assert.equal(decoded.chars, 100_005);
  assert.equal(decoded.text, "a".repeat(100_000));
  const exact = decodeTextDocument(
    new Uint8Array(Buffer.from("a".repeat(100_000))),
  );
  assert.ok(exact.ok && !exact.truncated && exact.text.length === 100_000);
});

test("truncation never splits a surrogate pair", () => {
  const source = "a".repeat(99_999) + "😀" + "z";
  const decoded = decodeTextDocument(new Uint8Array(Buffer.from(source)));
  assert.ok(decoded.ok && decoded.truncated);
  assert.equal(decoded.text, "a".repeat(99_999));
});

// ----------------------------------------------------------- telegram engine

type Download = (fileId: string) => Promise<{ data: Uint8Array }>;

async function fixture(options: { download?: Download | null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-text-doc-"));
  const models = createModels();
  models.setProvider(
    fauxProvider({ models: [{ id: "faux-1", reasoning: true }] }).provider,
  );
  const gateway = new McpGateway([
    { name: "executor", url: "http://127.0.0.1:1/mcp", mode: "direct" },
  ]);
  gateway.catalog = async () => [];
  gateway.connectionBinding = async () => gateway.credentialBinding("executor");
  const config = {
    token: "123:synthetic-test-token",
    users: ["42"],
    chats: ["-100123"],
  };
  const app = await Runtime.open({
    dir,
    gateway,
    models,
    initialize: (store: Runtime["store"]) =>
      configureTelegram(store, config, { id: 123, username: "test_bot" }),
  });
  const views: string[] = [];
  const downloads: string[] = [];
  let messageId = 500;
  let content: Uint8Array = new Uint8Array();
  const fallback: Download = async (fileId) => {
    downloads.push(fileId);
    return { data: content };
  };
  const download =
    options.download === null ? undefined : (options.download ?? fallback);
  const bot = new Telegram(
    app,
    {
      ...(download ? { downloadFile: download } : {}),
      send: async (_chat, text) => {
        views.push(text);
        return { message_id: messageId++ };
      },
      answerCallback: async () => true,
    },
    config.users,
    config.chats,
    "test_bot",
    false,
    123,
  );
  app.flushTelegramPending = () => {
    void bot.flush();
  };
  const owner = { chat: "-100123", user: "42", messageThreadId: 11 };
  let nextId = 700000;
  const receive = async (
    extra: Partial<NonNullable<TelegramUpdate["message"]>>,
  ) => {
    const id = nextId++;
    await bot.receive({
      update_id: id,
      message: {
        message_id: id,
        from: { id: 42 },
        chat: { id: -100123, type: "supergroup" },
        message_thread_id: 11,
        ...extra,
      },
    });
    await bot.flush();
  };
  /** Raw text of the newest user turn: the string the chat model reads. */
  const lastUserText = async () => {
    const id = app.telegramChats.selection(owner)!;
    const conversation = await app.conversation(id);
    const page = await conversation.entries({}, 50, undefined, context);
    const user = page.items.filter((entry) => entry.kind === "pi.user");
    const messages = user.at(-1)!.model as readonly {
      role: string;
      content: unknown;
    }[];
    const value = messages.find((m) => m.role === "user")?.content;
    return typeof value === "string" ? value : JSON.stringify(value);
  };
  return {
    app,
    bot,
    owner,
    views,
    downloads,
    receive,
    lastUserText,
    set content(value: Uint8Array) {
      content = value;
    },
    close: async () => {
      await app.mcpCalls.close();
      await bot.drain();
      await app.close();
      await gateway.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

const bytes = (text: string) => new Uint8Array(Buffer.from(text));

/** Valid one-page PDF with an uncompressed content stream and Helvetica. */
function pdfWithText(text: string) {
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1))
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(pdf, "latin1"));
}

test("a .md document becomes the turn text with a header naming file, bytes and chars", async () => {
  const f = await fixture();
  try {
    f.content = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...Buffer.from("# Título\nlinha secreta do arquivo\n"),
    ]);
    await f.receive({
      caption: "resume isso",
      document: {
        file_id: "doc-md",
        file_name: "notas.md",
        mime_type: "text/markdown",
        file_size: 38,
      },
    });
    assert.deepEqual(f.downloads, ["doc-md"]);
    const text = await f.lastUserText();
    assert.match(
      text,
      /^\[document · \{"origin":"document","file":"notas\.md","bytes":38,"chars":34\}\]\nresume isso\n# Título\nlinha secreta do arquivo\n/,
    );
    assert.ok(!text.includes("﻿"), "BOM reached the model");
    // the reply memory keeps the caption, never the file content
    const seen = f.app.store.all<{ excerpt: string }>(
      "SELECT excerpt FROM telegram_seen",
    );
    assert.ok(seen.length > 0);
    for (const row of seen)
      assert.ok(!row.excerpt.includes("linha secreta"), row.excerpt);
  } finally {
    await f.close();
  }
});

test("a document without caption or mime is read by extension and not echoed into reply memory", async () => {
  const f = await fixture();
  try {
    f.content = bytes("a,b\n1,2\n");
    await f.receive({
      document: { file_id: "doc-csv", file_name: "DADOS.CSV" },
    });
    const text = await f.lastUserText();
    assert.match(
      text,
      /^\[document · \{"origin":"document","file":"DADOS\.CSV","bytes":8,"chars":8\}\]\na,b\n1,2\n/,
    );
    for (const row of f.app.store.all<{ excerpt: string }>(
      "SELECT excerpt FROM telegram_seen",
    ))
      assert.ok(!row.excerpt.includes("1,2"), row.excerpt);
  } finally {
    await f.close();
  }
});

test("a declared size over 1 MiB is refused before any download", async () => {
  const f = await fixture();
  try {
    await f.receive({
      document: {
        file_id: "doc-big",
        file_name: "grande.log",
        mime_type: "text/plain",
        file_size: 1048577,
      },
    });
    assert.deepEqual(f.downloads, []);
    const text = await f.lastUserText();
    assert.match(
      text,
      /^\[document · \{"origin":"document","file":"grande\.log","error":"[^"]*1 MiB/,
    );
  } finally {
    await f.close();
  }
});

test("a downloaded body over 1 MiB is refused even without a declared size", async () => {
  const f = await fixture();
  try {
    f.content = new Uint8Array(1048577).fill(0x61);
    await f.receive({
      document: { file_id: "doc-big2", file_name: "grande.txt" },
    });
    assert.deepEqual(f.downloads, ["doc-big2"]);
    const text = await f.lastUserText();
    assert.match(text, /"error":"[^"]*1 MiB/);
    assert.ok(!text.includes("aaaa"));
  } finally {
    await f.close();
  }
});

test("invalid UTF-8 reaches the model as a refusal, not as content", async () => {
  const f = await fixture();
  try {
    f.content = new Uint8Array([0xff, 0xfe, 0x00, 0x41]);
    await f.receive({
      document: { file_id: "doc-bin", file_name: "dados.txt" },
    });
    const text = await f.lastUserText();
    assert.match(
      text,
      /^\[document · \{"origin":"document","file":"dados\.txt","error":"I only read UTF-8 text files[^"]*looks binary[^"]*"\}\]/,
    );
  } finally {
    await f.close();
  }
});

test("a file larger than one turn can hold is admitted truncated, with the notice", async () => {
  const f = await fixture();
  try {
    f.content = bytes("x".repeat(150_000));
    await f.receive({
      document: { file_id: "doc-long", file_name: "longo.txt" },
    });
    const text = await f.lastUserText();
    assert.match(
      text,
      /^\[document · \{"origin":"document","file":"longo\.txt","bytes":150000,"chars":150000\}\]\n\[notice: content truncated; kept the first \d+ of 150000 characters\]\nx/,
    );
    assert.ok(!f.views.some((view) => /Invalid message/.test(view)));
  } finally {
    await f.close();
  }
});

test("a transport without downloadFile keeps the existing cannot-download answer", async () => {
  const f = await fixture({ download: null });
  try {
    await f.receive({
      document: { file_id: "doc-x", file_name: "notas.md" },
    });
    const text = await f.lastUserText();
    assert.match(
      text,
      /^\[document · \{"origin":"document","file":"notas\.md","error":"this environment cannot download attachments"\}\]/,
    );
  } finally {
    await f.close();
  }
});

test("a failed download is admitted as an error and the transport error never leaks", async () => {
  const f = await fixture({
    download: async () => {
      throw new Error("https://api.telegram.org/file/bot123:secret/x");
    },
  });
  try {
    await f.receive({
      document: { file_id: "doc-y", file_name: "notas.md" },
    });
    const text = await f.lastUserText();
    assert.match(text, /"error":"I could not download the file"/);
    assert.ok(!text.includes("secret"));
  } finally {
    await f.close();
  }
});

test("a PDF document is downloaded and its text becomes the turn text", async () => {
  const f = await fixture();
  try {
    const pdf = pdfWithText("Hello Telegram PDF");
    f.content = pdf;
    await f.receive({
      caption: "resuma",
      document: {
        file_id: "doc-pdf",
        file_name: "contrato.pdf",
        mime_type: "application/pdf",
        file_size: pdf.byteLength,
      },
    });
    assert.deepEqual(f.downloads, ["doc-pdf"]);
    const text = await f.lastUserText();
    assert.match(
      text,
      /^\[document · \{"origin":"document","file":"contrato\.pdf","bytes":\d+,"chars":\d+\}\]\nresuma\nHello Telegram PDF/,
    );
    for (const row of f.app.store.all<{ excerpt: string }>(
      "SELECT excerpt FROM telegram_seen",
    ))
      assert.ok(!row.excerpt.includes("Hello Telegram PDF"), row.excerpt);
  } finally {
    await f.close();
  }
});

test("a declared PDF over 10 MiB is refused before any download", async () => {
  const f = await fixture();
  try {
    await f.receive({
      document: {
        file_id: "doc-pdf-big",
        file_name: "grande.pdf",
        mime_type: "application/pdf",
        file_size: PDF_DOCUMENT_MAX_BYTES + 1,
      },
    });
    assert.deepEqual(f.downloads, []);
    const text = await f.lastUserText();
    assert.match(
      text,
      /^\[document · \{"origin":"document","file":"grande\.pdf","error":"[^"]*10 MiB/,
    );
  } finally {
    await f.close();
  }
});

test("a .txt sent as application/octet-stream is refused and the answer names the binary type", async () => {
  const f = await fixture();
  try {
    await f.receive({
      document: {
        file_id: "doc-oct",
        file_name: "relatorio.txt",
        mime_type: "application/octet-stream",
      },
    });
    assert.deepEqual(f.downloads, []);
    const answer = f.views.at(-1)!;
    assert.match(answer, /application\/octet-stream/);
    assert.match(answer, /binary/);
    assert.equal(f.app.telegramChats.selection(f.owner), undefined);
  } finally {
    await f.close();
  }
});

test("other attachments (sticker) still get the refusal and are not admitted", async () => {
  const f = await fixture();
  try {
    await f.receive({ sticker: { file_id: "st-1" } } as never);
    assert.match(f.views.at(-1)!, /voice messages/);
    assert.equal(f.app.telegramChats.selection(f.owner), undefined);
  } finally {
    await f.close();
  }
});

// ------------------------------------------------- image and voice unchanged

test("an image document still takes the image path (image part, never text)", async () => {
  const f = await fixture();
  try {
    f.content = new Uint8Array(Buffer.from(probePng(), "base64"));
    await f.receive({
      caption: "o que é isso?",
      document: {
        file_id: "doc-png",
        file_name: "tela.txt",
        mime_type: "image/png",
        file_size: 2048,
      },
    });
    assert.deepEqual(f.downloads, ["doc-png"]);
    const text = await f.lastUserText();
    assert.match(text, /"type":"image"/);
    assert.match(text, /"mimeType":"image\/png"/);
    assert.match(text, /\[image · \{\\"origin\\":\\"image\\",\\"model\\":/);
    assert.doesNotMatch(text, /"origin\\?":\\?"document/);
  } finally {
    await f.close();
  }
});

test("a voice note still takes the voice path and its message is unchanged", async () => {
  const f = await fixture();
  const before = process.env.AUDIO_MODEL;
  delete process.env.AUDIO_MODEL;
  try {
    await f.receive({
      voice: {
        file_id: "voice-1",
        mime_type: "audio/ogg",
        file_size: 2048,
        duration: 3,
      },
    } as never);
    assert.deepEqual(f.downloads, []);
    const text = await f.lastUserText();
    assert.match(
      text,
      /^\[audio · \{"origin":"audio","error":"no model transcribes audio \(set AUDIO_MODEL\)"\}\]/,
    );
  } finally {
    if (before !== undefined) process.env.AUDIO_MODEL = before;
    await f.close();
  }
});
