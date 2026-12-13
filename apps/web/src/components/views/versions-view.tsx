import * as React from "react";
import { LoaderCircle, RefreshCw } from "lucide-react";
import type { VersionItem, VersionReport, VersionState } from "@devhub/contracts";
import { checkVersions, errorMessage, getVersions, isAbortError } from "../../lib/api";
import { t } from "../../lib/i18n";
import type { Lifetime } from "../../lib/use-lifetime";
import { useResource } from "../../lib/use-resource";
import { ErrorToast } from "../error-toast";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { Skeleton } from "../ui/skeleton";
import { EmptyState, ErrorState } from "../ui/state";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";
import { DetailRow, matches, SearchField, StatTile } from "./inventory";
import { formatDateTime, formatDay } from "./shared";

type Variant = "up" | "degraded" | "down" | "outline";

/** Worst first: the table reads top down. */
const STATES: { state: VersionState; label: string; variant: Variant }[] = [
  { state: "eol", label: t("End of life"), variant: "down" },
  { state: "vulnerable", label: t("Vulnerable"), variant: "down" },
  { state: "eol-soon", label: t("Ends soon"), variant: "degraded" },
  { state: "outdated", label: t("Update available"), variant: "degraded" },
  { state: "new-line", label: t("New line available"), variant: "outline" },
  { state: "unknown", label: t("Unknown"), variant: "outline" },
  { state: "ok", label: t("Up to date"), variant: "up" },
  { state: "untracked", label: t("No lifecycle data"), variant: "outline" },
];
const rank = (state: VersionState) => STATES.findIndex((item) => item.state === state);
const itemKey = (item: VersionItem) => `${item.kind}:${item.source}:${item.name}:${item.version}`;

/** What to change, where, and how to check it. Each step names a real file or command of this checkout. */
function nextSteps(item: VersionItem): string[] {
  const where = item.source;
  const fixed = item.vulns.map((vuln) => vuln.fixed).filter(Boolean).sort((a, b) => b!.localeCompare(a!, undefined, { numeric: true }))[0];
  const contract = where === "compose.yml" ? [t("compose.yml is a shared service: tests/infra-contract.py compares it with a baseline, so update that baseline in the same change.")] : [];
  const scaffolds = where === "data/versions.json" ? [t("Run bun run check:scaffolds, then ./bin/devhub versions to confirm the new state. An agent can do it with the update-scaffolds skill.")] : [];
  const existing = where === "data/versions.json" ? [t("Projects already created keep their Dockerfile and lockfile: update each of them, then rebuild.")] : [];
  switch (item.state) {
    case "vulnerable":
      return [t("Move {name} from {version} to {target} or later in {file}.", { name: item.name, version: item.version, target: fixed ?? item.latest ?? t("a fixed release"), file: where }), ...contract, ...scaffolds, ...existing];
    case "eol":
      return [t("Support ended: move {name} to a supported line ({target}) in {file}.", { name: item.name, target: item.newerLine ?? item.latest ?? t("the current one"), file: where }), ...contract, ...scaffolds, ...existing];
    case "eol-soon":
      return [t("Support ends on {date}: plan the move to {target} before then. Nothing breaks today.", { date: item.eol ? formatDay(item.eol) : "", target: item.newerLine ?? t("the next release line") }), ...scaffolds];
    case "outdated":
      return [t("Move {name} from {version} to {latest} in {file}.", { name: item.name, version: item.version, latest: item.latest ?? "", file: where }), ...contract, ...scaffolds, ...existing];
    case "new-line":
      return [t("{line} is out. Nothing to fix: the pinned version is current and supported.", { line: item.newerLine ?? "" }), t("To offer it, add the line to data/versions.json and apps/devhub/src/create/catalog.ts once the tools of the stack support it.")];
    case "unknown":
      return [t("A source did not answer, so this version is not known to be safe. Run the check again; if it keeps failing, read the errors below.")];
    case "untracked":
      return [t("No public lifecycle data exists for this image. Follow its releases yourself.")];
    default:
      return [t("Nothing to do.")];
  }
}

function StateBadge({ state }: { state: VersionState }) {
  const shown = STATES[rank(state)]!;
  return <Badge variant={shown.variant}>{shown.label}</Badge>;
}

/** `onChecked` hands a new report to the rest of the panel, such as the sidebar alert. */
export function VersionsView({ lifetime, onChecked }: { lifetime: Lifetime; onChecked?: (report: VersionReport) => void }) {
  const report = useResource(getVersions, "versions");
  const [checking, setChecking] = React.useState(false);
  const [error, setError] = React.useState<string>();
  const [failures, setFailures] = React.useState(0);
  const [filter, setFilter] = React.useState<VersionState>();
  const [query, setQuery] = React.useState("");
  const [openKey, setOpenKey] = React.useState<string>();

  async function check() {
    const signal = lifetime();
    if (!signal) return;
    setChecking(true);
    setError(undefined);
    try {
      const next = await checkVersions(signal);
      report.update(() => next);
      onChecked?.(next);
    } catch (caught) {
      if (!isAbortError(caught)) { setError(errorMessage(caught)); setFailures((count) => count + 1); }
    } finally {
      if (!signal.aborted) setChecking(false);
    }
  }

  if (report.error) return <ErrorState description={report.error} />;
  if (report.loading) return <Skeleton className="h-96 w-full rounded-xl" />;

  const items = [...(report.data?.items ?? [])].sort((a, b) => rank(a.state) - rank(b.state) || a.name.localeCompare(b.name));
  const count = (state: VersionState) => items.filter((item) => item.state === state).length;
  const rows = items.filter((item) => (!filter || item.state === filter) && matches(query, item.name, item.version, item.ecosystem));
  const open = items.find((item) => itemKey(item) === openKey);
  const toggle = (state: VersionState) => () => setFilter((current) => current === state ? undefined : state);
  const checkButton = (
    <Button type="button" aria-busy={checking} disabled={checking} onClick={() => void check()}>
      {checking ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : <RefreshCw aria-hidden="true" />}
      {checking ? t("Checking") : t("Check now")}
    </Button>
  );

  return (
    <section className="min-w-0 space-y-4" aria-label={t("Versions")}>
      {error ? <ErrorToast key={failures} title={t("Version check failed")} message={error} onDismiss={() => setError(undefined)} /> : null}
      {!report.data ? (
        <EmptyState title={t("No version check yet")} description={t("Check the runtimes, services and packages DevHub installs for end of life, known CVEs and new releases.")} action={checkButton} />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile label={t("End of life")} value={count("eol")} tone="down" hint={t("No more security fixes")} pressed={filter === "eol"} onSelect={toggle("eol")} />
            <StatTile label={t("Vulnerable")} value={count("vulnerable")} tone="down" hint={t("Known CVEs in the pinned version")} pressed={filter === "vulnerable"} onSelect={toggle("vulnerable")} />
            <StatTile label={t("Ends soon")} value={count("eol-soon")} tone="degraded" hint={t("Support ends within 6 months")} pressed={filter === "eol-soon"} onSelect={toggle("eol-soon")} />
            <StatTile label={t("Update available")} value={count("outdated")} tone="degraded" hint={t("A newer release exists")} pressed={filter === "outdated"} onSelect={toggle("outdated")} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <SearchField value={query} onChange={setQuery} label={t("Search name or version")} />
            <span className="text-xs text-muted-foreground">{t("Last check: {date}", { date: formatDateTime(report.data.checkedAt) })}</span>
            <div className="ml-auto">{checkButton}</div>
          </div>
          {rows.length === 0 ? (
            <EmptyState title={t("No version matches")} description={t("Change the search or the filter to see more versions.")} />
          ) : (
            <Card className="overflow-hidden">
              <Table className="table-fixed">
                <TableHeader>
                  <TableRow className="bg-muted/40 hover:bg-muted/40">
                    <TableHead>{t("Name")}</TableHead>
                    <TableHead className="w-28">{t("Version")}</TableHead>
                    <TableHead className="hidden w-28 sm:table-cell">{t("Latest")}</TableHead>
                    <TableHead className="hidden w-36 md:table-cell">{t("End of support")}</TableHead>
                    <TableHead className="w-52">{t("State")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((item) => (
                    <TableRow key={itemKey(item)} className="cursor-pointer" onClick={() => setOpenKey(itemKey(item))}>
                      <TableCell>
                        <button type="button" className="block max-w-full truncate text-left font-medium" onClick={() => setOpenKey(itemKey(item))}>{item.name}</button>
                        <span className="block truncate text-xs text-muted-foreground">{item.ecosystem ?? t("Docker image")}, {item.source}</span>
                      </TableCell>
                      <TableCell className="font-mono text-xs">{item.version}</TableCell>
                      <TableCell className="hidden font-mono text-xs sm:table-cell">{item.latest}</TableCell>
                      <TableCell className="hidden text-xs md:table-cell">
                        {item.eol ? formatDay(item.eol) : null}
                        {item.lts ? <Badge variant="outline" className="ml-1.5">LTS</Badge> : null}
                      </TableCell>
                      <TableCell><StateBadge state={item.state} /></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          )}
        </>
      )}

      <Dialog open={Boolean(open)} onOpenChange={(next) => { if (!next) setOpenKey(undefined); }}>
        <DialogContent className="scrollbar-soft max-h-[85svh] overflow-y-auto sm:max-w-xl">
          {open ? (
            <>
              <DialogHeader>
                <DialogTitle className="break-all pr-6">{open.name}</DialogTitle>
                <DialogDescription className="font-mono">{open.source}</DialogDescription>
              </DialogHeader>
              <div className="space-y-5">
                <section aria-labelledby="version-steps" className="space-y-2 rounded-lg border bg-muted/40 p-3">
                  <h3 id="version-steps" className="text-sm font-semibold">{t("What to do")}</h3>
                  <ol className="list-decimal space-y-1.5 pl-5 text-sm">{nextSteps(open).map((step) => <li key={step}>{step}</li>)}</ol>
                </section>
                <dl className="divide-y">
                  <DetailRow label={t("State")}><StateBadge state={open.state} /></DetailRow>
                  <DetailRow label={t("Version")} mono>{open.version}</DetailRow>
                  {open.latest ? <DetailRow label={t("Latest")} mono>{open.latest}</DetailRow> : null}
                  {open.cycle ? <DetailRow label={t("Release line")} mono>{open.cycle}{open.lts ? " LTS" : ""}</DetailRow> : null}
                  {open.newerLine ? <DetailRow label={t("Newer line")} mono>{open.newerLine}</DetailRow> : null}
                  {open.eol ? <DetailRow label={t("End of support")}>{formatDay(open.eol)}</DetailRow> : null}
                </dl>
                {open.vulns.length > 0 ? (
                  <section aria-labelledby="version-vulns" className="space-y-2">
                    <h3 id="version-vulns" className="text-sm font-semibold">{t("Advisories")}</h3>
                    <ul className="divide-y rounded-lg border">
                      {open.vulns.map((vuln) => (
                        <li key={vuln.id} className="space-y-1 p-3 text-xs">
                          <div className="flex flex-wrap items-center gap-2 font-mono">
                            {vuln.cve ?? vuln.id}
                            {vuln.severity ? <Badge variant={vuln.severity === "low" ? "outline" : vuln.severity === "moderate" ? "degraded" : "down"}>{vuln.severity}</Badge> : null}
                          </div>
                          {vuln.summary ? <p>{vuln.summary}</p> : null}
                          {vuln.fixed ? <p className="text-muted-foreground">{t("Fixed in {version}", { version: vuln.fixed })}</p> : null}
                        </li>
                      ))}
                    </ul>
                  </section>
                ) : null}
                {open.errors.length > 0 ? (
                  <section aria-labelledby="version-errors" className="space-y-2">
                    <h3 id="version-errors" className="text-sm font-semibold">{t("Not checked")}</h3>
                    <ul className="space-y-1 text-xs text-muted-foreground">{open.errors.map((item) => <li key={item} className="break-all">{item}</li>)}</ul>
                  </section>
                ) : null}
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}
