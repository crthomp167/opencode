export * as Vcs from "./vcs.js"

import path from "path"
import { Cause, Context, Effect, FiberSet, Layer, Schema, Semaphore, Stream } from "effect"
import type { VcsDefinition, VcsEditor, VcsScope } from "@opencode/plugin/effect/vcs"
import { FileDiff } from "@opencode/schema/file-diff"
import { FileSystem } from "@opencode/schema/filesystem"
import { Base, BranchList, DiffScope, FileStatus, Info, Mode, Untracked } from "@opencode/schema/vcs"
import { VcsEvent } from "@opencode/schema/vcs-event"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Environment } from "./environment/index.js"
import { Location } from "./location.js"
import { folderContains, Project } from "./project.js"
import { Bus } from "./bus.js"
import { State } from "./state.js"
import { emptyPatch, MAX_TOTAL_PATCH_BYTES, PATCH_CONTEXT_LINES, renamePatch } from "./vcs/patch.js"

export { Base, BranchList, DiffScope, FileStatus, Info, Mode, Untracked }

export class DiffError extends Schema.TaggedError<DiffError>()("Vcs.DiffError", {
  message: Schema.String,
}) {}

export class InitializeError extends Schema.TaggedError<InitializeError>()("Vcs.InitializeError", {
  kind: Schema.Literals(["missing", "conflict", "unknown", "unsupported", "failed"]),
}) {}

export interface DiffOptions {
  readonly context?: number
  readonly base?: string
  readonly untracked?: Untracked
  readonly scope?: DiffScope
  /** The directory a scoped diff's paths are relative to. Defaults to the project directory. */
  readonly root?: string
}

export interface BranchOptions {
  readonly search?: string
  readonly limit?: number
}

export interface Adapter {
  readonly info: () => Effect.Effect<Info>
  readonly base?: () => Effect.Effect<Base | null, DiffError>
  readonly branches: (options?: BranchOptions) => Effect.Effect<BranchList>
  readonly status: () => Effect.Effect<FileStatus[]>
  readonly diff: (mode: Mode, options?: DiffOptions) => Effect.Effect<FileDiff.Info[], DiffError>
}

export interface Interface extends Adapter, State.Transformable<VcsEditor> {
  readonly base: () => Effect.Effect<Base | null, DiffError>
  readonly initialize: (providerID: string) => Effect.Effect<void, InitializeError>
}

interface Data {
  readonly providers: Map<string, VcsDefinition>
  selection?: string
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Vcs") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const environment = yield* Environment.Service
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const bus = yield* Bus.Service
    const projects = yield* Project.Service
    const root = yield* Effect.scope
    const fork = yield* FiberSet.makeRuntime<never, void, never>()
    const vcs = location.vcs
    const current: { info: Info } = { info: { branch: {} } }
    const refreshLock = Semaphore.makeUnsafe(1)
    const scope = {
      directory: location.directory,
      worktree: location.project.directory,
      canonical: location.project.canonical,
      ...(vcs ? { store: vcs.store } : {}),
    }
    const decodeInfo = Schema.decodeUnknownEffect(Schema.toType(Info))
    const decodeBase = Schema.decodeUnknownEffect(Schema.NullOr(Base))
    const decodeBranches = Schema.decodeUnknownEffect(BranchList)
    const decodeStatus = Schema.decodeUnknownEffect(Schema.mutable(Schema.Array(FileStatus)))
    const decodeDiff = Schema.decodeUnknownEffect(Schema.Array(FileDiff.Info))
    const state: State.Interface<Data, VcsEditor> = State.create<Data, VcsEditor>({
      name: "vcs",
      initial: () => ({ providers: new Map() }),
      editor: (editor) => ({
        add: (provider) => editor.providers.set(provider.id, provider),
        default: {
          get: () => editor.selection,
          set: (selection) => (editor.selection = selection),
        },
      }),
      notify: () => State.reconcile(root, fork, () => refresh()),
    })
    const selected = () => {
      const value = state.get()
      const id = value.selection ?? vcs?.type
      return id ? value.providers.get(id) : undefined
    }
    const protect = <A>(provider: VcsDefinition, operation: string, effect: Effect.Effect<A, unknown>, fallback: A) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.failCause(cause).pipe(Effect.orDie)
            : Effect.logWarning("vcs provider failed", { provider: provider.id, operation, cause }).pipe(
                Effect.as(fallback),
              ),
        ),
      )
    const review = <A>(provider: VcsDefinition, operation: "base" | "diff", effect: Effect.Effect<A, unknown>) =>
      effect.pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterrupts(cause)) return Effect.failCause(cause).pipe(Effect.orDie)
          const error = Cause.squash(cause)
          return Effect.logWarning("vcs provider failed", { provider: provider.id, operation, cause }).pipe(
            Effect.andThen(
              Effect.fail(
                error instanceof DiffError
                  ? error
                  : new DiffError({
                      message:
                        operation === "base"
                          ? "VCS provider could not resolve a review base"
                          : "VCS provider could not produce a diff",
                    }),
              ),
            ),
          )
        }),
      )
    const refresh = Effect.fn("Vcs.refresh")(function* () {
      const changed = yield* Effect.gen(function* () {
        const provider = selected()
        const next: Info = provider
          ? {
              ...(yield* protect(provider, "info", provider.info(scope).pipe(Effect.flatMap(decodeInfo)), {
                branch: {},
              })),
              provider: provider.id,
            }
          : { branch: {} }
        const changed = current.info.branch.current !== next.branch.current
        current.info = next
        return changed
      }).pipe(Semaphore.withPermit(refreshLock))
      if (!changed) return
      // Legacy listeners can publish nested updates before streams and SSE receive
      // this event. Re-announce the latest branch if publication was overtaken.
      while (true) {
        const branch = current.info.branch.current
        yield* bus.publish(VcsEvent.BranchUpdated, { branch })
        if (branch === current.info.branch.current) return
      }
    })

    if (vcs && environment.local) {
      const store = yield* fs.realPath(vcs.store).pipe(Effect.orElseSucceed(() => vcs.store))
      const isBranchMetadata =
        vcs.type === "git"
          ? (file: string) => path.basename(file) === "HEAD" && FSUtil.contains(store, file)
          : (file: string) => path.resolve(file) === path.join(store, "branch")
      yield* bus.subscribe(FileSystem.Event.Changed).pipe(
        Stream.filter((event) => isBranchMetadata(event.data.file)),
        Stream.runForEach((event) =>
          refresh().pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) => Effect.logWarning("vcs refresh failed", { file: event.data.file, cause }),
            ),
            Effect.withSpan("Vcs.refreshBranch", { attributes: { file: event.data.file } }),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
    }

    const diffIn = (provider: VcsDefinition, input: VcsScope, mode: Mode, options?: DiffOptions) =>
      review(
        provider,
        "diff",
        provider
          .diff({
            ...input,
            mode,
            ...(options?.base !== undefined ? { base: options.base } : {}),
            ...(options?.untracked !== undefined ? { untracked: options.untracked } : {}),
            context: options?.context ?? PATCH_CONTEXT_LINES,
            maxOutputBytes: MAX_TOTAL_PATCH_BYTES,
          })
          .pipe(Effect.flatMap(decodeDiff)),
      )

    const ownDiff = Effect.fnUntraced(function* (mode: Mode, options?: DiffOptions, input: VcsScope = scope) {
      const provider = selected()
      return provider ? yield* diffIn(provider, input, mode, options) : []
    })

    /** Points rows of the repository at `from` at the directory `root` instead. */
    const rebase = (rows: readonly FileDiff.Info[], from: string, root: string) =>
      from === root
        ? rows
        : rows.map((row) => {
            const relative = path.relative(root, path.join(from, row.file)).split(path.sep).join("/")
            const file = row.file.endsWith("/") ? `${relative}/` : relative
            return { ...row, file, patch: row.patch && renamePatch(row.patch, file) }
          })

    /** Changes in an attached folder, which has its own repository or none. */
    const folderDiff = Effect.fnUntraced(function* (directory: string, mode: Mode, options: DiffOptions, base: string) {
      const marker = yield* fs.up({ targets: [".git", ".hg"], start: directory, mode: "first" }).pipe(
        Effect.map((matches) => matches[0]),
        Effect.orElseSucceed(() => undefined),
      )
      const provider = marker && state.get().providers.get(path.basename(marker).slice(1))
      if (!provider) return []
      const worktree = path.dirname(marker)
      const input = { directory, worktree, canonical: worktree, store: marker }
      // The caller's base names a ref of the project's own repository.
      const { base: _, ...rest } = options
      const rows = yield* diffIn(provider, input, mode, rest).pipe(
        // A repository without a default branch has nothing to compare a branch with. Its uncommitted changes still show.
        Effect.catch(() => (mode === "branch" ? diffIn(provider, input, "working", rest) : Effect.succeed([]))),
        Effect.orElseSucceed(() => []),
      )
      return rebase(rows, worktree, base)
    })

    const projectDiff = Effect.fnUntraced(function* (mode: Mode, options: DiffOptions, target: DiffScope) {
      const attached = environment.local
        ? yield* projects.folders(location.project.id).pipe(Effect.orElseSucceed(() => []))
        : []
      const directory = environment.local ? yield* fs.resolve(location.directory) : location.directory
      const root = options.root && environment.local ? yield* fs.resolve(options.root) : location.project.directory
      const own = (input: VcsScope) =>
        ownDiff(mode, options, input).pipe(Effect.map((rows) => rebase(rows, location.project.directory, root)))
      // The attached folder holding this location is compared from the location down, as the project's own folder is.
      const holder = attached
        .filter((folder) => folderContains(folder, directory))
        .toSorted((left, right) => right.length - left.length)[0]
      if (target === "folder") return yield* holder ? folderDiff(directory, mode, options, root) : own(scope)
      const lists = yield* Effect.all(
        [
          own(holder ? { ...scope, directory: location.project.directory } : scope),
          ...attached.map((folder) => folderDiff(folder === holder ? directory : folder, mode, options, root)),
        ],
        { concurrency: 4 },
      )
      // Folders can overlap, such as two folders of one repository.
      return [
        ...new Map(
          lists
            .flat()
            .toReversed()
            .map((row) => [row.file, row]),
        ).values(),
      ].toReversed()
    })

    return Service.of({
      transform: state.transform,
      reload: state.reload,
      initialize: Effect.fn("Vcs.initialize")(function* (providerID: string) {
        if (!environment.available) return yield* new InitializeError({ kind: "unsupported" })
        const type = yield* Environment.typeFollowing(environment.files, location.project.directory).pipe(
          Effect.catchTags({
            "Environment.NotFound": () => Effect.undefined,
            "Environment.Failed": () => Effect.fail(new InitializeError({ kind: "failed" })),
          }),
        )
        if (type !== "directory") return yield* new InitializeError({ kind: "missing" })
        if (
          yield* Project.root(
            { exists: (target) => Environment.exists(environment.files, target) },
            location.project.directory,
            undefined,
            environment.path,
          )
        )
          return yield* new InitializeError({ kind: "conflict" })
        const provider = state.get().providers.get(providerID)
        if (!provider) return yield* new InitializeError({ kind: "unknown" })
        if (!provider.init) return yield* new InitializeError({ kind: "unsupported" })
        yield* provider
          .init(scope)
          .pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.failCause(cause).pipe(Effect.orDie)
                : Effect.logWarning("vcs initialization failed", { provider: providerID, cause }).pipe(
                    Effect.andThen(Effect.fail(new InitializeError({ kind: "failed" }))),
                  ),
            ),
          )
      }),
      info: Effect.fn("Vcs.info")(function* () {
        return current.info
      }),
      base: Effect.fn("Vcs.base")(function* () {
        const provider = selected()
        if (!provider?.base) return null
        return yield* review(provider, "base", provider.base(scope).pipe(Effect.flatMap(decodeBase)))
      }),
      branches: Effect.fn("Vcs.branches")(function* (options?: BranchOptions) {
        const provider = selected()
        if (provider)
          return yield* protect(
            provider,
            "branches",
            provider.branches({ ...scope, ...options }).pipe(Effect.flatMap(decodeBranches)),
            [],
          )
        return []
      }),
      status: Effect.fn("Vcs.status")(function* () {
        const provider = selected()
        if (provider)
          return yield* protect(provider, "status", provider.status(scope).pipe(Effect.flatMap(decodeStatus)), [])
        return []
      }),
      diff: Effect.fn("Vcs.diff")(function* (mode: Mode, options?: DiffOptions) {
        const rows = yield* options?.scope ? projectDiff(mode, options, options.scope) : ownDiff(mode, options)
        let total = 0
        return rows.map((row) => {
          const bytes = Buffer.byteLength(row.patch)
          if (total + bytes > MAX_TOTAL_PATCH_BYTES) return { ...row, patch: emptyPatch(row.file) }
          total += bytes
          return row
        })
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer: layer,
  deps: [Environment.node, FSUtil.node, Location.node, Bus.node, Project.node],
})
