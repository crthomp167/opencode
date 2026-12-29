export * as Snapshot from "./snapshot.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import path from "path"
import { Clock, Context, Effect, Fiber, Layer, Schema, Scope } from "effect"
import { FileDiff } from "@opencode/schema/file-diff"
import { FSUtil } from "@opencode/util/fs-util"
import { Environment } from "./environment/index.js"
import { Git } from "./git.js"
import { Global } from "@opencode/util/global"
import { Location } from "./location.js"
import { Project } from "./project.js"
import { AbsolutePath, RelativePath } from "./schema.js"
import { ID } from "@opencode/schema/snapshot"
import { Hash } from "@opencode/util/hash"
import { State } from "./state.js"
import { MAX_TOTAL_PATCH_BYTES, renamePatch } from "./vcs/patch.js"

export { ID }

export class Error extends Schema.TaggedError<Error>()("Snapshot.Error", {
  operation: Schema.Literals(["capture", "files", "diff", "restore"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
  /** The message is written for the person using the app: it says what they can do. */
  actionable: Schema.optional(Schema.Boolean),
}) {}

export interface CompareInput {
  readonly from: ID
  readonly to: ID
}

export interface DiffInput extends CompareInput {
  readonly context?: number
  readonly paths?: readonly RelativePath[]
}

export interface RestoreInput {
  /** Paths are relative to the Location's worktree, as `files` and `diff` return them. */
  readonly files: ReadonlyMap<RelativePath, ID>
}

export type Editor = {
  configure: (enabled: boolean) => void
}

export interface Interface extends State.Transformable<Editor> {
  /**
   * Capture the current filesystem state, as content-addressed trees, of the
   * Location's folder and of every other Git folder in its project. Returns `undefined` when snapshots are disabled, unsupported, or the
   * best-effort capture fails.
   */
  readonly capture: () => Effect.Effect<ID | undefined>

  /**
   * List paths changed between two captures without loading file contents or
   * generating patches. Paths are relative to the Location's worktree, so those
   * in the project's other folders lead out of it.
   */
  readonly files: (input: CompareInput) => Effect.Effect<readonly RelativePath[], Error>

  /**
   * Generate structured per-file diffs between two captures. `context`
   * controls unchanged lines around each unified diff hunk.
   */
  readonly diff: (input: DiffInput) => Effect.Effect<readonly FileDiff.Info[], Error>

  /**
   * Restore selected paths from their associated captures. A path absent from its
   * capture is removed; paths outside the map, and paths in folders that have left
   * the project, are untouched.
   */
  readonly restore: (input: RestoreInput) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Snapshot") {}

const noop: Interface = {
  transform: () => Effect.succeed({ dispose: Effect.void }),
  reload: () => Effect.void,
  capture: () => Effect.undefined,
  files: () => Effect.succeed([]),
  diff: () => Effect.succeed([]),
  restore: () => Effect.void,
}

const CONCURRENCY = 4

interface Worktree {
  readonly key: string
  readonly worktree: AbsolutePath
  readonly source: Git.Repository
  readonly store: Git.Repository
  /** Creates the store the first time it is used. */
  readonly ready: Effect.Effect<unknown, Error>
  /** The parts of the worktree to capture. */
  folders: AbsolutePath[]
}

/** The deepest worktree that holds `target`: one repository can be nested in another. */
function innermost(list: readonly Worktree[], target: string, below = false) {
  return list
    .filter((item) => FSUtil.contains(item.worktree, target) && !(below && path.relative(item.worktree, target) === ""))
    .reduce<
      Worktree | undefined
    >((best, item) => (best && best.worktree.length >= item.worktree.length ? best : item), undefined)
}

interface Captured {
  /** The worktree that paths are relative to. */
  readonly base: string
  readonly trees: ReadonlyMap<string, Git.TreeID>
}

const COMPOSITE = /^m1:([0-9a-f]+):([0-9a-f]+\.[0-9a-f]+(?:,[0-9a-f]+\.[0-9a-f]+)*)$/

/**
 * A capture of only the Location's own worktree is a bare tree ID, as all captures were before projects had several
 * folders. Others name their worktrees: `m1:<base>:<worktree>.<tree>,...`, sorted so that equal states have equal IDs.
 */
function encode(captured: Captured, own: string | undefined) {
  const only = own && captured.trees.size === 1 ? captured.trees.get(own) : undefined
  if (only) return ID.make(only)
  const trees = [...captured.trees].map(([key, tree]) => `${key}.${tree}`).toSorted()
  return ID.make(`m1:${captured.base}:${trees.join(",")}`)
}

function decode(id: ID, own: string | undefined): Captured | undefined {
  const match = COMPOSITE.exec(id)
  if (!match) return own ? { base: own, trees: new Map([[own, Git.TreeID.make(id)]]) } : undefined
  const trees = match[2]!.split(",").map((entry) => {
    const [key, tree] = entry.split(".")
    return [key!, Git.TreeID.make(tree!)] as const
  })
  return { base: match[1]!, trees: new Map(trees) }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const environment = yield* Environment.Service
    if (!environment.local) return Service.of(noop)
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const projects = yield* Project.Service
    const lifetime = yield* Scope.Scope
    const state = State.create<{ enabled: boolean }, Editor>({
      name: "snapshot",
      initial: () => ({ enabled: true }),
      editor: (editor) => ({
        configure: (enabled) => {
          editor.enabled = enabled
        },
      }),
    })
    const contains = (parent: string, child: string) => FSUtil.contains(parent, child)
    const real = (value: string) =>
      fs.realPath(value).pipe(
        Effect.orElseSucceed(() => path.resolve(value)),
        Effect.map((directory) => AbsolutePath.make(directory)),
      )

    // Caches scope-owned fibers so caller cancellation stops waiting without poisoning shared initialization. Only a
    // result is kept, since a folder can become a repository later.
    const shared = <A>(create: (key: string) => Effect.Effect<A | undefined, Error>) => {
      const fibers = new Map<string, Fiber.Fiber<A | undefined, Error>>()
      return (key: string) =>
        Effect.gen(function* () {
          const existing = fibers.get(key)
          const fiber = existing ?? (yield* create(key).pipe(Effect.forkIn(lifetime)))
          if (!existing) fibers.set(key, fiber)
          return fiber
        }).pipe(
          Effect.uninterruptible,
          Effect.flatMap((fiber) => {
            const forget = Effect.sync(() => {
              if (fibers.get(key) === fiber) fibers.delete(key)
            })
            return Fiber.join(fiber).pipe(
              Effect.tap((result) => (result === undefined ? forget : Effect.void)),
              Effect.tapError(() => forget),
            )
          }),
        )
    }

    const discover = shared((directory) =>
      Effect.gen(function* () {
        const source = yield* git.repo.discover(AbsolutePath.make(directory))
        if (!source) return undefined
        const worktree = AbsolutePath.make(yield* fs.realPath(source.worktree).pipe(Effect.orDie))
        const key = Hash.fast(worktree)
        const gitDirectory = AbsolutePath.make(path.join(global.data, "snapshot", location.project.id, key))
        const store = new Git.Repository({ worktree, gitDirectory, commonDirectory: gitDirectory })
        const ready = shared(() =>
          Effect.gen(function* () {
            if (!(yield* fs.existsSafe(path.join(gitDirectory, "HEAD"))))
              yield* git.repo
                .create({ worktree, gitDirectory, seed: source })
                .pipe(Effect.mapError((cause) => failure("capture", cause)))
            return true
          }),
        )(key)
        return { key, source, worktree, store, ready }
      }),
    )

    const enabled = () => state.get().enabled

    // A home folder or the filesystem root, opened as a Git worktree (a dotfiles repository), would be copied into the
    // store on every turn, the store's own files included. Such a folder isn't snapshotted.
    const broad = new Map<AbsolutePath, boolean>()
    const tooBroad = Effect.fnUntraced(function* (directory: AbsolutePath) {
      const known = broad.get(directory)
      if (known !== undefined) return known
      const reason =
        directory === path.parse(directory).root
          ? "the filesystem root"
          : directory === (yield* real(global.home))
            ? "the home folder"
            : contains(directory, yield* real(global.data))
              ? "a folder that holds OpenCode's own data"
              : undefined
      if (reason) yield* Effect.logWarning(`snapshots are off because ${directory} is ${reason}`)
      broad.set(directory, reason !== undefined)
      return reason !== undefined
    })

    /**
     * The project's Git worktrees: its main folder's, then those of the folders attached to it. Read on every use,
     * because folders come and go while the Location is open. `own` is the worktree that holds the Location.
     */
    const project = Effect.fnUntraced(function* () {
      // Worktrees are real paths, so the Location must be one too: a symlinked or junctioned path would fall outside
      // them, and a path in another letter case would become a pathspec that matches nothing.
      const directory = yield* real(location.directory)
      const attached = yield* projects.folders(location.project.id)
      const directories = [...(location.vcs?.type === "git" ? [location.project.directory] : []), ...attached]
      const found = yield* Effect.forEach(
        directories,
        (folder) =>
          discover(folder).pipe(
            Effect.flatMap((repo) =>
              repo ? real(folder).pipe(Effect.map((folder) => ({ ...repo, folder }))) : Effect.undefined,
            ),
            Effect.catch((cause) =>
              Effect.logWarning("failed to open a project folder for snapshots", { cause }).pipe(Effect.as(undefined)),
            ),
          ),
        { concurrency: CONCURRENCY },
      )
      const worktrees = new Map<string, Worktree>()
      for (const item of found) {
        if (!item) continue
        const known = worktrees.get(item.key)
        if (known) known.folders.push(item.folder)
        else worktrees.set(item.key, { ...item, folders: [item.folder] })
      }
      const list = [...worktrees.values()]
      const own = innermost(list, directory)
      // The Location narrows the folder it is in, and only that one.
      if (own) own.folders = [directory, ...own.folders.filter((folder) => !contains(folder, directory))]
      const base = own?.worktree ?? directory
      return { list, own, base, key: Hash.fast(base) }
    })

    /** File paths are relative to the Location's worktree, so they lead out of it for the project's other folders. */
    const relative = (base: AbsolutePath, worktree: AbsolutePath, file: string) =>
      RelativePath.make(base === worktree ? file : path.relative(base, path.join(worktree, file)).replaceAll("\\", "/"))

    /** The worktree that a path relative to `base` belongs to, and the path in it. */
    const locate = (list: readonly Worktree[], base: AbsolutePath, file: RelativePath) => {
      const absolute = path.resolve(base, file)
      const worktree = innermost(list, absolute, true)
      if (!worktree) return { absolute }
      const inside = RelativePath.make(path.relative(worktree.worktree, absolute).replaceAll("\\", "/"))
      return { absolute, worktree, file: inside }
    }

    /**
     * A folder has one store per project, so trees from before it was attached (or detached) are in the store of the
     * project it had then. Lets the current store read that one's objects.
     */
    const linkEarlierStores = Effect.fnUntraced(function* (worktree: Worktree, trees: readonly Git.TreeID[]) {
      const root = path.join(global.data, "snapshot")
      const alternates = path.join(worktree.store.gitDirectory, "objects", "info", "alternates")
      const linked = yield* Effect.forEach(yield* fs.readDirectory(root), (projectID) =>
        Effect.gen(function* () {
          const gitDirectory = AbsolutePath.make(path.join(root, projectID, worktree.key))
          if (gitDirectory === worktree.store.gitDirectory) return false
          if (!(yield* fs.existsSafe(path.join(gitDirectory, "HEAD")))) return false
          const store = new Git.Repository({
            worktree: worktree.worktree,
            gitDirectory,
            commonDirectory: gitDirectory,
          })
          const held = yield* Effect.forEach(trees, (tree) => git.tree.exists({ repository: store, tree }))
          if (!held.includes(true)) return false
          const objects = path.join(gitDirectory, "objects")
          const current = yield* fs.readFileString(alternates).pipe(Effect.orElseSucceed(() => ""))
          if (current.split("\n").includes(objects)) return false
          yield* fs.writeFileString(alternates, `${objects}\n`, { flag: "a" })
          return true
        }),
      )
      return linked.includes(true)
    })

    const withEarlierStores = <A>(
      worktree: Worktree,
      trees: readonly Git.TreeID[],
      use: Effect.Effect<A, Git.OperationError>,
    ) =>
      worktree.ready.pipe(
        Effect.andThen(use),
        Effect.catch((cause) =>
          linkEarlierStores(worktree, trees).pipe(
            Effect.orElseSucceed(() => false),
            Effect.flatMap((linked) => (linked ? use : Effect.fail(cause))),
          ),
        ),
      )

    // `objects.pack` takes a cross-process lock, so a run that outlasts the interval never overlaps the next.
    const lastPackCheck = new Map<string, number>()
    const packWhenDue = Effect.fnUntraced(function* (repository: Git.Repository) {
      const now = yield* Clock.currentTimeMillis
      if (now - (lastPackCheck.get(repository.gitDirectory) ?? Number.NEGATIVE_INFINITY) < 10 * 60 * 1000) return
      lastPackCheck.set(repository.gitDirectory, now)
      yield* git.objects.pack(repository).pipe(
        Effect.catch((cause) => Effect.logWarning("failed to pack snapshot objects", { cause })),
        Effect.forkIn(lifetime),
      )
    })

    const captureWorktree = Effect.fnUntraced(function* (worktree: Worktree) {
      const folders: AbsolutePath[] = []
      for (const folder of worktree.folders) if (!(yield* tooBroad(folder))) folders.push(folder)
      if (folders.length === 0) return undefined
      yield* worktree.ready
      const tree = yield* git.tree.capture({
        repository: worktree.store,
        scopes: folders
          .filter((folder, index) =>
            folders.every((other, at) => at === index || !contains(other, folder) || (other === folder && at > index)),
          )
          .map((folder) => RelativePath.make(path.relative(worktree.worktree, folder).replaceAll("\\", "/") || ".")),
        ignores: worktree.source,
        maximumUntrackedFileBytes: 2 * 1024 * 1024,
      })
      yield* packWhenDue(worktree.store)
      return [worktree.key, tree] as const
    })

    const capture = Effect.fn("Snapshot.capture")(function* () {
      if (!enabled()) return undefined
      const current = yield* project()
      const captured = yield* Effect.forEach(
        current.list,
        (worktree) =>
          captureWorktree(worktree).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("failed to capture snapshot", { cause, worktree: worktree.worktree }).pipe(
                Effect.as(undefined),
              ),
            ),
          ),
        { concurrency: CONCURRENCY },
      )
      const trees = new Map(captured.filter((entry) => entry !== undefined))
      if (trees.size === 0) return undefined
      return encode({ base: current.key, trees }, current.own?.key)
    })

    /** Compares each worktree that both snapshots hold and that is still in the project. */
    const comparison = Effect.fnUntraced(function* (input: CompareInput) {
      const current = yield* project()
      const from = decode(input.from, current.own?.key)
      const to = decode(input.to, current.own?.key)
      if (!from || !to) return { ...current, pairs: [] }
      const pairs = current.list.flatMap((worktree) => {
        const before = from.trees.get(worktree.key)
        const after = to.trees.get(worktree.key)
        return before && after && before !== after ? [{ worktree, from: before, to: after }] : []
      })
      // The Location's own files come first.
      return {
        ...current,
        pairs: pairs.toSorted((a, b) => Number(b.worktree === current.own) - Number(a.worktree === current.own)),
      }
    })

    // Snapshots track every scoped file; the source repository's ignore rules decide what callers see.
    const ignored = Effect.fnUntraced(function* (
      operation: "files" | "diff",
      source: Git.Repository,
      paths: readonly RelativePath[],
    ) {
      return yield* git.index
        .ignored({ repository: source, paths })
        .pipe(Effect.mapError((cause) => failure(operation, cause)))
    })

    const files = Effect.fn("Snapshot.files")(function* (input: CompareInput) {
      const compared = yield* comparison(input)
      const changed = yield* Effect.forEach(
        compared.pairs,
        ({ worktree, from, to }) =>
          Effect.gen(function* () {
            const changed = yield* withEarlierStores(
              worktree,
              [from, to],
              git.tree.files({ repository: worktree.store, from, to }),
            ).pipe(Effect.mapError((cause) => failure("files", cause)))
            if (changed.length === 0) return []
            const skipped = yield* ignored("files", worktree.source, changed)
            return changed
              .filter((file) => !skipped.has(file))
              .map((file) => relative(compared.base, worktree.worktree, file))
          }),
        { concurrency: CONCURRENCY },
      )
      return changed.flat()
    })

    const diff = Effect.fn("Snapshot.diff")(function* (input: DiffInput) {
      if (input.paths?.length === 0) return []
      const compared = yield* comparison(input)
      const selected = input.paths?.map((file) => locate(compared.list, compared.base, file))
      const result: FileDiff.Info[] = []
      let budget = MAX_TOTAL_PATCH_BYTES
      for (const { worktree, from, to } of compared.pairs) {
        // Only an explicit selection becomes a pathspec; ignored paths are dropped from the result instead.
        const diffs = yield* withEarlierStores(
          worktree,
          [from, to],
          git.tree.diff({
            repository: worktree.store,
            from,
            to,
            context: input.context,
            paths: selected?.flatMap((item) => (item.worktree === worktree ? [item.file] : [])),
            maxTotalPatchBytes: budget,
          }),
        ).pipe(Effect.mapError((cause) => failure("diff", cause)))
        if (diffs.length === 0) continue
        budget = Math.max(0, budget - diffs.reduce((total, file) => total + Buffer.byteLength(file.patch), 0))
        const paths = diffs.map((file) => RelativePath.make(file.file))
        const skipped = yield* ignored("diff", worktree.source, paths)
        for (const [index, item] of diffs.entries()) {
          if (skipped.has(paths[index]!)) continue
          const file = relative(compared.base, worktree.worktree, item.file)
          result.push(file === item.file ? item : { ...item, file, patch: item.patch && renamePatch(item.patch, file) })
        }
      }
      return result
    })

    const restore = Effect.fn("Snapshot.restore")(function* (input: RestoreInput) {
      if (!enabled()) return yield* new Error({ operation: "restore", message: "Snapshots are disabled" })
      const current = yield* project()
      const plans = new Map<Worktree, Map<RelativePath, Git.TreeID>>()
      const skipped: RelativePath[] = []
      for (const [file, id] of input.files) {
        const snapshot = decode(id, current.own?.key)
        // Paths only mean something in the folder they were recorded from: anywhere else they would name, and
        // overwrite, unrelated files.
        if (!snapshot || snapshot.base !== current.key)
          return yield* new Error({
            operation: "restore",
            message:
              "Undo was stopped: these changes were recorded from a different folder than the one this session is in now. No files were changed.",
            actionable: true,
          })
        const target = locate(current.list, current.base, file)
        const tree = target.worktree && snapshot.trees.get(target.worktree.key)
        // The folder has left the project since, or holds another of its folders as a nested repository.
        if (!tree || current.list.some((other) => contains(target.absolute, other.worktree))) {
          skipped.push(file)
          continue
        }
        const plan = plans.get(target.worktree) ?? new Map<RelativePath, Git.TreeID>()
        plan.set(target.file, tree)
        plans.set(target.worktree, plan)
      }
      if (skipped.length) yield* Effect.logWarning("skipped restoring files outside the project", { files: skipped })
      for (const [worktree, files] of plans)
        yield* withEarlierStores(
          worktree,
          [...new Set(files.values())],
          git.tree.restore({ repository: worktree.store, files }),
        ).pipe(Effect.mapError((cause) => failure("restore", cause)))
    })

    return Service.of({ transform: state.transform, reload: state.reload, capture, files, diff, restore })
  }).pipe(Effect.withSpan("Snapshot.boot")),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Environment.node, FSUtil.node, Git.node, Global.node, Location.node, Project.node],
})

export const noopLayer = Layer.succeed(Service, Service.of(noop))

function failure(operation: Error["operation"], cause: unknown) {
  if (cause instanceof Error && cause.operation === operation) return cause
  return new Error({
    operation,
    message: cause instanceof globalThis.Error ? cause.message : String(cause),
    cause,
  })
}
