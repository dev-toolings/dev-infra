import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DevHubError, type DataService, type Recipe } from "@devhub/contracts";

export const privateDataNetwork = "devhub-data";

const database = "devhub";
const username = "devhub";
const imageReference = /^(?:(?:[a-z0-9][a-z0-9.-]*)(?::\d+)?\/)?(?:[a-z0-9]+(?:[._-][a-z0-9]+)*\/)*[a-z0-9]+(?:[._-][a-z0-9]+)*:v?(\d+)(?:[._-][a-zA-Z0-9]+)*(?:@sha256:[a-f0-9]{64})?$/;
const token = /^[a-f0-9]{48}$/;
const initCapabilities = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"];

type ServiceDefinition = {
  password?: string;
  capabilities?: string[];
  target: (major: number) => string;
  options: Record<string, unknown>;
  links: (secret: string, query?: string) => Record<string, string>;
};

function healthcheck(command: string[]) {
  return { test: command, interval: "5s", timeout: "4s", retries: 20 };
}

const definitions: Record<DataService, ServiceDefinition> = {
  postgres: {
    password: "POSTGRES_PASSWORD", capabilities: initCapabilities,
    target: (major) => major >= 18 ? "/var/lib/postgresql" : "/var/lib/postgresql/data",
    options: {
      environment: { POSTGRES_USER: username, POSTGRES_DB: database },
      healthcheck: healthcheck(["CMD", "pg_isready", "-h", "127.0.0.1", "-U", username, "-d", database]),
    },
    links: (secret, query) => {
      const url = `postgresql://${username}:${secret}@postgres:5432/${database}${query ? `?${query}` : ""}`;
      return { DATABASE_URL: url, DB_URL: url };
    },
  },
  redis: {
    password: "REDIS_PASSWORD", capabilities: initCapabilities, target: () => "/data",
    options: {
      command: ["sh", "-ec", "umask 077; printf 'appendonly yes\\nrequirepass %s\\n' \"$REDIS_PASSWORD\" > /dev/shm/devhub-redis.conf; chown redis /dev/shm/devhub-redis.conf; exec docker-entrypoint.sh redis-server /dev/shm/devhub-redis.conf"],
      healthcheck: healthcheck(["CMD-SHELL", "REDISCLI_AUTH=\"$REDIS_PASSWORD\" redis-cli ping"]),
    },
    links: (secret) => ({ REDIS_URL: `redis://:${secret}@redis:6379`, REDIS_HOST: "redis", REDIS_PORT: "6379", REDIS_PASSWORD: secret }),
  },
  rabbitmq: {
    password: "RABBITMQ_DEFAULT_PASS", capabilities: initCapabilities, target: () => "/var/lib/rabbitmq",
    options: {
      hostname: "rabbitmq",
      environment: { RABBITMQ_DEFAULT_USER: username, RABBITMQ_NODENAME: "rabbit@rabbitmq" },
      healthcheck: healthcheck(["CMD", "rabbitmq-diagnostics", "-q", "check_port_listener", "5672"]),
    },
    links: (secret) => {
      const url = `amqp://${username}:${secret}@rabbitmq:5672/%2F`;
      return { RABBITMQ_URL: url, AMQP_URL: url };
    },
  },
  meilisearch: {
    password: "MEILI_MASTER_KEY", target: () => "/meili_data",
    options: {
      environment: { MEILI_ENV: "development" },
      healthcheck: healthcheck(["CMD", "curl", "-fsS", "http://127.0.0.1:7700/health"]),
    },
    links: (secret) => ({ MEILISEARCH_URL: "http://meilisearch:7700", MEILISEARCH_API_KEY: secret, MEILI_URL: "http://meilisearch:7700", MEILI_MASTER_KEY: secret }),
  },
  mailpit: {
    target: () => "/data",
    options: {
      environment: { MP_DATABASE: "/data/mailpit.db" },
      healthcheck: healthcheck(["CMD", "wget", "-q", "--spider", "http://127.0.0.1:8025"]),
    },
    links: () => ({ SMTP_HOST: "mailpit", SMTP_PORT: "1025", MAIL_HOST: "mailpit", MAIL_PORT: "1025", MAILER_DSN: "smtp://mailpit:1025", SMTP_URL: "smtp://mailpit:1025" }),
  },
};

function invalid(message: string): never {
  throw new DevHubError(message, "compose_invalid", 400);
}

function privateDirectory(directory: string): string {
  return join(directory, "private-data");
}

function privateStat(path: string, directory: boolean): boolean {
  try {
    const stat = lstatSync(path);
    if (stat.uid !== process.getuid?.() || realpathSync(path) !== path ||
        (directory ? !stat.isDirectory() || (stat.mode & 0o777) !== 0o700 : !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > 64 * 1024)) {
      invalid("The environment private data configuration has unsafe ownership or permissions");
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function readPrivate(file: string): string | undefined {
  return privateStat(file, false) ? readFileSync(file, "utf8") : undefined;
}

function writePrivate(file: string, content: string): void {
  const pending = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(pending, content, { flag: "wx", mode: 0o600 });
  try { renameSync(pending, file); }
  finally { rmSync(pending, { force: true }); }
}

function credential(file: string, key: string, create: boolean): string | undefined {
  const content = readPrivate(file);
  if (content === undefined) {
    if (!create) return undefined;
    const value = randomBytes(24).toString("hex");
    writePrivate(file, `${key}=${value}\n`);
    return value;
  }
  const value = content.slice(key.length + 1).trimEnd();
  if (!content.startsWith(`${key}=`) || !token.test(value)) invalid("The environment private data credential is invalid");
  return value;
}

export function validDataImage(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && imageReference.test(value);
}

export function renderPrivateData(recipe: Recipe, directory: string) {
  const entries = Object.entries(recipe.data ?? {});
  const files: string[] = [];
  const links: Record<string, string> = {};
  const services: Record<string, Record<string, any>> = {};
  const volumes: Record<string, Record<string, never>> = {};
  const capabilities: Record<string, string[]> = {};
  if (!entries.length) return { files, links, services, volumes, capabilities };
  if (recipe.isolation === "shared") invalid("Private data services require dedicated or hardened isolation");
  for (const [name, image] of entries) {
    if (!Object.hasOwn(definitions, name)) invalid("Unknown private data service");
    if (!validDataImage(image)) invalid(`Private data service ${name} requires a versioned image`);
  }
  const base = privateDirectory(directory);
  if (!privateStat(base, true)) mkdirSync(base, { mode: 0o700 });
  for (const [name, image] of entries) {
    const definition = definitions[name as DataService];
    const major = Number(imageReference.exec(image)![1]);
    const file = join(base, `service-${name}.env`);
    const secret = definition.password ? credential(file, definition.password, true)! : "";
    if (definition.password) files.push(file);
    const volume = `devhub-data-${name}`;
    volumes[volume] = {};
    Object.assign(links, definition.links(secret, recipe.databaseUrlQuery));
    services[name] = {
      image, restart: "unless-stopped", ...structuredClone(definition.options),
      networks: { [privateDataNetwork]: {} },
      volumes: [{ type: "volume", source: volume, target: definition.target(major) }],
      ...(definition.password ? { env_file: [{ path: file, required: true }] } : {}),
    };
    if (definition.capabilities) capabilities[name] = definition.capabilities;
  }
  return { files, links, services, volumes, capabilities };
}

export function writeDataClientFile(directory: string, name: string, links: Record<string, string>): string {
  const file = join(privateDirectory(directory), `client-${name}.env`);
  const content = Object.entries(links).map(([key, value]) => `${key}=${value}\n`).join("");
  if (readPrivate(file) !== content) writePrivate(file, content);
  return file;
}

export function verifyPrivateDataFiles(directory: string, files: string[]): void {
  const base = privateDirectory(directory);
  if (!files.length) return;
  if (!privateStat(base, true) || files.some((path) => !path.startsWith(`${base}/`) || !privateStat(path, false))) {
    invalid("The environment private data configuration is missing");
  }
}

export function privateDataSecrets(directory: string): string[] {
  const base = privateDirectory(directory);
  if (!privateStat(base, true)) return [];
  return Object.entries(definitions).flatMap(([name, definition]) => {
    const value = definition.password && credential(join(base, `service-${name}.env`), definition.password, false);
    return value ? [value] : [];
  });
}

export function removePrivateData(directory: string): void {
  const base = privateDirectory(directory);
  if (privateStat(base, true)) rmSync(base, { recursive: true });
}
