import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ImageContent, Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { imageLimits } from "@earendil-works/pi-durable/tools";
import { bindChannelChat } from "../src/channel.js";
import { McpGateway, mcpToolName } from "../src/mcp.js";
import { Runtime } from "../src/runtime.js";
import { Telegram } from "../src/telegram.js";
import { configureTelegram } from "../src/telegram-polling.js";
import { probePng } from "../src/vision.js";
import { acceptWhatsAppMessage } from "../src/whatsapp-inbound.js";
import { greyJpeg } from "./synthetic-jpeg.js";

const photo: ImageContent = {
  type: "image",
  data: greyJpeg(4000, 3000).toString("base64"),
  mimeType: "image/jpeg",
};
const small: ImageContent = {
  type: "image",
  data: probePng(),
  mimeType: "image/png",
};

async function receive(
  channel: "telegram" | "whatsapp" | "tool",
  image: ImageContent,
) {
  const dir = await mkdtemp(join(tmpdir(), "pi-fit-"));
  const faux = fauxProvider({
    models: [
      { id: "faux-1", input: ["text", "image"], reasoning: true },
      {
        id: "faux-2",
        input: ["text", "image"],
        reasoning: true,
        inputLimits: {
          images: {
            resize: { maxWidth: 960, maxHeight: 800, maxBytes: 50000 },
          },
        },
      },
    ],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const gateway = new McpGateway([
    { name: "camera", url: "https://example.test/mcp" },
  ]);
  gateway.catalog = async () => [
    {
      server: "camera",
      mode: "direct",
      tools: [
        {
          name: "capture",
          operation: "direct",
          inputSchema: { type: "object" },
        },
      ],
    },
  ];
  gateway.connectionBinding = async () => "fixture";
  gateway.callDirect = async () => ({ content: [image] });
  const config = {
    token: "123:synthetic-only",
    users: ["42"],
    chats: ["-100123"],
  };
  const app = await Runtime.open({
    dir,
    models,
    gateway,
    phoneGateway: channel === "whatsapp" ? "whatsapp" : "telegram",
    initialize(store) {
      if (channel === "telegram") configureTelegram(store, config, { id: 123 });
    },
  });
  try {
    const owner = { chat: "-100123", user: "42", messageThreadId: 11 };
    const id = await app.create(
      "Images",
      channel === "telegram" ? owner : undefined,
    );
    if (channel === "telegram") app.telegramChats.select(id, owner);
    await app.settings.saveConversation(id, {
      provider: "faux",
      modelId: "faux-2",
      effort: "low",
    });
    let received: Message[] = [];
    faux.setResponses([
      ...(channel === "tool"
        ? [
            fauxAssistantMessage(
              [fauxToolCall(mcpToolName("camera", "capture"), {})],
              { stopReason: "toolUse" },
            ),
          ]
        : []),
      (transcript) => {
        received = transcript.messages;
        return fauxAssistantMessage("done");
      },
    ]);
    if (channel === "telegram") {
      const bot = new Telegram(
        app,
        {
          downloadFile: async () => ({
            data: Buffer.from(image.data, "base64"),
          }),
          send: async () => ({ message_id: 2 }),
        },
        config.users,
        config.chats,
        "test_bot",
        false,
        123,
      );
      await bot.receive({
        update_id: 1,
        message: {
          message_id: 1,
          from: { id: 42 },
          chat: { id: -100123, type: "supergroup" },
          message_thread_id: 11,
          caption: "caption",
          photo: [{ file_id: "photo", width: 4000, height: 3000 }],
        },
      });
      await bot.drain();
    } else if (channel === "whatsapp") {
      const chatId = "15551234567@s.whatsapp.net";
      bindChannelChat(app.store, "whatsapp", chatId, id);
      await acceptWhatsAppMessage(app, {
        channel,
        chatId,
        senderId: chatId,
        messageId: "1",
        text: "caption",
        image,
      });
    } else await app.submit(id, "tool-photo", "capture");
    await (await app.conversation(id)).waitForIdle(context);
    const message = received.findLast(
      (m) => m.role === (channel === "tool" ? "toolResult" : "user"),
    );
    assert.ok(
      message && (message.role === "user" || message.role === "toolResult"),
    );
    const parts =
      typeof message.content === "string"
        ? [{ type: "text" as const, text: message.content }]
        : message.content;
    const text = parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    if (channel !== "tool") assert.match(text, /caption/);
    return {
      images: parts.filter((part) => part.type === "image"),
      text,
      limits: imageLimits(faux.getModel("faux-2")),
    };
  } finally {
    await app.close();
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
}

for (const channel of ["telegram", "whatsapp", "tool"] as const) {
  test(`${channel} fits a large JPEG to the conversation model before generation`, async () => {
    const { images, limits } = await receive(channel, photo);
    assert.equal(images.length, 1);
    const image = images[0];
    assert.equal(image.mimeType, "image/jpeg");
    const bytes = Buffer.from(image.data, "base64");
    const frame = bytes.indexOf(Buffer.from([0xff, 0xc0]));
    assert.ok(frame >= 0);
    assert.equal(bytes.readUInt16BE(frame + 7), limits.maxWidth);
    assert.equal(bytes.readUInt16BE(frame + 5), (limits.maxWidth * 3) / 4);
    assert.ok(image.data.length <= limits.maxBytes);
  });
}

test("a small image is passed through byte for byte", async () => {
  const { images } = await receive("whatsapp", small);
  assert.deepEqual(images, [small]);
});

test("a broken image leaves the caption and pi-durable note in the turn", async () => {
  const { images, text } = await receive("whatsapp", {
    ...small,
    data: Buffer.from("broken").toString("base64"),
  });
  assert.equal(images.length, 0);
  assert.match(
    text,
    /An image \(image\/png\) cannot be prepared for the model and was left out/,
  );
});

test("Telegram omits a truncated JPEG with a readable header", async () => {
  const { images, text } = await receive("telegram", {
    ...photo,
    data: photo.data.slice(0, 2048),
  });
  assert.equal(images.length, 0);
  assert.match(
    text,
    /An image \(image\/jpeg\) cannot be prepared for the model and was left out/,
  );
});
