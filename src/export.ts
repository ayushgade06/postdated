import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  type ApiContext,
  allEvents,
  bombDetail,
  bombsOf,
  daysOf,
  NOT_RUN,
  shiftDetail,
  shiftSummary,
  shiftWindow,
  traceOf,
} from "./api.js";
import type { Ledger } from "./ledger.js";
import { currentReport, reportMarkdown } from "./report.js";
import { DEFAULT_WEB_DIR } from "./server.js";

export interface ExportOptions extends ApiContext {
  /** The shift to record; the newest when unset. */
  shiftId?: string | undefined;
  out: string;
  webDir?: string;
  now: () => number;
}

/** In a recording, the file that holds an API answer (the page's `dataPath`, written the same way). */
export function dataFile(apiPath: string): string {
  const [path = "", query = ""] = apiPath.replace(/^\/+/, "").split("?");
  const target = new URLSearchParams(query).get("target");
  return `data/${path.replace(/^api\//, "")}${target ? `-${target}` : ""}.json`;
}

/** The page for a folder `depth` levels below the site root: a recording, with a relative base. */
export function recordingPage(html: string, depth: number): string {
  const base = depth === 0 ? "./" : "../".repeat(depth);
  return html
    .replace('<base href="/" />', `<base href="${base}" />`)
    .replace('data-mode="live"', 'data-mode="recording"');
}

function pickShift(ledger: Ledger, shiftId: string | undefined) {
  const shift = shiftId ? ledger.getShift(shiftId) : ledger.newestShift();
  if (!shift) throw new Error(shiftId ? `No shift ${shiftId}` : "No shift yet. Run: postdated shift --hours 8");
  return shift;
}

/**
 * Writes a static copy of one shift that works without the server (GitHub Pages): the page and its fonts,
 * every API answer under `data/`, and `index.html` again at `report/`, `proof/` and `bombs/<id>/`.
 * Returns the written files, relative to `out`, sorted.
 */
export function exportSite(o: ExportOptions): string[] {
  const ctx: ApiContext = { ledger: o.ledger, config: o.config, dataDir: o.dataDir };
  const shift = pickShift(o.ledger, o.shiftId);
  const webDir = o.webDir ?? DEFAULT_WEB_DIR;
  const written: string[] = [];
  const write = (rel: string, text: string) => {
    const file = join(o.out, ...rel.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    written.push(rel);
  };
  const json = (apiPath: string, value: unknown) => write(dataFile(apiPath), `${JSON.stringify(value, null, 2)}\n`);

  mkdirSync(o.out, { recursive: true });
  cpSync(webDir, o.out, {
    recursive: true,
    filter: (src) =>
      !relative(webDir, src)
        .split(sep)
        .some((p) => p.startsWith(".")),
  });
  for (const entry of readdirSync(webDir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) written.push(relative(webDir, join(entry.parentPath, entry.name)).split(sep).join("/"));
  }
  const html = readFileSync(join(webDir, "index.html"), "utf8");
  write("index.html", recordingPage(html, 0));
  write("report/index.html", recordingPage(html, 1));
  write("proof/index.html", recordingPage(html, 1));

  const id = shift.id;
  json("healthz", { ok: true, shift: id, lastHeartbeat: null });
  json("api/shifts", [shiftSummary(o.ledger, shift)]);
  json(`api/shifts/${id}`, shiftDetail(ctx, id));
  json(`api/shifts/${id}/days`, daysOf(ctx, id, {}));
  for (const target of shiftWindow(shift).targets) {
    json(`api/shifts/${id}/days?target=${target}`, daysOf(ctx, id, { target }));
  }
  const bombs = bombsOf(ctx, id);
  json(`api/shifts/${id}/bombs`, bombs);
  for (const b of bombs) {
    json(`api/bombs/${b.id}`, bombDetail(ctx, b.id));
    write(`bombs/${b.id}/index.html`, recordingPage(html, 2));
  }
  json(`api/shifts/${id}/events`, allEvents(o.ledger, id));
  const report = currentReport(o.ledger, o.dataDir, id, o.config.model, o.now());
  json(`api/shifts/${id}/report`, report);
  write(`data/shifts/${id}/report.md`, reportMarkdown(report));
  // The trace as the Proof page shows it; the raw file holds Tirion's briefs and stays on this machine.
  json(`api/shifts/${id}/trace`, traceOf(ctx, id));
  json("api/backtest", NOT_RUN);
  json("api/forecast", NOT_RUN);
  return [...new Set(written)].sort((a, b) => a.localeCompare(b));
}
