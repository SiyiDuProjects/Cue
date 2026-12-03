// The hosted page can fetch its hashed grammar chunk when a code block appears.
import type { codeToHtml as highlight } from "./shiki";
export const codeToHtml: typeof highlight = async (code, options) =>
  (await import("./shiki")).codeToHtml(code, options);
