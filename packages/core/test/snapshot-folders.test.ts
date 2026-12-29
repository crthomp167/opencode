import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { Snapshot } from "@opencode/core/snapshot"
import { Global } from "@opencode/util/global"
import { initGit } from "./fixture/git"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

/** Runs snapshot operations from `directory`, in a project whose main folder is `main` with `folders` attached. */
const setup = (root: string) => {
  const at = (...parts: string[]) => AbsolutePath.make(path.join(root, ...parts))
  const inside = (input: {
    directory: string
    main?: string
    folders?: readonly string[]
    id?: string
    git?: boolean
  }) => {
    const main = at(input.main ?? "a")
    const id = Project.ID.make(input.id ?? "shared")
    return Effect.provide(
      AppNodeBuilder.build(Snapshot.node, [
        Location.node.replace(
          Layer.succeed(
            Location.Service,
            Location.Service.of({
              directory: at(input.directory),
              project: { id, directory: main, canonical: main },
              vcs: input.git === false ? undefined : { type: "git", store: AbsolutePath.make(path.join(main, ".git")) },
            }),
          ),
        ),
        Project.node.replace(
          Layer.mock(Project.Service, {
            folders: () => Effect.succeed((input.folders ?? []).map((folder) => at(folder))),
          }),
        ),
        Global.node.replace(Global.layerWith({ data: at("data"), config: at("config"), home: at("home") })),
      ]),
    )
  }
  const write = (file: string, text: string) =>
    Effect.promise(async () => {
      await fs.mkdir(path.dirname(at(file)), { recursive: true })
      await fs.writeFile(at(file), text)
    })
  const read = (file: string) => Effect.promise(() => fs.readFile(at(file), "utf8").catch(() => undefined))
  const repo = (name: string, text = `${name}\n`) =>
    write(`${name}/file.txt`, text).pipe(Effect.andThen(Effect.promise(() => initGit(at(name)))))
  return { at, inside, write, read, repo }
}

const use = <A, E>(run: (snapshot: Snapshot.Interface) => Effect.Effect<A, E>) => Snapshot.Service.use(run)
const capture = use((snapshot) => snapshot.capture()).pipe(Effect.map((id) => id!))
const rel = (file: string) => RelativePath.make(file)
const summary = (files: readonly { file: string; status: string }[]) => files.map((file) => [file.file, file.status])

describe("Snapshot across project folders", () => {
  for (const [directory, own, other] of [
    ["a", "a", "b"],
    ["b", "b", "a"],
  ] as const)
    it.live(`lists, diffs, undoes and redoes every folder's changes from ${directory}`, () =>
      withTempDir((tmp) =>
        Effect.gen(function* () {
          const { inside, write, read, repo } = setup(tmp.path)
          yield* repo("a")
          yield* repo("b")
          yield* write("plain/file.txt", "plain\n")
          yield* Effect.gen(function* () {
            const before = yield* capture
            expect(yield* capture).toBe(before)
            yield* write(`${own}/file.txt`, "own edit\n")
            yield* write(`${other}/file.txt`, "other edit\n")
            yield* write(`${other}/deep/new.txt`, "new\n")
            yield* write("plain/file.txt", "plain edit\n")
            const after = yield* capture

            const files = yield* use((snapshot) => snapshot.files({ from: before, to: after }))
            expect([...files].sort()).toEqual(
              [rel(`../${other}/deep/new.txt`), rel(`../${other}/file.txt`), rel("file.txt")].sort(),
            )
            const diffs = yield* use((snapshot) => snapshot.diff({ from: before, to: after }))
            expect(summary(diffs)).toEqual([
              ["file.txt", "modified"],
              [`../${other}/deep/new.txt`, "added"],
              [`../${other}/file.txt`, "modified"],
            ])
            expect(diffs[2]!.patch).toContain(`+++ b/../${other}/file.txt`)
            expect(diffs[2]!.patch).toContain("+other edit")
            expect(
              summary(
                yield* use((snapshot) =>
                  snapshot.diff({ from: before, to: after, paths: [rel(`../${other}/file.txt`)] }),
                ),
              ),
            ).toEqual([[`../${other}/file.txt`, "modified"]])

            yield* use((snapshot) => snapshot.restore({ files: new Map(files.map((file) => [file, before])) }))
            expect(yield* read(`${own}/file.txt`)).toBe(`${own}\n`)
            expect(yield* read(`${other}/file.txt`)).toBe(`${other}\n`)
            expect(yield* read(`${other}/deep/new.txt`)).toBeUndefined()
            expect(yield* read("plain/file.txt")).toBe("plain edit\n")

            yield* use((snapshot) => snapshot.restore({ files: new Map(files.map((file) => [file, after])) }))
            expect(yield* read(`${own}/file.txt`)).toBe("own edit\n")
            expect(yield* read(`${other}/file.txt`)).toBe("other edit\n")
            expect(yield* read(`${other}/deep/new.txt`)).toBe("new\n")
          }).pipe(inside({ directory, folders: ["b", "plain"] }))
        }),
      ),
    )

  it.live("undoes a session from before its folder was attached in that folder, not the main one", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const { inside, write, read, repo } = setup(tmp.path)
        // The same content gives both repositories the same trees, so only the folder tells them apart.
        yield* repo("a", "same\n")
        yield* repo("b", "same\n")
        const [before, after] = yield* Effect.gen(function* () {
          const before = yield* capture
          yield* write("b/file.txt", "edit\n")
          return [before, yield* capture] as const
        }).pipe(inside({ directory: "b", main: "b", id: "alone" }))
        expect(before).toMatch(/^[0-9a-f]+$/)
        yield* write("a/file.txt", "later edit\n")
        yield* Effect.gen(function* () {
          expect(yield* use((snapshot) => snapshot.files({ from: before, to: after }))).toEqual([rel("file.txt")])
          yield* use((snapshot) => snapshot.restore({ files: new Map([[rel("file.txt"), before]]) }))
        }).pipe(inside({ directory: "b", folders: ["b"] }))
        expect(yield* read("a/file.txt")).toBe("later edit\n")
        expect(yield* read("b/file.txt")).toBe("same\n")
      }),
    ),
  )

  it.live("compares and restores only folders that are in the project at both ends", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const { inside, write, read, repo } = setup(tmp.path)
        yield* repo("a")
        yield* repo("b")
        const alone = inside({ directory: "a" })
        const both = inside({ directory: "a", folders: ["b"] })
        const single = yield* capture.pipe(alone)
        const start = yield* capture.pipe(both)
        yield* write("a/file.txt", "edit\n")
        yield* write("b/file.txt", "edit\n")
        const end = yield* capture.pipe(both)
        // Attached part way through: only the main folder has a starting point.
        expect(yield* use((snapshot) => snapshot.files({ from: single, to: end })).pipe(both)).toEqual([
          rel("file.txt"),
        ])
        // Detached since: that folder is no longer the project's to change.
        yield* use((snapshot) =>
          snapshot.restore({
            files: new Map([
              [rel("file.txt"), start],
              [rel("../b/file.txt"), start],
            ]),
          }),
        ).pipe(alone)
        expect(yield* read("a/file.txt")).toBe("a\n")
        expect(yield* read("b/file.txt")).toBe("edit\n")
      }),
    ),
  )

  it.live("refuses to restore changes that were recorded from another folder", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const { inside, read, repo } = setup(tmp.path)
        yield* repo("a")
        yield* repo("b")
        const recorded = yield* capture.pipe(inside({ directory: "a", folders: ["b"] }))
        const error = yield* use((snapshot) =>
          snapshot.restore({ files: new Map([[rel("file.txt"), recorded]]) }),
        ).pipe(inside({ directory: "b", folders: ["b"] }), Effect.flip)
        expect(error).toMatchObject({ operation: "restore", actionable: true })
        expect(yield* read("b/file.txt")).toBe("b\n")
      }),
    ),
  )

  it.live("covers attached repositories when the main folder isn't one", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const { inside, write, read, repo } = setup(tmp.path)
        yield* write("a/file.txt", "a\n")
        yield* repo("b")
        yield* Effect.gen(function* () {
          const before = yield* capture
          yield* write("b/file.txt", "edit\n")
          const files = yield* use((snapshot) =>
            Effect.gen(function* () {
              return yield* snapshot.files({ from: before, to: (yield* snapshot.capture())! })
            }),
          )
          expect(files).toEqual([rel("../b/file.txt")])
          yield* use((snapshot) => snapshot.restore({ files: new Map([[files[0]!, before]]) }))
          expect(yield* read("b/file.txt")).toBe("b\n")
        }).pipe(inside({ directory: "a", folders: ["b"], git: false }))
      }),
    ),
  )

  it.live("keeps a repository nested in the main folder apart, and never removes it", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const { inside, write, read, repo } = setup(tmp.path)
        yield* repo("a")
        yield* repo("a/nested")
        yield* Effect.gen(function* () {
          const before = yield* capture
          yield* write("a/nested/file.txt", "edit\n")
          const after = yield* capture
          const files = yield* use((snapshot) => snapshot.files({ from: before, to: after }))
          expect(files).toEqual([rel("nested/file.txt")])
          yield* use((snapshot) =>
            snapshot.restore({
              files: new Map([
                [rel("nested/file.txt"), before],
                [rel("nested"), before],
              ]),
            }),
          )
          expect(yield* read("a/nested/file.txt")).toBe("a/nested\n")
          expect(yield* read("a/nested/.git/HEAD")).toBeDefined()
        }).pipe(inside({ directory: "a", folders: ["a/nested"] }))
      }),
    ),
  )

  it.live("captures only the attached part of a repository, plus the session's own folder", () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const { inside, write, repo } = setup(tmp.path)
        yield* repo("a")
        yield* write("b/one/x.txt", "x\n")
        yield* write("b/two/y.txt", "y\n")
        yield* repo("b")
        yield* Effect.gen(function* () {
          const before = yield* capture
          yield* write("b/one/x.txt", "edit\n")
          yield* write("b/two/y.txt", "edit\n")
          const after = yield* capture
          expect(yield* use((snapshot) => snapshot.files({ from: before, to: after }))).toEqual([rel("../b/one/x.txt")])
        }).pipe(inside({ directory: "a", folders: ["b/one"] }))
      }),
    ),
  )
})
