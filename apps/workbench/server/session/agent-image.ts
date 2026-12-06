import fs from "node:fs/promises";
import type { AgentItem } from "@junction/agent-adapters/session";

// Only an image already present in the bound thread can be addressed. Never
// accept a browser-supplied filesystem path or fetch arbitrary remote URLs.
export async function agentImage(item: AgentItem, index: number) {
  const image = item.images?.[index];
  if (!image) throw new Error("未找到图片。");
  let data: Buffer;
  if (image.path) {
    const file = await fs.open(image.path, "r");
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 25 * 1024 * 1024) throw new Error("图片不可用或过大。");
      data = await file.readFile();
    } finally { await file.close(); }
  } else {
    const match = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/.exec(image.url || "");
    if (!match || match[1].length > 35 * 1024 * 1024) throw new Error("此图片未保存在本机。");
    data = Buffer.from(match[1], "base64");
  }
  const mime = imageMime(data);
  if (!mime) throw new Error("不支持此图片格式。");
  return { data, mime };
}
export function imageMime(data: Buffer) {
  return data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? "image/png"
    : data[0] === 255 && data[1] === 216 && data[2] === 255 ? "image/jpeg"
    : /^GIF8[79]a/.test(data.subarray(0, 6).toString()) ? "image/gif"
    : data.subarray(0, 4).toString() === "RIFF" && data.subarray(8, 12).toString() === "WEBP" ? "image/webp" : null;
}
