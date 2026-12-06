interface EncodeRequest {
  id: number;
  blob: Blob;
  crop: { x: number; y: number; width: number; height: number } | null;
}

self.onmessage = async (event: MessageEvent<EncodeRequest>) => {
  const { id, blob, crop } = event.data;
  try {
    const bitmap = await createImageBitmap(blob);
    try {
      const region = crop ?? { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
      const canvas = new OffscreenCanvas(region.width, region.height);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("浏览器无法转换这张图片。 ");
      context.drawImage(bitmap, region.x, region.y, region.width, region.height, 0, 0, region.width, region.height);
      const png = await canvas.convertToBlob({ type: "image/png" });
      self.postMessage({ id, ok: true, blob: png });
    } finally {
      bitmap.close();
    }
  } catch (error) {
    self.postMessage({ id, ok: false, error: error instanceof Error ? error.message : "浏览器无法转换这张图片。 " });
  }
};
