import { ShieldAlert, ShieldCheck } from "lucide-react";
import type { VersionReport, VersionState } from "@devhub/contracts";
import { t } from "../../lib/i18n";
import { plainClick, routePath } from "../../lib/router";
import { cn } from "../../lib/utils";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

/** What needs action now, then what is a choice to plan. `unknown` is a check that failed: it is not healthy. */
const URGENT: VersionState[] = ["eol", "vulnerable", "unknown"];
const PLANNED: VersionState[] = ["eol-soon", "outdated", "new-line"];

/** Reads the last saved report only: a check calls public services, so it stays a click on the Versions page. */
export function VersionAlert({ report, onOpen }: { report: VersionReport | null | undefined; onOpen: () => void }) {
  if (report === undefined) return null;
  const count = (states: VersionState[]) => report?.items.filter((item) => states.includes(item.state)).length ?? 0;
  const urgent = count(URGENT), planned = count(PLANNED), lines = new Set(report?.items.filter((item) => item.newerLine).map((item) => `${item.name} ${item.newerLine}`)).size;
  if (report && urgent + planned === 0) return null;
  const title = !report ? t("Versions not checked yet") : urgent > 0 ? t("Versions: {count} to act on", { count: urgent }) : t("Versions: {count} to update", { count: planned });
  const detail = !report
    ? t("Check end of life and CVEs")
    : [urgent > 0 && planned > 0 ? t("{count} to update", { count: planned }) : "", lines === 1 ? t("1 new release line") : lines > 1 ? t("New release lines: {count}", { count: lines }) : ""].filter(Boolean).join(", ") || t("Open the version report");
  const Icon = report && urgent === 0 ? ShieldCheck : ShieldAlert;
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton
          asChild
          size="lg"
          tooltip={title}
          className={cn("border group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-0!", urgent > 0 ? "border-status-down/30 bg-status-down-bg hover:bg-status-down-bg/80" : "border-status-degraded/30 bg-status-degraded-bg hover:bg-status-degraded-bg/80")}
        >
          <a aria-label={`${title}. ${detail}`} href={routePath({ view: "maintenance", tab: "versions" })} onClick={(event) => plainClick(event, onOpen)}>
            <Icon aria-hidden="true" className={urgent > 0 ? "text-status-down" : "text-status-degraded"} />
            <span className="grid min-w-0 flex-1 leading-tight group-data-[collapsible=icon]:hidden">
              <span className="truncate text-sm font-semibold">{title}</span>
              <span className="truncate text-xs text-muted-foreground">{detail}</span>
            </span>
          </a>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
