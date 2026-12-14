# Native services in an application mission

Use native services for commands you trust to run as your Linux user. Review
the recipe and the selected checkout, then create the mission with
`devhub env create RECIPE --feature NAME --allow-native`. This requires a
local systemd user session. Code and tests profiles run without host services.
Hardened isolation forbids native services.

Add these entries to a version 1 recipe that has a Compose service called
`api` and a repository called `app`. This example runs Vite from the
`frontend` directory after dependencies are available in the mission checkout.

```json
{
  "native": [
    {
      "service": "web",
      "repository": "app",
      "cwd": "frontend",
      "argv": ["./node_modules/.bin/vite", "--host", "{devhub.bind}", "--port", "{devhub.port}", "--strictPort"]
    }
  ],
  "routes": [
    { "path": "/", "host": "web", "service": "web", "port": 5173 },
    { "path": "/", "host": "api", "service": "api", "port": 8080 }
  ],
  "origins": {
    "web": { "VITE_API_URL": "api" }
  }
}
```

DevHub starts each service inside its mission checkout. Give the executable
as a name on `PATH` or a path relative to the service directory that resolves
inside that checkout. DevHub substitutes `{devhub.bind}` and `{devhub.port}`
in arguments after the executable and also sets `DEVHUB_NATIVE_BIND` and
`PORT`. Set `portVariable` if the command reads a different variable. These
are literal arguments and environment variables. Use the allocated bind and
port and configure the service to fail if the port is occupied. DevHub uses
the allocated port for the native target when a route declares a nominal port.

A native service binds to `127.0.0.1` by default. In `origins`, name a route
host label to supply its mission-specific URL to a native process. The
example gives Vite the origin of this mission's API through `VITE_API_URL`.
Write `api/v1` instead of `api` to append the path `/v1` to that URL.
Use an optional `healthPath` in the native service entry to require a
successful HTTP response. Without it, DevHub checks that the process is active
and accepts TCP connections on the assigned address.

For a container to call a native service, add the container service to
`hostAccess` and declare its origin pointing to the native service's host
label. The following entries extend the example.

```json
{
  "hostAccess": ["api"],
  "origins": {
    "web": { "VITE_API_URL": "api" },
    "api": { "FRONTEND_URL": "web" }
  }
}
```

DevHub binds `web` to the private IPv4 address of the local Docker bridge
and gives `api` a callback URL for the reserved port. The bridge must have a
private IPv4 gateway on its host interface. Under `dedicated` isolation the
client also needs to appear in `internet` so it has a route to the bridge.
Services without a callback use loopback. A Docker bridge listener may be
reachable from other workloads that can route to that bridge. Use trusted
projects and apply application authentication where needed.

Each mission keeps its ports when stopped. Start reuses the same reservation.
Explicit stop and idle stop shut down the mission's systemd services. Destroy
also removes their unit configuration and releases the reservations when
the mission finishes destroying. DevHub applies the recipe memory and task
limits to each service, with a default task limit of 512, and caps each
native service's CPU quota at one core.
