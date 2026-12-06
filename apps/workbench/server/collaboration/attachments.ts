import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { imageReferences } from '../../../../packages/collaboration/attachments.js';
import { imageMime } from '../session/agent-image.js';

const limit = 25 * 1024 * 1024;
export class CollaborationAttachments {
  constructor(private root: string) {}
  private directory(actor: string) {
    if (!/^[\w-]{1,80}$/.test(actor)) throw new Error('Agent 身份无效。');
    return path.join(this.root, 'collaboration', actor, 'attachments');
  }
  async upload(actor: string, declared: string, data: Buffer) {
    if (!Buffer.isBuffer(data) || !data.length || data.length > limit) throw new Error('图片为空或超过 25 MB。');
    const mime = imageMime(data);
    if (!mime || mime !== declared.split(';')[0].toLowerCase().replace('image/jpg', 'image/jpeg')) throw new Error('请选择 PNG、JPG、WebP 或 GIF 图片。');
    const extension = { 'image/png':'png', 'image/jpeg':'jpg', 'image/webp':'webp', 'image/gif':'gif' }[mime]!;
    const attachment = `paste-${crypto.randomUUID()}.${extension}`, directory = this.directory(actor);
    await fs.mkdir(directory, { recursive:true, mode:0o700 });
    await fs.writeFile(path.join(directory, attachment), data, { flag:'wx', mode:0o600 });
    return { ok:true, attachment };
  }
  async read(actor: string, values: unknown) {
    const files = []; let size = 0;
    for (const name of imageReferences(values)) {
      const file = path.join(this.directory(actor), name), stat = await fs.lstat(file).catch(()=>{throw new Error('图片附件不存在，请重新上传。');});
      if (!stat.isFile() || stat.isSymbolicLink() || (size += stat.size) > limit) throw new Error('图片附件不可用或合计超过 25 MB。');
      const data = await fs.readFile(file).catch(()=>{throw new Error('图片附件无法读取，请重新上传。');}), mime = imageMime(data);
      if (!mime) throw new Error('图片附件格式无效。');
      files.push({ name, data, mime });
    }
    return files;
  }
}
