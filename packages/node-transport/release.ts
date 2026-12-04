/** Public release identity. It describes software, never a device credential. */
export interface NodeRelease { revision: string; version: string; bundle_hash: string }

export function nodeRelease(value: unknown): NodeRelease | null {
  const v = value as Partial<NodeRelease> | null;
  if (!v || !/^[a-f0-9]{40}$/.test(v.revision || '') || !/^[a-f0-9]{64}$/.test(v.bundle_hash || '')
    || typeof v.version !== 'string' || !/^[0-9][A-Za-z0-9.+-]{0,63}$/.test(v.version)) return null;
  return { revision: v.revision!, version: v.version, bundle_hash: v.bundle_hash! };
}
