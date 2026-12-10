/**
 * PDF and Office documents sent as attachments. This module stays small in the
 * daemon: the parsers run in document-extract-worker.ts, inside one bounded
 * worker thread per document.
 */
import { Worker } from "node:worker_threads";
import { originHeader } from "./channel.js";

/** PDFs often carry embedded fonts and images, so their ceiling is higher than Office XML. */
export const PDF_DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
/** Office Open XML files are ZIP containers; one MiB compressed is ample for chat. */
export const OFFICE_DOCUMENT_MAX_BYTES = 1024 * 1024;
/** Central-directory entries read before the container is refused. */
export const MAX_EXTRACT_ENTRIES = 200;
/** Sum of the uncompressed accepted Office parts. */
export const MAX_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;
/** Per-entry uncompressed:compressed ratio accepted before the inflate is aborted. */
export const MAX_EXTRACT_RATIO = 100;
/** One hostile or pathological document can never occupy the daemon for longer. */
const DOCUMENT_EXTRACT_TIMEOUT_MS = 10_000;

export const PDF_DOCUMENT_TOO_LARGE =
  "the PDF is over the 10 MiB (10485760 bytes) limit";
export const OFFICE_DOCUMENT_TOO_LARGE =
  "the Office document is over the 1 MiB (1048576 bytes) limit";
export const PDF_DOCUMENT_SCANNED =
  "this PDF looks like a scanned image and has no text for me to read; please send screenshots of the pages or the text";
export const DOCUMENT_EXTRACTION_FAILED =
  "I could not extract the text of this document";
const DOCUMENT_EXTRACTION_TIMEOUT =
  "extracting the text of this document timed out";
export const DOCUMENT_OFFICE_INVALID =
  "I could not read the structure of this Office document";
export const DOCUMENT_OFFICE_TOO_MANY_ENTRIES =
  "the Office document has too many parts for me to read safely";
export const DOCUMENT_OFFICE_UNSAFE =
  "the Office document expands beyond the safety limit";
const DOCUMENT_UNSUPPORTED =
  "the file is neither a PDF nor a readable Office document";

type ExtractableDocumentInfo = {
  fileName?: string;
  mimeType?: string;
};
type ExtractableDocumentVerdict =
  | {
      ok: true;
      kind: "pdf" | "office";
      maxBytes: number;
    }
  | { ok: false };

export type ExtractedDocument =
  | {
      ok: true;
      /** The kept text, at most MAX_TEXT_DOCUMENT_CHARS long. */
      text: string;
      bytes: number;
      /** Length of the extracted text before truncation, when it is fully known. */
      chars: number;
      truncated: boolean;
    }
  | { ok: false; error: string };

type ExtractionTarget = { kind: "pdf" | "office" };

const OFFICE_EXTENSIONS = new Set(["docx", "xlsx", "pptx"]);
const OFFICE_MIME = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

function mimeOf(value?: string) {
  return value?.split(";")[0]?.trim().toLowerCase() || undefined;
}
function extensionOf(name?: string) {
  const match = /\.([^./\\]+)$/.exec(name ?? "");
  return match?.[1].toLowerCase();
}

/**
 * Whether the attachment is a PDF or an OOXML Office document. A specific mime
 * type wins; a generic binary mime such as application/octet-stream does not
 * hide a meaningful extension, because Office files are themselves binary ZIPs.
 */
export function extractableVerdict(
  info: ExtractableDocumentInfo,
): ExtractableDocumentVerdict {
  const mime = mimeOf(info.mimeType);
  const extension = extensionOf(info.fileName);
  if (
    mime === "application/pdf" ||
    (!mime?.startsWith("image/") && extension === "pdf")
  )
    return { ok: true, kind: "pdf", maxBytes: PDF_DOCUMENT_MAX_BYTES };
  if (
    (mime && OFFICE_MIME.has(mime)) ||
    (!mime?.startsWith("image/") &&
      !!extension &&
      OFFICE_EXTENSIONS.has(extension))
  )
    return { ok: true, kind: "office", maxBytes: OFFICE_DOCUMENT_MAX_BYTES };
  return { ok: false };
}

function startsWithPdf(data: Uint8Array) {
  return (
    data.byteLength >= 5 &&
    data[0] === 0x25 &&
    data[1] === 0x50 &&
    data[2] === 0x44 &&
    data[3] === 0x46 &&
    data[4] === 0x2d
  );
}
function startsWithZip(data: Uint8Array) {
  return (
    data.byteLength >= 4 &&
    data[0] === 0x50 &&
    data[1] === 0x4b &&
    (data[2] === 0x03 || data[2] === 0x05 || data[2] === 0x07) &&
    data[3] === data[2] + 1
  );
}

/**
 * Metadata decides routing. The byte signature is only a fallback for direct
 * documentTurn calls, whose public signature has no mime type parameter.
 */
function targetOf(
  data: Uint8Array,
  info: ExtractableDocumentInfo,
): (ExtractionTarget & { maxBytes: number }) | undefined {
  const verdict = extractableVerdict(info);
  if (verdict.ok) return verdict;
  if (startsWithPdf(data))
    return { kind: "pdf", maxBytes: PDF_DOCUMENT_MAX_BYTES };
  if (startsWithZip(data))
    return { kind: "office", maxBytes: OFFICE_DOCUMENT_MAX_BYTES };
  return undefined;
}

function workerUrl() {
  const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  return new URL(`./document-extract-worker${extension}`, import.meta.url);
}

function failedExtraction(): ExtractedDocument {
  return { ok: false, error: DOCUMENT_EXTRACTION_FAILED };
}

function validWorkerResult(value: unknown): ExtractedDocument | undefined {
  if (!value || typeof value !== "object") return undefined;
  const result = value as Partial<ExtractedDocument>;
  if (result.ok === false && typeof result.error === "string")
    return { ok: false, error: result.error };
  if (
    result.ok === true &&
    typeof result.text === "string" &&
    typeof result.bytes === "number" &&
    typeof result.chars === "number" &&
    typeof result.truncated === "boolean"
  )
    return {
      ok: true,
      text: result.text,
      bytes: result.bytes,
      chars: result.chars,
      truncated: result.truncated,
    };
  return undefined;
}

/** Runs one extraction in a fresh worker, with memory and wall-clock ceilings. */
function extractInWorker(
  data: Uint8Array,
  target: ExtractionTarget,
): Promise<ExtractedDocument> {
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(workerUrl(), {
        workerData: { data, target },
        resourceLimits: { maxOldGenerationSizeMb: 96 },
      });
    } catch {
      resolve(failedExtraction());
      return;
    }
    let settled = false;
    const finish = (result: ExtractedDocument) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      void worker.terminate().catch(() => {});
      finish({ ok: false, error: DOCUMENT_EXTRACTION_TIMEOUT });
    }, DOCUMENT_EXTRACT_TIMEOUT_MS);
    worker.once("message", (message) => {
      const result = validWorkerResult(message) ?? failedExtraction();
      // A parser may keep a resource alive after posting; the one-document worker is disposable.
      void worker.terminate().catch(() => {});
      finish(result);
    });
    worker.once("error", () => finish(failedExtraction()));
    worker.once("exit", () => finish(failedExtraction()));
  });
}

/**
 * Extracts one PDF or Office document. Every failure is a typed refusal in the
 * result; this function never throws for the caller.
 */
export async function extractDocument(
  data: Uint8Array,
  info: ExtractableDocumentInfo,
): Promise<ExtractedDocument> {
  try {
    const target = targetOf(data, info);
    if (!target) return { ok: false, error: DOCUMENT_UNSUPPORTED };
    if (data.byteLength > target.maxBytes)
      return {
        ok: false,
        error:
          target.kind === "pdf"
            ? PDF_DOCUMENT_TOO_LARGE
            : OFFICE_DOCUMENT_TOO_LARGE,
      };
    return await extractInWorker(data, {
      kind: target.kind,
    });
  } catch {
    return failedExtraction();
  }
}

/** The header the model reads when a PDF or Office document could not be read. */
export function documentError(fileName: string, error: string) {
  return originHeader("document", {
    origin: "document",
    file: fileName,
    error,
  });
}

/** The first `max` code units, never ending on half of a surrogate pair. */
function keep(text: string, max: number) {
  if (text.length <= max) return text;
  let cut = Math.max(0, Math.floor(max));
  const last = text.charCodeAt(cut - 1);
  if (cut > 0 && last >= 0xd800 && last <= 0xdbff) cut--;
  return text.slice(0, cut);
}

function truncationNotice(kept: number, chars: number) {
  return `[notice: content truncated; kept the first ${kept} of ${chars} characters]`;
}

/**
 * The turn text for one extracted PDF or Office document, mirroring
 * textDocumentTurn: origin header, optional caption, truncation notice and a
 * hard cap on the complete admitted string. It never throws.
 */
export async function documentTurn(
  fileName: string,
  caption: string | undefined,
  data: Uint8Array,
  budget = Number.POSITIVE_INFINITY,
  info: ExtractableDocumentInfo = {},
) {
  try {
    const extracted = await extractDocument(data, { ...info, fileName });
    if (!extracted.ok) return documentError(fileName, extracted.error);
    const header = originHeader("document", {
      origin: "document",
      file: fileName,
      bytes: extracted.bytes,
      chars: extracted.chars,
    });
    const lead = caption ? `${header}\n${caption}\n` : `${header}\n`;
    if (!extracted.truncated && lead.length + extracted.text.length <= budget)
      return `${lead}${extracted.text}`;
    // Room for the longest notice possible: kept never has more digits than chars.
    const reserve =
      truncationNotice(extracted.chars, extracted.chars).length + 1;
    const text = keep(
      extracted.text,
      Math.max(0, budget - lead.length - reserve),
    );
    return `${lead}${truncationNotice(text.length, extracted.chars)}\n${text}`;
  } catch {
    return documentError(fileName, DOCUMENT_EXTRACTION_FAILED);
  }
}
