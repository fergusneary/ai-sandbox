// ── Figma Integration — HTTP server ───────────────────────────────────────────
// A single Node.js process that serves:
//   • the static web UI (public/)
//   • a small JSON API that proxies the Figma REST API using a token the user
//     supplies at request time (the token is never persisted server-side)
//   • an MCP endpoint (/mcp) exposing the same Figma capabilities to Claude Code
//
// Platform contract (CKO AI Sandbox):
//   • listens on PORT (default 3000)
//   • GET / returns HTTP 200 (ALB health check)
//   • all diagnostics go to stdout (CloudWatch)

import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  getMe,
  getFile,
  getFileStyles,
  getFileComponents,
  getImages,
  summariseFile,
  summariseStyles,
  summariseComponents,
  FigmaError,
} from "./lib/figma.mjs";
import { resolveCaller, handleMcpBody, protectedResourceMetadata } from "./lib/mcp.mjs";

const PORT = Number(process.env.PORT || 3000);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
};

function log(evt, extra = {}) {
  console.log(JSON.stringify({ evt, ...extra }));
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────
function send(res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(body);
}
function sendJson(res, status, obj, extraHeaders = {}) {
  send(res, status, { "Content-Type": "application/json; charset=utf-8", ...extraHeaders }, JSON.stringify(obj));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error("request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  return JSON.parse(raw);
}

// Pull the Figma token from the body or the X-Figma-Token header. Kept out of
// query strings so it never lands in access logs.
function tokenFrom(req, body) {
  return (body?.token || req.headers["x-figma-token"] || "").toString().trim();
}

function handleFigmaError(res, err) {
  if (err instanceof FigmaError) {
    return sendJson(res, err.status >= 400 && err.status < 600 ? err.status : 502, {
      error: err.message,
    });
  }
  log("api_error", { message: err.message });
  return sendJson(res, 500, { error: err.message || "Internal error" });
}

// ── Static files ───────────────────────────────────────────────────────────────
async function serveStatic(res, urlPath) {
  // Normalise and prevent path traversal.
  const rel = urlPath === "/" ? "/index.html" : urlPath;
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    return send(res, 403, { "Content-Type": "text/plain" }, "Forbidden");
  }
  try {
    const data = await readFile(filePath);
    const type = MIME[path.extname(filePath)] || "application/octet-stream";
    return send(res, 200, { "Content-Type": type, "Cache-Control": "no-cache" }, data);
  } catch {
    return null; // not found — caller decides fallback
  }
}

// ── API routes ──────────────────────────────────────────────────────────────────
const API = {
  // Validate a token / return the authenticated Figma user.
  async "POST /api/validate"(req, res, body) {
    const token = tokenFrom(req, body);
    const me = await getMe(token);
    sendJson(res, 200, { ok: true, user: { handle: me.handle, email: me.email, img: me.img_url } });
  },

  // File overview + summarised styles + components in one round-trip.
  async "POST /api/file"(req, res, body) {
    const token = tokenFrom(req, body);
    const fileKey = (body?.fileKey || "").toString().trim();
    if (!fileKey) return sendJson(res, 400, { error: "fileKey is required." });

    const [file, styles, components] = await Promise.all([
      getFile(token, fileKey, { depth: 1 }),
      getFileStyles(token, fileKey).catch(() => ({ meta: { styles: [] } })),
      getFileComponents(token, fileKey).catch(() => ({ meta: { components: [] } })),
    ]);

    sendJson(res, 200, {
      overview: summariseFile(file),
      styles: summariseStyles(styles),
      components: summariseComponents(components),
    });
  },

  // Render a preview image for one or more nodes (defaults to the file thumbnail).
  async "POST /api/preview"(req, res, body) {
    const token = tokenFrom(req, body);
    const fileKey = (body?.fileKey || "").toString().trim();
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    if (!fileKey || ids.length === 0) {
      return sendJson(res, 400, { error: "fileKey and ids are required." });
    }
    const out = await getImages(token, fileKey, ids, { scale: body?.scale || 2 });
    sendJson(res, 200, { images: out.images || {} });
  },
};

// ── Server ────────────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const host = req.headers.host || "";
  const method = req.method || "GET";
  const urlPath = (req.url || "/").split("?")[0];

  try {
    // Health check — must be 200 on GET / (serves the SPA, which is also a 200).
    if (urlPath === "/" && method === "GET") {
      const served = await serveStatic(res, "/");
      if (served === null) send(res, 200, { "Content-Type": "text/plain" }, "OK");
      return;
    }

    // Lightweight JSON health probe.
    if (urlPath === "/healthz" && method === "GET") {
      return sendJson(res, 200, { status: "ok", service: "figma-integration" });
    }

    // ── MCP endpoint (Claude Code) — mirrors the reference container ───────────
    if (urlPath === "/.well-known/oauth-protected-resource" && method === "GET") {
      return sendJson(res, 200, protectedResourceMetadata(host));
    }
    if (urlPath === "/mcp") {
      if (method !== "POST") return send(res, 405, { Allow: "POST" }, "");
      let user;
      try {
        user = await resolveCaller(req);
      } catch (err) {
        if (err.forbidden) return sendJson(res, 403, { error: "forbidden", email: err.email });
        return sendJson(
          res,
          401,
          { error: "invalid_token", resource_metadata: protectedResourceMetadata(host) },
          { "WWW-Authenticate": `Bearer resource_metadata="https://${host}/.well-known/oauth-protected-resource"` },
        );
      }
      let body;
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 200, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
      const out = await handleMcpBody(body, user);
      if (out.kind === "accepted") return send(res, 202, {}, "");
      if (out.kind === "error") {
        return sendJson(res, 200, { jsonrpc: "2.0", id: out.id, error: { code: out.code, message: out.message } });
      }
      return sendJson(res, 200, { jsonrpc: "2.0", id: out.id, result: out.result });
    }

    // ── JSON API ───────────────────────────────────────────────────────────────
    if (urlPath.startsWith("/api/")) {
      const key = `${method} ${urlPath}`;
      const handler = API[key];
      if (!handler) return sendJson(res, 404, { error: "Unknown API route." });
      if (method !== "GET" && method !== "HEAD") {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (e) {
          return sendJson(res, 400, { error: `Invalid request body: ${e.message}` });
        }
        try {
          return await handler(req, res, body);
        } catch (err) {
          return handleFigmaError(res, err);
        }
      }
    }

    // ── Static assets ────────────────────────────────────────────────────────────
    if (method === "GET") {
      const served = await serveStatic(res, urlPath);
      if (served !== null) return;
    }

    send(res, 404, { "Content-Type": "text/plain" }, "Not Found");
  } catch (err) {
    log("unhandled_error", { message: err?.message, path: urlPath });
    if (!res.headersSent) sendJson(res, 500, { error: "Internal server error" });
  }
});

server.listen(PORT, () => {
  log("listening", { port: PORT });
});
