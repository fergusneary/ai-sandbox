// ── Figma Integration — frontend ──────────────────────────────────────────────
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const els = {
  form: $("#connect-form"),
  token: $("#token"),
  fileKey: $("#fileKey"),
  fetchBtn: $("#fetch-btn"),
  validateBtn: $("#validate-btn"),
  connStatus: $("#conn-status"),
  results: $("#results"),
  placeholder: $("#placeholder"),
  thumb: $("#thumb"),
  meta: $("#meta"),
  stats: $("#stats"),
  toast: $("#toast"),
};

let lastData = null; // cached response for "Copy JSON"

// ── Helpers ────────────────────────────────────────────────────────────────
function toast(msg, isError = false) {
  els.toast.textContent = msg;
  els.toast.classList.toggle("toast--err", isError);
  els.toast.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => els.toast.classList.remove("show"), 3200);
}

function setStatus(state, text) {
  els.connStatus.className = `pill pill--${state}`;
  els.connStatus.textContent = text;
}

function setLoading(btn, on) {
  btn.disabled = on;
  btn.classList.toggle("is-loading", on);
}

// The file key may be pasted as a full Figma URL — extract it.
function normaliseFileKey(raw) {
  const v = raw.trim();
  const m = v.match(/figma\.com\/(?:file|design)\/([a-zA-Z0-9]+)/);
  return m ? m[1] : v;
}

async function api(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

function relTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  const diff = (Date.now() - d.getTime()) / 1000;
  const units = [["year", 31536000], ["month", 2592000], ["day", 86400], ["hour", 3600], ["minute", 60]];
  for (const [name, secs] of units) {
    const n = Math.floor(diff / secs);
    if (n >= 1) return `${n} ${name}${n > 1 ? "s" : ""} ago`;
  }
  return "just now";
}

// ── Actions ──────────────────────────────────────────────────────────────────
async function validateToken() {
  const token = els.token.value.trim();
  if (!token) return toast("Enter a Figma access token first.", true);
  setLoading(els.validateBtn, true);
  try {
    const { user } = await api("/api/validate", { token });
    setStatus("ok", user.handle ? `Connected · ${user.handle}` : "Token valid");
    toast(`Token valid${user.handle ? ` — ${user.handle}` : ""}.`);
  } catch (err) {
    setStatus("err", "Invalid token");
    toast(err.message, true);
  } finally {
    setLoading(els.validateBtn, false);
  }
}

async function pullData(evt) {
  evt?.preventDefault();
  const token = els.token.value.trim();
  const fileKey = normaliseFileKey(els.fileKey.value);
  els.fileKey.value = fileKey;
  if (!token || !fileKey) return toast("Both a token and a file key are required.", true);

  setLoading(els.fetchBtn, true);
  try {
    const data = await api("/api/file", { token, fileKey });
    lastData = data;
    render(data);
    setStatus("ok", "Connected");
    toast("Design data loaded.");

    // Lazily load a live preview of the first page (best-effort).
    const firstPage = data.overview?.pages?.[0];
    if (!data.overview?.thumbnailUrl && firstPage) loadPreview(token, fileKey, firstPage.id);
  } catch (err) {
    setStatus("err", "Failed");
    toast(err.message, true);
  } finally {
    setLoading(els.fetchBtn, false);
  }
}

async function loadPreview(token, fileKey, nodeId) {
  try {
    const { images } = await api("/api/preview", { token, fileKey, ids: [nodeId], scale: 2 });
    const url = images?.[nodeId];
    if (url) els.thumb.innerHTML = `<img src="${esc(url)}" alt="File preview" loading="lazy" />`;
  } catch { /* preview is best-effort */ }
}

// ── Rendering ──────────────────────────────────────────────────────────────
function render(data) {
  const { overview, styles, components } = data;
  els.placeholder.hidden = true;
  els.results.hidden = false;

  // Thumbnail
  els.thumb.innerHTML = overview.thumbnailUrl
    ? `<img src="${esc(overview.thumbnailUrl)}" alt="File thumbnail" loading="lazy" />`
    : `<div class="thumb__ph">Loading preview…</div>`;

  // Meta
  els.meta.innerHTML = [
    ["File name", esc(overview.name)],
    ["Last modified", `${esc(relTime(overview.lastModified))} <span style="color:var(--faint)">· ${esc(new Date(overview.lastModified).toLocaleString())}</span>`],
    ["Version", esc(overview.version)],
    ["Editor", esc(overview.editorType || "figma")],
    ["Your role", esc(overview.role || "—")],
  ].map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("");

  // Stats
  const styleCount = styles.total;
  const compCount = components.total;
  els.stats.innerHTML = [
    ["Pages", overview.pageCount],
    ["Styles", styleCount],
    ["Components", compCount],
    ["Style groups", Object.keys(styles.byType).length],
  ].map(([label, num]) => `
    <div class="stat"><div class="stat__num">${num}</div><div class="stat__label">${label}</div></div>
  `).join("");

  renderPages(overview.pages);
  renderStyles(styles);
  renderComponents(components);
}

function renderPages(pages) {
  const el = $("#panel-pages");
  if (!pages?.length) return (el.innerHTML = `<div class="empty">No pages found.</div>`);
  el.innerHTML = pages.map((p) => `
    <div class="row">
      <span class="tag">${esc(p.type)}</span>
      <div class="row__grow">
        <div class="row__name">${esc(p.name)}</div>
        <div class="row__sub">${p.childCount} top-level ${p.childCount === 1 ? "layer" : "layers"}</div>
      </div>
    </div>
  `).join("");
}

const STYLE_LABELS = { FILL: "Colors / Fills", TEXT: "Text", EFFECT: "Effects", GRID: "Layout grids" };

function renderStyles(styles) {
  const el = $("#panel-styles");
  const types = Object.keys(styles.byType);
  if (!types.length) return (el.innerHTML = `<div class="empty">No published styles in this file.</div>`);
  el.innerHTML = types.map((type) => {
    const items = styles.byType[type];
    const rows = items.map((s) => `
      <div class="row">
        <span class="tag tag--style">${esc(type)}</span>
        <div class="row__grow">
          <div class="row__name">${esc(s.name)}</div>
          ${s.description ? `<div class="row__sub">${esc(s.description)}</div>` : ""}
        </div>
      </div>
    `).join("");
    return `<div class="group-title">${esc(STYLE_LABELS[type] || type)} · ${items.length}</div>${rows}`;
  }).join("");
}

function renderComponents(components) {
  const el = $("#panel-components");
  if (!components.components.length) return (el.innerHTML = `<div class="empty">No published components in this file.</div>`);
  el.innerHTML = components.components.map((c) => `
    <div class="row">
      <span class="tag tag--comp">Component</span>
      <div class="row__grow">
        <div class="row__name">${esc(c.name)}</div>
        <div class="row__sub">${c.containingFrame ? `in ${esc(c.containingFrame)} · ` : ""}${c.description ? esc(c.description) : "no description"}</div>
      </div>
    </div>
  `).join("");
}

// ── Wire up ──────────────────────────────────────────────────────────────────
els.form.addEventListener("submit", pullData);
els.validateBtn.addEventListener("click", validateToken);

$$(".reveal").forEach((b) =>
  b.addEventListener("click", () => {
    const input = $(`#${b.dataset.target}`);
    const revealed = input.type === "text";
    input.type = revealed ? "password" : "text";
    b.style.opacity = revealed ? "0.6" : "1";
  }),
);

$$(".tab").forEach((tab) =>
  tab.addEventListener("click", () => {
    $$(".tab").forEach((t) => t.classList.toggle("is-active", t === tab));
    $$(".panel").forEach((p) => p.classList.toggle("is-active", p.dataset.panel === tab.dataset.tab));
  }),
);

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-copy]");
  if (!btn || !lastData) return;
  const payload = lastData[btn.dataset.copy] ?? lastData;
  navigator.clipboard
    .writeText(JSON.stringify(payload, null, 2))
    .then(() => toast("Copied JSON to clipboard."))
    .catch(() => toast("Clipboard unavailable.", true));
});
