import type {
  Api,
  ImageContent,
  TextContent,
  Model,
} from "@earendil-works/pi-ai";
import {
  createFitImagesExtension,
  fitImages,
} from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import {
  imageLimits,
  type ImageProcessor,
} from "@earendil-works/pi-durable/tools";
import { imageVerdict } from "./outbound.js";

// Share the first initialization even when several conversations receive photos at once.
let processor: Promise<ImageProcessor> | undefined;
const images: ImageProcessor = {
  async prepare(bytes, mimeType, limits) {
    const current = await (processor ??= createNodePiImages());
    const prepared = await current.prepare(bytes, mimeType, limits);
    // Keep the existing minimum-size guard for e.g. 1x1 tracking pixels.
    if (prepared && imageVerdict(prepared.data, prepared.mimeType).ok)
      return prepared;
  },
};

export const fitImagesExtension = createFitImagesExtension(images);

export async function fitAttachments(
  attachments: ImageContent[],
  model: Model<Api> | undefined,
): Promise<(TextContent | ImageContent)[]> {
  const result = await fitImages(attachments, imageLimits(model), images);
  if (result.kind === "unchanged") return attachments;
  return [
    ...result.content,
    ...result.notes.map((text) => ({ type: "text" as const, text })),
  ];
}
