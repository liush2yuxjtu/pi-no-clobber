import assert from "node:assert/strict";
import test from "node:test";
import { extractBashWriteTargets } from "../src/bash-targets.ts";

test("extractBashWriteTargets detects output redirections and tee targets", () => {
  assert.deepEqual(extractBashWriteTargets("echo hi > ./src/a.ts"), ["./src/a.ts"]);
  assert.deepEqual(extractBashWriteTargets("echo hi >> src/b.ts"), ["src/b.ts"]);
  assert.deepEqual(extractBashWriteTargets("printf ok >./no-space.ts"), ["./no-space.ts"]);
  assert.deepEqual(extractBashWriteTargets("cmd 1> out.txt && cmd2 &> both.log"), ["out.txt", "both.log"]);
  assert.deepEqual(extractBashWriteTargets('echo x > "dir with spaces/file.ts"'), ["dir with spaces/file.ts"]);
  assert.deepEqual(extractBashWriteTargets("cat <<'EOF' > ./generated.ts\nhello\nEOF"), ["./generated.ts"]);
  assert.deepEqual(extractBashWriteTargets("echo hi | tee -a a.ts b.ts"), ["a.ts", "b.ts"]);
  assert.deepEqual(extractBashWriteTargets("echo hi | /usr/bin/tee -- c.ts"), ["c.ts"]);
});

test("extractBashWriteTargets ignores quoted operators, /dev/*, fd redirects, variables, and read-only commands", () => {
  assert.deepEqual(extractBashWriteTargets('echo "a > b"'), []);
  assert.deepEqual(extractBashWriteTargets("grep 'foo >> bar' src/a.ts"), []);
  assert.deepEqual(extractBashWriteTargets("cmd > /dev/null 2>&1"), []);
  assert.deepEqual(extractBashWriteTargets("echo err >&2"), []);
  assert.deepEqual(extractBashWriteTargets("echo hi > $DYNAMIC_PATH"), []);
  assert.deepEqual(extractBashWriteTargets("echo hi | tee -a /dev/null -"), []);
  assert.deepEqual(extractBashWriteTargets("git status && npm test"), []);
  assert.deepEqual(extractBashWriteTargets("# comment > fake.ts\nls -la"), []);
});
