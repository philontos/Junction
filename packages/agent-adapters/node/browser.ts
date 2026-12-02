import { fileURLToPath } from "node:url";

// Only these dependency-free, public presentation adapters are served to browsers.
export const browserAssets = fileURLToPath(new URL("./browser/", import.meta.url));
