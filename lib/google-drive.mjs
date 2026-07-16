// ── Google Drive REST API client ──────────────────────────────────────────────
// A lightweight wrapper around the Google Drive API to list files.
// Uses OAuth 2.0 access tokens obtained via Authorization Code flow.

const GOOGLE_API = "https://www.googleapis.com";

class GoogleDriveError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "GoogleDriveError";
    this.status = status;
  }
}

async function googleDriveGet(path, accessToken) {
  if (!accessToken) throw new GoogleDriveError(401, "No Google Drive access token available.");
  const res = await fetch(`${GOOGLE_API}${path}`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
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
      body?.error?.message ||
      body?.err ||
      (res.status === 401 ? "Access token expired or invalid." : `Google Drive API returned ${res.status}.`);
    throw new GoogleDriveError(res.status, msg);
  }
  return body;
}

// List files in "My Drive" (not in any folder, or root folder).
export async function listMyDriveFiles(accessToken) {
  const q = encodeURIComponent("trashed=false and 'me' in owners");
  const fields = "files(id,name,mimeType,modifiedTime,size,webViewLink)";
  const path = `/drive/v3/files?q=${q}&fields=${encodeURIComponent(fields)}&pageSize=50`;
  return googleDriveGet(path, accessToken);
}

// List files shared with the user (not owned by them).
export async function listSharedWithMeFiles(accessToken) {
  const q = encodeURIComponent("trashed=false and sharedWithMe=true");
  const fields = "files(id,name,mimeType,modifiedTime,size,webViewLink)";
  const path = `/drive/v3/files?q=${q}&fields=${encodeURIComponent(fields)}&pageSize=50`;
  return googleDriveGet(path, accessToken);
}

// Summarise file list responses.
export function summariseFiles(response) {
  const files = (response?.files || []).map((f) => ({
    id: f.id,
    name: f.name,
    type: f.mimeType,
    modified: f.modifiedTime,
    size: f.size ? `${Math.round(f.size / 1024 / 1024 * 10) / 10} MB` : "—",
    url: f.webViewLink,
  }));
  return files;
}

export { GoogleDriveError };
