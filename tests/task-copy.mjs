import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { tmpdir } from "node:os";

export function assertTaskCopy(path) {
  assert.ok(path);
  const actual = realpathSync.native(path);
  assert.equal(dirname(actual), realpathSync.native(tmpdir()));
  assert.match(basename(actual), /^agent-council-task-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/);
  assert.equal(basename(path), basename(actual));
}
