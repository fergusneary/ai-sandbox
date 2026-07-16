// ── Figma REST API client ────────────────────────────────────────────────────
// A tiny, dependency-free wrapper around the Figma REST API (https://api.figma.com).
// Node 22 ships a global `fetch`, so no HTTP client dependency is needed.
//
// Auth: Figma accepts either a Personal Access Token via the `X-Figma-Token`
// header, or an OAuth2 bearer via `Authorization: Bearer`. We support both and
// pick the header based on the token shape the caller supplies.

const FIGMA_API = "https://api.figma.com";

class FigmaError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "FigmaError";
    this.status = status;
  }
}

function authHeaders(token, { oauth = false } = {}) {
  // Figma personal access tokens start with "figd_" and use X-Figma-Token.
  // OAuth access tokens use the standard Authorization: Bearer header.
  if (oauth || !token.startsWith("figd_")) {
    return { Authorization: `Bearer ${token}` };
  }
  return { "X-Figma-Token": token };
}

async function figmaGet(path, token, opts = {}) {
  if (!token) throw new FigmaError(401, "A Figma access token is required.");
  const res = await fetch(`${FIGMA_API}${path}`, {
    headers: { ...authHeaders(token, opts), Accept: "application/json" },
  });

  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { err: text };
  }

  if (!res.ok) {
    const msg =
      body?.err ||
      body?.message ||
      (res.status === 403
        ? "Access denied — check the token has access to this file."
        : res.status === 404
          ? "File not found — verify the File Key."
          : `Figma API returned ${res.status}.`);
    throw new FigmaError(res.status, msg);
  }
  return body;
}

// Validate a token by resolving the authenticated user.
export function getMe(token) {
  return figmaGet("/v1/me", token);
}

// Fetch the full file. `depth` limits how deep the document tree is walked so we
// don't pull enormous payloads for the preview.
export function getFile(token, fileKey, { depth } = {}) {
  const q = depth ? `?depth=${encodeURIComponent(depth)}` : "";
  return figmaGet(`/v1/files/${encodeURIComponent(fileKey)}${q}`, token);
}

export function getFileStyles(token, fileKey) {
  return figmaGet(`/v1/files/${encodeURIComponent(fileKey)}/styles`, token);
}

export function getFileComponents(token, fileKey) {
  return figmaGet(`/v1/files/${encodeURIComponent(fileKey)}/components`, token);
}

export function getFileComponentSets(token, fileKey) {
  return figmaGet(`/v1/files/${encodeURIComponent(fileKey)}/component_sets`, token);
}

// Render PNG images for a set of node ids (used for live previews).
export function getImages(token, fileKey, ids, { scale = 1, format = "png" } = {}) {
  const q = new URLSearchParams({
    ids: ids.join(","),
    scale: String(scale),
    format,
  });
  return figmaGet(`/v1/images/${encodeURIComponent(fileKey)}?${q}`, token);
}

// ── Derived / summarised views ────────────────────────────────────────────────
// The raw file payload is huge. These helpers distil it into the compact,
// UI-friendly shapes the frontend and MCP tools consume.

export function summariseFile(file) {
  const pages = (file.document?.children || []).map((page) => ({
    id: page.id,
    name: page.name,
    type: page.type,
    childCount: (page.children || []).length,
  }));
  return {
    name: file.name,
    lastModified: file.lastModified,
    version: file.version,
    editorType: file.editorType,
    role: file.role,
    thumbnailUrl: file.thumbnailUrl,
    pageCount: pages.length,
    pages,
  };
}

export function summariseStyles(stylesResponse) {
  const meta = stylesResponse?.meta?.styles || [];
  const byType = {};
  for (const s of meta) {
    const t = s.style_type || "OTHER";
    (byType[t] ||= []).push({
      key: s.key,
      name: s.name,
      description: s.description || "",
      nodeId: s.node_id,
    });
  }
  return { total: meta.length, byType };
}

export function summariseComponents(componentsResponse) {
  const meta = componentsResponse?.meta?.components || [];
  return {
    total: meta.length,
    components: meta.map((c) => ({
      key: c.key,
      name: c.name,
      description: c.description || "",
      nodeId: c.node_id,
      containingFrame: c.containing_frame?.name || null,
    })),
  };
}

export { FigmaError };
