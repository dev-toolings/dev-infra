import { expect, test } from "bun:test";
import { renderSites } from "./index";

test("project proxy sites bind to IPv4 and IPv6 loopback", () => {
  expect(renderSites([{ host: "shop.localhost", upstream: "127.0.0.1:3030" }])).toBe(
    "http://shop.localhost {\n\tbind 127.0.0.1 ::1\n\treverse_proxy 127.0.0.1:3030\n}\n",
  );
});
