import { html, type HtmlValue, type SafeHtml } from "./html";

/**
 * The page frame every admin page shares, and the stylesheet, served at
 * /admin/style.css so the CSP needs no 'unsafe-inline'. No client JS
 * anywhere: forms post and redirect.
 */

export type Section = "devices" | "sources" | "settings" | "password";

export interface PageOptions {
  title: string;
  body: SafeHtml;
  /** Signed in: the session's CSRF token, which also turns on the menu and the sign-out button. */
  csrf?: string;
  section?: Section;
  /** A one-line success message above the page. */
  notice?: string | null;
  /** A one-line error above the page. */
  error?: string | null;
}

export const csrfField = (csrf: string): SafeHtml => html`<input type="hidden" name="_csrf" value="${csrf}">`;

const NAV: [Section, string, string][] = [
  ["devices", "/admin", "Devices"],
  ["sources", "/admin/sources", "Sources"],
  ["settings", "/admin/settings", "Settings"],
  ["password", "/admin/password", "Password"],
];

export function page(o: PageOptions): string {
  const nav: HtmlValue =
    o.csrf === undefined
      ? null
      : html`<nav>${NAV.map(([key, href, label]) => html`<a href="${href}"${key === o.section ? html` aria-current="page"` : ""}>${label}</a>`)}
<form method="post" action="/admin/logout" class="inline">${csrfField(o.csrf)}<button class="link">Sign out</button></form></nav>`;
  return html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${o.title} · mdvju server</title><link rel="stylesheet" href="/admin/style.css">
<link rel="icon" type="image/png" sizes="32x32" href="/admin/favicon.png"><link rel="apple-touch-icon" href="/admin/icon.png"></head>
<body><header><strong class="brand"><img src="/admin/icon.png" alt="" width="32" height="32">mdvju server</strong>${nav}</header>
<main><h1>${o.title}</h1>
${o.notice ? html`<p class="notice" role="status">${o.notice}</p>` : ""}${o.error ? html`<p class="error" role="alert">${o.error}</p>` : ""}
${o.body}</main></body></html>
`.value;
}

export const STYLE = `
:root { color-scheme: light dark; --bg: #fff; --fg: #1c1c1e; --muted: #6b6b70; --line: #d8d8dc; --accent: #0a64d8; --ok-bg: #e6f4ea; --err-bg: #fdecea; --err: #b3261e; }
@media (prefers-color-scheme: dark) { :root { --bg: #161618; --fg: #ececf0; --muted: #a0a0a8; --line: #3a3a40; --accent: #5aa0ff; --ok-bg: #1d3324; --err-bg: #3d1f1d; --err: #ff8a80; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
header { display: flex; flex-wrap: wrap; gap: .5rem 1.5rem; align-items: center; padding: .75rem 1rem; border-bottom: 1px solid var(--line); }
.brand { display: flex; gap: .5rem; align-items: center; }
.brand img { border-radius: 6px; background: #fff; }
nav { display: flex; flex-wrap: wrap; gap: .25rem 1rem; align-items: center; }
nav a { color: var(--fg); text-decoration: none; }
nav a[aria-current] { font-weight: 600; border-bottom: 2px solid var(--accent); }
main { max-width: 52rem; padding: 1rem; margin: 0 auto; }
h1 { font-size: 1.4rem; margin: .5rem 0 1rem; }
h2 { font-size: 1.1rem; margin: 1.5rem 0 .5rem; }
a { color: var(--accent); }
.muted, small { color: var(--muted); }
.notice { background: var(--ok-bg); padding: .5rem .75rem; border-radius: 6px; }
.error { background: var(--err-bg); color: var(--err); padding: .5rem .75rem; border-radius: 6px; }
form.stack { display: grid; gap: .75rem; max-width: 30rem; }
label { display: grid; gap: .2rem; font-weight: 500; }
label.check { display: flex; gap: .5rem; align-items: baseline; font-weight: 400; }
input[type=text], input[type=password], input[type=url], select { font: inherit; padding: .45rem .55rem; border: 1px solid var(--line); border-radius: 6px; background: var(--bg); color: var(--fg); width: 100%; }
button { font: inherit; padding: .4rem .9rem; border-radius: 6px; border: 1px solid var(--accent); background: var(--accent); color: #fff; cursor: pointer; }
button.secondary { background: transparent; color: var(--accent); }
button.danger { background: var(--err); border-color: var(--err); }
button.link { background: none; border: none; color: var(--accent); padding: 0; }
button:disabled { opacity: .4; cursor: default; }
fieldset { border: 1px solid var(--line); border-radius: 6px; display: grid; gap: .25rem; }
form.inline { display: inline; margin: 0; }
.table { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: .45rem .5rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 600; font-size: .9rem; color: var(--muted); }
code, .code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .9em; word-break: break-all; }
.tag { font-size: .8rem; border: 1px solid var(--line); border-radius: 4px; padding: 0 .3rem; color: var(--muted); }
.qr svg { width: 15rem; height: auto; max-width: 100%; background: #fff; padding: .5rem; border-radius: 6px; }
.actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin: 1rem 0; }
`;
