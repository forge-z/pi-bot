/**
 * Text documents sent as attachments. Everything here is pure: no download, no
 * filesystem, no logging. The caller fetches the bytes and admits the turn text.
 */
import { originHeader } from "./channel.js";

/** Telegram documents above this are refused before and after the download. */
export const MAX_TEXT_DOCUMENT_BYTES = 1024 * 1024;
/** Characters (UTF-16 code units, as String#length counts) kept from one file. */
export const MAX_TEXT_DOCUMENT_CHARS = 100_000;

export const TEXT_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  "txt",
  "md",
  "markdown",
  "yaml",
  "yml",
  "json",
  "jsonl",
  "csv",
  "tsv",
  "log",
  "toml",
  "ini",
  "cfg",
  "conf",
  "xml",
  "html",
  "htm",
  "css",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "py",
  "sh",
  "bash",
  "zsh",
  "sql",
  "rs",
  "go",
  "java",
  "kt",
  "c",
  "h",
  "cpp",
  "hpp",
  "rb",
  "php",
  "diff",
  "patch",
]);
const TEXT_MIME = new Set([
  "application/json",
  "application/x-yaml",
  "application/xml",
]);
const BINARY_MIME =
  /^(?:application\/(?:pdf|zip|octet-stream)|image\/.+|audio\/.+|video\/.+)$/;

/** What the bot reads, for every attachment it refuses. */
export const ATTACHMENTS_READ =
  "Leio arquivos de texto (.txt, .md, .csv, .json, .py e outros), imagens (JPEG/PNG/WebP/GIF) e mensagens de voz. PDF e documentos do Office precisam de extração de texto, que ainda não faço.";
export const TEXT_DOCUMENT_UNSUPPORTED = `Anexo recebido, mas não consigo ler este tipo de arquivo. ${ATTACHMENTS_READ}`;
export const TEXT_DOCUMENT_TOO_LARGE =
  "o arquivo passa do limite de 1 MiB (1048576 bytes) para arquivos de texto";
export const TEXT_DOCUMENT_BINARY =
  "só leio arquivos de texto em UTF-8, e este arquivo parece binário";
export const TEXT_DOCUMENT_DOWNLOAD_FAILED = "não consegui baixar o arquivo";

export type TextDocumentInfo = { fileName?: string; mimeType?: string };
export type TextDocumentVerdict = { ok: true } | { ok: false; message: string };

/** Lowercase type without parameters: "Text/Plain; charset=x" -> "text/plain". */
function mimeOf(value?: string) {
  return value?.split(";")[0]?.trim().toLowerCase() || undefined;
}
function extensionOf(name?: string) {
  const match = /\.([^./\\]+)$/.exec(name ?? "");
  return match?.[1].toLowerCase();
}

/**
 * Whether a document is read as text: an allowed extension or a text mime type,
 * unless the declared mime type is binary. Decides from metadata only.
 */
export function textDocumentVerdict(
  info: TextDocumentInfo,
): TextDocumentVerdict {
  const mime = mimeOf(info.mimeType);
  const extension = extensionOf(info.fileName);
  const textExtension = !!extension && TEXT_DOCUMENT_EXTENSIONS.has(extension);
  if (mime && BINARY_MIME.test(mime)) {
    // Only a plain token is echoed back; anything odd stays generic.
    const shown = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime) ? ` (${mime})` : "";
    const despite = textExtension ? `, mesmo com a extensão .${extension}` : "";
    return {
      ok: false,
      message: `Anexo recebido, mas o tipo informado${shown} é binário, então não leio o arquivo como texto${despite}. ${ATTACHMENTS_READ}`,
    };
  }
  if (
    textExtension ||
    (mime && (mime.startsWith("text/") || TEXT_MIME.has(mime)))
  )
    return { ok: true };
  return { ok: false, message: TEXT_DOCUMENT_UNSUPPORTED };
}

export type DecodedTextDocument =
  | {
      ok: true;
      /** The kept text, BOM removed, at most `maxChars` long. */
      text: string;
      bytes: number;
      /** Length of the whole decoded file, before truncation. */
      chars: number;
      truncated: boolean;
    }
  | { ok: false; error: string };

/** Decodes strict UTF-8, drops one leading BOM and keeps at most `maxChars`. */
export function decodeTextDocument(
  data: Uint8Array,
  maxChars = MAX_TEXT_DOCUMENT_CHARS,
): DecodedTextDocument {
  if (data.byteLength > MAX_TEXT_DOCUMENT_BYTES)
    return { ok: false, error: TEXT_DOCUMENT_TOO_LARGE };
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      data,
    );
  } catch {
    return { ok: false, error: TEXT_DOCUMENT_BINARY };
  }
  // Valid UTF-8 can still be binary; NUL is the cheap tell (UTF-16 without BOM too).
  if (decoded.includes("\0")) return { ok: false, error: TEXT_DOCUMENT_BINARY };
  const full = decoded.startsWith("\uFEFF") ? decoded.slice(1) : decoded;
  const text = keep(full, maxChars);
  return {
    ok: true,
    text,
    bytes: data.byteLength,
    chars: full.length,
    truncated: text.length < full.length,
  };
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
  return `[aviso: conteúdo truncado; mantidos os primeiros ${kept} de ${chars} caracteres]`;
}

/** The header the model reads when a document could not be read. */
export function textDocumentError(fileName: string, error: string) {
  return originHeader("document", {
    origin: "document",
    file: fileName,
    error,
  });
}

/**
 * The turn text for one downloaded document: a header with name, bytes and chars,
 * the caption when there is one, a truncation notice when it applies, then the
 * content. `budget` caps the whole string (the admission limit); the content is
 * cut further to fit it, never the header.
 */
export function textDocumentTurn(
  fileName: string,
  caption: string | undefined,
  data: Uint8Array,
  budget = Number.POSITIVE_INFINITY,
) {
  const decoded = decodeTextDocument(data);
  if (!decoded.ok) return textDocumentError(fileName, decoded.error);
  const header = originHeader("document", {
    origin: "document",
    file: fileName,
    bytes: decoded.bytes,
    chars: decoded.chars,
  });
  const lead = caption ? `${header}\n${caption}\n` : `${header}\n`;
  if (!decoded.truncated && lead.length + decoded.text.length <= budget)
    return `${lead}${decoded.text}`;
  // Room for the longest notice possible: kept never has more digits than chars.
  const reserve = truncationNotice(decoded.chars, decoded.chars).length + 1;
  const text = keep(decoded.text, Math.max(0, budget - lead.length - reserve));
  return `${lead}${truncationNotice(text.length, decoded.chars)}\n${text}`;
}
