// Fork only: runs the real server with a scripted stand-in model and checks multi-folder projects over HTTP.
// Usage: bun .github/fork-windows/live.ts [log directory]
import { $ } from "bun"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

type Call = { tool: string; input: Record<string, unknown> }

const windows = process.platform === "win32"
const repo = path.join(import.meta.dir, "../..")
const logs = process.argv[2] ?? os.tmpdir()
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "multi folder ")))
// A folder on another drive has no relative path from the main one.
const drive = windows && root[0]!.toUpperCase() !== "D" && (await fs.stat("D:\\").catch(() => undefined)) ? "D:\\" : undefined
const elsewhere = await fs.mkdtemp(path.join(drive ?? root, "other drive "))
const main = path.join(root, "Main App")
const api = path.join(root, "Api Server")
const plain = path.join(root, "plain docs")
const outside = path.join(root, "not attached")
const repos = [main, api, elsewhere]
for (const folder of [...repos, plain, outside]) {
  await fs.mkdir(path.join(folder, "src"), { recursive: true })
  await fs.writeFile(path.join(folder, "src", "file.txt"), "original\n")
}
for (const folder of repos)
  await $`git init -q && git add -A && git -c user.name=t -c user.email=t@example.com commit -qm start`.cwd(folder).quiet()

const results: { name: string; ok: boolean; detail?: unknown }[] = []
const check = (name: string, ok: boolean, detail?: unknown) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || detail === undefined ? "" : `\n      ${JSON.stringify(detail)}`}`)
}
const same = (left: string, right: string) => path.relative(left, right) === ""
const until = async <A>(what: string, read: () => Promise<A | undefined | false>, seconds = 45) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await Bun.sleep(150)) {
    const value = await read()
    if (value) return value
  }
  throw new Error(`timed out waiting for ${what}`)
}

// The prompt text holds the tool calls to make, one per model turn.
const sse = (chunks: unknown[]) =>
  new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  })
const llm = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const body = (await request.json()) as { messages: { role: string; content: unknown }[]; tools?: unknown[] }
    const last = body.messages.findLastIndex((item) => item.role === "user" && JSON.stringify(item.content).includes("PLAN:"))
    const content = body.messages[last]?.content
    const text = typeof content === "string" ? content : ((content as { text?: string }[])?.map((part) => part.text ?? "").join("") ?? "")
    const encoded = /PLAN:([A-Za-z0-9+/=]+)/.exec(text)?.[1]
    const plan: Call[] = encoded ? JSON.parse(Buffer.from(encoded, "base64").toString()) : []
    const call = body.tools?.length ? plan[body.messages.slice(last).filter((item) => item.role === "tool").length] : undefined
    const end = { choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }
    if (!call)
      return sse([
        { choices: [{ delta: { role: "assistant", content: "done" }, finish_reason: null }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
        end,
      ])
    const fn = { name: call.tool, arguments: JSON.stringify(call.input) }
    const tool = { index: 0, id: `call_${crypto.randomUUID()}`, type: "function", function: fn }
    return sse([
      { choices: [{ delta: { role: "assistant", tool_calls: [tool] }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      end,
    ])
  },
})

const home = path.join(root, "home")
const config = path.join(home, "config")
await fs.mkdir(config, { recursive: true })
await fs.writeFile(path.join(home, "models.json"), "{}")
await fs.writeFile(
  path.join(config, "opencode.json"),
  JSON.stringify({
    update: "disable",
    model: "test/test-model",
    providers: {
      test: {
        name: "Test",
        package: "aisdk:@ai-sdk/openai-compatible",
        settings: { apiKey: "test-key", baseURL: `http://127.0.0.1:${llm.port}/v1` },
        models: {
          "test-model": {
            name: "Test Model",
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            cost: { input: 0, output: 0 },
            limit: { context: 100_000, output: 10_000 },
          },
        },
      },
    },
  }),
)
const password = crypto.randomUUID()
const log = Bun.file(path.join(logs, "live-server.log"))
await log.write("")
const server = Bun.spawn([process.execPath, "run", "src/index.ts", "serve"], {
  cwd: path.join(repo, "packages/cli"),
  env: {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    OPENCODE_TEST_HOME: home,
    OPENCODE_CONFIG_DIR: config,
    OPENCODE_DB: path.join(home, "opencode.db"),
    OPENCODE_MODELS_PATH: path.join(home, "models.json"),
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_FLAGS: "-full_codemode",
    OPENCODE_PASSWORD: password,
    XDG_CACHE_HOME: path.join(home, "cache"),
    XDG_CONFIG_HOME: path.join(home, "xdg-config"),
    XDG_DATA_HOME: path.join(home, "data"),
    XDG_STATE_HOME: path.join(home, "state"),
  },
  stdout: log,
  stderr: Bun.file(path.join(logs, "live-server-errors.log")),
})

try {
  const url = await until("the server", async () => /listening on (\S+)/.exec(await log.text().catch(() => ""))?.[1], 60)
  const api_ = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(new URL(route, url), {
      method,
      headers: { authorization: `Basic ${btoa(`opencode:${password}`)}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text}`)
    return text ? JSON.parse(text) : undefined
  }
  const at = (directory: string) => `location[directory]=${encodeURIComponent(directory)}`
  const located = (directory: string) => api_("GET", `/api/location?${at(directory)}`)
  const read = (folder: string, file = "src/file.txt") =>
    fs.readFile(path.join(folder, file), "utf8").catch(() => undefined)
  const session = async (directory: string, permissions?: unknown): Promise<string> =>
    (await api_("POST", "/api/session", { location: { directory }, permissions })).data.id
  const pending = async (id: string) => (await api_("GET", `/api/session/${id}/permission`)).data as { id: string; action: string; resources: string[] }[]
  /** Runs the calls, answering any permission request with a rejection; returns those requests and the messages. */
  const run = async (id: string, calls: Call[]) => {
    const asked: { action: string; resources: string[] }[] = []
    await api_("POST", `/api/session/${id}/prompt`, { text: `PLAN:${Buffer.from(JSON.stringify(calls)).toString("base64")}` })
    await until("the session to finish", async () => {
      for (const request of await pending(id)) {
        asked.push({ action: request.action, resources: request.resources })
        await api_("POST", `/api/session/${id}/permission/${request.id}/reply`, { decision: "reject" })
      }
      return !(await api_("GET", "/api/session/active")).data[id]
    })
    const messages = (await api_("GET", `/api/session/${id}/message?order=asc`)).data as { id: string; type: string }[]
    return { asked, messages, user: messages.findLast((item) => item.type === "user")!.id }
  }

  const project = (await located(main)).project
  const spell = (folder: string) => (windows ? folder[0]!.toLowerCase() + folder.slice(1).replaceAll("\\", "/").toUpperCase() : `${folder}/`)
  const attach = (folders: string[]) => api_("PATCH", `/api/project/${project.id}`, { folders })
  const updated = await attach([main, spell(main), api, `${api}${path.sep}`, spell(api), plain, elsewhere])
  const folders = ((updated.data ?? updated).folders ?? []) as string[]
  check("attaching drops the main folder and repeats, however they are spelled", folders.length === 3, folders)
  check("folders are kept in the spelling they have on disk", [api, plain, elsewhere].every((folder) => folders.includes(folder)), folders)

  for (const [name, folder] of [
    ["an attached folder", api],
    ["a subfolder of an attached folder", path.join(api, "src")],
    ["an attached folder without git", path.join(plain, "src")],
    ["an attached folder on another drive", path.join(elsewhere, "src")],
    ...(windows
      ? [
          ["an attached folder in other letter case", api.toLowerCase()],
          ["an attached folder with forward slashes", api.replaceAll("\\", "/")],
        ]
      : []),
  ] as const)
    check(`${name} opens in the project`, (await located(folder)).project.id === project.id)
  check("an unattached folder doesn't", (await located(outside)).project.id !== project.id)

  const id = await session(main)
  const write = (folder: string, file: string, content: string): Call => ({ tool: "write", input: { path: path.join(folder, file), content } })
  const edits = await run(id, [
    { tool: "read", input: { path: path.join(api, "src", "file.txt") } },
    ...[main, api, elsewhere, plain].map((folder) => write(folder, "src/file.txt", "edited\n")),
    write(api, "src/deep/new.txt", "new\n"),
  ])
  check("no permission is asked for attached folders", edits.asked.length === 0, edits.asked)
  const edited = await Promise.all([main, api, elsewhere, plain].map((folder) => read(folder)))
  check("the session edits every attached folder", edited.every((text) => text === "edited\n"), { edited, messages: edits.messages.slice(-3) })

  const listed = (data: { file: string }[]) => data.map((item) => path.resolve(main, item.file))
  const has = (files: string[], wanted: string[]) => files.length === wanted.length && wanted.every((file) => files.some((item) => same(item, file)))
  const changed = [...repos.map((folder) => path.join(folder, "src", "file.txt")), path.join(api, "src", "deep", "new.txt")]
  const turn = listed((await api_("GET", `/api/session/${id}/diff`)).data)
  check("the turn's changes list every git folder", has(turn, changed), turn)
  const vcs = listed((await api_("GET", `/api/vcs/diff?${at(main)}&mode=working&scope=project`)).data)
  check("the project's git changes list every git folder", has(vcs, changed), vcs)

  await api_("POST", `/api/session/${id}/revert/stage`, { messageID: edits.user, files: true })
  const undone = await Promise.all(repos.map((folder) => read(folder)))
  check("undo restores every git folder", undone.every((text) => text === "original\n"), undone)
  check("undo removes a file the turn added", (await read(api, "src/deep/new.txt")) === undefined)
  check("undo leaves folders without git alone", (await read(plain)) === "edited\n")
  await api_("DELETE", `/api/session/${id}/revert`)
  const redone = await Promise.all(repos.map((folder) => read(folder)))
  check("redo brings every change back", redone.every((text) => text === "edited\n") && (await read(api, "src/deep/new.txt")) === "new\n", redone)

  const rule = (effect: string) => [{ action: "external_directory", resource: "*", effect }]
  const stranger = await run(await session(main, rule("ask")), [{ tool: "read", input: { path: path.join(outside, "src", "file.txt") } }])
  check('an "ask" rule still asks for unattached folders', stranger.asked.some((item) => item.action === "external_directory"), stranger.asked)
  const ask = await run(await session(main, rule("ask")), [write(api, "src/ask.txt", "ask\n")])
  check('an "ask" rule is skipped for attached folders', ask.asked.length === 0 && (await read(api, "src/ask.txt")) === "ask\n", ask.asked)
  const deny = await run(await session(main, rule("deny")), [write(api, "src/deny.txt", "deny\n")])
  check('a "deny" rule still wins', deny.asked.length === 0 && (await read(api, "src/deny.txt")) === undefined, deny.asked)

  if (windows) {
    await attach([spell(api)])
    const other = await run(await session(main, rule("ask")), [write(api, "src/case.txt", "case\n")])
    check("a folder attached only in another spelling works the same", other.asked.length === 0 && (await read(api, "src/case.txt")) === "case\n", other.asked)
    const turned = listed((await api_("GET", `/api/vcs/diff?${at(main)}&mode=working&scope=project`)).data)
    check("its git changes are listed once", turned.filter((file) => same(file, path.join(api, "src", "case.txt"))).length === 1, turned)
  }

  await attach([plain, elsewhere])
  const detached = await run(await session(main, rule("ask")), [write(api, "src/late.txt", "late\n")])
  check("a removed folder asks again", detached.asked.length > 0 && (await read(api, "src/late.txt")) === undefined, detached.asked)
} catch (error) {
  check("the run finishes", false, error instanceof Error ? error.message : String(error))
} finally {
  server.kill()
  await server.exited
  await llm.stop(true)
  await fs.cp(path.join(home, "data", "opencode", "log"), path.join(logs, "live-server-logs"), { recursive: true }).catch(() => {})
}
if (windows && !drive) console.log("NOTE  no second drive here, so the other-drive folder was on the same drive")
console.log(`${results.filter((item) => item.ok).length} of ${results.length} passed`)
await Bun.write(path.join(logs, "live-results.json"), JSON.stringify(results, null, 2))
process.exit(results.every((item) => item.ok) ? 0 : 1)
