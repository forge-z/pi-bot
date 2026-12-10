import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { performance } from "node:perf_hooks";
import {
  extractDocument,
  documentTurn,
  extractableVerdict,
  MAX_EXTRACT_ENTRIES,
  OFFICE_DOCUMENT_MAX_BYTES,
  PDF_DOCUMENT_MAX_BYTES,
} from "../src/document-extract.js";
import { MAX_TEXT_DOCUMENT_CHARS } from "../src/text-document.js";

// ------------------------------------------------------------ zip fixtures

type ZipFixtureEntry = {
  name: string;
  data: Buffer;
  compress?: boolean;
};

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++)
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(data: Buffer) {
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Smallest ZIP writer the extractor needs: no zip64, comments or data descriptors. */
function zipFixture(entries: ZipFixtureEntry[]) {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const compress = entry.compress !== false;
    const compressed = compress ? deflateRawSync(entry.data) : entry.data;
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(compress ? 8 : 0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(compress ? 8 : 0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralStart = offset;
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(centralStart, 16);
  end.writeUInt16LE(0, 20);
  return new Uint8Array(Buffer.concat([...locals, central, end]));
}

function xmlEscape(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function docxFixture(paragraphs: string[]) {
  const body = paragraphs
    .map(
      (paragraph) => `<w:p><w:r><w:t>${xmlEscape(paragraph)}</w:t></w:r></w:p>`,
    )
    .join("");
  return zipFixture([
    {
      name: "word/document.xml",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
      ),
    },
  ]);
}

function xlsxFixture() {
  return zipFixture([
    {
      name: "xl/workbook.xml",
      data: Buffer.from(
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Dados" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      ),
    },
    {
      name: "xl/sharedStrings.xml",
      data: Buffer.from(
        `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Nome</t></si><si><r><t>São</t></r><r><t> Paulo</t></r></si></sst>`,
      ),
    },
    {
      name: "xl/worksheets/sheet1.xml",
      data: Buffer.from(
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2"><v>42</v></c><c r="B2" t="inlineStr"><is><t>texto inline</t></is></c></row></sheetData></worksheet>`,
      ),
    },
  ]);
}

function pptxFixture() {
  const slide = (text: string) =>
    Buffer.from(
      `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${xmlEscape(text)}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    );
  return zipFixture([
    { name: "ppt/slides/slide1.xml", data: slide("Primeiro slide") },
    { name: "ppt/slides/slide2.xml", data: slide("Segundo slide") },
  ]);
}

// ------------------------------------------------------------ pdf fixtures

/** Valid one-page PDF with an uncompressed content stream and Helvetica. */
function pdfFixture(contentStream: string) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(contentStream)} >>\nstream\n${contentStream}\nendstream`,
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

const pdfText = () =>
  pdfFixture("BT /F1 24 Tf 72 720 Td (Hello PDF attachment) Tj ET");

function office(result: Awaited<ReturnType<typeof extractDocument>>) {
  if (!result.ok) assert.fail(result.error);
  return result;
}

// ---------------------------------------------------------------- verdicts

test("extractableVerdict recognizes PDF and Office by extension and mime", () => {
  for (const [info, kind, maxBytes] of [
    [{ fileName: "contrato.pdf" }, "pdf", PDF_DOCUMENT_MAX_BYTES],
    [
      { fileName: "sem-nome", mimeType: "application/pdf" },
      "pdf",
      PDF_DOCUMENT_MAX_BYTES,
    ],
    [{ fileName: "documento.docx" }, "office", OFFICE_DOCUMENT_MAX_BYTES],
    [
      {
        mimeType:
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      },
      "office",
      OFFICE_DOCUMENT_MAX_BYTES,
    ],
    [{ fileName: "slides.pptx" }, "office", OFFICE_DOCUMENT_MAX_BYTES],
  ] as const) {
    const verdict = extractableVerdict(info);
    assert.deepEqual(
      verdict,
      { ok: true, kind, maxBytes },
      JSON.stringify(info),
    );
  }
  assert.equal(extractableVerdict({ fileName: "notas.txt" }).ok, false);
  assert.equal(extractableVerdict({}).ok, false);
});

test("a binary mime type does not hide an Office extension", async () => {
  const verdict = extractableVerdict({
    fileName: "planilha.xlsx",
    mimeType: "application/octet-stream",
  });
  assert.deepEqual(verdict, {
    ok: true,
    kind: "office",
    maxBytes: OFFICE_DOCUMENT_MAX_BYTES,
  });
  const result = office(
    await extractDocument(xlsxFixture(), {
      fileName: "planilha.xlsx",
      mimeType: "application/octet-stream",
    }),
  );
  assert.match(result.text, /texto inline/);
});

// ------------------------------------------------------------------- office

test("docx extracts two paragraphs and keeps accents", async () => {
  const result = office(
    await extractDocument(
      docxFixture(["Primeiro parágrafo", "Segundo àçento"]),
      {
        fileName: "documento.docx",
      },
    ),
  );
  assert.equal(result.text, "Primeiro parágrafo\nSegundo àçento");
  assert.equal(result.truncated, false);
  assert.equal(result.chars, result.text.length);
});

test("xlsx resolves sharedStrings and inlineStr, one tab-separated line per row", async () => {
  const result = office(
    await extractDocument(xlsxFixture(), { fileName: "planilha.xlsx" }),
  );
  assert.match(result.text, /^Planilha: Dados\n/);
  assert.match(result.text, /Nome\tSão Paulo\n/);
  assert.match(result.text, /42\ttexto inline(?:\n|$)/);
});

test("pptx extracts slide text with one line break per slide", async () => {
  const result = office(
    await extractDocument(pptxFixture(), { fileName: "slides.pptx" }),
  );
  assert.equal(result.text, "Primeiro slide\nSegundo slide");
});

test("office output stops at the shared character ceiling", async () => {
  let state = 123456789;
  const alphabet =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const long = Array.from({ length: MAX_TEXT_DOCUMENT_CHARS + 25 }, () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return alphabet[state % alphabet.length];
  }).join("");
  const result = office(
    await extractDocument(docxFixture([long]), { fileName: "longo.docx" }),
  );
  assert.equal(result.truncated, true);
  assert.equal(result.text.length, MAX_TEXT_DOCUMENT_CHARS);
  assert.equal(result.chars, long.length);
});

// --------------------------------------------------------------------- pdf

test("PDF with a text layer extracts the expected text", async () => {
  const result = office(
    await extractDocument(pdfText(), {
      fileName: "documento.pdf",
      mimeType: "application/pdf",
    }),
  );
  assert.match(result.text, /Hello PDF attachment/);
  assert.equal(result.truncated, false);
});

test("PDF without a text layer is refused as scanned, never as empty success", async () => {
  const result = await extractDocument(pdfFixture(""), {
    fileName: "digitalizado.pdf",
    mimeType: "application/pdf",
  });
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.match(result.error, /imagem digitalizada/);
  assert.match(result.error, /prints/);
  assert.match(result.error, /texto/);
});

// --------------------------------------------------------------- zip limits

test("a zip bomb is refused inside the extraction timeout", async () => {
  const bomb = zipFixture([
    {
      name: "word/document.xml",
      data: Buffer.alloc(50 * 1024 * 1024),
    },
  ]);
  const started = performance.now();
  const result = await extractDocument(bomb, { fileName: "bomba.docx" });
  const elapsed = performance.now() - started;
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.match(result.error, /limite de segurança/);
  assert.ok(elapsed < 10_000, `took ${elapsed}ms`);
});

test("a ZIP with more than MAX_EXTRACT_ENTRIES entries is refused", async () => {
  const crowded = zipFixture(
    Array.from({ length: MAX_EXTRACT_ENTRIES + 1 }, (_, index) => ({
      name: `extra/arquivo-${index}.txt`,
      data: Buffer.from("x"),
    })),
  );
  const result = await extractDocument(crowded, { fileName: "doc.docx" });
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.match(result.error, /partes demais/);
});

test("attachments over each type ceiling are refused before extraction", async () => {
  const pdf = await extractDocument(
    new Uint8Array(PDF_DOCUMENT_MAX_BYTES + 1),
    { fileName: "grande.pdf" },
  );
  assert.equal(pdf.ok, false);
  assert.ok(!pdf.ok);
  assert.match(pdf.error, /10 MiB/);
  const officeResult = await extractDocument(
    new Uint8Array(OFFICE_DOCUMENT_MAX_BYTES + 1),
    { fileName: "grande.xlsx" },
  );
  assert.equal(officeResult.ok, false);
  assert.ok(!officeResult.ok);
  assert.match(officeResult.error, /1 MiB/);
});

// ---------------------------------------------------------------- turn text

test("documentTurn mirrors the text document header, caption and budget notice", async () => {
  const data = docxFixture(["abcde".repeat(100)]);
  const turn = await documentTurn("documento.docx", "leia isto", data, 180);
  assert.equal(typeof turn, "string");
  assert.match(
    turn,
    /^\[document · \{"origin":"document","file":"documento\.docx","bytes":\d+,"chars":500\}\]\nleia isto\n\[aviso: conteúdo truncado; mantidos os primeiros \d+ de 500 caracteres\]\n/,
  );
  assert.ok(turn.length <= 180, `${turn.length} > 180`);
});

test("xlsx cells with out-of-range column references fail cleanly without exhausting memory", async () => {
  const crafted = zipFixture([
    {
      name: "xl/workbook.xml",
      data: Buffer.from(
        '<?xml version="1.0"?><workbook><sheets><sheet name="S1" sheetId="1"/></sheets></workbook>',
        "utf8",
      ),
    },
    {
      name: "xl/worksheets/sheet1.xml",
      data: Buffer.from(
        '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="ZZZZ1" t="inlineStr"><is><t>boom</t></is></c></row></sheetData></worksheet>',
        "utf8",
      ),
    },
  ]);
  const started = performance.now();
  const result = await extractDocument(crafted, { fileName: "crafted.xlsx" });
  const elapsed = performance.now() - started;
  assert.equal(result.ok, false);
  assert.ok(elapsed < 4000, `Expected fast refusal, took ${elapsed}ms`);
});
