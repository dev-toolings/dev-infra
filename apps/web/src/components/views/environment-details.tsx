import type { MissionProfile } from "@devhub/contracts";
import { ExternalLink } from "lucide-react";
import type { FeatureEnvironment } from "../../lib/api";
import { t } from "../../lib/i18n";
import { Badge } from "../ui/badge";
import { formatDateTime, safeHttpUrl } from "./shared";

export const profileLabel: Record<MissionProfile, string> = {
  code: t("Code"),
  tests: t("Tests"),
  application: t("Application"),
};

const schedulerLabel = {
  server: t("DevHub server, 15-minute interval"),
  timer: t("User timer, 1-minute interval"),
  inactive: t("Inactive"),
  unknown: t("Unknown"),
};

export function EnvironmentIdle({ environment }: { environment: FeatureEnvironment }) {
  const scheduler = environment.idle?.scheduler ?? "unknown";
  const eligibleAt = environment.desired === "running" ? environment.idle?.eligibleAt : undefined;
  return (
    <div className="space-y-2 border-t pt-3 text-xs">
      <dl className="grid min-w-0 grid-cols-2 gap-2">
        <div>
          <dt className="text-muted-foreground">{t("Idle limit")}</dt>
          <dd className="mt-1">
            {environment.idleMinutes === 1440 ? t("24 hours") : environment.idleMinutes === undefined
              ? t("Unknown") : t("{minutes} min", { minutes: environment.idleMinutes })}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("Last activity")}</dt>
          <dd className="mt-1">{formatDateTime(environment.activeAt)}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("Idle stop eligibility")}</dt>
          <dd className="mt-1">{environment.desired === "running" ? formatDateTime(eligibleAt) : t("Not applicable")}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("Automatic stop")}</dt>
          <dd className="mt-1">{schedulerLabel[scheduler] ?? schedulerLabel.unknown}</dd>
        </div>
      </dl>
      {scheduler === "inactive" || scheduler === "unknown" ? (
        <p className="leading-5 text-muted-foreground">
          {t("To enable the user timer on the host, run")} <code className="break-all font-mono">devhub env timer-install</code>.
        </p>
      ) : null}
    </div>
  );
}

export function EnvironmentPreview({ environment, available }: { environment: FeatureEnvironment; available: boolean }) {
  const preview = environment.preview;
  const routeLinks = Object.entries(preview?.urls ?? {});
  const links = [
    ...routeLinks.map(([host, url]) => ({ key: `host:${host}`, label: host, url })),
    { key: "loopback", label: t("Loopback preview"), url: preview?.url },
    { key: "domain", label: t("Domain preview"), url: preview?.domainUrl },
  ].flatMap(({ key, label, url }) => {
    const href = safeHttpUrl(url);
    return href ? [{ key, label, href }] : [];
  });
  const routeUrls = new Set(links.filter(({ key }) => key.startsWith("host:")).map(({ href }) => href));
  const visibleLinks = links.filter(({ key, href }) => key.startsWith("host:") || !routeUrls.has(href));
  const profile = environment.profile ?? "application";
  return (
    <div className="min-w-0 rounded-lg border bg-muted/30 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium">{t("Preview")}</p>
        {preview?.port ? <p className="text-muted-foreground">{t("Port {port}", { port: preview.port })}</p> : null}
      </div>
      {visibleLinks.length > 0 ? (
        <ul className="mt-1 divide-y">
          {visibleLinks.map(({ key, label, href }) => (
            <li key={key} className="min-w-0">
              {available ? (
                <a className="flex min-h-11 flex-col justify-center gap-1 py-1 text-primary underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8" href={href} target="_blank" rel="noopener noreferrer">
                  <span className="flex min-w-0 items-center gap-1.5"><span className="break-all">{label}</span><ExternalLink aria-hidden="true" className="size-3.5 shrink-0" /></span>
                  <span className="break-all font-mono">{href}</span>
                </a>
              ) : (
                <div className="space-y-1 py-1 text-muted-foreground">
                  <p className="break-all">{label}</p>
                  <p className="break-all font-mono">{href}</p>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {visibleLinks.length === 0 || !available ? (
        <p className="mt-1 text-muted-foreground">
          {profile === "application" ? t("Preview unavailable") : t("This profile does not provide previews.")}
        </p>
      ) : null}
    </div>
  );
}

export function EnvironmentCheckouts({ repos }: Pick<FeatureEnvironment, "repos">) {
  return (
    <div className="min-w-0 text-xs">
      <p className="mb-2 font-medium">{t("Git checkouts")}</p>
      {repos?.length ? (
        <ul className="divide-y rounded-lg border bg-muted/20">
          {repos.map((repo) => (
            <li key={repo.name} className="min-w-0 space-y-1.5 px-3 py-2">
              <p className="break-all font-medium">{repo.name}</p>
              <div className="flex flex-wrap gap-1.5">
                <Badge variant="outline">{repo.external ? t("External checkout") : t("DevHub-managed checkout")}</Badge>
                {repo.removed ? <Badge variant="outline">{t("Removed")}</Badge> : (
                  <Badge variant={repo.dirty ? "degraded" : "outline"}>
                    {repo.dirty === undefined ? t("Changes unknown") : repo.dirty ? t("Local changes") : t("Clean checkout")}
                  </Badge>
                )}
              </div>
              <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1">
                <dt className="text-muted-foreground">{t("Branch")}</dt>
                <dd className="break-all font-mono">{repo.branch || t("Detached HEAD")}</dd>
                <dt className="text-muted-foreground">{t("Commit")}</dt>
                <dd className="break-all font-mono">{repo.head ?? repo.sha}</dd>
              </dl>
            </li>
          ))}
        </ul>
      ) : <p className="text-muted-foreground">{t("No checkout details reported.")}</p>}
    </div>
  );
}
