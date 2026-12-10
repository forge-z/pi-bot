/** One auxiliary transcription backend, resolved from env plus the stored selection. */
export interface AudioConfig {
  modelId: string;
  baseUrl: string;
  apiKey: string;
  /** Request shape: OpenAI's multipart upload or Gemini's inline base64 JSON. */
  api: "openai" | "gemini";
  /** Language hint; empty means detect. Gemini has no field for it, so it joins the prompt. */
  language: string;
}

const GEMINI_PROMPT = "Transcribe this audio. Return only the transcript.";

/** Transcribes Telegram's OGG/Opus voice note; the provider reads it as-is. */
export async function transcribeAudio(
  config: AudioConfig,
  audio: { data: Uint8Array; mimeType: string },
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<string> {
  const doFetch = options.fetch ?? fetch;
  const text =
    config.api === "gemini"
      ? await gemini(doFetch, config, audio, options.signal)
      : await openai(doFetch, config, audio, options.signal);
  const trimmed = text.trim();
  if (!trimmed) throw new Error("empty transcription");
  return trimmed;
}

function requestInit(
  headers: Record<string, string>,
  body: BodyInit,
  signal?: AbortSignal,
): RequestInit {
  return { method: "POST", headers, body, ...(signal ? { signal } : {}) };
}

function audioFilename(mimeType: string) {
  const base = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (base === "audio/ogg" || base === "audio/opus") return "voice.ogg";
  if (base === "audio/mp4" || base === "audio/m4a" || base === "audio/x-m4a")
    return "voice.m4a";
  if (base === "audio/mpeg" || base === "audio/mp3") return "voice.mp3";
  if (base === "audio/wav" || base === "audio/x-wav") return "voice.wav";
  if (base === "audio/webm") return "voice.webm";
  return "voice.bin";
}

/** `POST {base}/audio/transcriptions`: OpenAI, Groq, Mistral and xAI share this shape. */
async function openai(
  doFetch: typeof fetch,
  config: AudioConfig,
  audio: { data: Uint8Array; mimeType: string },
  signal?: AbortSignal,
) {
  const form = new FormData();
  // The filename carries the real extension: providers sniff it, and Telegram/WhatsApp
  // send voice notes inside OGG/Opus or MP4 containers.
  form.set(
    "file",
    new Blob([new Uint8Array(audio.data)], { type: audio.mimeType }),
    audioFilename(audio.mimeType),
  );
  form.set("model", config.modelId);
  form.set("response_format", "json");
  if (config.language) form.set("language", config.language);
  const response = await doFetch(
    `${config.baseUrl}/audio/transcriptions`,
    requestInit({ authorization: `Bearer ${config.apiKey}` }, form, signal),
  );
  if (!response.ok) throw new Error(`transcription HTTP ${response.status}`);
  const body = (await response.json()) as { text?: unknown };
  return typeof body.text === "string" ? body.text : "";
}

/** `POST {base}/models/{model}:generateContent` with the audio inline as base64. */
async function gemini(
  doFetch: typeof fetch,
  config: AudioConfig,
  audio: { data: Uint8Array; mimeType: string },
  signal?: AbortSignal,
) {
  const instruction = config.language
    ? `${GEMINI_PROMPT} The audio is in ${config.language}; respond in that language.`
    : GEMINI_PROMPT;
  const response = await doFetch(
    `${config.baseUrl}/models/${config.modelId}:generateContent`,
    requestInit(
      { "x-goog-api-key": config.apiKey, "content-type": "application/json" },
      JSON.stringify({
        contents: [
          {
            parts: [
              { text: instruction },
              {
                inline_data: {
                  mime_type: audio.mimeType,
                  data: Buffer.from(audio.data).toString("base64"),
                },
              },
            ],
          },
        ],
      }),
      signal,
    ),
  );
  if (!response.ok) throw new Error(`transcription HTTP ${response.status}`);
  const body = (await response.json()) as {
    candidates?: { content?: { parts?: { text?: unknown }[] } }[];
  };
  const parts = body.candidates?.[0]?.content?.parts ?? [];
  return parts
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("");
}
