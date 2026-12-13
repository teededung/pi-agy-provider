/**
 * /agy-usage UI — instant stale-while-revalidate quota viewer.
 *
 * When a cached report exists in `<agentDir>/antigravity/usage-cache.json`,
 * opens immediately (~0 ms) with the cached quota bars and silently refreshes
 * in place if the cache is older than `USAGE_CACHE_FRESH_MS` (60s) or when the
 * user triggers Refresh (`r` or Enter on Refresh). Falls back to a cancellable
 * `BorderedLoader` only on the very first uncached run.
 */

import {
  BorderedLoader,
  type ExtensionCommandContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  formatAgyUsageReport,
  formatRemaining,
  formatReset,
  formatUsageAge,
  readCachedAgyUsage,
  remainingPercent,
  sortUsageBuckets,
  USAGE_CACHE_FRESH_MS,
  usageBarParts,
  usageQuotaTone,
  usageReportHasEmailState,
  usageWindowLabel,
  type AgyUsageBucket,
  type AgyUsageReport,
  type CachedAgyUsage,
} from "../lib/usage.ts";

const ACTIONS = ["Refresh", "Close"] as const;

type LoaderResult<T> = { ok: true; value: T } | { ok: false; error: unknown } | null;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function padRight(text: string, width: number): string {
  const truncated = truncateToWidth(text, width, "…");
  const w = visibleWidth(truncated);
  return w < width ? truncated + " ".repeat(width - w) : truncated;
}

function wrapPlainText(text: string, maxWidth: number): string[] {
  const width = Math.max(12, maxWidth);
  const wrapped: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const words = rawLine.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    let current = "";
    for (const word of words) {
      if (!current) {
        current = word;
      } else if (visibleWidth(`${current} ${word}`) <= width) {
        current = `${current} ${word}`;
      } else {
        wrapped.push(current);
        current = word;
      }
    }
    if (current) wrapped.push(current);
  }
  return wrapped;
}

export interface AgyUsagePickerViewOptions {
  freshMs?: number;
  now?: () => number;
}

export class AgyUsagePickerView implements Component {
  private tui: TUI;
  private theme: Theme;
  private fetchReport: (signal?: AbortSignal) => Promise<AgyUsageReport>;
  private done: (result: null) => void;
  private now: () => number;

  private report: AgyUsageReport;
  private fetchedAt: number;
  private selectedAction = 0;
  private refreshing = false;
  private refreshError = "";
  private disposed = false;
  private refreshController: AbortController | undefined;

  constructor(
    tui: TUI,
    theme: Theme,
    initial: CachedAgyUsage,
    fetchReport: (signal?: AbortSignal) => Promise<AgyUsageReport>,
    done: (result: null) => void,
    options: AgyUsagePickerViewOptions = {},
  ) {
    this.tui = tui;
    this.theme = theme;
    this.report = initial.report;
    this.fetchedAt = initial.fetchedAt;
    this.fetchReport = fetchReport;
    this.done = done;
    this.now = options.now ?? (() => Date.now());

    const freshMs = options.freshMs ?? USAGE_CACHE_FRESH_MS;
    if (!usageReportHasEmailState(this.report) || this.now() - this.fetchedAt >= freshMs) {
      this.startRefresh();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.refreshController?.abort();
    this.refreshController = undefined;
  }

  invalidate(): void {
    // Dynamic render on demand.
  }

  private safeRequestRender(): void {
    if (!this.disposed) this.tui.requestRender();
  }

  private startRefresh(): void {
    if (this.refreshing || this.disposed) return;
    this.refreshing = true;
    this.refreshError = "";
    const controller = new AbortController();
    this.refreshController = controller;
    this.safeRequestRender();

    void this.fetchReport(controller.signal).then(
      (fresh) => {
        if (this.disposed || this.refreshController !== controller) return;
        this.report = fresh;
        this.fetchedAt = this.now();
        this.refreshing = false;
        this.refreshError = "";
        this.refreshController = undefined;
        this.safeRequestRender();
      },
      (error) => {
        if (this.disposed || this.refreshController !== controller) return;
        this.refreshing = false;
        this.refreshController = undefined;
        if (!isAbortError(error)) {
          this.refreshError = error instanceof Error ? error.message : String(error);
        }
        this.safeRequestRender();
      },
    );
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || data === "q") {
      this.done(null);
      return;
    }
    if (data === "r" || data === "R") {
      this.startRefresh();
      return;
    }
    if (matchesKey(data, "up") || data === "k") {
      this.selectedAction = (this.selectedAction - 1 + ACTIONS.length) % ACTIONS.length;
      this.safeRequestRender();
      return;
    }
    if (matchesKey(data, "down") || data === "j" || matchesKey(data, "tab")) {
      this.selectedAction = (this.selectedAction + 1) % ACTIONS.length;
      this.safeRequestRender();
      return;
    }
    if (matchesKey(data, "enter") || data === " ") {
      if (ACTIONS[this.selectedAction] === "Refresh") {
        this.startRefresh();
      } else {
        this.done(null);
      }
    }
  }

  private renderStyledBucket(bucket: AgyUsageBucket, nowDate: Date): string {
    const label = `${usageWindowLabel(bucket)}:`.padEnd(18);
    const reset = bucket.resetTime ? formatReset(bucket.resetTime, nowDate) : undefined;
    const remaining = bucket.resetTime ? formatRemaining(bucket.resetTime, nowDate) : undefined;
    let resetPart = "";
    if (remaining && reset) {
      resetPart =
        this.theme.fg("dim", " · resets ") +
        this.theme.fg("accent", `in ${remaining}`) +
        " " +
        this.theme.fg("dim", `(${reset})`);
    } else if (remaining) {
      resetPart =
        this.theme.fg("dim", " · resets ") + this.theme.fg("accent", `in ${remaining}`);
    } else if (reset) {
      resetPart = this.theme.fg("dim", ` · resets (${reset})`);
    }

    if (bucket.remainingFraction === undefined) {
      if (bucket.remainingAmount !== undefined) {
        const count = Math.max(0, Math.round(bucket.remainingAmount));
        const countText = `${count} remaining`;
        const styledCount =
          count <= 0
            ? this.theme.bold(this.theme.fg("error", countText))
            : this.theme.fg("accent", countText);
        return `   ${this.theme.fg("muted", label)}${styledCount}${resetPart}`;
      }
      return `   ${this.theme.fg("muted", label)}${this.theme.fg("dim", "quota info unavailable")}${resetPart}`;
    }

    const tone = usageQuotaTone(bucket.remainingFraction);
    const { filled, empty } = usageBarParts(bucket.remainingFraction);
    const pct = remainingPercent(bucket.remainingFraction);
    const pctText = `${pct}% left`;

    const bar =
      this.theme.fg("dim", "[") +
      this.theme.fg(tone, filled) +
      this.theme.fg("dim", empty) +
      this.theme.fg("dim", "]");
    const styledPct =
      tone === "error"
        ? this.theme.bold(this.theme.fg("error", pctText))
        : this.theme.fg(tone, pctText);

    return `   ${this.theme.fg("muted", label)}${bar} ${styledPct}${resetPart}`;
  }

  render(width: number): string[] {
    const safeWidth = Math.max(36, width);
    const innerW = safeWidth - 2;
    const b = (s: string) => this.theme.fg("border", s);

    const titleText = " Antigravity Quota";
    const email = this.report.accountEmail?.trim();
    let headerRendered: string;
    let headerWidth: number;
    if (email) {
      const separator = " · ";
      const trailingSpace = " ";
      const maxEmailW =
        innerW -
        visibleWidth(titleText) -
        visibleWidth(separator) -
        visibleWidth(trailingSpace) -
        1;
      if (maxEmailW >= 6) {
        const clippedEmail = truncateToWidth(email, maxEmailW, "…");
        headerRendered =
          this.theme.bold(this.theme.fg("accent", titleText)) +
          this.theme.fg("dim", separator) +
          this.theme.fg("muted", `${clippedEmail}${trailingSpace}`);
        headerWidth =
          visibleWidth(titleText) +
          visibleWidth(separator) +
          visibleWidth(clippedEmail) +
          visibleWidth(trailingSpace);
      } else {
        const plainTitle = `${titleText} `;
        headerRendered = this.theme.bold(this.theme.fg("accent", plainTitle));
        headerWidth = visibleWidth(plainTitle);
      }
    } else {
      const plainTitle = `${titleText} `;
      headerRendered = this.theme.bold(this.theme.fg("accent", plainTitle));
      headerWidth = visibleWidth(plainTitle);
    }
    const titleFill = Math.max(0, innerW - headerWidth);
    const top = `${b("╭")}${headerRendered}${b("─".repeat(titleFill) + "╮")}`;

    const content: string[] = [""];
    const nowDate = new Date(this.now());
    this.report.groups.forEach((group, groupIdx) => {
      if (groupIdx > 0) content.push("");
      content.push(` ${this.theme.bold(this.theme.fg("accent", group.name))}`);
      const buckets = sortUsageBuckets(group.buckets);
      if (buckets.length === 0 && group.description) {
        for (const descLine of wrapPlainText(group.description, innerW - 4)) {
          content.push(`   ${this.theme.fg("muted", descLine)}`);
        }
      }
      buckets.forEach((bucket, bucketIdx) => {
        if (bucketIdx > 0) content.push("");
        content.push(this.renderStyledBucket(bucket, nowDate));
      });
    });
    content.push("");

    const age = formatUsageAge(this.fetchedAt, this.now());
    const statusParts = [`Updated ${age}`];
    if (this.refreshing) statusParts.push("refreshing…");
    content.push(` ${this.theme.fg("dim", statusParts.join(" · "))}`);
    if (this.refreshError) {
      content.push(` ${this.theme.fg("error", `Refresh failed: ${this.refreshError}`)}`);
    }
    content.push("");

    for (let i = 0; i < ACTIONS.length; i++) {
      const label = ACTIONS[i]!;
      const selected = i === this.selectedAction;
      const prefix = selected ? "▸ " : "  ";
      const suffix = label === "Refresh" && this.refreshing ? " (running…)" : "";
      const rowText = ` ${prefix}${label}${suffix}`;
      content.push(
        selected
          ? this.theme.bg("selectedBg", this.theme.fg("accent", padRight(rowText, innerW)))
          : this.theme.fg("muted", rowText),
      );
    }

    content.push("");
    content.push(` ${this.theme.fg("dim", "↑↓ select · Enter confirm · r refresh · Esc close")}`);

    const body = content.map((line) => `${b("│")}${padRight(line, innerW)}${b("│")}`);
    const bottom = b(`╰${"─".repeat(innerW)}╯`);
    return [top, ...body, bottom];
  }
}

async function runWithLoader<T>(
  ctx: ExtensionCommandContext,
  label: string,
  parentSignal: AbortSignal,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T | undefined> {
  if (ctx.mode !== "tui") return operation(parentSignal);
  const result = await ctx.ui.custom<LoaderResult<T>>((tui, theme, _keybindings, done) => {
    const loader = new BorderedLoader(tui, theme, label, { cancellable: true });
    let finished = false;
    const finish = (value: LoaderResult<T>) => {
      if (finished) return;
      finished = true;
      done(value);
    };
    loader.onAbort = () => finish(null);
    const signal = AbortSignal.any([parentSignal, loader.signal]);
    void operation(signal)
      .then((value) => finish({ ok: true, value }))
      .catch((error) => {
        if (isAbortError(error)) finish(null);
        else finish({ ok: false, error });
      });
    return loader;
  });
  if (!result) return undefined;
  if (!result.ok) throw result.error;
  return result.value;
}

function notifyError(ctx: ExtensionCommandContext, error: unknown): void {
  ctx.ui.notify(`agy-usage: ${error instanceof Error ? error.message : error}`, "error");
}

export interface OpenAgyUsagePickerOptions {
  readCached?: () => CachedAgyUsage | undefined;
}

/**
 * Entry point: opens immediately from shared cache when available (refreshing
 * stale entries live in place), falling back to a cancellable loader only when
 * no cached report exists yet.
 */
export async function openAgyUsagePicker(
  ctx: ExtensionCommandContext,
  fetchReport: (signal?: AbortSignal) => Promise<AgyUsageReport>,
  options: OpenAgyUsagePickerOptions = {},
): Promise<void> {
  const readCached = options.readCached ?? (() => readCachedAgyUsage());

  if (!ctx.hasUI) {
    try {
      ctx.ui.notify(formatAgyUsageReport(await fetchReport()), "info");
    } catch (error) {
      notifyError(ctx, error);
    }
    return;
  }

  const controller = new AbortController();
  try {
    let initial = readCached();
    if (!initial) {
      const report = await runWithLoader(ctx, "Checking agy quota…", controller.signal, fetchReport);
      if (!report) return;
      initial = { report, fetchedAt: Date.now() };
    }
    await ctx.ui.custom<null>((tui, theme, _keybindings, done) => {
      return new AgyUsagePickerView(tui, theme, initial, fetchReport, done);
    });
  } catch (error) {
    if (isAbortError(error)) return;
    notifyError(ctx, error);
  } finally {
    controller.abort();
  }
}
