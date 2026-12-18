import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import {
  hostDataDir,
  hostCandidates,
  runtimeRevision,
} from "./scripts/host-paths.mjs";
export default defineConfig({
  plugins: [
    react(),
    {
      name: "local-runtime-bridge",
      configureServer(server) {
        const localOrigin = `http://127.0.0.1:${server.config.server.port ?? 1420}`;
        server.middlewares.use("/__council/runtime", async (req, res) => {
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Cache-Control", "no-store");
          if (
            req.method !== "GET" ||
            req.headers.host !== new URL(localOrigin).host ||
            (req.headers.origin &&
              req.headers.origin !== localOrigin) ||
            req.headers["sec-fetch-site"] === "cross-site"
          ) {
            res.statusCode = 403;
            res.end(JSON.stringify({ error: "Local workspace access only." }));
            return;
          }
          try {
            const root = hostDataDir();
            const read = async () =>
              JSON.parse(
                await readFile(path.join(root, "runtime.json"), "utf8"),
              );
            const expectedVersion = JSON.parse(
              await readFile(path.resolve("package.json"), "utf8"),
            ).version;
            const healthy = async () => {
              try {
                const r = await read();
                if (
                  new URL(r.url).hostname !== "127.0.0.1" ||
                  r.revision !== runtimeRevision ||
                  r.version !== expectedVersion
                )
                  return null;
                const result = await fetch(r.url + "/v1/health", {
                  headers: { Authorization: "Bearer " + r.token },
                  signal: AbortSignal.timeout(1000),
                });
                return result.ok ? r : null;
              } catch {
                return null;
              }
            };
            let runtime = await healthy();
            if (!runtime) {
              const exe = hostCandidates()
                .map((p) => path.resolve(p))
                .find(existsSync);
              if (!exe)
                throw Error(
                  "Build the Rust engine first: cargo build --manifest-path src-tauri/Cargo.toml -p council-host",
                );
              const child = spawn(exe, ["--ensure-server"], {
                windowsHide: true,
                stdio: "ignore",
                env: process.env,
              });
              child.on("error", () => {});
              for (let n = 0; n < 50 && !runtime; n++) {
                await new Promise((r) => setTimeout(r, 200));
                runtime = await healthy();
              }
            }
            if (!runtime)
              throw Error(
                "Cannot start the execution engine. Finish older running tasks and restart the app.",
              );
            res.end(JSON.stringify(runtime));
          } catch (error) {
            res.statusCode = 503;
            res.end(JSON.stringify({ error: String(error) }));
          }
        });
      },
    },
  ],
  clearScreen: false,
  // Generated/test workspaces contain unrelated HTML; scan only the app entries.
  optimizeDeps: { entries: ["index.html", "companion/index.html"] },
  server: { port: 1420, strictPort: true },
  build: {
    outDir: "web-dist",
    rollupOptions: {
      input: {
        main: path.resolve("index.html"),
        companion: path.resolve("companion/index.html"),
      },
    },
  },
});
