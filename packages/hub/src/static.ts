import { realpath, stat } from "node:fs/promises";
import { extname, join, sep } from "node:path";

/**
 * Serves the built web UI (`packages/ui/dist`) from a directory.
 *
 * - Only files inside the directory are ever served: the path is decoded once, split into
 *   segments, and refused if any segment is `.` or `..`, holds a NUL, control character,
 *   backslash, colon or an encoded slash, or starts with a dot (no dotfiles). The final
 *   path is then resolved with `realpath` and must still be inside the root, so a symlink
 *   can't lead out either.
 * - A path that isn't a file falls back to `index.html` (the UI is a single-page app),
 *   except for anything that looks like an asset (`/assets/...` or a file extension): a
 *   missing script must be a 404, not an HTML page the browser tries to run.
 * - `index.html` is never cached; hashed `/assets/` files are cached for a year.
 */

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

/** A decoded segment that could change meaning on disk: separators, drive letters, control characters. */
function suspicious(segment: string): boolean {
  if (segment === "." || segment === "..") return true;
  for (let i = 0; i < segment.length; i++) {
    const c = segment.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
    // "/" (from %2f), "\\" (a separator on Windows) and ":" (drive letters, streams)
    if (c === 0x2f || c === 0x5c || c === 0x3a) return true;
  }
  return false;
}

function plain(
  status: number,
  body: string,
  extra: HeadersInit = {},
): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    },
  });
}

/** The decoded path segments, or null if the path must be refused. */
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

/**
 * The real file behind `candidate`, `null` if there is none, or `ESCAPED` if it resolves
 * (through a symlink) to somewhere outside `root`.
 */
async function realFile(
  root: string,
  candidate: string,
): Promise<{ path: string; size: number } | null | typeof ESCAPED> {
  try {
    const path = await realpath(candidate);
    if (path !== root && !path.startsWith(root + sep)) return ESCAPED;
    const info = await stat(path);
    return info.isFile() ? { path, size: info.size } : null;
  } catch {
    return null;
  }
}

type Found = { path: string; size: number };
const isFile = (f: Found | null | typeof ESCAPED): f is Found =>
  f !== null && f !== ESCAPED;

function fileResponse(
  file: { path: string; size: number },
  cache: string,
): Response {
  const ext = extname(file.path).toLowerCase();
  const headers: Record<string, string> = {
    "content-type": TYPES[ext] ?? "application/octet-stream",
    "content-length": String(file.size),
    "cache-control": cache,
  };
  // An SVG opened directly (not through <img>) must not be able to run script.
  if (ext === ".svg") {
    headers["content-security-policy"] =
      "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";
  }
  return new Response(Bun.file(file.path), { headers });
}

export interface UiServer {
  /** Answers a GET for `rawPath`: the path as sent, still percent-encoded, without the query. */
  serve(rawPath: string): Promise<Response>;
  /** True if `index.html` exists, so the Hub can warn at startup. */
  available(): Promise<boolean>;
}

export function createUiServer(dir: string): UiServer {
  const rootOf = async (): Promise<string | null> => {
    try {
      return await realpath(dir);
    } catch {
      return null;
    }
  };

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
      // Dotfiles (.env, .git...) are never part of the UI.
      if (segments.some((s) => s.startsWith(".")))
        return plain(404, "not found");

      const root = await rootOf();
      if (!root) return plain(503, "the web UI is not installed on this hub");

      if (segments.length > 0 && !rawPath.endsWith("/")) {
        const file = await realFile(root, join(root, ...segments));
        // A symlink out of the root is "not found", not a cue to serve the app.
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

      // A client-side route: let the single-page app decide what to show.
      const index = await realFile(root, join(root, "index.html"));
      if (!isFile(index)) {
        return plain(503, "the web UI is not installed on this hub");
      }
      return fileResponse(index, "no-store");
    },
  };
}
