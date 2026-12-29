export * as LocationActivity from "./location-activity.js"

import { Clock, Context, Duration, Effect, Layer, Option, Queue, Schema, Stream } from "effect"
import type { Document } from "@opencode/schema/config"
import { Bus } from "./bus.js"
import { Config } from "./config.js"
import { Job } from "./job.js"
import { Location } from "./location.js"
import { LocationLifecycle } from "./location-lifecycle.js"
import { LocationServiceMap } from "./location-service-map.js"
import { Project } from "./project.js"
import { ProjectSchema } from "./project/schema.js"
import { SessionEvent } from "./session/event.js"
import { SessionExecution } from "./session/execution.js"
import { SessionStore } from "./session/store.js"
import { makeGlobalNode } from "@opencode/util/effect/app-node"

const isSessionEvent = Schema.is(SessionEvent.Durable)

export class Service extends Context.Service<Service, {}>()("@opencode/LocationActivity") {}

export function layer(options: { readonly timeToLive?: Duration.Input; readonly sweepInterval?: Duration.Input } = {}) {
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const clock = yield* Clock.Clock
      const bus = yield* Bus.Service
      const locations = yield* LocationServiceMap.Service
      const execution = yield* SessionExecution.Service
      const jobs = yield* Job.Service
      const sessions = yield* SessionStore.Service
      const projects = yield* Project.Service
      const timeToLive = Duration.fromInputUnsafe(options.timeToLive ?? "60 minutes")
      const entries = new Map<string, { readonly ref: Location.Ref; touchedAt: number }>()
      const wake = yield* Queue.sliding<void>(1)
      const touchSync = (ref: Location.Ref) => {
        entries.set(LocationServiceMap.key(ref), { ref, touchedAt: clock.currentTimeMillisUnsafe() })
        Queue.offerUnsafe(wake, undefined)
      }
      const touch = (ref: Location.Ref) => Effect.sync(() => touchSync(ref))

      // Read across every instance cached at the Location (default and private): any opt-out disables eviction,
      // otherwise keep the longest configured timeout so no instance is swept before its own deadline.
      const idleTimeout = (ref: Location.Ref) =>
        Effect.gen(function* () {
          const contexts = yield* locations.cachedContexts(ref)
          if (contexts.length === 0) return timeToLive
          const timeouts = yield* Effect.forEach(contexts, (context) => {
            const config = Context.getOption(context, Config.Service)
            if (Option.isNone(config)) return Effect.succeed(timeToLive)
            return Effect.map(config.value.entries(), (entries) => {
              const configured = entries.findLast(
                (entry): entry is Document =>
                  entry.type === "document" && entry.info.experimental?.location_idle_timeout !== undefined,
              )
              return configured?.info.experimental?.location_idle_timeout ?? timeToLive
            })
          })
          return timeouts.reduce<false | Duration.Duration>(
            (longest, timeout) =>
              longest === false || timeout === false
                ? false
                : Duration.toMillis(timeout) > Duration.toMillis(longest)
                  ? timeout
                  : longest,
            Duration.zero,
          )
        }).pipe(
          Effect.scoped,
          Effect.catchCause(() => Effect.succeed(timeToLive)),
        )

      // An open terminal or client MCP socket on any cached instance keeps its Location loaded: eviction would end
      // the shell under the user, and the client would reconnect and boot a fresh Location right away.
      const retained = (ref: Location.Ref) =>
        locations.cachedContexts(ref).pipe(
          Effect.map((contexts) =>
            contexts.some((context) =>
              Option.exists(Context.getOption(context, LocationLifecycle.Service), (lifecycle) =>
                lifecycle.isRetained(),
              ),
            ),
          ),
          Effect.scoped,
        )

      const unsubscribe = yield* bus.listen((event) => {
        if (!isSessionEvent(event) || !event.location) return Effect.void
        const location = LocationServiceMap.canonical(event.location)
        return locations.has(location).pipe(Effect.flatMap((active) => (active ? touch(location) : Effect.void)))
      })
      yield* Effect.addFinalizer(() => unsubscribe)
      if (locations.onBoot) {
        const unwatch = locations.onBoot((ref) => touchSync(LocationServiceMap.canonical(ref)))
        yield* Effect.addFinalizer(() => Effect.sync(unwatch))
      }
      // Waiting on a question, a long tool call, or a background job emits no durable activity.
      const occupied = Effect.gen(function* () {
        const owners = [
          ...(yield* execution.active),
          ...(yield* jobs.runningBackground).flatMap((recovery) =>
            recovery.kind === "subagent" ? [recovery.childSessionID, recovery.parentSessionID] : [recovery.sessionID],
          ),
        ]
        return new Set(
          (yield* Effect.forEach(owners, (sessionID) => sessions.get(sessionID))).flatMap((session) =>
            session ? [LocationServiceMap.key(session.location)] : [],
          ),
        )
      })

      // Locations whose folder was attached to or removed from a project after they booted. They still carry the
      // project they booted with, so they are evicted once nothing is running in them, and boot again on next use.
      const stale = new Map<string, Location.Ref>()
      const evictStale = Effect.gen(function* () {
        if (stale.size === 0) return
        const busy = yield* occupied
        yield* Effect.forEach(
          Array.from(stale),
          ([key, ref]) =>
            Effect.gen(function* () {
              if (busy.has(key) || (yield* retained(ref))) return
              stale.delete(key)
              entries.delete(key)
              yield* Effect.logInfo("location services evicted after a project folder change", {
                directory: ref.directory,
              })
              yield* locations.invalidate(ref)
            }),
          { discard: true },
        )
      })
      const markStale = Effect.fnUntraced(function* (project: Project.Info) {
        for (const ref of yield* locations.keys) {
          if (ref.workspaceID !== undefined) continue
          const booted = (yield* locations.cachedContexts(ref).pipe(Effect.scoped)).flatMap((context) =>
            Option.toArray(Context.getOption(context, Location.Service)),
          )[0]?.project
          if (!booted) continue
          // Only an attached folder lies outside the root of the project it booted with.
          const affected =
            booted.id === project.id
              ? !Project.folderContains(booted.directory, ref.directory)
              : project.folders?.some((folder) => Project.folderContains(folder, ref.directory))
          if (!affected) continue
          const key = LocationServiceMap.key(ref)
          if ((yield* projects.resolve(ref.directory, { persist: false })).id === booted.id) stale.delete(key)
          else stale.set(key, ref)
        }
      })
      yield* bus.subscribe(ProjectSchema.Event.Updated).pipe(
        Stream.runForEach((event) =>
          markStale(event.data).pipe(
            Effect.andThen(evictStale),
            Effect.catchCause((cause) => Effect.logWarning("failed to refresh project folder locations", { cause })),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
      const sweep = Effect.gen(function* () {
        yield* evictStale
        const refs = yield* locations.keys
        const cached = new Set(refs.map(LocationServiceMap.key))
        yield* Effect.forEach(refs, (ref) => (entries.has(LocationServiceMap.key(ref)) ? Effect.void : touch(ref)), {
          discard: true,
        })
        for (const id of entries.keys()) {
          if (!cached.has(id)) entries.delete(id)
        }
        const now = clock.currentTimeMillisUnsafe()
        const expired = yield* Effect.filter(Array.from(entries.values()), (entry) =>
          idleTimeout(entry.ref).pipe(
            Effect.map((timeout) => timeout !== false && entry.touchedAt + Duration.toMillis(timeout) <= now),
          ),
        )
        if (expired.length === 0) return
        const busy = yield* occupied
        yield* Effect.forEach(
          expired,
          (entry) =>
            Effect.gen(function* () {
              if (busy.has(LocationServiceMap.key(entry.ref)) || (yield* retained(entry.ref)))
                return yield* touch(entry.ref)
              entries.delete(LocationServiceMap.key(entry.ref))
              yield* Effect.logInfo("location services evicted", {
                directory: entry.ref.directory,
                workspaceID: entry.ref.workspaceID,
              })
              yield* locations.invalidate(entry.ref)
            }),
          { discard: true },
        )
      })
      // Arm the sweep timer only while at least one Location is cached so an idle host stays asleep.
      yield* Effect.gen(function* () {
        while (true) {
          if (locations.onBoot) {
            yield* Queue.clear(wake)
            if ((yield* locations.keys).length === 0) {
              entries.clear()
              yield* Queue.take(wake)
              continue
            }
          }
          yield* Effect.sleep(options.sweepInterval ?? "1 minute")
          yield* sweep
        }
      }).pipe(Effect.forkScoped({ startImmediately: true }))

      return Service.of({})
    }),
  )
}

export const node = makeGlobalNode({
  service: Service,
  layer: layer(),
  deps: [Bus.node, Job.node, LocationServiceMap.node, Project.node, SessionExecution.node, SessionStore.node],
})
