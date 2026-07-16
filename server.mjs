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
import { listMyDriveFiles, listSharedWithMeFiles, summariseFiles, GoogleDriveError } from "./lib/google-drive.mjs";

const PORT = Number(process.env.PORT || 3000);
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

// Simple in-memory session store for OAuth state and tokens. In production, use Redis/db.
const sessions = new Map();
function generateState() {
  return Math.random().toString(36).slice(2, 15) + Math.random().toString(36).slice(2, 15);
}
function setSession(state, data) {
  sessions.set(state, { ...data, createdAt: Date.now() });
  setTimeout(() => sessions.delete(state), 3600000); // 1 hour
}
function getSession(state) {
  return sessions.get(state);
}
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

function handleGoogleDriveError(res, err) {
  if (err instanceof GoogleDriveError) {
    return sendJson(res, err.status >= 400 && err.status < 600 ? err.status : 502, {
      error: err.message,
    });
  }
  log("google_drive_error", { message: err.message });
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

  // Start Google Drive OAuth flow.
  async "POST /api/google-drive/auth"(req, res) {
    if (!GOOGLE_CLIENT_ID) return sendJson(res, 400, { error: "Google OAuth not configured." });
    const state = generateState();
    setSession(state, { redirectUrl: req.headers.referer || "/" });
    const params = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      redirect_uri: `${BASE_URL}/auth/google/callback`,
      response_type: "code",
      scope: "https://www.googleapis.com/auth/drive.readonly",
      state,
      access_type: "offline",
      prompt: "consent",
    });
    sendJson(res, 200, { authUrl: `https://accounts.google.com/o/oauth2/v2/auth?${params}` });
  },

  // List files from Google Drive (My Drive + Shared with me).
  async "POST /api/google-drive/files"(req, res, body) {
    const token = (body?.accessToken || "").toString().trim();
    if (!token) return sendJson(res, 401, { error: "No Google Drive access token. Authenticate first." });
    try {
      const [myDrive, shared] = await Promise.all([
        listMyDriveFiles(token).then(summariseFiles),
        listSharedWithMeFiles(token).then(summariseFiles),
      ]);
      sendJson(res, 200, { myDrive, sharedWithMe: shared });
    } catch (err) {
      handleGoogleDriveError(res, err);
    }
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

    // ── Google OAuth callback ─────────────────────────────────────────────────────
    if (urlPath === "/auth/google/callback" && method === "GET") {
      const url = new URL(`http://localhost${req.url}`);
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const error = url.searchParams.get("error");

      let html;
      if (error) {
        html = `<h1>Auth failed</h1><p>${esc(error)}</p><p><button onclick="window.close()">Close</button></p>`;
      } else if (!code || !state) {
        html = `<h1>Error</h1><p>Missing code or state.</p>`;
      } else {
        const session = getSession(state);
        if (!session) {
          html = `<h1>Error</h1><p>Invalid or expired state.</p>`;
        } else {
          try {
            const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                code,
                client_id: GOOGLE_CLIENT_ID,
                client_secret: GOOGLE_CLIENT_SECRET,
                redirect_uri: `${BASE_URL}/auth/google/callback`,
                grant_type: "authorization_code",
              }),
            });
            const tokenData = await tokenRes.json();
            if (!tokenRes.ok) {
              html = `<h1>Token exchange failed</h1><p>${esc(tokenData.error)}</p>`;
            } else {
              const accessToken = tokenData.access_token;
              html = `
                <!DOCTYPE html>
                <html><head><title>Auth complete</title></head>
                <body><p>Authenticating... please wait.</p>
                <script>
                  window.opener.postMessage({ type: "google-auth-token", token: "${accessToken}" }, window.location.origin);
                  window.close();
                </script>
                </body></html>
              `;
            }
          } catch (err) {
            log("oauth_error", { message: err.message });
            html = `<h1>Error</h1><p>Token exchange failed.</p>`;
          }
        }
      }
      return send(res, 200, { "Content-Type": "text/html; charset=utf-8" }, html);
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
