import { createHash } from "crypto";

/**
 * Turns "User 8812 not found (req a1b2c3d4e5)" into "User <n> not found (req <id>)"
 * so the same error with different ids lands in one group.
 */
export function normalizeMessage(message: string): string {
  return message
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      "<uuid>",
    )
    .replace(/\b[0-9a-f]{12,}\b/gi, "<id>")
    .replace(/\b[a-z]*\d[a-z\d]{7,}\b/gi, "<id>")
    .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z?\b/g, "<time>")
    .replace(/\d+(\.\d+)?/g, "<n>")
    .replace(/(["'`]).{24,}?\1/g, "$1…$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

export function groupId(...parts: (string | undefined)[]): string {
  return createHash("sha1")
    .update(parts.join("\u0000"))
    .digest("hex")
    .slice(0, 12);
}

const FRAME_PATTERNS = [
  // V8: "at fn (src/app/file.ts:12:5)" or "at src/app/file.ts:12:5"
  /at (?:(\S+) \()?(?:file:\/\/)?([^\s()]+?):(\d+)(?::\d+)?\)?$/,
  // Python: File "app/views.py", line 42, in handler
  /File "([^"]+)", line (\d+)(?:, in (\S+))?/,
];

/** Pulls file/line frames out of a free-text stack trace. */
export function framesFromStack(
  stack: string,
  limit = 12,
): { file: string; line?: number; fn?: string }[] {
  const frames: { file: string; line?: number; fn?: string }[] = [];
  for (const raw of stack.split("\n")) {
    const line = raw.trim();
    const v8 = line.match(FRAME_PATTERNS[0]!);
    if (v8) {
      frames.push({ fn: v8[1], file: v8[2]!, line: Number(v8[3]) });
    } else {
      const py = line.match(FRAME_PATTERNS[1]!);
      if (py) frames.push({ file: py[1]!, line: Number(py[2]), fn: py[3] });
    }
    if (frames.length >= limit) break;
  }
  return frames.filter(
    (f) => !/node_modules|node:internal|site-packages/.test(f.file),
  );
}
