# Figma Integration — Design Data Extractor

A modern web application for the **CKO AI Sandbox** that pulls, previews, and
extracts data from any Figma file. Provide a Figma access token and a file key,
and it fetches the document overview, live preview, published **styles**, and
**components** — with a clean, neon Checkout-branded UI.

It also exposes an **MCP endpoint** (`/mcp`) so Claude Code can call the same
Figma capabilities as tools, using the self-authenticating pattern from the
platform's reference `mcp-container`.

## Features

### Figma Integration
- **Connect & validate** — verify a Figma personal access token (`figd_…`) or
  OAuth bearer against `GET /v1/me`.
- **File overview** — name, version, last-modified, editor type, your role, and
  a rendered preview.
- **Styles & components** — published styles grouped by type (fills, text,
  effects, grids) and the file's components, with descriptions.
- **Pages** — every canvas page with its top-level layer count.
- **Copy JSON** — export any section for downstream use.
- **MCP tools** — `figma_get_file_overview`, `figma_get_styles`,
  `figma_get_components`, and `whoami` for Claude Code.

The Figma token is used only to proxy the request server-side; it is never
persisted or logged.

### Google Drive Integration
- **OAuth 2.0 authentication** — users sign in with their Google account.
- **Two sections** — view "My Drive" and "Shared with me" files separately.
- **File metadata** — name, type (Doc, Sheet, Slides, etc.), size, last modified.
- **Direct links** — open files in Google Drive with a click.

Access tokens are stored client-side during the session and never persisted on
the server.

## Architecture

| File | Role |
|---|---|
| `server.mjs` | Node HTTP server: static UI, JSON API, MCP endpoint, health check. |
| `lib/figma.mjs` | Dependency-free Figma REST client + response summarisers. |
| `lib/mcp.mjs` | MCP JSON-RPC handler exposing Figma tools (dual-mode Okta / sidecar auth). |
| `public/` | Static single-page UI (HTML/CSS/vanilla JS). |

The web app core has **zero runtime dependencies** (Node 22's global `fetch`).
The single dependency, `jose`, is used only by the MCP endpoint to verify Okta
bearer tokens in Path B; it is loaded lazily.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | Web UI — returns **HTTP 200** (ALB health check). |
| `GET` | `/healthz` | JSON liveness probe. |
| `POST` | `/api/validate` | Validate a Figma token → user. |
| `POST` | `/api/file` | Figma file overview + styles + components. |
| `POST` | `/api/preview` | Render PNG previews for Figma node ids. |
| `POST` | `/api/google-drive/auth` | Start Google Drive OAuth flow. |
| `GET` | `/auth/google/callback` | Google OAuth redirect handler. |
| `POST` | `/api/google-drive/files` | List Google Drive files (My Drive + Shared). |
| `GET` | `/.well-known/oauth-protected-resource` | RFC 9728 MCP discovery. |
| `POST` | `/mcp` | MCP JSON-RPC (`initialize`, `tools/list`, `tools/call`). |

## Run locally

```sh
npm install
npm start          # listens on http://localhost:3000
```

## Configuration (env vars, all optional)

| Var | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Listen port. |
| `BASE_URL` | `http://localhost:3000` | Base URL for OAuth callback redirect. Set to your sandbox URL in production. |
| `GOOGLE_CLIENT_ID` | _(empty)_ | Google OAuth 2.0 Client ID. Required to enable Google Drive tab. |
| `GOOGLE_CLIENT_SECRET` | _(empty)_ | Google OAuth 2.0 Client Secret. Required to enable Google Drive tab. |
| `FIGMA_TOKEN` | _(empty)_ | Optional service token for MCP tool calls (callers may also pass `token`). |
| `OKTA_ISSUER_URL` | dev issuer | Okta authorization server for MCP bearer verification. |
| `OKTA_AUDIENCE` | `api://default` | Expected `aud` on MCP access tokens. |
| `ALLOWED_USERS` | _(empty)_ | Comma-separated email allowlist for MCP. |

### Setting up Google OAuth

To enable the Google Drive tab, you'll need to:

1. Create a **Google Cloud Console project** (https://console.cloud.google.com)
2. Enable the **Google Drive API**
3. Create an **OAuth 2.0 credential** (Web application type)
4. Add authorized redirect URI: `{BASE_URL}/auth/google/callback`
5. Copy the **Client ID** and **Client Secret**
6. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` env vars on the container

## Sandbox packaging

This is a standard Node.js project with a `package.json` and **no Dockerfile**,
so it uses **Option 1 (source-only)**: the platform's CodeBuild generates a
Dockerfile pre-wired for AWS CodeArtifact, so `npm ci` installs `jose` with no
public internet at build time.

Build the upload zip (all files at the zip root, no wrapper directory):

```sh
cd /home/user/ai-sandbox && zip -r ../figma-integration.zip . -x '.git/*' 'node_modules/*' '*.zip'
```
