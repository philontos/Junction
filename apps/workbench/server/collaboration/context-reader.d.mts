/** Reads only immutable, locally materialized Context bundles. */
export function readContext(base: string, args: Array<string | undefined>): Promise<Record<string, any>>;
