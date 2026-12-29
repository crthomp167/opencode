import { expect, test } from "bun:test"
import { addPatch, emptyPatch, renamePatch } from "@opencode/core/vcs/patch"

test("renamePatch points a patch's headers at another path and leaves its lines alone", () => {
  const lines = "@@ -1,2 +1,2 @@\n--- a/file.txt\n+++ b/file.txt\n"
  expect(
    renamePatch(
      `diff --git a/file.txt b/file.txt\nindex 1..2 100644\n--- a/file.txt\n+++ b/file.txt\n${lines}`,
      "../b/f",
    ),
  ).toBe(`diff --git a/../b/f b/../b/f\nindex 1..2 100644\n--- a/../b/f\n+++ b/../b/f\n${lines}`)
  expect(renamePatch('diff --git "a/q\\"" "b/q\\""\n--- "a/q\\""\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n', '../b/q"')).toBe(
    'diff --git "a/../b/q\\"" "b/../b/q\\""\n--- "a/../b/q\\""\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n',
  )
  expect(renamePatch(emptyPatch("file.txt"), "../b/$&.txt")).toBe(emptyPatch("../b/$&.txt"))
  expect(renamePatch(addPatch("file.txt", "x\n"), "../b/f")).toBe(addPatch("../b/f", "x\n"))
})
