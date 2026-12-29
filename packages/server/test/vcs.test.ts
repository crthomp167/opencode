import fs from "node:fs/promises"
import path from "node:path"
import { $ } from "bun"
import { describe, expect } from "bun:test"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Effect, Layer, Schedule } from "effect"
import { initGit } from "../../core/test/fixture/git"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"
import { serveRoutes } from "./fixture/routes"
import { ServerFetch } from "../src/fetch"

it.live(
  "initializes Git in a markerless project and refreshes its location",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-init-")))
      yield* Effect.promise(() => Bun.write(path.join(tmp.path, "hello.txt"), "hello\n"))
      const server = yield* serveRoutes({
        database: { path: ":memory:" },
        config: { directory: path.join(tmp.path, "config") },
        fs: { filewatcher: false },
        models: { fetch: false },
      })
      yield* server.pluginsLoaded(tmp.path)
      const url = new URL("/api/vcs/init", "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      const before = yield* Effect.promise(() =>
        server.fetch(new URL(`/api/location${url.search}`, "http://opencode.local")),
      )
      expect(before.status).toBe(200)
      const original = yield* Effect.promise(() => before.json())
      const initialized = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
      expect(initialized.status).toBe(204)
      expect(yield* Effect.promise(() => $`git -C ${tmp.path} rev-parse --is-inside-work-tree`.text())).toBe("true\n")
      url.pathname = "/api/location"
      const location = yield* Effect.promise(() => server.fetch(url))
      expect(location.status).toBe(200)
      const refreshed = yield* Effect.promise(() => location.json())
      expect(refreshed).toMatchObject({ project: { directory: tmp.path } })
      expect(refreshed.project.id).toBe(original.project.id)
      expect(refreshed.project.id).not.toBe("global")
      const projects = yield* Effect.promise(() => server.fetch(new URL("/api/project", "http://opencode.local")))
      expect(yield* Effect.promise(() => projects.json())).toContainEqual(
        expect.objectContaining({ id: refreshed.project.id, vcs: "git" }),
      )
      yield* server.pluginsLoaded(tmp.path)
      url.pathname = "/api/vcs"
      const vcs = yield* Effect.promise(() => server.fetch(url))
      expect(vcs.status).toBe(200)
      expect(yield* Effect.promise(() => vcs.json())).toMatchObject({ data: { provider: "git" } })
      url.pathname = "/api/vcs/diff"
      url.searchParams.set("mode", "working")
      const diff = yield* Effect.promise(() => server.fetch(url))
      expect(diff.status).toBe(200)
      expect(yield* Effect.promise(() => diff.json())).toMatchObject({
        data: expect.arrayContaining([expect.objectContaining({ file: "hello.txt" })]),
      })
      url.searchParams.delete("mode")
      url.pathname = "/api/vcs/init"
      const repeated = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
      expect(repeated.status).toBe(409)
    }),
  15_000,
)

it.live(
  "does not create a project directory while initializing Git",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-missing-")))
      const server = yield* startServer(path.join(tmp.path, "config"))
      const directory = path.join(tmp.path, "absent")
      const url = new URL("/api/vcs/init", server.base)
      url.searchParams.set("location[directory]", directory)
      const response = yield* Effect.promise(() => fetch(url, { method: "POST", headers: server.headers }))
      expect(response.status).not.toBe(204)
      expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".git", "HEAD")).exists())).toBe(false)
    }),
  15_000,
)

it.live(
  "accepts an explicit Git provider and rejects unknown providers without initializing",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-provider-")))
      const server = yield* serveRoutes({
        database: { path: ":memory:" },
        config: { directory: path.join(tmp.path, "config") },
        fs: { filewatcher: false },
        models: { fetch: false },
      })
      yield* server.pluginsLoaded(tmp.path)
      const url = new URL("/api/vcs/init", "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      url.searchParams.set("provider", "unknown")
      const unsupported = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
      expect(unsupported.status).toBe(400)
      expect(yield* Effect.promise(() => unsupported.json())).toMatchObject({
        _tag: "InvalidRequestError",
        field: "provider",
      })
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".git", "HEAD")).exists())).toBe(false)
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".hg", "requires")).exists())).toBe(false)
      url.searchParams.set("provider", "git")
      const initialized = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
      expect(initialized.status).toBe(204)
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".git", "HEAD")).exists())).toBe(true)
    }),
  15_000,
)

it.live("returns 501 when a registered VCS provider has no initializer", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-no-init-")))
    const server = yield* serveRoutes(
      {
        database: { path: ":memory:" },
        config: { directory: tmp.path },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      [
        SdkPlugins.node.replace(
          Layer.succeed(
            SdkPlugins.Service,
            SdkPlugins.Service.of({
              register: () => Effect.void,
              all: () => [
                {
                  id: "read-only-vcs",
                  revision: "test",
                  effect: (ctx) =>
                    ctx.vcs
                      .transform((editor) => {
                        editor.add({
                          id: "read-only",
                          name: "Read-only VCS",
                          info: () => Effect.succeed({ branch: {} }),
                          branches: () => Effect.succeed([]),
                          status: () => Effect.succeed([]),
                          diff: () => Effect.succeed([]),
                        })
                      })
                      .pipe(Effect.asVoid),
                },
              ],
            }),
          ),
        ),
      ],
    )
    yield* server.pluginsLoaded(tmp.path)
    const url = new URL("http://opencode.local/api/vcs/init")
    url.searchParams.set("location[directory]", tmp.path)
    url.searchParams.set("provider", "read-only")
    const response = yield* Effect.promise(() => server.handler(new Request(url, { method: "POST" })))
    expect(response.status).toBe(501)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      _tag: "VcsInitNotSupportedError",
      providerID: "read-only",
    })
    expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".git", "HEAD")).exists())).toBe(false)
    expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".hg", "requires")).exists())).toBe(false)
  }),
)

const describeHg = Bun.which("hg") ? describe : describe.skip

describeHg("Mercurial initialization", () => {
  it.live("initializes and serves an untracked-file diff through the Hg provider", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-hg-init-")))
      yield* Effect.promise(() => Bun.write(path.join(tmp.path, "hello.txt"), "hello\n"))
      const server = yield* serveRoutes({
        database: { path: ":memory:" },
        config: { directory: path.join(tmp.path, "config") },
        fs: { filewatcher: false },
        models: { fetch: false },
      })
      yield* server.pluginsLoaded(tmp.path)
      const url = new URL("/api/vcs/init", "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      url.searchParams.set("provider", "hg")
      const initialized = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
      expect(initialized.status).toBe(204)
      expect(yield* Effect.promise(() => Bun.file(path.join(tmp.path, ".hg", "requires")).exists())).toBe(true)
      yield* server.pluginsLoaded(tmp.path)
      url.pathname = "/api/vcs"
      const info = yield* Effect.promise(() => server.fetch(url))
      expect(info.status).toBe(200)
      expect(yield* Effect.promise(() => info.json())).toMatchObject({ data: { provider: "hg" } })
      url.pathname = "/api/vcs/diff"
      url.searchParams.set("mode", "working")
      const diff = yield* Effect.promise(() => server.fetch(url))
      expect(diff.status).toBe(200)
      expect(yield* Effect.promise(() => diff.json())).toMatchObject({
        data: expect.arrayContaining([expect.objectContaining({ file: "hello.txt" })]),
      })
      url.pathname = "/api/vcs/init"
      url.searchParams.delete("mode")
      url.searchParams.set("provider", "git")
      const repeated = yield* Effect.promise(() => server.fetch(url, { method: "POST" }))
      expect(repeated.status).toBe(409)
    }),
  )
})

it.live(
  "serves lazy review bases, committed diffs, and unavailable-base errors",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-endpoint-")))
      yield* Effect.promise(async () => {
        await initGit(tmp.path, "-b", "main")
        await Bun.write(path.join(tmp.path, "file.txt"), "base\n")
        await $`git add .`.cwd(tmp.path).quiet()
        await $`git commit -m initial`.cwd(tmp.path).quiet()
        await $`git checkout -b feature main`.cwd(tmp.path).quiet()
        await Bun.write(path.join(tmp.path, "file.txt"), "committed\n")
        await $`git commit -am feature`.cwd(tmp.path).quiet()
        await Bun.write(path.join(tmp.path, "file.txt"), "dirty\n")
      })
      const server = yield* startServer(path.join(tmp.path, "config"))
      const url = new URL("/api/vcs/base", server.base)
      url.searchParams.set("location[directory]", tmp.path)
      const base = yield* Effect.tryPromise({
        try: async () => {
          const response = await fetch(url, { headers: server.headers })
          const body: unknown = await response.json()
          if (!isRecord(body) || !isRecord(body.data)) throw new Error("VCS provider not ready")
          return body
        },
        catch: (cause) => cause,
      }).pipe(Effect.retry(Schedule.spaced("10 millis")), Effect.timeout("10 seconds"))
      expect(base).toMatchObject({
        data: { name: "main", ref: "refs/heads/main", source: "reflog" },
      })
      yield* Effect.promise(() => $`git branch -m ambiguous`.cwd(tmp.path).quiet())
      const ambiguous = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
      expect(ambiguous.status).toBe(503)
      expect(yield* Effect.promise(() => ambiguous.json())).toMatchObject({
        _tag: "ServiceUnavailableError",
        message: "Choose a review base",
      })
      url.pathname = "/api/vcs/diff"
      url.searchParams.set("mode", "committed")
      url.searchParams.set("base", "refs/heads/main")
      const diff = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
      expect(diff.status).toBe(200)
      expect(yield* Effect.promise(() => diff.json())).toMatchObject({
        data: [{ file: "file.txt", patch: expect.stringContaining("-base\n+committed"), additions: 1, deletions: 1 }],
      })
      url.searchParams.set("base", "missing")
      const unavailable = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
      expect(unavailable.status).toBe(503)
      expect(yield* Effect.promise(() => unavailable.json())).toMatchObject({
        _tag: "ServiceUnavailableError",
        service: "vcs",
      })
      yield* Effect.promise(() => $`git branch -D main`.cwd(tmp.path).quiet())
      url.searchParams.delete("base")
      url.searchParams.set("mode", "branch")
      const noBase = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
      expect(noBase.status).toBe(503)
      expect(yield* Effect.promise(() => noBase.json())).toMatchObject({
        _tag: "ServiceUnavailableError",
        service: "vcs",
        message: "No review base available",
      })
    }),
  20_000,
)

it.live("maps a failing base provider to HTTP 503 instead of null metadata", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-failure-")))
    const handler = yield* ServerFetch.make(
      {
        database: { path: ":memory:" },
        config: { directory: tmp.path },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      {
        overrides: [
          SdkPlugins.node.replace(
            Layer.succeed(
              SdkPlugins.Service,
              SdkPlugins.Service.of({
                register: () => Effect.void,
                all: () => [
                  {
                    id: "failing-vcs",
                    revision: "test",
                    effect: (ctx) =>
                      ctx.vcs
                        .transform((editor) => {
                          editor.add({
                            id: "failing",
                            name: "Failing VCS",
                            info: () => Effect.succeed({ branch: {} }),
                            branches: () => Effect.succeed([]),
                            status: () => Effect.succeed([]),
                            diff: () => Effect.succeed([]),
                            base: () => Effect.fail(new Error("provider failure")),
                          })
                          editor.default.set("failing")
                        })
                        .pipe(Effect.asVoid),
                  },
                ],
              }),
            ),
          ),
        ],
      },
    )
    const url = new URL("http://opencode.local/api/vcs/base")
    url.searchParams.set("location[directory]", tmp.path)
    const response = yield* Effect.promise(() => handler(new Request(url))).pipe(
      Effect.filterOrFail((response) => response.status === 503),
      Effect.retry(Schedule.spaced("10 millis")),
      Effect.timeout("10 seconds"),
    )
    expect(response.status).toBe(503)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      _tag: "ServiceUnavailableError",
      service: "vcs",
      message: "VCS provider could not resolve a review base",
    })
  }),
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

it.live(
  "diffs a project's attached folders with paths relative to the project",
  () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-vcs-folders-")))
      const dir = (name: string) => path.join(tmp.path, name)
      const repo = async (name: string) => {
        await fs.mkdir(dir(name), { recursive: true })
        await initGit(dir(name), "-b", "main")
        await Bun.write(path.join(dir(name), "file.txt"), "one\n")
        await Bun.write(path.join(dir(name), "sub", "deep.txt"), "one\n")
        await $`git add -A && git commit -m initial`.cwd(dir(name)).quiet()
      }
      yield* Effect.promise(async () => {
        await repo("app")
        await repo("lib")
        await repo("part")
        await fs.mkdir(dir("plain"))
        await Bun.write(path.join(dir("plain"), "loose.txt"), "loose\n")
        await Bun.write(path.join(dir("app"), "file.txt"), "two\n")
        await Bun.write(path.join(dir("lib"), "file.txt"), "two\n")
        await Bun.write(path.join(dir("lib"), "new", "a b.txt"), "new\n")
        await Bun.write(path.join(dir("part"), "file.txt"), "not attached\n")
        await fs.rm(path.join(dir("part"), "sub", "deep.txt"))
      })
      const server = yield* serveRoutes({
        database: { path: ":memory:" },
        config: { directory: dir("config") },
        fs: { filewatcher: false },
        models: { fetch: false },
      })
      const request = (pathname: string, directory: string, query: Record<string, string> = {}, init?: RequestInit) => {
        const url = new URL(pathname, "http://opencode.local")
        url.searchParams.set("location[directory]", directory)
        for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
        return Effect.promise(async () => {
          const response = await server.fetch(url, init)
          expect(response.status).toBe(200)
          return response.json()
        })
      }
      const diff = (directory: string, query: Record<string, string>) =>
        request("/api/vcs/diff", directory, { mode: "working", context: "0", ...query }).pipe(
          Effect.map((body) => body.data as { file: string; patch: string; status: string }[]),
        )
      const files = (rows: { file: string }[]) => rows.map((row) => row.file).toSorted()

      yield* server.pluginsLoaded(dir("app"))
      const project = (yield* request("/api/location", dir("app"))).project
      yield* request(
        `/api/project/${project.id}`,
        dir("app"),
        {},
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ folders: [dir("lib"), path.join(dir("part"), "sub"), dir("plain")] }),
        },
      )

      // A plain diff, which decides if a worktree is safe to delete, still covers only its own folder.
      expect(files(yield* diff(dir("app"), {}))).toEqual(["file.txt"])

      const all = yield* diff(dir("app"), { scope: "project" })
      expect(all.map((row) => row.file)).toEqual([
        "file.txt",
        "../lib/file.txt",
        "../lib/new/a b.txt",
        "../part/sub/deep.txt",
      ])
      expect(all[1].patch).toStartWith("diff --git a/../lib/file.txt b/../lib/file.txt\n")
      expect(all[1].patch).toContain("\n--- a/../lib/file.txt\n+++ b/../lib/file.txt\n@@ -1 +1 @@\n-one\n+two\n")
      expect(all[2].patch).toContain("\n--- /dev/null\n+++ b/../lib/new/a b.txt\t\n")
      expect(all[3]).toMatchObject({ status: "deleted" })
      expect(files(yield* diff(dir("app"), { scope: "project", mode: "branch" }))).toEqual(files(all))

      yield* server.pluginsLoaded(dir("lib"))
      expect(files(yield* diff(dir("lib"), { scope: "project" }))).toEqual(files(all))
      const fromLib = yield* diff(dir("lib"), { scope: "project", root: dir("lib") })
      expect(files(fromLib)).toEqual(["../app/file.txt", "../part/sub/deep.txt", "file.txt", "new/a b.txt"])
      expect(fromLib[0].patch).toStartWith("diff --git a/../app/file.txt b/../app/file.txt\n")

      // An untracked folder lists as one entry, and lists its own files when opened.
      expect(files(yield* diff(dir("app"), { scope: "project", untracked: "folders" }))).toContain("../lib/new/")
      const opened = path.join(dir("lib"), "new")
      yield* server.pluginsLoaded(opened)
      expect(files(yield* diff(opened, { scope: "folder", untracked: "folders" }))).toEqual(["../lib/new/a b.txt"])
    }),
  30_000,
)
