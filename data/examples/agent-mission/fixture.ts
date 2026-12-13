// Synthetic development fixture. No external API or original project data is needed.
import { SQL, RedisClient } from "bun";
import { strict as assert } from "node:assert";

const role = process.argv[2]!;
const database = () => new SQL(process.env.DATABASE_URL!);
const marker = (value: string) => {
  assert.match(value, /^[a-z0-9-]{1,48}$/);
  return value;
};

async function checkData() {
  const sql = database();
  const redis = new RedisClient(process.env.REDIS_URL);
  const own = marker(process.argv[3] ?? "sample");
  const other = process.argv[4] ? marker(process.argv[4]) : undefined;
  try {
    await sql`INSERT INTO mission_markers VALUES (${own}) ON CONFLICT DO NOTHING`;
    assert.equal((await sql`SELECT name FROM mission_markers WHERE name = ${own}`).length, 1);
    await redis.set(own, own);
    assert.equal(await redis.get(own), own);
    if (other) {
      assert.equal((await sql`SELECT name FROM mission_markers WHERE name = ${other}`).length, 0);
      assert.equal(await redis.get(other), null);
    }
    const queue = new URL(process.env.AMQP_URL!);
    const auth = btoa(queue.username + ":" + queue.password);
    const messages = (name: string) => "http://rabbitmq:15672/api/queues/%2F/" + name;
    const queueRequest = (url: string, method: string, body?: unknown) => fetch(url, { method, headers: {
      Authorization: "Basic " + auth, "Content-Type": "application/json",
    }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    assert.ok((await queueRequest(messages(own), "PUT", { durable: false, auto_delete: false, arguments: {} })).ok);
    if (other) assert.equal((await queueRequest(messages(other), "GET")).status, 404);
    const published = await queueRequest("http://rabbitmq:15672/api/exchanges/%2F/amq.default/publish", "POST",
      { properties: {}, routing_key: own, payload: own, payload_encoding: "string" });
    assert.ok(published.ok && (await published.json() as { routed: boolean }).routed);
    const records = await queueRequest(messages(own) + "/get", "POST", { count: 1, ackmode: "ack_requeue_false", encoding: "auto" });
    assert.equal((await records.json() as { payload: string }[])[0]?.payload, own);
    assert.equal((await fetch("http://meilisearch:7700/health")).status, 200);
    assert.equal((await fetch("http://mailpit:8025/api/v1/messages")).status, 200);
    console.log("Private SQL, Redis and queue markers passed. Search and mail responded.");
  } finally { redis.close(); await sql.close(); }
}

try {
  if (role === "migrate") {
    const sql = database();
    await sql`CREATE TABLE IF NOT EXISTS mission_markers (name text PRIMARY KEY)`;
    await sql.close();
  } else if (role === "worker") {
    const sql = database();
    while (true) {
      await sql`SELECT name FROM mission_markers LIMIT 1`;
      await Bun.write("/tmp/worker-ready", "ok");
      await Bun.sleep(2000);
    }
  } else if (role === "test") {
    await checkData();
  } else {
    const ports: Record<string, number> = { web: 3000, pro: 3001, api: 8100 };
    if (!ports[role]) throw new Error("Unknown role");
    Bun.serve({ port: ports[role], hostname: "0.0.0.0", fetch(request) {
      if (new URL(request.url).pathname === "/health") return new Response("ok");
      return Response.json({ role, api: process.env.API_ORIGIN, web: process.env.WEB_ORIGIN, pro: process.env.PRO_ORIGIN });
    } });
  }
} catch {
  console.error("Mission fixture step failed. Inspect the selected services and health checks.");
  process.exitCode = 1;
}
