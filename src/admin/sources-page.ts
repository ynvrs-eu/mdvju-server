import type { Request, Response, Router } from "express";
import * as fs from "fs";
import type { SourceInfo } from "../../shared/api-types";
import { ConfigError, resolveConfig } from "../config";
import { SettingsFileError, type SettingsFile, type SourceEntry } from "../settings";
import { folderSourceRoot, SOURCE_TYPES } from "../source-types";
import { numbered, sourceNameProblem } from "../sources";
import { html, type SafeHtml } from "./html";
import { csrfField } from "./layout";
import { asyncHandler, field, sendSignedIn, signedIn, type AdminContext } from "./router";

/**
 * The Sources page (/admin/sources). Every source the server serves is in
 * the list, the vault from VAULT_ROOT (compose) included, in the order the
 * app shows them. Each has an id, set when it's added and never changed:
 * with two or more sources it starts every path, so links, home and
 * favourites stay put when a source is renamed or moved. The name is only
 * what the app shows.
 *
 * The server can't make a Docker mount, so a folder source is any
 * subfolder of SOURCES_DIR the container can already see; one parent
 * mount at /sources makes every folder under it available without a
 * compose edit. Until the first change there is no saved list: the
 * sources are derived from the folder names (config.ts). The first change
 * saves that list with the change applied, which fixes the ids.
 */

/** A change the page refuses, with the message to show. */
class Refused extends Error {}

/** The types the page offers; only "folder" exists so far. */
const LATER_TYPES = ["GitHub", "Forgejo", "Nextcloud", "OneDrive", "Google Drive"];

const NOTICES: Record<string, string> = {
  added: "Source added. Devices see it on their next refresh.",
  removed: "Source removed. Its folder is untouched and can be added again.",
  renamed: "Source renamed. Devices show the new name on their next refresh.",
  moved: "Order changed. Devices show it on their next refresh.",
};

const SECOND_SOURCE_NOTE =
  "With two sources, the app shows sources at the top and every note's path starts with its source. Home and favourites move along automatically; links shared before keep working.";

export function sourcesPages(router: Router, ctx: AdminContext): void {
  const { runtime } = ctx;
  const sourcesDir = () => runtime.config().sourcesDir;

  /**
   * The list as it stands, every entry with its id: the saved one, or,
   * with none saved, the sources derived when the server started or last
   * applied a change. A folder mounted since then isn't among them, so it
   * can be added.
   */
  function currentList(file: SettingsFile): SourceEntry[] {
    if (file.sources === undefined) return runtime.config().sourceList;
    return resolveConfig(ctx.env, file).sourceList;
  }

  /** Applies a change to the list; validation errors become Refused, nothing is written then. */
  async function change(edit: (list: SourceEntry[]) => SourceEntry[]): Promise<void> {
    try {
      await runtime.save((file) => {
        const edited = edit(currentList(file));
        // The derived list may hold a link to a folder outside SOURCES_DIR
        // (a host install without Docker), which a saved list can't hold:
        // saving would drop that source without a word. Checked on the list
        // as edited, so that source can still be removed here.
        if (file.sources === undefined) {
          for (const e of edited) {
            if (e.type !== "folder" || e.vault === true) continue;
            const found = folderSourceRoot(sourcesDir(), e.folder);
            if ("problem" in found) throw new Refused(`The source "${e.name ?? e.id}" can't be kept in a saved list: ${found.problem}. Mount it under SOURCES_DIR instead, or remove it here.`);
          }
        }
        return { ...file, sources: edited };
      });
    } catch (err) {
      if (err instanceof ConfigError || err instanceof SettingsFileError) throw new Refused(err.message);
      throw err;
    }
  }

  /** The list for a page, or null after sending the error page. */
  function listOrError(res: Response): SourceEntry[] | null {
    try {
      return currentList(runtime.settings.read());
    } catch (err) {
      sendSignedIn(res, 500, { title: "Sources", section: "sources", error: (err as Error).message, body: html`` });
      return null;
    }
  }

  /** Why `name` can't be a source's name beside `others`, or null. */
  function nameProblem(name: string, others: SourceEntry[]): string | null {
    const problem = sourceNameProblem(name);
    if (problem) return problem.charAt(0).toUpperCase() + problem.slice(1) + ".";
    if (others.some((e) => (e.name ?? e.id) === name)) return `There is a source named "${name}" already.`;
    return null;
  }

  /** The subfolders of SOURCES_DIR that could be added: not in the list yet, and usable. */
  function candidates(list: SourceEntry[]): string[] {
    const dir = sourcesDir();
    if (!dir) return [];
    const used = new Set(list.filter((e) => e.type === "folder").map((e) => e.folder));
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .map((d) => d.name)
        .filter((n) => !n.startsWith(".") && !used.has(n) && !("problem" in folderSourceRoot(dir, n)))
        .sort();
    } catch {
      return [];
    }
  }

  const shownName = (e: SourceEntry) => e.name ?? e.id ?? "";
  const typeLabel = (e: SourceEntry): SafeHtml => (SOURCE_TYPES[e.type] ? html`${SOURCE_TYPES[e.type].label}` : html`${e.type} <small>(not known to this server version)</small>`);

  const listPage = async (req: Request, res: Response, status: number, error: string | null = null) => {
    const csrf = signedIn(res).session.csrf;
    const config = runtime.config();
    const list = listOrError(res);
    if (list === null) return;
    const infos = new Map<string, SourceInfo>((await runtime.sourceInfos()).map((s) => [s.id, s]));
    const move = (id: string, direction: "up" | "down", label: string, disabled: boolean): SafeHtml =>
      html`<form method="post" action="/admin/sources/move" class="inline">${csrfField(csrf)}<input type="hidden" name="id" value="${id}"><input type="hidden" name="direction" value="${direction}"><button class="link" title="Move ${direction}" aria-label="Move ${shownName(list.find((e) => e.id === id)!)} ${direction}"${disabled ? html` disabled` : ""}>${label}</button></form>`;
    const rows = list.map((e, i) => {
      const id = e.id!;
      const info = infos.get(id);
      const main = e.vault === true;
      return html`<tr><td>${shownName(e)}${main ? html` <span class="tag">Main vault (from compose)</span>` : ""}</td>
<td><code>${id}</code><br><small>used in links</small></td><td>${typeLabel(e)}</td>
<td>${info ? info.location : e.type === "folder" && e.folder ? html`Folder “${e.folder}” in the sources folder` : ""}</td>
<td>${info ? String(info.noteCount) : html`<span class="error">not served: see the log</span>`}</td>
<td>${move(id, "up", "↑", i === 0)} ${move(id, "down", "↓", i === list.length - 1)} · <a href="/admin/sources/rename?id=${encodeURIComponent(id)}">Rename…</a>${main ? "" : html` · <a href="/admin/sources/remove?id=${encodeURIComponent(id)}">Remove…</a>`}</td></tr>`;
    });
    const folders = candidates(list);
    const addFolder: SafeHtml = !config.sourcesDir
      ? html`<p class="muted">SOURCES_DIR isn't set, so there are no folders to choose from (docker-compose.yml sets it to /sources).</p>`
      : folders.length === 0
        ? html`<p class="muted">Every folder in <code>${config.sourcesDir}</code> is a source already. Mount more under it to add them here.</p>`
        : html`<form method="post" action="/admin/sources/add" class="stack">${csrfField(csrf)}
<fieldset><legend>Type</legend>
<label class="check"><input type="radio" name="type" value="folder" checked> Folder</label>
${LATER_TYPES.map((t) => html`<label class="check muted"><input type="radio" name="type" value="${t}" disabled> ${t} <small>(later)</small></label>`)}
</fieldset>
<label>Folder in <code>${config.sourcesDir}</code><select name="folder">${folders.map((c) => html`<option>${c}</option>`)}</select></label>
<label>Name in the app <small>empty: the folder's name</small><input type="text" name="name" maxlength="60" autocomplete="off"></label>
<div><button>Next…</button></div></form>`;
    sendSignedIn(res, status, {
      title: "Sources",
      section: "sources",
      error,
      notice: NOTICES[String(req.query.done)] ?? null,
      body: html`<p>Every folder of notes the server serves is a source, the main vault included, in the order the app shows them. With one source the app shows its folders directly; with two or more it shows the sources at the top.</p>
${config.sourcesListed ? "" : html`<p class="muted">No list saved yet: the vault and every folder in SOURCES_DIR are sources, with ids from their folder names. The first change here saves the list, which fixes the ids.</p>`}
<div class="table"><table><thead><tr><th>Name</th><th>Id</th><th>Type</th><th>Location</th><th>Notes</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
<h2>Add a source</h2>
${addFolder}
<h2>Not possible from here</h2>
<p>A folder outside <code>${config.sourcesDir ?? "SOURCES_DIR"}</code> (another disk, a new network share), or a source the server may only read, needs a volume in <code>docker-compose.yml</code> and <code>docker compose up -d</code>:</p>
<pre class="code">- type: bind
  source: /srv/work-notes
  target: /sources/Work
  read_only: true</pre>
<p>The main vault is the <code>/vault</code> volume: it can be renamed and moved here, but not removed.</p>`,
    });
  };

  router.get("/sources", asyncHandler((req: Request, res: Response) => listPage(req, res, 200)));

  /** What an add would save, or why not: the new entry, and whether it makes the second source. */
  function plannedAdd(list: SourceEntry[], folder: string, name: string): { entry: SourceEntry; second: boolean } {
    const found = folderSourceRoot(sourcesDir(), folder);
    if ("problem" in found) throw new Refused(`That folder can't be a source: ${found.problem}.`);
    if (list.some((e) => e.type === "folder" && e.folder === folder)) throw new Refused(`The folder ${folder} is a source already.`);
    const problem = nameProblem(name, list);
    if (problem) throw new Refused(problem);
    // The id: the name, numbered past the ids in use. Never changed afterwards.
    const id = numbered([name], "-", list.map((e) => e.id!))[0];
    return { entry: { id, name, type: "folder", folder }, second: list.length === 1 };
  }

  // Add, step 1: shows the id the source will get (and, for the second
  // source, what changes in the app) before anything is saved.
  router.post(
    "/sources/add",
    asyncHandler(async (req: Request, res: Response) => {
      const folder = field(req, "folder");
      const name = field(req, "name").trim() || folder;
      const list = listOrError(res);
      if (list === null) return;
      let planned: { entry: SourceEntry; second: boolean };
      try {
        if (field(req, "type") !== "folder") throw new Refused("Only folder sources can be added so far.");
        planned = plannedAdd(list, folder, name);
      } catch (err) {
        if (err instanceof Refused) return listPage(req, res, 400, err.message);
        throw err;
      }
      sendSignedIn(res, 200, {
        title: `Add "${name}"`,
        section: "sources",
        body: html`<p>The folder <code>${folder}</code> becomes the source <strong>${name}</strong>, with the id <code>${planned.entry.id!}</code>. The id is used in links and never changes; the name can be changed at any time.</p>
${planned.second ? html`<p class="notice">${SECOND_SOURCE_NOTE}</p>` : ""}
<form method="post" action="/admin/sources/add/confirm" class="actions">${csrfField(signedIn(res).session.csrf)}
<input type="hidden" name="folder" value="${folder}"><input type="hidden" name="name" value="${name}"><input type="hidden" name="id" value="${planned.entry.id!}"><button>Add source</button> <a href="/admin/sources">Cancel</a></form>`,
      });
    }),
  );

  router.post(
    "/sources/add/confirm",
    asyncHandler(async (req: Request, res: Response) => {
      const folder = field(req, "folder");
      const name = field(req, "name").trim() || folder;
      // The id the confirmation page showed: if the list changed since and
      // the source would get another one, nothing is saved.
      const shownId = field(req, "id");
      let added: SourceEntry | undefined;
      try {
        await change((list) => {
          added = plannedAdd(list, folder, name).entry;
          if (added.id !== shownId) throw new Refused(`The sources changed meanwhile: this one would now get the id "${added.id}", not the "${shownId}" shown. Nothing was added; check the list and add it again.`);
          return [...list, added];
        });
      } catch (err) {
        if (err instanceof Refused) return listPage(req, res, 400, err.message);
        throw err;
      }
      ctx.log(`admin: source "${added!.id}" added (folder ${folder}, name "${name}")`);
      res.redirect(303, "/admin/sources?done=added");
    }),
  );

  const findEntry = (id: unknown): SourceEntry | undefined => (typeof id === "string" ? currentList(runtime.settings.read()).find((e) => e.id === id) : undefined);

  const missing = (res: Response) =>
    sendSignedIn(res, 404, { title: "No such source", section: "sources", body: html`<p><a href="/admin/sources">Back to the sources</a></p>` });

  router.post(
    "/sources/move",
    asyncHandler(async (req: Request, res: Response) => {
      const id = field(req, "id");
      const step = field(req, "direction") === "up" ? -1 : 1;
      if (!findEntry(id)) return missing(res);
      try {
        await change((list) => {
          const at = list.findIndex((e) => e.id === id);
          if (at === -1) throw new Refused(`There is no source "${id}" any more.`);
          const to = at + step;
          if (to < 0 || to >= list.length) return list;
          const next = [...list];
          [next[at], next[to]] = [next[to], next[at]];
          return next;
        });
      } catch (err) {
        if (err instanceof Refused) return listPage(req, res, 400, err.message);
        throw err;
      }
      ctx.log(`admin: source "${id}" moved ${step < 0 ? "up" : "down"}`);
      res.redirect(303, "/admin/sources?done=moved");
    }),
  );

  const renamePage = (res: Response, entry: SourceEntry, status: number, error: string | null = null, newName = "") => {
    sendSignedIn(res, status, {
      title: `Rename "${shownName(entry)}"`,
      section: "sources",
      error,
      body: html`<p>Only the name the app shows changes. The id <code>${entry.id!}</code> stays, so links, home and favourites in this source are untouched. The folder on disk stays as it is.</p>
<form method="post" action="/admin/sources/rename" class="stack">${csrfField(signedIn(res).session.csrf)}
<input type="hidden" name="id" value="${entry.id!}">
<label>New name <input type="text" name="newName" value="${newName || shownName(entry)}" maxlength="60" required autocomplete="off"></label>
<div class="actions"><button>Rename</button> <a href="/admin/sources">Cancel</a></div></form>
<p class="muted">The id can't be changed. To give a source another id, remove it and add it again; its favourites then stay with the old id, hidden.</p>`,
    });
  };

  router.get("/sources/rename", (req: Request, res: Response) => {
    const entry = findEntry(req.query.id);
    if (!entry) return missing(res);
    renamePage(res, entry, 200);
  });

  router.post(
    "/sources/rename",
    asyncHandler(async (req: Request, res: Response) => {
      const entry = findEntry(field(req, "id"));
      if (!entry) return missing(res);
      const newName = field(req, "newName").trim();
      if (newName === shownName(entry)) {
        res.redirect(303, "/admin/sources");
        return;
      }
      try {
        await change((list) => {
          const others = list.filter((e) => e.id !== entry.id);
          if (others.length === list.length) throw new Refused(`There is no source "${entry.id}" any more.`);
          const problem = nameProblem(newName, others);
          if (problem) throw new Refused(problem);
          return list.map((e) => (e.id === entry.id ? { ...e, name: newName } : e));
        });
      } catch (err) {
        if (err instanceof Refused) return renamePage(res, entry, 400, err.message, newName);
        throw err;
      }
      ctx.log(`admin: source "${entry.id}" renamed to "${newName}"`);
      res.redirect(303, "/admin/sources?done=renamed");
    }),
  );

  const removable = (entry: SourceEntry) => entry.vault !== true;

  router.get("/sources/remove", (req: Request, res: Response) => {
    const entry = findEntry(req.query.id);
    if (!entry) return missing(res);
    if (!removable(entry)) {
      sendSignedIn(res, 400, {
        title: "The main vault stays",
        section: "sources",
        error: "The main vault is the /vault volume in docker-compose.yml: to stop serving it, change compose. It can be renamed and moved here.",
        body: html`<p><a href="/admin/sources">Back to the sources</a></p>`,
      });
      return;
    }
    sendSignedIn(res, 200, {
      title: `Remove "${shownName(entry)}"`,
      section: "sources",
      body: html`<p>The app stops showing <strong>${shownName(entry)}</strong>. The folder and its notes are untouched${entry.type === "folder" && entry.folder ? html` (<code>${entry.folder}</code>)` : ""}. Favourites in it are kept and come back if you add it again with the same id (<code>${entry.id!}</code>).</p>
<form method="post" action="/admin/sources/remove" class="actions">${csrfField(signedIn(res).session.csrf)}
<input type="hidden" name="id" value="${entry.id!}"><button class="danger">Remove</button> <a href="/admin/sources">Cancel</a></form>`,
    });
  });

  router.post(
    "/sources/remove",
    asyncHandler(async (req: Request, res: Response) => {
      const id = field(req, "id");
      const entry = findEntry(id);
      if (!entry) return missing(res);
      try {
        if (!removable(entry)) throw new Refused("The main vault can't be removed here: it is the /vault volume in docker-compose.yml.");
        await change((list) => list.filter((e) => e.id !== id));
      } catch (err) {
        if (err instanceof Refused) return listPage(req, res, 400, err.message);
        throw err;
      }
      ctx.log(`admin: source "${id}" removed`);
      res.redirect(303, "/admin/sources?done=removed");
    }),
  );
}
