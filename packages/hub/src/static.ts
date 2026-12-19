/** Static SPA file server with symlink-escape, dotfile, and SVG sandbox guards. */
import { realpath, stat } from "node:fs/promises";
import { extname, join, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
};

function suspicious(segment: string): boolean {
  if (segment === "." || segment === "..") return true;
  for (let i = 0; i < segment.length; i++) {
    const c = segment.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f || c === 0x2f || c === 0x5c || c === 0x3a) {
      return true;
    }
  }
  return false;
}

const plain = (status: number, body: string, extra: HeadersInit = {}) =>
  new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    },
  });

function safeSegments(rawPath: string): string[] | null {
  if (!rawPath.startsWith("/")) return null;
  const segments: string[] = [];
  for (const raw of rawPath.slice(1).split("/")) {
    if (raw === "") continue;
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (suspicious(segment)) return null;
    segments.push(segment);
  }
  return segments;
}

const ESCAPED = Symbol("escaped");
type Found = { path: string; size: number };
const isFile = (f: Found | null | typeof ESCAPED): f is Found =>
  f !== null && f !== ESCAPED;

async function realFile(
  root: string,
  candidate: string,
): Promise<Found | null | typeof ESCAPED> {
  try {
    const path = await realpath(candidate);
    if (path !== root && !path.startsWith(root + sep)) return ESCAPED;
    const info = await stat(path);
    return info.isFile() ? { path, size: info.size } : null;
  } catch {
    return null;
  }
}

function fileResponse(file: Found, cache: string): Response {
  const ext = extname(file.path).toLowerCase();
  const headers: Record<string, string> = {
    "content-type": TYPES[ext] ?? "application/octet-stream",
    "content-length": String(file.size),
    "cache-control": cache,
  };
  if (ext === ".svg") {
    headers["content-security-policy"] =
      "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";
  }
  return new Response(Bun.file(file.path), { headers });
}

export interface UiServer {
  serve(rawPath: string): Promise<Response>;
  available(): Promise<boolean>;
}

export function createUiServer(dir: string): UiServer {
  const rootOf = () => realpath(dir).catch(() => null);
  return {
    async available() {
      const root = await rootOf();
      return (
        root !== null && isFile(await realFile(root, join(root, "index.html")))
      );
    },
    async serve(rawPath) {
      const segments = safeSegments(rawPath);
      if (!segments) return plain(400, "bad request");
      if (segments.some((s) => s.startsWith("."))) {
        return plain(404, "not found");
      }
      const root = await rootOf();
      if (!root) return plain(503, "the web UI is not installed on this hub");
      if (segments.length > 0 && !rawPath.endsWith("/")) {
        const file = await realFile(root, join(root, ...segments));
        if (file === ESCAPED) return plain(404, "not found");
        if (file) {
          const cache =
            segments.join("/") === "index.html"
              ? "no-store"
              : segments[0] === "assets"
                ? "public, max-age=31536000, immutable"
                : "no-cache";
          return fileResponse(file, cache);
        }
      }
      const last = segments.at(-1) ?? "";
      if (segments[0] === "assets" || extname(last) !== "") {
        return plain(404, "not found");
      }
      const index = await realFile(root, join(root, "index.html"));
      if (!isFile(index)) {
        return plain(503, "the web UI is not installed on this hub");
      }
      return fileResponse(index, "no-store");
    },
  };
}
