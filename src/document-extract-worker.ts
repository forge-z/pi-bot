/** Heavy document extraction. Imported only by worker_threads, never by the daemon path. */
import { parentPort, workerData } from "node:worker_threads";
import { createInflateRaw } from "node:zlib";
import {
  DOCUMENT_EXTRACTION_FAILED,
  DOCUMENT_OFFICE_INVALID,
  DOCUMENT_OFFICE_TOO_MANY_ENTRIES,
  DOCUMENT_OFFICE_UNSAFE,
  MAX_EXTRACT_ENTRIES,
  MAX_EXTRACT_RATIO,
  MAX_UNCOMPRESSED_BYTES,
  PDF_DOCUMENT_SCANNED,
  type ExtractedDocument,
} from "./document-extract.js";
import { MAX_TEXT_DOCUMENT_CHARS } from "./text-document.js";

type WorkerInput = {
  data: Uint8Array;
  target: { kind: "pdf" | "office" };
};
type PartResult = { ok: true; data: Buffer } | { ok: false; error: string };
type XmlResult = { ok: true; xml: string } | { ok: false; error: string };

type OfficePart = {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  dataOffset: number;
};

const textDecoder = new TextDecoder("utf-8", { fatal: true });

/** The first `max` code units, never ending on half of a surrogate pair. */
function keep(text: string, max: number) {
  if (text.length <= max) return text;
  let cut = Math.max(0, Math.floor(max));
  const last = text.charCodeAt(cut - 1);
  if (cut > 0 && last >= 0xd800 && last <= 0xdbff) cut--;
  return text.slice(0, cut);
}

class TextCollector {
  private pieces: string[] = [];
  private kept = 0;
  chars = 0;
  truncated = false;

  add(text: string) {
    this.chars += text.length;
    if (this.truncated) return;
    const remaining = Math.max(0, MAX_TEXT_DOCUMENT_CHARS - this.kept);
    if (text.length <= remaining) {
      this.pieces.push(text);
      this.kept += text.length;
      return;
    }
    this.pieces.push(keep(text, remaining));
    this.kept += remaining;
    this.truncated = true;
  }

  get full() {
    return this.truncated || this.kept >= MAX_TEXT_DOCUMENT_CHARS;
  }

  text() {
    return this.pieces.join("");
  }
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeEntities(text: string) {
  return text.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (entity, body: string) => {
      if (body === "amp") return "&";
      if (body === "lt") return "<";
      if (body === "gt") return ">";
      if (body === "quot") return '"';
      if (body === "apos") return "'";
      const hex = body.startsWith("#x");
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      return code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : entity;
    },
  );
}

function stripTags(xml: string) {
  return xml
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^<>]*>/g, "");
}

type XmlElement = { open: string; inner: string };

/**
 * Non-nesting elements with one exact prefixed name. OOXML text parts do not
 * nest w:p, row, c, si or a:p inside themselves, and this deliberately small
 * scanner never expands external entities.
 */
function* xmlElements(xml: string, name: string): Generator<XmlElement> {
  const escaped = escapeRegExp(name);
  const openings = new RegExp(`<${escaped}(?:\\s[^<>]*)?(?:\\/>|>)`, "g");
  const close = `</${name}>`;
  for (;;) {
    const match = openings.exec(xml);
    if (!match) return;
    const open = match[0];
    if (open.endsWith("/>")) {
      yield { open, inner: "" };
      continue;
    }
    const end = xml.indexOf(close, openings.lastIndex);
    if (end < 0) return;
    yield { open, inner: xml.slice(openings.lastIndex, end) };
    openings.lastIndex = end + close.length;
  }
}

function attributeValue(tag: string, name: string) {
  const match = new RegExp(
    `(?:^|\\s)${escapeRegExp(name)}\\s*=\\s*(["'])([\\s\\S]*?)\\1`,
  ).exec(tag);
  return match?.[2] === undefined ? undefined : decodeEntities(match[2]);
}

function textOfTag(xml: string, name: string) {
  const pieces: string[] = [];
  for (const element of xmlElements(xml, name))
    pieces.push(decodeEntities(stripTags(element.inner)));
  return pieces.join("");
}

function numericPart(name: string, prefix: string) {
  const match = new RegExp(`^${escapeRegExp(prefix)}(\\d+)\\.xml$`).exec(name);
  return match ? Number(match[1]) : Number.POSITIVE_INFINITY;
}

function acceptedOfficePart(name: string) {
  if (name.includes("/media/")) return false;
  return (
    name === "word/document.xml" ||
    name === "xl/workbook.xml" ||
    name === "xl/sharedStrings.xml" ||
    /^xl\/worksheets\/sheet\d+\.xml$/.test(name) ||
    /^ppt\/slides\/slide\d+\.xml$/.test(name)
  );
}

function findEndOfCentralDirectory(data: Buffer) {
  const earliest = Math.max(0, data.length - 22 - 0xffff);
  for (let offset = data.length - 22; offset >= earliest; offset--)
    if (data.readUInt32LE(offset) === 0x06054b50) return offset;
  return -1;
}

/** Reads the central directory and keeps only the OOXML parts this extractor accepts. */
function readOfficeParts(
  data: Buffer,
): { ok: true; parts: OfficePart[] } | { ok: false; error: string } {
  const end = findEndOfCentralDirectory(data);
  if (end < 0 || end + 22 > data.length)
    return { ok: false, error: DOCUMENT_OFFICE_INVALID };
  const disk = data.readUInt16LE(end + 4);
  const centralDisk = data.readUInt16LE(end + 6);
  const diskEntries = data.readUInt16LE(end + 8);
  const entries = data.readUInt16LE(end + 10);
  const centralSize = data.readUInt32LE(end + 12);
  const centralOffset = data.readUInt32LE(end + 16);
  if (
    disk !== 0 ||
    centralDisk !== 0 ||
    diskEntries !== entries ||
    entries === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff ||
    centralOffset + centralSize > data.length
  )
    return { ok: false, error: DOCUMENT_OFFICE_INVALID };
  if (entries > MAX_EXTRACT_ENTRIES)
    return { ok: false, error: DOCUMENT_OFFICE_TOO_MANY_ENTRIES };

  const parts: OfficePart[] = [];
  const names = new Set<string>();
  let offset = centralOffset;
  for (let index = 0; index < entries; index++) {
    if (offset + 46 > data.length || data.readUInt32LE(offset) !== 0x02014b50)
      return { ok: false, error: DOCUMENT_OFFICE_INVALID };
    const flags = data.readUInt16LE(offset + 8);
    const method = data.readUInt16LE(offset + 10);
    const compressedSize = data.readUInt32LE(offset + 20);
    const uncompressedSize = data.readUInt32LE(offset + 24);
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const localOffset = data.readUInt32LE(offset + 42);
    if (offset + 46 + nameLength > data.length)
      return { ok: false, error: DOCUMENT_OFFICE_INVALID };
    const name = data
      .subarray(offset + 46, offset + 46 + nameLength)
      .toString("utf8");
    offset += 46 + nameLength + extraLength + commentLength;
    if (!acceptedOfficePart(name)) continue;
    if (names.has(name)) return { ok: false, error: DOCUMENT_OFFICE_INVALID };
    names.add(name);
    if (
      (flags & 1) !== 0 ||
      (method !== 0 && method !== 8) ||
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset + 30 > data.length ||
      data.readUInt32LE(localOffset) !== 0x04034b50
    )
      return { ok: false, error: DOCUMENT_OFFICE_INVALID };
    const localNameLength = data.readUInt16LE(localOffset + 26);
    const localExtraLength = data.readUInt16LE(localOffset + 28);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    if (
      dataOffset > data.length ||
      dataOffset + compressedSize > data.length ||
      uncompressedSize > MAX_UNCOMPRESSED_BYTES ||
      uncompressedSize > compressedSize * MAX_EXTRACT_RATIO
    )
      return {
        ok: false,
        error:
          uncompressedSize > MAX_UNCOMPRESSED_BYTES ||
          uncompressedSize > compressedSize * MAX_EXTRACT_RATIO
            ? DOCUMENT_OFFICE_UNSAFE
            : DOCUMENT_OFFICE_INVALID,
      };
    parts.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      dataOffset,
    });
  }
  return { ok: true, parts };
}

function ratioExceeded(uncompressed: number, compressed: number) {
  return uncompressed > compressed * MAX_EXTRACT_RATIO;
}

/** Inflates one entry while it is being read; either ceiling aborts the stream. */
async function inflateDeflatedPart(
  input: Buffer,
  part: OfficePart,
  total: { bytes: number },
): Promise<PartResult> {
  return new Promise((resolve) => {
    const inflater = createInflateRaw();
    const chunks: Buffer[] = [];
    let uncompressed = 0;
    let settled = false;
    const finish = (result: PartResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    inflater.on("data", (chunk: Buffer) => {
      uncompressed += chunk.length;
      total.bytes += chunk.length;
      if (
        total.bytes > MAX_UNCOMPRESSED_BYTES ||
        ratioExceeded(uncompressed, part.compressedSize)
      ) {
        inflater.destroy();
        finish({ ok: false, error: DOCUMENT_OFFICE_UNSAFE });
        return;
      }
      chunks.push(chunk);
    });
    inflater.once("error", () =>
      finish({ ok: false, error: DOCUMENT_OFFICE_INVALID }),
    );
    inflater.once("end", () => {
      if (uncompressed !== part.uncompressedSize)
        finish({ ok: false, error: DOCUMENT_OFFICE_INVALID });
      else finish({ ok: true, data: Buffer.concat(chunks) });
    });
    inflater.end(input);
  });
}

async function readOfficePart(
  zip: Buffer,
  part: OfficePart,
  total: { bytes: number },
): Promise<PartResult> {
  if (
    total.bytes + part.uncompressedSize > MAX_UNCOMPRESSED_BYTES ||
    ratioExceeded(part.uncompressedSize, part.compressedSize)
  )
    return { ok: false, error: DOCUMENT_OFFICE_UNSAFE };
  const input = zip.subarray(
    part.dataOffset,
    part.dataOffset + part.compressedSize,
  );
  if (part.method === 0) {
    total.bytes += input.length;
    if (input.length !== part.uncompressedSize)
      return { ok: false, error: DOCUMENT_OFFICE_INVALID };
    return { ok: true, data: Buffer.from(input) };
  }
  return inflateDeflatedPart(input, part, total);
}

async function readXmlPart(
  zip: Buffer,
  part: OfficePart,
  total: { bytes: number },
): Promise<XmlResult> {
  const inflated = await readOfficePart(zip, part, total);
  if (!inflated.ok) return inflated;
  try {
    return { ok: true, xml: textDecoder.decode(inflated.data) };
  } catch {
    return { ok: false, error: DOCUMENT_OFFICE_INVALID };
  }
}

function docxText(xml: string) {
  const paragraphs: string[] = [];
  for (const paragraph of xmlElements(xml, "w:p"))
    paragraphs.push(textOfTag(paragraph.inner, "w:t"));
  return paragraphs.join("\n");
}

function workbookSheetNames(xml: string) {
  const names: string[] = [];
  for (const sheet of xmlElements(xml, "sheet")) {
    const name = attributeValue(sheet.open, "name");
    if (name !== undefined) names.push(name);
  }
  return names;
}

function sharedStrings(xml: string) {
  const values: string[] = [];
  for (const item of xmlElements(xml, "si"))
    values.push(textOfTag(item.inner, "t"));
  return values;
}

function columnIndex(reference: string | undefined) {
  const letters = /^([A-Za-z]+)/.exec(reference ?? "")?.[1];
  if (!letters) return undefined;
  let value = 0;
  for (const letter of letters.toUpperCase())
    value = value * 26 + letter.charCodeAt(0) - 64;
  return value - 1;
}

/** Excel's OOXML worksheet limit (A..XFD). Rejects crafted sparse-array bombs. */
const MAX_XLSX_COLUMNS = 16_384;

function sheetRows(xml: string, strings: string[]) {
  const rows: string[] = [];
  for (const row of xmlElements(xml, "row")) {
    const fields: string[] = [];
    let nextColumn = 0;
    for (const cell of xmlElements(row.inner, "c")) {
      const type = attributeValue(cell.open, "t");
      let value = "";
      if (type === "s") {
        const index = Number.parseInt(textOfTag(cell.inner, "v"), 10);
        value = Number.isInteger(index) ? (strings[index] ?? "") : "";
      } else if (type === "inlineStr") value = textOfTag(cell.inner, "t");
      else value = textOfTag(cell.inner, "v");
      const column = columnIndex(attributeValue(cell.open, "r")) ?? nextColumn;
      if (column >= MAX_XLSX_COLUMNS)
        throw new Error("xlsx column index exceeds worksheet limit");
      while (fields.length < column) fields.push("");
      fields[column] = value;
      nextColumn = column + 1;
    }
    while (fields.length && fields.at(-1) === "") fields.pop();
    rows.push(fields.join("\t"));
  }
  return rows;
}

function slideText(xml: string) {
  const paragraphs: string[] = [];
  for (const paragraph of xmlElements(xml, "a:p")) {
    const text = textOfTag(paragraph.inner, "a:t");
    if (text) paragraphs.push(text);
  }
  return paragraphs.length ? paragraphs.join("\n") : textOfTag(xml, "a:t");
}

function officeFormat(parts: OfficePart[]) {
  const names = new Set(parts.map((part) => part.name));
  if (names.has("word/document.xml")) return "docx";
  if (
    names.has("xl/workbook.xml") ||
    parts.some((part) => part.name.startsWith("xl/worksheets/"))
  )
    return "xlsx";
  if (parts.some((part) => part.name.startsWith("ppt/slides/"))) return "pptx";
  return undefined;
}

async function extractOffice(data: Uint8Array): Promise<ExtractedDocument> {
  const zip = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const read = readOfficeParts(zip);
  if (!read.ok) return { ok: false, error: read.error };
  const format = officeFormat(read.parts);
  if (!format) return { ok: false, error: DOCUMENT_OFFICE_INVALID };
  const byName = new Map(read.parts.map((part) => [part.name, part]));
  const total = { bytes: 0 };
  const output = new TextCollector();
  let stoppedAtLimit = false;

  if (format === "docx") {
    const part = byName.get("word/document.xml")!;
    const xml = await readXmlPart(zip, part, total);
    if (!xml.ok) return { ok: false, error: xml.error };
    output.add(docxText(xml.xml));
  } else if (format === "xlsx") {
    const workbookPart = byName.get("xl/workbook.xml");
    if (!workbookPart) return { ok: false, error: DOCUMENT_OFFICE_INVALID };
    const workbook = await readXmlPart(zip, workbookPart, total);
    if (!workbook.ok) return { ok: false, error: workbook.error };
    const names = workbookSheetNames(workbook.xml);
    let strings: string[] = [];
    const stringsPart = byName.get("xl/sharedStrings.xml");
    if (stringsPart) {
      const shared = await readXmlPart(zip, stringsPart, total);
      if (!shared.ok) return { ok: false, error: shared.error };
      strings = sharedStrings(shared.xml);
    }
    const sheets = read.parts
      .filter((part) => part.name.startsWith("xl/worksheets/"))
      .sort(
        (a, b) =>
          numericPart(a.name, "xl/worksheets/sheet") -
          numericPart(b.name, "xl/worksheets/sheet"),
      );
    for (const [index, part] of sheets.entries()) {
      if (output.full) {
        stoppedAtLimit = true;
        break;
      }
      const xml = await readXmlPart(zip, part, total);
      if (!xml.ok) return { ok: false, error: xml.error };
      const name = names[index] ?? `Planilha ${index + 1}`;
      output.add(
        [`Planilha: ${name}`, ...sheetRows(xml.xml, strings)].join("\n"),
      );
      if (index + 1 < sheets.length) output.add("\n");
    }
  } else {
    const slides = read.parts
      .filter((part) => part.name.startsWith("ppt/slides/"))
      .sort(
        (a, b) =>
          numericPart(a.name, "ppt/slides/slide") -
          numericPart(b.name, "ppt/slides/slide"),
      );
    if (!slides.length) return { ok: false, error: DOCUMENT_OFFICE_INVALID };
    for (const [index, part] of slides.entries()) {
      if (output.full) {
        stoppedAtLimit = true;
        break;
      }
      const xml = await readXmlPart(zip, part, total);
      if (!xml.ok) return { ok: false, error: xml.error };
      output.add(slideText(xml.xml));
      if (index + 1 < slides.length) output.add("\n");
    }
  }

  const text = output.text();
  return {
    ok: true,
    text,
    bytes: data.byteLength,
    chars: output.chars,
    truncated: output.truncated || stoppedAtLimit,
  };
}

async function extractPdf(data: Uint8Array): Promise<ExtractedDocument> {
  try {
    // unpdf ships a serverless PDF.js build, so no DOM global or native canvas is needed.
    const { getDocumentProxy, extractText } = await import("unpdf");
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const document = await getDocumentProxy(copy, { maxImageSize: 16_777_216 });
    const extracted = await extractText(document, { mergePages: true });
    const full = extracted.text;
    if (!full.trim()) return { ok: false, error: PDF_DOCUMENT_SCANNED };
    const text = keep(full, MAX_TEXT_DOCUMENT_CHARS);
    return {
      ok: true,
      text,
      bytes: data.byteLength,
      chars: full.length,
      truncated: text.length < full.length,
    };
  } catch {
    return { ok: false, error: DOCUMENT_EXTRACTION_FAILED };
  }
}

async function extract(input: WorkerInput): Promise<ExtractedDocument> {
  try {
    return input.target.kind === "pdf"
      ? await extractPdf(input.data)
      : await extractOffice(input.data);
  } catch {
    return { ok: false, error: DOCUMENT_EXTRACTION_FAILED };
  }
}

const result = await extract(workerData as WorkerInput);
parentPort?.postMessage(result);
