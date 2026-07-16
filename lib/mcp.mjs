// ── MCP endpoint (Figma tools for Claude Code) ────────────────────────────────
// This mirrors the self-authenticating contract of the reference
// `mcp-container` sample: dual-mode auth (Path B Okta bearer verification, OR
// the ACL sidecar's trusted `x-auth-proxy-user` pass-through), POST-only
// JSON-RPC, and RFC 9728 discovery. On top of that contract it exposes the same
// Figma capabilities the web UI offers, so Claude Code can pull file metadata,
// styles and components directly.
//
// `jose` is imported lazily: the web application is fully functional without it,
// and the MCP bearer-verification path only activates when the dependency is
// present (it is declared in package.json and installed via CodeArtifact).

import {
  getFile,
  getFileStyles,
  getFileComponents,
  summariseFile,
  summariseStyles,
  summariseComponents,
} from "./figma.mjs";

const OKTA_ISSUER_URL =
  process.env.OKTA_ISSUER_URL ||
  "https://checkout.okta.com/oauth2/aus1uggkqb97Dwijw358";
const OKTA_AUDIENCE = process.env.OKTA_AUDIENCE || "api://default";
const ALLOWED_USERS = (process.env.ALLOWED_USERS || "")
  .split(",")
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);

// A Figma token for MCP tool calls. Tools also accept a per-call `token` arg,
// which takes precedence — so the endpoint works whether the operator bakes a
// service token into the container env or the caller supplies their own.
const FIGMA_TOKEN = process.env.FIGMA_TOKEN || "";

const SERVER_INFO = { name: "figma-integration-mcp", version: "1.0.0" };
const PROTOCOL_VERSION = "2025-11-25";

// Lazily build the JWKS only if jose is installed.
let _jwks = null;
let _jwtVerify = null;
async function ensureJose() {
  if (_jwks) return true;
  try {
    const jose = await import("jose");
    _jwtVerify = jose.jwtVerify;
    _jwks = jose.createRemoteJWKSet(new URL(`${OKTA_ISSUER_URL}/v1/keys`));
    return true;
  } catch {
    return false;
  }
}

function tokenFor(args) {
  const t = (args?.token || "").trim() || FIGMA_TOKEN;
  if (!t) {
    throw new Error(
      "No Figma token available. Pass a `token` argument or set FIGMA_TOKEN on the container.",
    );
  }
  return t;
}

// ── Tools ─────────────────────────────────────────────────────────────────────
const TOOLS = [
  {
    name: "whoami",
    description: "Return the authenticated caller's identity as seen by this MCP server.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: (_args, ctx) => `You are authenticated as ${ctx.user}.`,
  },
  {
    name: "figma_get_file_overview",
    description:
      "Fetch high-level metadata for a Figma file: name, version, last modified, and its pages.",
    inputSchema: {
      type: "object",
      properties: {
        fileKey: { type: "string", description: "The Figma file key (from the file URL)." },
        token: { type: "string", description: "Optional Figma access token override." },
      },
      required: ["fileKey"],
      additionalProperties: false,
    },
    run: async (args) => summariseFile(await getFile(tokenFor(args), args.fileKey, { depth: 1 })),
  },
  {
    name: "figma_get_styles",
    description: "List the published styles (colors, text, effects, grids) defined in a Figma file.",
    inputSchema: {
      type: "object",
      properties: {
        fileKey: { type: "string", description: "The Figma file key." },
        token: { type: "string", description: "Optional Figma access token override." },
      },
      required: ["fileKey"],
      additionalProperties: false,
    },
    run: async (args) => summariseStyles(await getFileStyles(tokenFor(args), args.fileKey)),
  },
  {
    name: "figma_get_components",
    description: "List the published components defined in a Figma file.",
    inputSchema: {
      type: "object",
      properties: {
        fileKey: { type: "string", description: "The Figma file key." },
        token: { type: "string", description: "Optional Figma access token override." },
      },
      required: ["fileKey"],
      additionalProperties: false,
    },
    run: async (args) =>
      summariseComponents(await getFileComponents(tokenFor(args), args.fileKey)),
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));
const TOOL_DESCRIPTORS = TOOLS.map(({ name, description, inputSchema }) => ({
  name,
  description,
  inputSchema,
}));

// ── Auth (dual-mode, mirrors the reference container) ─────────────────────────
async function resolveCaller(req) {
  const asserted = (req.headers["x-auth-proxy-user"] || "").toLowerCase();
  let email;
  if (asserted) {
    // Behind the ACL sidecar — identity already verified upstream.
    email = asserted;
  } else {
    const auth = req.headers["authorization"] || "";
    if (!auth.startsWith("Bearer ")) throw new Error("missing bearer token");
    const ok = await ensureJose();
    if (!ok) throw new Error("bearer verification unavailable");
    const { payload } = await _jwtVerify(auth.slice(7), _jwks, {
      issuer: OKTA_ISSUER_URL,
      audience: OKTA_AUDIENCE,
    });
    email = (payload.email || payload.sub || "").toLowerCase();
  }
  if (!email) throw new Error("could not resolve caller identity");
  if (ALLOWED_USERS.length && !ALLOWED_USERS.includes(email)) {
    const err = new Error("forbidden");
    err.forbidden = true;
    err.email = email;
    throw err;
  }
  return email;
}

export function protectedResourceMetadata(host) {
  return {
    resource: `https://${host}/mcp`,
    authorization_servers: [OKTA_ISSUER_URL],
  };
}

function errorContent(text) {
  return { content: [{ type: "text", text }], isError: true };
}

async function handleMcpBody(body, user) {
  const { jsonrpc, id, method, params } = body;
  if (jsonrpc !== "2.0") {
    return { kind: "error", id, code: -32600, message: "Invalid Request: expected jsonrpc 2.0" };
  }
  switch (method) {
    case "initialize":
      return {
        kind: "result",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    case "notifications/initialized":
      return { kind: "accepted" };
    case "tools/list":
      return { kind: "result", id, result: { tools: TOOL_DESCRIPTORS } };
    case "tools/call": {
      const tool = TOOL_MAP.get(params?.name);
      if (!tool) return { kind: "result", id, result: errorContent(`Unknown tool: ${params?.name}`) };
      try {
        const out = await tool.run(params.arguments || {}, { user });
        const text = typeof out === "string" ? out : JSON.stringify(out, null, 2);
        return { kind: "result", id, result: { content: [{ type: "text", text }] } };
      } catch (err) {
        return { kind: "result", id, result: errorContent(`Tool error: ${err.message}`) };
      }
    }
    default:
      return { kind: "error", id, code: -32601, message: `Method not found: ${method}` };
  }
}

export { resolveCaller, handleMcpBody };
