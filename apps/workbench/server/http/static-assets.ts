import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ServerResponse } from 'node:http';

// Authentication, account data and HTML keep no-store. Only public, hashed
// release modules (or a verified vendor hash) can survive page navigation.
export function publicAssetHeaders(res: ServerResponse, file: string) {
  const hashedModule = /[/\\]built[/\\][\w-]+-[A-Z0-9]{8}\.js$/.test(file);
  const requested = new URL(res.req.url || '/', 'http://assets.invalid').searchParams.get('v');
  const vendor = path.basename(path.dirname(file)) === 'vendor' && path.extname(file) === '.js';
  const hashedVendor = vendor && requested && requested === crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
  res.setHeader('Cache-Control', hashedModule || hashedVendor ? 'public, max-age=31536000, immutable'
    : path.extname(file) === '.html' ? 'no-store' : 'public, max-age=0, must-revalidate');
}
