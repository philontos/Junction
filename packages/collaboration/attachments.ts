// Attachment references are scoped to the receiving actor on its own device.
// They never accept caller-supplied paths or remote URLs.
export const attachmentName = /^paste-[a-f0-9-]{36}\.(png|jpg|webp|gif)$/;
export function imageReferences(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8 || value.some(name => typeof name !== 'string' || !attachmentName.test(name)) || new Set(value).size !== value.length) throw new Error('图片附件无效。');
  return value;
}
