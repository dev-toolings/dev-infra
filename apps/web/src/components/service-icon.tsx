import { cn } from "../lib/utils";

const icons = import.meta.glob<string>("../assets/services/*.svg", { eager: true, query: "?url", import: "default" });
const iconFor = (name: string) => icons[`../assets/services/${name}.svg`];

/** Brand color of each shared service; a dark brand color gets a lighter tone of the same hue in the dark theme. */
const brandColor: Record<string, string> = {
  adminer: "text-[#34567c] dark:text-[#7d9cc4]",
  mailpit: "text-[#00b786]",
  mariadb: "text-[#003545] dark:text-[#c0765a]",
  meilisearch: "text-[#ff5caa]",
  mysql: "text-[#4479a1]",
  postgres: "text-[#4169e1]",
  rabbitmq: "text-[#ff6600]",
  redis: "text-[#ff4438]",
};
/** Logos whose file already holds their own colors. */
const multicolor = new Set(["dozzle"]);

/** Shared services run in `infra-<name>` containers, and other versions in `infra-<name>-<version>`. */
export const containerService = (container: string) => /^infra-([a-z]+)(?:-[0-9-]+)?$/.exec(container)?.[1];

/** A logo as a mask: it takes the text color, so it follows the theme. `colored` shows the service's brand colors instead. */
export function ServiceIcon({ name, className, colored = false }: { name: string; className?: string; colored?: boolean }) {
  const src = iconFor(name);
  if (!src) return null;
  if (colored && multicolor.has(name)) return <img src={src} alt="" aria-hidden="true" className={cn("inline-block size-4 shrink-0 object-contain", className)} />;
  return <span aria-hidden="true" className={cn("inline-block size-4 shrink-0 bg-current", className, colored && brandColor[name])} style={{ mask: `url("${src}") center / contain no-repeat` }} />;
}
