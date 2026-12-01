// Run with: node --test claude/hooks/notice-on-stop.test.mjs
// Stop delivers the waiting [report-gate] notices to the main conversation.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { evaluate } from "./notice-on-stop.mjs";
import { archiveInvalidReport, takeNotices } from "./delegation-state.mjs";

describe("notice-on-stop", () => {
  let stateDir;
  let cwd;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "notice-on-stop-state-"));
    cwd = mkdtempSync(join(tmpdir(), "notice-on-stop-cwd-"));
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  const stopInput = (extra = {}) => ({ session_id: "s1", hook_event_name: "Stop", cwd, ...extra });
  const queueNotice = (raw = "깨진 원문") =>
    archiveInvalidReport({
      input: { session_id: "s1", agent_id: "a1", agent_type: "worker" },
      stateDir,
      agentType: "worker",
      plan: "p1",
      id: "n1",
      source: "stop",
      reasons: ["status가 없다"],
      raw,
      n: 4,
      delivered: true,
    });

  describe("evaluate", () => {
    it("hands a waiting notice to the main conversation once", async () => {
      queueNotice();

      const first = await evaluate(stopInput(), { stateDir });
      const second = await evaluate(stopInput({ stop_hook_active: true }), { stateDir });

      assert.equal(first.hookSpecificOutput.hookEventName, "Stop");
      assert.match(first.hookSpecificOutput.additionalContext, /\[report-gate\]/);
      assert.match(first.hookSpecificOutput.additionalContext, /깨진 원문/);
      assert.equal(second, null);
    });

    it("delivers a notice even when stop_hook_active is true", async () => {
      queueNotice();

      const result = await evaluate(stopInput({ stop_hook_active: true }), { stateDir });

      assert.match(result.hookSpecificOutput.additionalContext, /\[report-gate\]/);
    });

    it("is null without notices", async () => {
      assert.equal(await evaluate(stopInput(), { stateDir }), null);
    });

    it("leaves the notices alone for a Stop with an agent_id", async () => {
      queueNotice();

      const sub = await evaluate(stopInput({ agent_id: "a2" }), { stateDir });

      assert.equal(sub, null);
      assert.equal(takeNotices(stopInput(), stateDir).length, 1);
    });

    it("does not give a notice a Stop consumed to takeNotices again", async () => {
      queueNotice();

      await evaluate(stopInput(), { stateDir });

      assert.deepEqual(takeNotices(stopInput(), stateDir), []);
    });

    it("is null for an event other than Stop and leaves the notices waiting", async () => {
      queueNotice();

      const result = await evaluate(stopInput({ hook_event_name: "SubagentStop" }), { stateDir });

      assert.equal(result, null);
      assert.equal(takeNotices(stopInput(), stateDir).length, 1);
    });
  });
});
