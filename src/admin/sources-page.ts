import type { Request, Response, Router } from "express";
import * as fs from "fs";
import * as path from "path";
import { ConfigError } from "../config";
import { SettingsFileError, type SettingsFile, type SourceEntry } from "../settings";
import { folderSourceRoot, sourceNameProblem, type Source } from "../sources";
import { moveStatePrefix } from "../viewer-state";
import { html, type SafeHtml } from "./html";
import { csrfField } from "./layout";
import { asyncHandler, field, sendSignedIn, signedIn, type AdminContext } from "./router";
import type { SaveHooks } from "../runtime";

/**
 * The Sources page (/admin/sources). The server can't make a Docker mount,
 * so a folder source is any subfolder of SOURCES_DIR the container can
 * already see; one parent mount at /sources makes every folder under it
 * available without a compose edit. The list is saved in settings.json
 * with each entry's `type`; "folder" is the only type so far, and the page
 * keeps each type's "add" form in its own section so others can follow.
 *
 * Until the first change there is no saved list: every subfolder is a
 * source named after itself (as v1.2.0). The first change saves that list
 * with the change applied.
 */

/**
 * The list as it stands: the saved one, or, with none saved, the sources
 * served now (every subfolder of SOURCES_DIR when the server started or
 * last applied a change). A folder mounted since then isn't among them,
 * so it can be added.
 */
function currentList(file: SettingsFile, served: Source[]): SourceEntry[] {
  if (file.sources !== undefined) return file.sources;
  return served.map((s) => ({ type: "folder", name: s.name, folder: path.basename(s.root) }));
}

/** A change the page refuses, with the message to show. */
class Refused extends Error {}

const TYPE_LABEL: Record<string, string> = { folder: "Folder" };

const NOTICES: Record<string, string> = {
  added: "Source added. Devices see it on their next refresh.",
  removed: "Source removed. Its folder is untouched and can be added again.",
  renamed: "Source renamed. Home and favourites in it moved along; devices may need to refresh.",
};

export function sourcesPages(router: Router, ctx: AdminContext): void {
  const { runtime } = ctx;
  const sourcesDir = () => runtime.config().sourcesDir;

  /** Applies a change to the list; validation errors become Refused, nothing is written then. */
  async function change(edit: (list: SourceEntry[]) => SourceEntry[], hooks?: SaveHooks): Promise<void> {
    try {
      await runtime.save((file) => {
        const list = currentList(file, runtime.config().extraSources);
        const edited = edit(list);
        // The implicit list may hold a link to a folder outside SOURCES_DIR
        // (a host install without Docker), which a saved list can't hold:
        // saving would drop that source without a word. Checked on the list
        // as edited, so that source can still be removed here.
        if (file.sources === undefined) {
          for (const e of edited) {
            const found = folderSourceRoot(sourcesDir(), e.folder);
            if ("problem" in found) throw new Refused(`The source "${e.name}" can't be kept in a saved list: ${found.problem}. Mount it under SOURCES_DIR instead, or remove it here.`);
          }
        }
        return { ...file, sources: edited };
      }, hooks);
    } catch (err) {
      if (err instanceof ConfigError || err instanceof SettingsFileError) throw new Refused(err.message);
      throw err;
    }
  }

  /** Why `name` can't be used for a source (beside `others`), or null; shadowing needs `hide`. */
  function nameProblem(name: string, others: SourceEntry[], hide: boolean): string | null {
    const problem = sourceNameProblem(name);
    if (problem) return problem.charAt(0).toUpperCase() + problem.slice(1) + ".";
    if (others.some((e) => e.name === name)) return `There is a source named "${name}" already.`;
    if (!hide && fs.existsSync(path.join(runtime.config().vaultRoot, name))) {
      return `The vault has its own top-level "${name}". Tick "hide the vault's folder" to put the source in its place, or choose another name.`;
    }
    return null;
  }

  const listPage = (req: Request, res: Response, status: number, error: string | null = null) => {
    const csrf = signedIn(res).session.csrf;
    const config = runtime.config();
    let list: SourceEntry[];
    try {
      list = currentList(runtime.settings.read(), config.extraSources);
    } catch (err) {
      sendSignedIn(res, 500, { title: "Sources", section: "sources", error: (err as Error).message, body: html`` });
      return;
    }
    const live = new Set(config.extraSources.map((s) => s.name));
    const used = new Set(list.filter((e) => e.type === "folder").map((e) => e.folder));
    const candidates = config.sourcesDir
      ? (() => {
          try {
            return fs
              .readdirSync(config.sourcesDir, { withFileTypes: true })
              .map((d) => d.name)
              .filter((n) => !n.startsWith(".") && !used.has(n) && !("problem" in folderSourceRoot(config.sourcesDir, n)))
              .sort();
          } catch {
            return [];
          }
        })()
      : [];
    const rows = list.map(
      (e) => html`<tr><td>${e.name}</td><td>${TYPE_LABEL[e.type] ?? html`${e.type} <small>(not known to this server version)</small>`}</td>
<td>${e.type === "folder" ? html`<code>${e.folder ?? ""}</code>` : ""}</td><td>${live.has(e.name) ? "served" : html`<span class="error">not served: see the log</span>`}</td>
<td><a href="/admin/sources/rename?name=${encodeURIComponent(e.name)}">Rename…</a> · <a href="/admin/sources/remove?name=${encodeURIComponent(e.name)}">Remove…</a></td></tr>`,
    );
    const addFolder: SafeHtml = !config.sourcesDir
      ? html`<p class="muted">SOURCES_DIR isn't set, so there are no folders to choose from (docker-compose.yml sets it to /sources).</p>`
      : candidates.length === 0
        ? html`<p class="muted">Every folder in <code>${config.sourcesDir}</code> is a source already. Mount more under it to add them here.</p>`
        : html`<form method="post" action="/admin/sources/add" class="stack">${csrfField(csrf)}
<label>Folder in <code>${config.sourcesDir}</code><select name="folder">${candidates.map((c) => html`<option>${c}</option>`)}</select></label>
<label>Name in the app <small>empty: the folder's name</small><input type="text" name="name" maxlength="60" autocomplete="off"></label>
<label class="check"><input type="checkbox" name="hideVaultFolder" value="1"> Hide the vault's own top-level folder of the same name, if it has one</label>
<div><button>Add source</button></div></form>`;
    sendSignedIn(res, status, {
      title: "Sources",
      section: "sources",
      error,
      notice: NOTICES[String(req.query.done)] ?? null,
      body: html`<p>The vault is always served. Each source below shows in the app as a top-level folder of its name, and links in its notes find only its own notes.</p>
${config.sourcesListed ? "" : html`<p class="muted">No list saved yet: every folder in SOURCES_DIR is a source named after itself. The first change here saves the list.</p>`}
${list.length === 0 ? html`<p class="muted">No sources besides the vault.</p>` : html`<div class="table"><table><thead><tr><th>Name</th><th>Type</th><th>Folder</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`}
<h2>Add a folder source</h2>
${addFolder}
<h2>Not possible from here</h2>
<p>A folder outside <code>${config.sourcesDir ?? "SOURCES_DIR"}</code> (another disk, a new network share), or a source the server may only read, needs a volume in <code>docker-compose.yml</code> and <code>docker compose up -d</code>:</p>
<pre class="code">- type: bind
  source: /srv/work-notes
  target: /sources/Work
  read_only: true</pre>`,
    });
  };

  router.get("/sources", (req: Request, res: Response) => listPage(req, res, 200));

  router.post(
    "/sources/add",
    asyncHandler(async (req: Request, res: Response) => {
      const folder = field(req, "folder");
      const name = field(req, "name").trim() || folder;
      const hide = field(req, "hideVaultFolder") === "1";
      try {
        const found = folderSourceRoot(sourcesDir(), folder);
        if ("problem" in found) throw new Refused(`That folder can't be a source: ${found.problem}.`);
        await change((list) => {
          if (list.some((e) => e.type === "folder" && e.folder === folder)) throw new Refused(`The folder ${folder} is a source already.`);
          const problem = nameProblem(name, list, hide);
          if (problem) throw new Refused(problem);
          return [...list, { type: "folder", name, folder }];
        });
      } catch (err) {
        if (err instanceof Refused) return listPage(req, res, 400, err.message);
        throw err;
      }
      ctx.log(`admin: source "${name}" added (folder ${folder})`);
      res.redirect(303, "/admin/sources?done=added");
    }),
  );

  const findEntry = (name: unknown): SourceEntry | undefined =>
    typeof name === "string" ? currentList(runtime.settings.read(), runtime.config().extraSources).find((e) => e.name === name) : undefined;

  const missing = (res: Response) =>
    sendSignedIn(res, 404, { title: "No such source", section: "sources", body: html`<p><a href="/admin/sources">Back to the sources</a></p>` });

  const renamePage = (res: Response, entry: SourceEntry, status: number, error: string | null = null, newName = "") => {
    sendSignedIn(res, status, {
      title: `Rename "${entry.name}"`,
      section: "sources",
      error,
      body: html`<p>The folder on disk stays as it is. Home and favourites in this source move along. Devices show the new name after a refresh; one that is offline may still try the old one until then.</p>
<form method="post" action="/admin/sources/rename" class="stack">${csrfField(signedIn(res).session.csrf)}
<input type="hidden" name="name" value="${entry.name}">
<label>New name <input type="text" name="newName" value="${newName || entry.name}" maxlength="60" required autocomplete="off"></label>
<label class="check"><input type="checkbox" name="hideVaultFolder" value="1"> Hide the vault's own top-level folder of the new name, if it has one</label>
<div class="actions"><button>Rename</button> <a href="/admin/sources">Cancel</a></div></form>`,
    });
  };

  router.get("/sources/rename", (req: Request, res: Response) => {
    const entry = findEntry(req.query.name);
    if (!entry) return missing(res);
    renamePage(res, entry, 200);
  });

  router.post(
    "/sources/rename",
    asyncHandler(async (req: Request, res: Response) => {
      const entry = findEntry(field(req, "name"));
      if (!entry) return missing(res);
      const newName = field(req, "newName").trim();
      if (newName === entry.name) {
        res.redirect(303, "/admin/sources");
        return;
      }
      // Home and favourites move once the rename is known to be good, just
      // before the list is written, and move back if that write fails.
      const vaultRoot = runtime.config().vaultRoot;
      let moved = false;
      let moveError: Error | null = null;
      try {
        await change(
          (list) => {
            const others = list.filter((e) => e.name !== entry.name);
            if (others.length === list.length) throw new Refused(`There is no source "${entry.name}" any more.`);
            const problem = nameProblem(newName, others, field(req, "hideVaultFolder") === "1");
            if (problem) throw new Refused(problem);
            return list.map((e) => (e.name === entry.name ? { ...e, name: newName } : e));
          },
          {
            beforeWrite: () => {
              try {
                moved = moveStatePrefix(vaultRoot, entry.name, newName);
              } catch (err) {
                moveError = err as Error;
              }
            },
            undo: () => {
              if (moved) moveStatePrefix(vaultRoot, newName, entry.name);
            },
          },
        );
      } catch (err) {
        if (err instanceof Refused) return renamePage(res, entry, 400, err.message, newName);
        throw err;
      }
      ctx.log(`admin: source "${entry.name}" renamed to "${newName}"`);
      if (moveError !== null) {
        ctx.warn(`admin: home and favourites not moved to "${newName}": ${(moveError as Error).message}`);
        sendSignedIn(res, 500, {
          title: "Renamed, but…",
          section: "sources",
          error: "The source is renamed, but home and favourites couldn't be moved to the new name (the log has why). Set them again in the app.",
          body: html`<p><a href="/admin/sources">Back to the sources</a></p>`,
        });
        return;
      }
      res.redirect(303, "/admin/sources?done=renamed");
    }),
  );

  router.get("/sources/remove", (req: Request, res: Response) => {
    const entry = findEntry(req.query.name);
    if (!entry) return missing(res);
    sendSignedIn(res, 200, {
      title: `Remove "${entry.name}"`,
      section: "sources",
      body: html`<p>The app stops showing <strong>${entry.name}</strong>. No file is touched: ${entry.type === "folder" ? html`the folder <code>${entry.folder ?? ""}</code> stays and can be added again.` : "its files stay where they are."} Home and favourites in it stay, and behave like deleted notes.</p>
<form method="post" action="/admin/sources/remove" class="actions">${csrfField(signedIn(res).session.csrf)}
<input type="hidden" name="name" value="${entry.name}"><button class="danger">Remove</button> <a href="/admin/sources">Cancel</a></form>`,
    });
  });

  router.post(
    "/sources/remove",
    asyncHandler(async (req: Request, res: Response) => {
      const name = field(req, "name");
      if (!findEntry(name)) return missing(res);
      try {
        await change((list) => list.filter((e) => e.name !== name));
      } catch (err) {
        if (err instanceof Refused) return listPage(req, res, 400, err.message);
        throw err;
      }
      ctx.log(`admin: source "${name}" removed`);
      res.redirect(303, "/admin/sources?done=removed");
    }),
  );
}
