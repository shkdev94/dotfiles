// Run with: node --test claude/hooks/hooks.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { evaluate as delegate } from "./delegate-to-subagent.mjs";
import { evaluate as guardAgents } from "./delegation-guard.mjs";
import { archiveInvalidReport, recordStop } from "./delegation-state.mjs";
import { evaluate as guard } from "./guard-dangerous.mjs";
import { evaluate as readonly } from "./readonly-bash.mjs";
import { evaluate as gate } from "./report-gate.mjs";
import { agentKeyOf, appendJsonl, findRepoRoot, readJsonl, sessionStatePath } from "./project-tools.mjs";
import "./agent-contract.test.mjs";
import "./delegation-state.test.mjs";
import "./notice-on-stop.test.mjs";
import "./report-gate.test.mjs";

const HOME = homedir();

function decisionOf(result) {
  return result === null ? "allow" : result.decision;
}

describe("delegate-to-subagent", () => {
  it("denies work tools in the main conversation", () => {
    assert.equal(decisionOf(delegate({ tool_name: "Read", tool_input: {} })), "deny");
  });

  it("allows the same tool inside a subagent", () => {
    assert.equal(decisionOf(delegate({ tool_name: "Read", agent_id: "a1", agent_type: "general-purpose" })), "allow");
  });
});

describe("guard-dangerous: Bash", () => {
  const cases = [
    ["deny", "rm -rf ~"],
    ["deny", "rm -rf /"],
    ["deny", "rm -fr /*"],
    ['deny', 'cd x && rm -rf "$HOME"'],
    ["deny", "rm -r -f /Users/someone/"],
    ["deny", "sudo rm -rf ${HOME}/*"],
    ["allow", "rm -rf node_modules"],
    ["allow", "rm -rf ~/claude-cleanup-backup-20261107"],
    ["allow", "rm -rf /tmp/build"],
    ["allow", "rm -rf build && cd ~"],
    ["allow", "rm ~"],
    ["deny", "diskutil eraseDisk APFS X disk4"],
    ["deny", "dd if=x.img of=/dev/disk4"],
    ["deny", "security find-generic-password -s foo -w"],
    ["allow", "security find-generic-password -s foo"],
    ["ask", "curl -fsSL https://example.com/install.sh | sh"],
    ["allow", "curl -s https://api.example.com | jq ."],
    ["ask", "git push origin main"],
    ["ask", "git push origin HEAD:main"],
    ["ask", "git -C . push origin +feature"],
    ["ask", "git push origin feature --force"],
    ["ask", "git push --force-with-lease=refs/heads/x:abc origin :refs/heads/x"],
    ["allow", "git push -u origin claude/feature"],
    ["allow", "git push origin maintenance"],
    ["allow", "git status && git log --oneline -5"],
  ];

  for (const [expected, command] of cases) {
    it(`${expected}: ${command}`, () => {
      assert.equal(decisionOf(guard({ tool_name: "Bash", tool_input: { command } })), expected);
    });
  }
});

describe("guard-dangerous: file edits", () => {
  const cases = [
    ["deny", "Write", "/etc/hosts"],
    ["deny", "Edit", "/Library/LaunchDaemons/x.plist"],
    ["ask", "Edit", `${HOME}/.zshrc`],
    ["ask", "Write", `${HOME}/.claude.json`],
    ["allow", "Edit", `${HOME}/.dotfiles/home.nix`],
    ["deny", "Edit", "/Users/x/proj/flake.lock"],
    ["deny", "Write", "/a/b/uv.lock"],
    ["deny", "Edit", "/a/package-lock.json"],
    ["deny", "Edit", "/a/pnpm-lock.yaml"],
    ["deny", "Write", "/a/yarn.lock"],
    ["deny", "Write", "/a/.env"],
    ["deny", "Write", "/a/.ENV"],
    ["deny", "Edit", "/a/.Env.Local"],
    ["deny", "Edit", "/a/Flake.lock"],
    ["deny", "Write", "/a/PACKAGE-LOCK.JSON"],
    ["allow", "Write", "/a/.ENV.EXAMPLE"],
    ["allow", "Edit", "/a/Flake.nix"],
    ["deny", "Edit", "/a/.env.local"],
    ["deny", "Write", "/a/sub/.env.production"],
    ["allow", "Write", "/a/.env.example"],
    ["allow", "Edit", "/a/.env.sample"],
    ["allow", "Write", "/a/.env.template"],
    ["allow", "Edit", "/a/flake.nix"],
    ["allow", "Edit", "/a/package.json"],
    ["allow", "Write", "/a/environment.ts"],
    ["allow", "Edit", "/a/my.env"],
  ];

  for (const [expected, tool, filePath] of cases) {
    it(`${expected}: ${tool} ${filePath}`, () => {
      assert.equal(decisionOf(guard({ tool_name: tool, tool_input: { file_path: filePath } })), expected);
    });
  }
});

describe("delegation-guard", () => {
  let stateDir;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "hooks-state-"));
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  const workerNode = (extra = {}) => ({
    plan: "p1",
    id: "n1",
    agent: "worker",
    dependsOn: [],
    goal: "a()를 고친다",
    instructions: ["src/a.ts를 읽고 고친다"],
    writes: ["src/a.ts"],
    acceptanceCriteria: ["a() returns null"],
    verification: ["node --test"],
    inputs: ["src/a.ts:1-10"],
    ...extra,
  });
  const reviewerNode = (extra = {}) => ({
    plan: "p1",
    id: "r1",
    agent: "reviewer",
    dependsOn: ["n1"],
    goal: "n1을 검증한다",
    instructions: ["diff를 읽는다"],
    writes: [],
    verifies: "n1",
    acceptanceCriteria: ["checked"],
    inputs: ["src/a.ts:1-10"],
    ...extra,
  });
  const researcherNode = (extra = {}) => ({
    plan: "p1",
    id: "q1",
    agent: "researcher",
    dependsOn: [],
    goal: "a()의 호출처를 찾는다",
    instructions: ["grep으로 찾는다"],
    acceptanceCriteria: ["found"],
    ...extra,
  });
  const plannerNode = (extra = {}) => ({
    plan: "p1",
    id: "pl1",
    agent: "planner",
    dependsOn: [],
    goal: "계획을 세운다",
    instructions: ["요구사항을 읽는다"],
    acceptanceCriteria: ["nodes가 있다"],
    ...extra,
  });
  // A request is the whole prompt: one JSON object. `context` carries a long body.
  const requestPrompt = (node, context) => JSON.stringify(context === undefined ? node : { ...node, context });
  // A worker launch is a background launch unless `toolInput` says otherwise (a key set to undefined is omitted).
  const launchInput = (type, prompt, { toolInput = {}, ...extra } = {}) => ({
    session_id: "s1",
    hook_event_name: "PreToolUse",
    tool_name: "Agent",
    tool_input: JSON.parse(
      JSON.stringify({ subagent_type: type, prompt, ...(type === "worker" ? { run_in_background: true } : {}), ...toolInput }),
    ),
    ...extra,
  });
  const run = (input) => guardAgents(input, { stateDir });
  // SubagentStop and SubagentHandback are the events of report-gate.mjs, which writes their records
  // (stop, delivered, verdict); every other event goes to delegation-guard.mjs.
  const feedEvent = async (input) =>
    input.hook_event_name === "SubagentStop" || input.tool_name === "SubagentHandback" ? gate(input, { stateDir }) : run(input);
  const verdictOf = (result) => (result === null ? "allow" : result.hookSpecificOutput.permissionDecision);
  const reasonOf = (result) => result.hookSpecificOutput.permissionDecisionReason;

  describe("format check", () => {
    it("allows well-formed requests for each agent type", async () => {
      assert.equal(run(launchInput("worker", requestPrompt(workerNode()))), null);
      assert.equal(run(launchInput("reviewer", requestPrompt(reviewerNode()))), null);
      assert.equal(run(launchInput("researcher", requestPrompt(researcherNode()))), null);
      assert.equal(run(launchInput("planner", requestPrompt(plannerNode()))), null);
    });

    it("allows surrounding whitespace and a single ``` fence around the request", async () => {
      assert.equal(run(launchInput("worker", `\n  \n${requestPrompt(workerNode())}\n\n`)), null);
      assert.equal(run(launchInput("reviewer", `\`\`\`json\n${requestPrompt(reviewerNode())}\n\`\`\``)), null);
    });

    it("passes unrelated agent types without a request", async () => {
      assert.equal(run(launchInput("general-purpose", "do it")), null);
      assert.equal(run({ session_id: "s1", hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { prompt: "x" } }), null);
    });

    it("requires a request for researcher and planner too", async () => {
      for (const type of ["researcher", "planner"]) {
        const result = run(launchInput(type, "그냥 해라"));
        assert.equal(verdictOf(result), "deny", type);
        assert.ok(reasonOf(result).includes("올바른 JSON이 아니다"), reasonOf(result));
      }
    });

    it("validates a researcher request", async () => {
      const result = run(launchInput("researcher", requestPrompt(researcherNode({ acceptanceCriteria: [] }))));
      assert.equal(verdictOf(result), "deny");
    });

    it("checks nested calls from subagents too", async () => {
      const result = run(launchInput("researcher", requestPrompt(researcherNode({ acceptanceCriteria: [] })), { agent_id: "a1", agent_type: "worker" }));
      assert.equal(verdictOf(result), "deny");
    });

    const structural = [
      ["plain text", "그냥 지시", "올바른 JSON이 아니다"],
      ["text before the request", `먼저 설명\n\n${JSON.stringify(workerNode())}`, "올바른 JSON이 아니다"],
      ["text after the request", `${JSON.stringify(workerNode())}\n\n끝`, "올바른 JSON이 아니다"],
      ["invalid JSON", "{not json}", "올바른 JSON이 아니다"],
      ["a JSON array", "[]", "JSON 객체 하나여야 한다"],
      ["the earlier plan-node block format", `\`\`\`plan-node\n${JSON.stringify(workerNode())}\n\`\`\`\n\n본문`, "여는 펜스는 정확히"],
      ["an unclosed fence", `\`\`\`json\n${JSON.stringify(workerNode())}`, "펜스를 닫는"],
    ];
    for (const [name, prompt, expected] of structural) {
      it(`denies ${name}`, async () => {
        const result = run(launchInput("worker", prompt));
        assert.equal(verdictOf(result), "deny");
        assert.ok(reasonOf(result).includes(expected), reasonOf(result));
        assert.ok(reasonOf(result).includes("JSON 객체 하나로 쓴다"), reasonOf(result));
        assert.ok(reasonOf(result).includes("~/.claude/agents/planner.md의 '요청 형식' 절"), reasonOf(result));
      });
    }

    const fieldCases = [
      ["agent differs from subagent_type", "worker", workerNode({ agent: "reviewer" }), "agent는"],
      ["empty id", "worker", workerNode({ id: "" }), "id는"],
      ["numeric id", "worker", workerNode({ id: 1 }), "id는"],
      ["missing plan", "worker", (({ plan: _plan, ...rest }) => rest)(workerNode()), "plan은"],
      ["numeric plan", "worker", workerNode({ plan: 3 }), "plan은"],
      ["non-array dependsOn", "worker", workerNode({ dependsOn: "n1" }), "dependsOn"],
      ["non-string dependsOn item", "worker", workerNode({ dependsOn: [1] }), "dependsOn"],
      ["empty acceptanceCriteria", "worker", workerNode({ acceptanceCriteria: [] }), "acceptanceCriteria"],
      ["empty worker writes", "worker", workerNode({ writes: [] }), "writes는 1개 이상"],
      ["exclusive that is not boolean", "worker", workerNode({ exclusive: "yes" }), "exclusive"],
      ["empty writes with exclusive false", "worker", workerNode({ writes: [], exclusive: false }), "writes는 1개 이상"],
      ["worker plan node without inputs", "worker", (({ inputs: _inputs, ...rest }) => rest)(workerNode()), "inputs"],
      ["worker plan node with empty inputs", "worker", workerNode({ inputs: [] }), "inputs"],
      ["requirement without excerpt", "worker", workerNode({ requirement: { link: "x" } }), "requirement"],
      ["requirement that is a string", "worker", workerNode({ requirement: "x" }), "requirement"],
      ["writes with a .. segment", "worker", workerNode({ writes: ["a/../b.ts"] }), ".."],
      ["writes starting with ./", "worker", workerNode({ writes: ["./a.ts"] }), "./"],
      ["writes starting with ~", "worker", workerNode({ writes: ["~/.claude/a.ts"] }), "`~`"],
      ["exclusive on a reviewer", "reviewer", reviewerNode({ exclusive: true }), "exclusive"],
      ["exclusive false on a reviewer", "reviewer", reviewerNode({ exclusive: false }), "exclusive"],
      ["exclusive on a researcher", "researcher", researcherNode({ exclusive: true }), "exclusive"],
      ["writes with * in the middle", "worker", workerNode({ writes: ["src/*.ts"] }), "와일드카드"],
      ["writes with ?", "worker", workerNode({ writes: ["src/a?.ts"] }), "와일드카드"],
      ["writes with [", "worker", workerNode({ writes: ["src/[ab].ts"] }), "와일드카드"],
      ["writes with ** not at the end", "worker", workerNode({ writes: ["src/**/a.ts"] }), "와일드카드"],
      ["reviewer with non-empty writes", "reviewer", reviewerNode({ writes: ["a.ts"] }), "writes는 []"],
      ["reviewer without verifies", "reviewer", (({ verifies: _verifies, ...rest }) => rest)(reviewerNode()), "verifies"],
      ["reviewer plan node without inputs", "reviewer", (({ inputs: _inputs, ...rest }) => rest)(reviewerNode()), "inputs"],
      ["researcher with writes", "researcher", researcherNode({ writes: ["a.ts"] }), "researcher의 writes"],
      ["missing goal", "worker", (({ goal: _goal, ...rest }) => rest)(workerNode()), "goal"],
      ["empty instructions", "worker", workerNode({ instructions: [] }), "instructions"],
      ["worker without verification", "worker", (({ verification: _verification, ...rest }) => rest)(workerNode()), "verification"],
      ["planner without a plan id", "planner", plannerNode({ plan: null }), "planner의 plan"],
    ];
    for (const [name, type, node, expected] of fieldCases) {
      it(`denies ${name}`, async () => {
        const result = run(launchInput(type, requestPrompt(node)));
        assert.equal(verdictOf(result), "deny");
        assert.ok(reasonOf(result).includes(expected), reasonOf(result));
      });
    }

    it("lists every violation in one reason", async () => {
      const result = run(launchInput("worker", requestPrompt(workerNode({ id: "", writes: ["./a", "b/../c"], acceptanceCriteria: [] }))));
      const reason = reasonOf(result);
      for (const part of ["id는", "./", "..", "acceptanceCriteria"]) {
        assert.ok(reason.includes(part), reason);
      }
    });

    const allowedCases = [
      ["exclusive worker with empty writes", "worker", workerNode({ writes: [], exclusive: true })],
      ["directory writes with /**", "worker", workerNode({ writes: ["src/**", "/abs/path/a.ts"] })],
      ["null plan without inputs", "worker", (({ inputs: _inputs, ...rest }) => ({ ...rest, plan: null }))(workerNode())],
      ["null requirement", "worker", workerNode({ requirement: null })],
      ["requirement object", "worker", workerNode({ requirement: { link: "https://x", excerpt: "e" } })],
      ["reviewer with null plan", "reviewer", (({ inputs: _inputs, ...rest }) => ({ ...rest, plan: null }))(reviewerNode())],
      ["researcher with empty writes", "researcher", researcherNode({ writes: [] })],
      ["researcher with a null plan", "researcher", researcherNode({ plan: null })],
      ["planner", "planner", plannerNode()],
    ];
    for (const [name, type, node] of allowedCases) {
      it(`allows ${name}`, async () => {
        assert.equal(run(launchInput(type, requestPrompt(node))), null);
      });
    }

    describe("writes that cover the whole repository", () => {
      let repo;
      beforeEach(() => {
        repo = realpathSync(mkdtempSync(join(tmpdir(), "hooks-repo-")));
        mkdirSync(join(repo, ".git"));
        mkdirSync(join(repo, "sub"));
      });
      afterEach(() => {
        rmSync(repo, { recursive: true, force: true });
      });

      const rootCases = [
        ["/", () => "/"],
        [".", () => "."],
        ["the absolute repository root", () => repo],
        ["the absolute repository root with /**", () => `${repo}/**`],
        ["the repository root with a trailing slash", () => `${repo}/`],
        ["the repository root through a symlink", () => join(repo, "sub", "..")],
      ];
      for (const [name, entry] of rootCases) {
        it(`denies writes of ${name}`, async () => {
          const result = run(launchInput("worker", requestPrompt(workerNode({ writes: [entry()] })), { cwd: join(repo, "sub") }));
          assert.equal(verdictOf(result), "deny");
          assert.ok(reasonOf(result).includes("루트 전체"), reasonOf(result));
          assert.ok(reasonOf(result).includes("~/.claude/agents/planner.md의 '요청 형식' 절"), reasonOf(result));
        });
      }

      it("names the entry that covers the repository and still allows the others", async () => {
        const result = run(launchInput("worker", requestPrompt(workerNode({ writes: ["src/a.ts", `${repo}/**`] })), { cwd: join(repo, "sub") }));
        assert.ok(reasonOf(result).includes(`writes 항목 ${JSON.stringify(`${repo}/**`)}: 루트 전체(저장소 루트 자체)`), reasonOf(result));
        assert.ok(!reasonOf(result).includes("src/a.ts"), reasonOf(result));
        assert.equal(run(launchInput("worker", requestPrompt(workerNode({ id: "n2", writes: [`${repo}/sub/**`, `${repo}/src/a.ts`] })), { cwd: join(repo, "sub") })), null);
      });

      it("allows an exclusive node with empty writes", async () => {
        assert.equal(run(launchInput("worker", requestPrompt(workerNode({ writes: [], exclusive: true })), { cwd: join(repo, "sub") })), null);
      });
    });
  });

  describe("launch rules", () => {
    const BACKGROUND_REASON = "run_in_background: false";
    const NESTED_REASON = "하위 위임하지 않는다";

    it("denies a worker launch only when run_in_background is explicitly false", async () => {
      for (const [index, [name, value]] of [["true", true], ["the string true", "true"], ["undefined", undefined], ["null", null]].entries()) {
        const node = workerNode({ id: `n${index + 1}`, writes: [`allowed-${index}.txt`] });
        assert.equal(run(launchInput("worker", requestPrompt(node), { toolInput: { run_in_background: value } })), null, name);
      }
      for (const [name, value] of [["false", false], ["the string false", "false"]]) {
        const result = run(launchInput("worker", requestPrompt(workerNode()), { toolInput: { run_in_background: value } }));
        assert.equal(verdictOf(result), "deny", name);
        assert.ok(reasonOf(result).includes(BACKGROUND_REASON), `${name}: ${reasonOf(result)}`);
        assert.ok(reasonOf(result).includes("종료 기록"), reasonOf(result));
      }
    });

    it("allows a worker launch whose tool input has no run_in_background key", async () => {
      const input = launchInput("worker", requestPrompt(workerNode()));
      const toolInput = { ...input.tool_input };
      delete toolInput.run_in_background;
      assert.ok(!("run_in_background" in toolInput));
      assert.equal(run({ ...input, tool_input: toolInput }), null);
    });

    it("does not require a background launch for reviewer and researcher", async () => {
      for (const value of [false, undefined, true]) {
        assert.equal(run(launchInput("reviewer", requestPrompt(reviewerNode()), { toolInput: { run_in_background: value } })), null);
        assert.equal(run(launchInput("researcher", requestPrompt(researcherNode()), { toolInput: { run_in_background: value } })), null);
        assert.equal(run(launchInput("planner", requestPrompt(plannerNode()), { toolInput: { run_in_background: value } })), null);
      }
    });

    it("denies a worker launch made from inside a subagent, with or without a block", async () => {
      for (const prompt of [requestPrompt(workerNode()), "no block"]) {
        const result = run(launchInput("worker", prompt, { agent_id: "a1", agent_type: "worker" }));
        assert.equal(verdictOf(result), "deny");
        assert.ok(reasonOf(result).includes(NESTED_REASON), reasonOf(result));
        assert.ok(reasonOf(result).includes("보고에 적어"), reasonOf(result));
      }
      assert.equal(verdictOf(run(launchInput("worker", requestPrompt(workerNode()), { agent_id: "a1", agent_type: "reviewer" }))), "deny");
    });

    it("handles a researcher or reviewer launch from inside a subagent as before", async () => {
      const nested = { agent_id: "a1", agent_type: "worker" };
      assert.equal(run(launchInput("researcher", requestPrompt(researcherNode()), nested)), null);
      assert.equal(verdictOf(run(launchInput("researcher", "그냥 조사해라", nested))), "deny");
      assert.equal(run(launchInput("reviewer", requestPrompt(reviewerNode()), nested)), null);
      assert.equal(verdictOf(run(launchInput("reviewer", "no block", nested))), "deny");
    });

    it("collects every reason in one deny", async () => {
      const result = run(launchInput("worker", requestPrompt(workerNode()), { toolInput: { run_in_background: false }, agent_id: "a1", agent_type: "worker" }));
      assert.equal(verdictOf(result), "deny");
      assert.ok(reasonOf(result).startsWith("위임을 거부한다:"), reasonOf(result));
      assert.ok(reasonOf(result).includes(BACKGROUND_REASON) && reasonOf(result).includes(NESTED_REASON), reasonOf(result));
      assert.ok(!reasonOf(result).includes("planner.md"), reasonOf(result));

      const withFormat = run(launchInput("worker", "no block", { toolInput: { run_in_background: "false" }, agent_id: "a1", agent_type: "worker" }));
      const reason = reasonOf(withFormat);
      assert.ok(reason.includes("올바른 JSON이 아니다") && reason.includes(BACKGROUND_REASON) && reason.includes(NESTED_REASON), reason);
      assert.ok(reason.includes("'요청 형식' 절"), reason);
    });

    it("does not record a launch it denied", async () => {
      run(launchInput("worker", requestPrompt(workerNode()), { toolInput: { run_in_background: false }, tool_use_id: "t1" }));
      run(launchInput("worker", requestPrompt(workerNode({ id: "n2" })), { agent_id: "a1", tool_use_id: "t2" }));
      assert.deepEqual(readJsonl(sessionStatePath({ session_id: "s1" }, "delegation.jsonl", stateDir)), []);
    });
  });

  describe("retry limit", () => {
    const stop = (agentId, message) => ({
      session_id: "s1",
      hook_event_name: "SubagentStop",
      agent_id: agentId,
      agent_type: "reviewer",
      ...(message === undefined ? {} : { last_assistant_message: message }),
    });
    const handback = (agentId, message) => ({
      session_id: "s1",
      hook_event_name: "PostToolUse",
      tool_name: "SubagentHandback",
      agent_id: agentId,
      agent_type: "reviewer",
      tool_input: { message },
    });
    const bind = (toolUseId, agentId, extra = {}) => ({
      session_id: "s1",
      hook_event_name: "PostToolUse",
      tool_name: "Agent",
      tool_use_id: toolUseId,
      tool_input: { subagent_type: "reviewer", prompt: "x" },
      tool_response: { status: "completed", agentId },
      ...extra,
    });

    const permutations = (items) =>
      items.length <= 1
        ? [items]
        : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
    // The events one reviewer produces in handback mode, in every order they could arrive in.
    const HANDBACK_ORDERS = permutations(["handback", "stop", "bind"]);

    let counter = 0;
    beforeEach(() => {
      counter = 0;
    });

    // A valid reviewer report as the JSON text the reviewer ends with.
    const report = (node, result, { plan = "p1", id = "r1", ...extra } = {}) =>
      JSON.stringify({
        agent: "reviewer",
        plan,
        id,
        summary: "검증했다",
        verifies: node,
        verdict: result,
        findings: [{ claim: "n1의 변경이 요구와 맞는다", status: "confirmed", evidence: ["src/a.ts:3"] }],
        ...extra,
      });
    // "pass" and "fail" stand for the valid report of that reviewer; any other text is delivered as it is.
    const textFor = ({ node, plan }, text) => (text === "pass" || text === "fail" ? report(node, text, { plan }) : text);

    function launchReviewer({ plan = "p1", node = "n1" } = {}) {
      counter += 1;
      const toolUseId = `t${counter}`;
      const agentId = `rev${counter}`;
      assert.equal(run(launchInput("reviewer", requestPrompt(reviewerNode({ plan, verifies: node })), { tool_use_id: toolUseId })), null);
      return { toolUseId, agentId, plan, node };
    }

    // Launch a reviewer and deliver its events in `order`. `stop` carries no message in handback mode.
    async function review(text, { order = ["handback", "stop", "bind"], ...launchOptions } = {}) {
      const reviewer = launchReviewer(launchOptions);
      await deliver(reviewer, text, order);
      return reviewer.agentId;
    }
    async function deliver(reviewer, text, order = ["handback", "stop", "bind"]) {
      const { toolUseId, agentId } = reviewer;
      const body = textFor(reviewer, text);
      const events = {
        handback: () => handback(agentId, body),
        stop: () => stop(agentId),
        stopWithMessage: () => stop(agentId, body),
        bind: () => bind(toolUseId, agentId),
      };
      for (const name of order) {
        assert.equal(await feedEvent(events[name]()), null);
      }
    }
    // A probe launch; an allowed worker is bound and stopped at once so it does not count as running for the
    // next probe.
    const workerLaunch = async (node = {}) => {
      counter += 1;
      const toolUseId = `w${counter}`;
      const agentId = `worker${counter}`;
      const result = run(launchInput("worker", requestPrompt(workerNode(node)), { tool_use_id: toolUseId }));
      if (result === null) {
        run(bind(toolUseId, agentId, { tool_input: { subagent_type: "worker", prompt: "x" }, tool_response: { status: "async_launched", agentId } }));
        await feedEvent({ session_id: "s1", hook_event_name: "SubagentStop", agent_id: agentId, agent_type: "worker" });
      }
      return result;
    };

    it("allows after one or two fails and denies at the third", async () => {
      await review("fail");
      assert.equal(await workerLaunch(), null);
      await review("fail");
      assert.equal(await workerLaunch(), null);
      await review("fail");
      const result = await workerLaunch();
      assert.equal(verdictOf(result), "deny");
      assert.ok(reasonOf(result).includes("3회 실패"));
      assert.ok(reasonOf(result).includes("새 노드 id"));
    });

    it("also denies a reviewer launch for a node that failed three times", async () => {
      for (let i = 0; i < 3; i++) {
        await review("fail");
      }
      assert.equal(verdictOf(run(launchInput("reviewer", requestPrompt(reviewerNode())))), "deny");
    });

    it("resets the count after a pass", async () => {
      for (const result of ["fail", "fail", "pass", "fail", "fail"]) {
        await review(result);
      }
      assert.equal(await workerLaunch(), null);
      await review("fail");
      assert.equal(verdictOf(await workerLaunch()), "deny");
    });

    it("counts fails per node and per plan", async () => {
      for (let i = 0; i < 3; i++) {
        await review("fail");
      }
      assert.equal(verdictOf(await workerLaunch()), "deny");
      assert.equal(await workerLaunch({ id: "n2" }), null);
      assert.equal(await workerLaunch({ plan: "p2" }), null);
    });

    it("keys plan-less nodes by node id", async () => {
      for (let i = 0; i < 3; i++) {
        await review("fail", { plan: null });
      }
      assert.equal(verdictOf(await workerLaunch({ plan: null })), "deny");
      assert.equal(await workerLaunch({ plan: null, id: "other" }), null);
    });

    describe("a report that is not a valid result counts as fail", () => {
      const badReports = [
        ["free text", "판정을 적지 않은 보고"],
        ["the earlier VERDICT line", "근거...\n\nVERDICT n1: pass\n"],
        ["an unknown verdict", report("n1", "maybe")],
        ["text around the JSON", `결과:\n${report("n1", "pass")}\n끝`],
        ["a pass with an unconfirmed finding", report("n1", "pass", { findings: [{ claim: "c", status: "unverified", evidence: [] }] })],
        ["a pass without findings", report("n1", "pass", { findings: [] })],
        ["a report of another agent type", report("n1", "pass", { agent: "worker" })],
      ];
      for (const [name, text] of badReports) {
        it(`${name}`, async () => {
          await review("fail");
          await review("fail");
          await review(text);
          assert.equal(verdictOf(await workerLaunch()), "deny");
        });
      }

      it("checks the report against the request when the bind came first", async () => {
        const bindFirst = { order: ["bind", "handback", "stop"] };
        await review("fail");
        await review(report("zzz", "pass"), bindFirst);
        assert.equal(await workerLaunch(), null);
        await review(report("n1", "pass", { id: "other" }), bindFirst);
        assert.equal(verdictOf(await workerLaunch()), "deny");
      });

      it("accepts a valid pass when the bind came first", async () => {
        await review("fail");
        await review("fail");
        await review("pass", { order: ["bind", "handback", "stop"] });
        assert.equal(await workerLaunch(), null);
        await review("fail");
        assert.equal(await workerLaunch(), null);
      });

      it("does not let an invalid pass reset the count", async () => {
        await review("fail");
        await review("fail");
        await review(report("n1", "pass", { summary: "" }));
        assert.equal(verdictOf(await workerLaunch()), "deny");
      });

      it("accepts a valid report wrapped in a ``` fence", async () => {
        await review("fail");
        await review("fail");
        await review(`\`\`\`json\n${report("n1", "pass")}\n\`\`\``);
        assert.equal(await workerLaunch(), null);
      });
    });

    it("reads the verdict from SubagentStop when there is no handback", async () => {
      for (let i = 0; i < 3; i++) {
        await review("fail", { order: ["stopWithMessage", "bind"] });
      }
      assert.equal(verdictOf(await workerLaunch()), "deny");
    });

    describe("event order", () => {
      for (const order of HANDBACK_ORDERS) {
        it(`attributes verdicts correctly when events arrive as ${order.join(" > ")}`, async () => {
          // Reviewers for A and B run at the same time; B reports a pass.
          const a = [launchReviewer({ node: "A" }), launchReviewer({ node: "A" }), launchReviewer({ node: "A" })];
          const b = launchReviewer({ node: "B" });
          await deliver(b, "pass", order);
          for (const reviewer of a) {
            await deliver(reviewer, "fail", order);
          }
          assert.equal(verdictOf(await workerLaunch({ id: "A" })), "deny");
          assert.equal(await workerLaunch({ id: "B" }), null);
        });

        it(`resets on a pass and counts later fails when events arrive as ${order.join(" > ")}`, async () => {
          for (const [text, expected] of [
            ["fail", null],
            ["fail", null],
            ["pass", null],
            ["fail", null],
            ["fail", null],
            ["fail", "deny"],
          ]) {
            await review(text, { order });
            assert.equal(verdictOf(await workerLaunch()), expected ?? "allow");
          }
        });
      }

      for (const order of permutations(["stopWithMessage", "bind"])) {
        it(`works without a handback when events arrive as ${order.join(" > ")}`, async () => {
          for (let i = 0; i < 3; i++) {
            await review("fail", { order });
          }
          assert.equal(verdictOf(await workerLaunch()), "deny");
        });
      }
    });

    describe("handback outranks stop", () => {
      // The same reviewer reports a pass through SubagentStop and a fail through the handback (or the other way
      // round); the handback verdict decides whichever arrives first.
      const cases = [
        ["handback fail, then stop pass", ["handback", "stopWithMessage"], "fail", "pass", "deny"],
        ["stop pass, then handback fail", ["stopWithMessage", "handback"], "fail", "pass", "deny"],
        ["handback pass, then stop fail", ["handback", "stopWithMessage"], "pass", "fail", "allow"],
        ["stop fail, then handback pass", ["stopWithMessage", "handback"], "pass", "fail", "allow"],
      ];
      for (const [name, order, handbackResult, stopResult, expected] of cases) {
        it(`${name}`, async () => {
          for (let i = 0; i < 2; i++) {
            await review("fail");
          }
          const reviewer = launchReviewer();
          for (const event of order) {
            const text = event === "handback" ? textFor(reviewer, handbackResult) : textFor(reviewer, stopResult);
            assert.equal(await feedEvent(event === "handback" ? handback(reviewer.agentId, text) : stop(reviewer.agentId, text)), null);
          }
          assert.equal(run(bind(reviewer.toolUseId, reviewer.agentId)), null);
          assert.equal(verdictOf(await workerLaunch()), expected);
        });
      }

      it("skips the stop verdict when a handback verdict is already recorded", async () => {
        const reviewer = launchReviewer();
        await feedEvent(handback(reviewer.agentId, textFor(reviewer, "fail")));
        await feedEvent(stop(reviewer.agentId, textFor(reviewer, "pass")));
        const verdicts = readJsonl(sessionStatePath({ session_id: "s1" }, "delegation.jsonl", stateDir)).filter((record) => record.kind === "verdict");
        assert.deepEqual(verdicts.map((record) => record.source), ["handback"]);
      });

      it("keeps the latest verdict of the same source", async () => {
        const reviewer = launchReviewer();
        run(bind(reviewer.toolUseId, reviewer.agentId));
        await feedEvent(stop(reviewer.agentId, textFor(reviewer, "fail")));
        assert.equal(verdictOf(await workerLaunch()), "allow");
        for (let i = 0; i < 2; i++) {
          await review("fail");
        }
        assert.equal(verdictOf(await workerLaunch()), "deny");
        await feedEvent(stop(reviewer.agentId, textFor(reviewer, "pass")));
        assert.equal(await workerLaunch(), null);
      });
    });

    describe("records written before the report gate", () => {
      const path = () => sessionStatePath({ session_id: "s1" }, "delegation.jsonl", stateDir);
      // Old launches carry no `request`, old verdicts no `source`, and a fenced prompt cannot be read back.
      const legacyReviewer = (n, result, { plan = "p1", node = "n1" } = {}) => {
        appendJsonl(path(), { kind: "launch", ts: 1, toolUseId: `lt${n}`, agentType: "reviewer", plan, id: `lr${n}`, verifies: node, writes: [], exclusive: false, root: "/x" });
        appendJsonl(path(), { kind: "bind", ts: 2, toolUseId: `lt${n}`, agentId: `lrev${n}`, status: "async_launched" });
        appendJsonl(path(), { kind: "verdict", ts: 3, agentId: `lrev${n}`, node, verdict: result });
      };

      it("counts source-less verdicts of a launch without a request", async () => {
        for (let i = 1; i <= 3; i++) {
          legacyReviewer(i, "fail");
        }
        assert.equal(verdictOf(await workerLaunch()), "deny");
      });

      it("ranks a source-less verdict like a stop verdict", async () => {
        legacyReviewer(1, "fail");
        appendJsonl(path(), { kind: "verdict", ts: 4, agentId: "lrev1", node: "n1", verdict: "pass" });
        assert.equal(await workerLaunch(), null);
        for (let i = 2; i <= 4; i++) {
          legacyReviewer(i, "fail");
        }
        assert.equal(verdictOf(await workerLaunch()), "deny");
        appendJsonl(path(), { kind: "verdict", ts: 5, agentId: "lrev2", node: "n1", verdict: "pass", source: "handback" });
        appendJsonl(path(), { kind: "verdict", ts: 6, agentId: "lrev2", node: "n1", verdict: "fail" });
        assert.equal(await workerLaunch(), null);
      });
    });

    describe("attribution", () => {
      const records = () => readJsonl(sessionStatePath({ session_id: "s1" }, "delegation.jsonl", stateDir));

      it("records only facts at event time", async () => {
        const reviewer = launchReviewer();
        await deliver(reviewer, "fail");
        const kinds = records().map((record) => record.kind);
        assert.deepEqual(kinds, ["launch", "delivered", "verdict", "bind"]);
        assert.deepEqual(
          records().find((record) => record.kind === "bind"),
          { kind: "bind", ts: records()[3].ts, toolUseId: reviewer.toolUseId, agentId: reviewer.agentId, status: "completed" },
        );
        const verdictRecord = records().find((record) => record.kind === "verdict");
        assert.deepEqual(
          { agentId: verdictRecord.agentId, node: verdictRecord.node, verdict: verdictRecord.verdict, source: verdictRecord.source },
          { agentId: reviewer.agentId, node: "n1", verdict: "fail", source: "handback" },
        );
      });

      it("stores the request on the launch of a worker and a reviewer, and no launch for the others", async () => {
        run(launchInput("worker", requestPrompt(workerNode()), { tool_use_id: "tw" }));
        run(launchInput("reviewer", requestPrompt(reviewerNode()), { tool_use_id: "tr" }));
        run(launchInput("researcher", requestPrompt(researcherNode()), { tool_use_id: "tq" }));
        run(launchInput("planner", requestPrompt(plannerNode()), { tool_use_id: "tp" }));
        const launches = records().filter((record) => record.kind === "launch");
        assert.deepEqual(launches.map((record) => record.agentType), ["worker", "reviewer"]);
        assert.deepEqual(launches[0].request, workerNode());
        assert.deepEqual(launches[1].request, reviewerNode());
      });

      it("counts a reviewer that stops without a message or a delivered report as fail", async () => {
        // Not bound to any launch: the verdict names no node, so it counts for nothing.
        launchReviewer();
        await feedEvent(stop("rev1"));
        const verdicts = records().filter((record) => record.kind === "verdict");
        assert.deepEqual(verdicts.map((record) => [record.agentId, record.verdict, record.source]), [["rev1", "fail", "stop"]]);
        assert.equal(await workerLaunch(), null);
        // Bound to its launch, each such stop is a fail of the node it verifies.
        for (let i = 0; i < 3; i++) {
          const reviewer = launchReviewer();
          await feedEvent(bind(reviewer.toolUseId, reviewer.agentId));
          await feedEvent(stop(reviewer.agentId));
        }
        assert.equal(verdictOf(await workerLaunch()), "deny");
      });

      it("does not count a reviewer whose report was delivered before its message-less stop", async () => {
        const reviewer = launchReviewer();
        await deliver(reviewer, "pass", ["handback", "stop", "bind"]);
        assert.deepEqual(records().filter((record) => record.kind === "verdict").map((record) => record.verdict), ["pass"]);
      });

      it("ignores a verdict that is bound to nothing and names no node", async () => {
        launchReviewer();
        for (let i = 0; i < 3; i++) {
          await feedEvent(stop(`ghost${i}`));
        }
        assert.equal(await workerLaunch(), null);
      });

      it("falls back to the node named in the report when the bind is missing", async () => {
        for (let i = 0; i < 3; i++) {
          const { agentId } = launchReviewer({ plan: "p9" });
          await feedEvent(handback(agentId, report("n1", "fail", { plan: "p9" })));
        }
        assert.equal(verdictOf(await workerLaunch({ plan: "p9" })), "deny");
        assert.equal(await workerLaunch({ plan: "p1" }), null);
      });

      it("falls back to the latest launch that verifies the node", async () => {
        launchReviewer({ plan: "p1" });
        launchReviewer({ plan: "p2" });
        for (let i = 0; i < 3; i++) {
          await feedEvent(handback(`orphan${i}`, report("n1", "fail")));
        }
        assert.equal(verdictOf(await workerLaunch({ plan: "p2" })), "deny");
        assert.equal(await workerLaunch({ plan: "p1" }), null);
      });

      it("ignores a verdict whose node matches no launch and has no bind", async () => {
        launchReviewer();
        for (let i = 0; i < 3; i++) {
          await feedEvent(handback(`orphan${i}`, report("zzz", "fail")));
        }
        assert.equal(await workerLaunch({ id: "zzz" }), null);
        assert.equal(await workerLaunch(), null);
      });

      it("trusts the bound launch over the node written in the report", async () => {
        for (let i = 0; i < 3; i++) {
          await review(report("n1-typo", "fail"));
        }
        assert.equal(verdictOf(await workerLaunch()), "deny");
      });

      it("counts one reviewer agent once, using its latest verdict", async () => {
        const reviewer = launchReviewer();
        await deliver(reviewer, "fail");
        await feedEvent(stop(reviewer.agentId, textFor(reviewer, "fail")));
        await feedEvent(handback(reviewer.agentId, textFor(reviewer, "fail")));
        await review("fail");
        assert.equal(await workerLaunch(), null);
        await review("fail");
        assert.equal(verdictOf(await workerLaunch()), "deny");
      });

      it("uses the newest verdict when the same agent is resumed and re-judges", async () => {
        await review("fail");
        await review("fail");
        const resumed = launchReviewer();
        await deliver(resumed, "fail", ["stopWithMessage", "bind"]);
        assert.equal(verdictOf(await workerLaunch()), "deny");
        await feedEvent(stop(resumed.agentId, textFor(resumed, "pass")));
        assert.equal(await workerLaunch(), null);
      });

      it("ignores verdicts from other agent types", async () => {
        for (let i = 0; i < 3; i++) {
          launchReviewer();
          await feedEvent({ ...handback(`w${i}`, report("n1", "fail")), agent_type: "worker" });
        }
        assert.equal(await workerLaunch(), null);
      });

      it("binds only worker and reviewer launches", async () => {
        run(bind("tx", "agx", { tool_input: { subagent_type: "researcher", prompt: "x" } }));
        run(bind("ty", undefined));
        assert.equal(records().length, 0);
      });

      it("keeps state per session", async () => {
        for (let i = 0; i < 3; i++) {
          await review("fail");
        }
        assert.equal(run(launchInput("worker", requestPrompt(workerNode()), { session_id: "s2" })), null);
      });

      it("does not record or block on unrelated events", async () => {
        assert.equal(run({ session_id: "s1", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } }), null);
        assert.equal(run({ session_id: "s1", hook_event_name: "Stop" }), null);
      });
    });
  });

  describe("subagent records", () => {
    const records = () => readJsonl(sessionStatePath({ session_id: "s1" }, "delegation.jsonl", stateDir));
    const subagent = (event, agentType, agentId = "a1", extra = {}) => ({
      session_id: "s1",
      hook_event_name: event,
      agent_id: agentId,
      agent_type: agentType,
      ...extra,
    });

    it("records SubagentStart for all four agent types", async () => {
      for (const type of ["planner", "researcher", "worker", "reviewer"]) {
        assert.equal(run(subagent("SubagentStart", type, `a-${type}`)), null);
      }
      assert.deepEqual(
        records().map((record) => [record.kind, record.agentId, record.agentType]),
        ["planner", "researcher", "worker", "reviewer"].map((type) => ["start", `a-${type}`, type]),
      );
    });

    it("ignores internal agents and events without an agent id", async () => {
      run(subagent("SubagentStart", ""));
      run(subagent("SubagentStart", "general-purpose"));
      run(subagent("SubagentStart", undefined));
      run({ session_id: "s1", hook_event_name: "SubagentStart", agent_type: "worker" });
      assert.deepEqual(records(), []);
    });

    it("neither records nor answers SubagentStop and SubagentHandback (report-gate.mjs owns them)", async () => {
      for (const type of ["planner", "researcher", "worker", "reviewer"]) {
        const agentId = `a-${type}`;
        assert.equal(run(subagent("SubagentStop", type, agentId, { last_assistant_message: "x" })), null);
        assert.equal(run(subagent("SubagentStop", type, agentId)), null);
        assert.equal(run({ ...subagent("PreToolUse", type, agentId), tool_name: "SubagentHandback", tool_input: { message: "x" } }), null);
        assert.equal(run({ ...subagent("PostToolUse", type, agentId), tool_name: "SubagentHandback", tool_input: { message: "{}" } }), null);
      }
      assert.deepEqual(records(), []);
    });

    it("keeps starts of other agent types out of the running workers", async () => {
      const toolUseId = "tw";
      assert.equal(run(launchInput("worker", requestPrompt(workerNode()), { tool_use_id: toolUseId })), null);
      run({
        session_id: "s1",
        hook_event_name: "PostToolUse",
        tool_name: "Agent",
        tool_use_id: toolUseId,
        tool_input: { subagent_type: "worker", prompt: "x" },
        tool_response: { status: "async_launched", agentId: "w1" },
      });
      for (const type of ["planner", "researcher", "reviewer"]) {
        run(subagent("SubagentStart", type, `a-${type}`));
      }
      // The starts of the other types neither block a disjoint worker nor release the running one.
      assert.equal(run(launchInput("worker", requestPrompt(workerNode({ id: "n2", writes: ["src/b.ts"] })), { tool_use_id: "tw2" })), null);
      assert.equal(verdictOf(run(launchInput("worker", requestPrompt(workerNode({ id: "n3" })), { tool_use_id: "tw3" }))), "deny");
      await feedEvent(subagent("SubagentStop", "worker", "w1"));
      assert.equal(run(launchInput("worker", requestPrompt(workerNode({ id: "n3" })), { tool_use_id: "tw4" })), null);
    });

    it("records a delivered report for every agent type on SubagentHandback", async () => {
      for (const type of ["planner", "researcher", "worker", "reviewer"]) {
        await feedEvent({ ...subagent("PostToolUse", type, `a-${type}`), tool_name: "SubagentHandback", tool_input: { message: "{}" } });
      }
      assert.deepEqual(
        records().filter((record) => record.kind === "delivered").map((record) => record.agentId),
        ["a-planner", "a-researcher", "a-worker", "a-reviewer"],
      );
    });
  });

  describe("notices for the main conversation", () => {
    const stateInput = { session_id: "s1", agent_id: "rev1", agent_type: "reviewer" };
    const postAgent = (extra = {}) => ({
      session_id: "s1",
      hook_event_name: "PostToolUse",
      tool_name: "Agent",
      tool_use_id: "t1",
      tool_input: { subagent_type: "researcher", prompt: "x" },
      tool_response: { status: "completed", agentId: "a9" },
      ...extra,
    });
    const archive = (extra = {}) =>
      archiveInvalidReport({
        input: stateInput,
        stateDir,
        agentType: "reviewer",
        plan: "p1",
        id: "r1",
        source: "handback",
        reasons: ["verdict는 pass 또는 fail이어야 한다"],
        raw: "원문 보고",
        n: 4,
        delivered: false,
        ...extra,
      });

    it("hands a queued notice to the main conversation once, as additionalContext", async () => {
      archive();
      const output = run(postAgent());
      assert.equal(output.hookSpecificOutput.hookEventName, "PostToolUse");
      const text = output.hookSpecificOutput.additionalContext;
      assert.ok(text.includes("[report-gate]") && text.includes("verdict는 pass 또는 fail이어야 한다") && text.includes("원문 보고"), text);
      assert.equal(run(postAgent({ tool_use_id: "t2" })), null);
    });

    it("does not consume a notice on a subagent's own Agent call", async () => {
      archive();
      assert.equal(run(postAgent({ agent_id: "a1", agent_type: "worker" })), null);
      const output = run(postAgent({ tool_use_id: "t2" }));
      assert.ok(output.hookSpecificOutput.additionalContext.includes("[report-gate]"));
    });

    it("delivers only the latest notice of an agent and none twice", async () => {
      archive({ n: 4, raw: "첫 원문" });
      archive({ n: 5, raw: "두 번째 원문" });
      const text = run(postAgent()).hookSpecificOutput.additionalContext;
      assert.ok(text.includes("두 번째 원문") && !text.includes("첫 원문"), text);
      assert.equal(run(postAgent({ tool_use_id: "t2" })), null);
    });

    it("joins the notices of different agents and returns null with nothing queued", async () => {
      assert.equal(run(postAgent()), null);
      archive();
      archiveInvalidReport({
        input: { session_id: "s1", agent_id: "wk1", agent_type: "worker" },
        stateDir,
        agentType: "worker",
        plan: null,
        id: "n1",
        source: "stop",
        reasons: ["status가 필요하다"],
        raw: "x",
        n: 4,
        delivered: true,
      });
      const lines = run(postAgent()).hookSpecificOutput.additionalContext.split("\n");
      assert.equal(lines.length, 2);
      assert.ok(lines[1].includes("무효로 전달"), lines[1]);
    });

    it("still records the bind when it hands over a notice", async () => {
      archive();
      run(postAgent({ tool_input: { subagent_type: "worker", prompt: "x" } }));
      const kinds = readJsonl(sessionStatePath({ session_id: "s1" }, "delegation.jsonl", stateDir)).map((record) => record.kind);
      assert.ok(kinds.includes("bind") && kinds.includes("noticeTaken"), kinds.join());
    });
  });

  describe("write overlap between workers", () => {
    const HOUR = 60 * 60 * 1000;
    let repo;
    let cwd;
    let counter;

    beforeEach(() => {
      repo = realpathSync(mkdtempSync(join(tmpdir(), "hooks-repo-")));
      mkdirSync(join(repo, ".git"));
      mkdirSync(join(repo, "sub"));
      cwd = join(repo, "sub");
      counter = 0;
    });

    afterEach(() => {
      rmSync(repo, { recursive: true, force: true });
    });

    // Try to launch a worker; returns { result, toolUseId, agentId }. `agentId` is the id its bind will carry.
    function attempt(node, { launchCwd = cwd, now } = {}) {
      counter += 1;
      const toolUseId = `t${counter}`;
      const input = launchInput("worker", requestPrompt(workerNode({ dependsOn: [], ...node })), { tool_use_id: toolUseId, cwd: launchCwd });
      const result = guardAgents(input, now === undefined ? { stateDir } : { stateDir, now });
      return { result, toolUseId, agentId: `w${counter}` };
    }
    function launch(node, options) {
      const worker = attempt(node, options);
      assert.equal(worker.result, null, worker.result === null ? "" : reasonOf(worker.result));
      return worker;
    }
    const post = (toolUseId, agentId, status) =>
      run({
        session_id: "s1",
        hook_event_name: "PostToolUse",
        tool_name: "Agent",
        tool_use_id: toolUseId,
        tool_input: { subagent_type: "worker", prompt: "x" },
        tool_response: { status, agentId },
      });
    const completedBind = ({ toolUseId, agentId }) => post(toolUseId, agentId, "completed");
    const startBackground = ({ toolUseId, agentId }) => post(toolUseId, agentId, "async_launched");
    // A valid worker report: report-gate.mjs blocks a SubagentStop whose message is not one.
    const WORKER_REPORT = JSON.stringify({
      agent: "worker",
      plan: "p1",
      id: "n1",
      status: "done",
      summary: "고쳤다",
      changed: [],
      checks: [],
      issues: [],
    });
    const stopWorker = async ({ agentId }, message) =>
      feedEvent({
        session_id: "s1",
        hook_event_name: "SubagentStop",
        agent_id: agentId,
        agent_type: "worker",
        ...(message === undefined ? {} : { last_assistant_message: message }),
      });
    // The normal end of a worker: its async bind, then its SubagentStop.
    const finish = async (worker) => {
      startBackground(worker);
      await stopWorker(worker);
    };
    const blocked = (node, options) => {
      const { result } = attempt(node, options);
      assert.equal(verdictOf(result), "deny");
      return reasonOf(result);
    };
    const allowed = (node, options) => assert.equal(attempt(node, options).result, null);

    it("denies a worker whose writes overlap a running worker and names the node, the path and the way out", async () => {
      launch({ id: "n1", writes: ["src/a.ts"] });
      const reason = blocked({ id: "n2", writes: ["src/a.ts"] });
      assert.ok(reason.includes("p1/n1"), reason);
      assert.ok(reason.includes(join(repo, "src/a.ts")), reason);
      assert.ok(reason.includes("dependsOn"), reason);
      assert.ok(reason.includes("끝난 뒤"), reason);
    });

    it("allows the same file again once a background worker has stopped (async bind, then SubagentStop)", async () => {
      const first = launch({ id: "n1", writes: ["src/a.ts"] });
      blocked({ id: "n2", writes: ["src/a.ts"] });
      startBackground(first);
      blocked({ id: "n2", writes: ["src/a.ts"] });
      await stopWorker(first);
      allowed({ id: "n2", writes: ["src/a.ts"] });
    });

    it("keeps a launch running until its own bind and stop arrive, whatever happened to other workers", async () => {
      launch({ id: "n1", writes: ["src/a.ts"] });
      const other = launch({ id: "n3", writes: ["src/c.ts"] });
      await finish(other);
      blocked({ id: "n2", writes: ["src/a.ts"] });
    });

    it("keeps a background worker running after its handback until its SubagentStop", async () => {
      const first = launch({ id: "n1", writes: ["src/a.ts"] });
      startBackground(first);
      await feedEvent({ session_id: "s1", hook_event_name: "PostToolUse", tool_name: "SubagentHandback", agent_id: first.agentId, agent_type: "worker", tool_input: { message: "{}" } });
      blocked({ id: "n2", writes: ["src/a.ts"] });
      await stopWorker(first);
      allowed({ id: "n2", writes: ["src/a.ts"] });
    });

    it("still treats a completed bind as a completion, as a defence", async () => {
      const first = launch({ id: "n1", writes: ["src/a.ts"] });
      blocked({ id: "n2", writes: ["src/a.ts"] });
      completedBind(first);
      allowed({ id: "n2", writes: ["src/a.ts"] });
    });

    it("says the node is freed when the earlier one ends, and that a vanished worker expires", async () => {
      launch({ id: "n1", writes: ["src/a.ts"] });
      const reason = blocked({ id: "n2", writes: ["src/a.ts"] });
      assert.ok(reason.includes("앞 노드가 끝나면 풀린다. 종료 기록 없이 사라진 worker는 3시간 뒤 만료된다."), reason);
      assert.ok(!reason.includes("중단됐다면") && !reason.includes("다음 메시지"), reason);
    });

    it("keeps a background worker running after its async bind until its SubagentStop", async () => {
      const first = launch({ id: "n1", writes: ["src/a.ts"] });
      startBackground(first);
      blocked({ id: "n2", writes: ["src/a.ts"] });
      await stopWorker(first);
      allowed({ id: "n2", writes: ["src/a.ts"] });
    });

    it("counts a SubagentStop without a message", async () => {
      const first = launch({ id: "n1", writes: ["src/a.ts"] });
      startBackground(first);
      await stopWorker(first, undefined);
      allowed({ id: "n2", writes: ["src/a.ts"] });
    });

    it("counts a SubagentStop that arrives before the async bind", async () => {
      const first = launch({ id: "n1", writes: ["src/a.ts"] });
      await stopWorker(first, WORKER_REPORT);
      startBackground(first);
      allowed({ id: "n2", writes: ["src/a.ts"] });
    });

    it("records a stop only for workers", async () => {
      await feedEvent({ session_id: "s1", hook_event_name: "SubagentStop", agent_id: "r1", agent_type: "reviewer" });
      await feedEvent({ session_id: "s1", hook_event_name: "SubagentStop", agent_type: "worker" });
      const records = readJsonl(sessionStatePath({ session_id: "s1" }, "delegation.jsonl", stateDir));
      assert.equal(records.filter((record) => record.kind === "stop").length, 0);
      const first = launch({ id: "n1", writes: ["src/a.ts"] });
      await stopWorker(first);
      assert.deepEqual(
        readJsonl(sessionStatePath({ session_id: "s1" }, "delegation.jsonl", stateDir)).filter((record) => record.kind === "stop").map((record) => record.agentId),
        [first.agentId],
      );
    });

    describe("resume, interruption and failure", () => {
      const T0 = Date.now();
      let tick;
      const at = () => T0 + (tick += 10);
      beforeEach(() => {
        tick = 0;
      });
      // Feed one recording event with an explicit clock. Returns the hook result (always null for these).
      const feed = (input, ts) => guardAgents({ session_id: "s1", ...input }, { stateDir, now: ts });
      const bindAt = ({ toolUseId, agentId }, status, ts) =>
        feed(
          {
            hook_event_name: "PostToolUse",
            tool_name: "Agent",
            tool_use_id: toolUseId,
            tool_input: { subagent_type: "worker", prompt: "x" },
            tool_response: { status, agentId },
          },
          ts,
        );
      const subagentEvent = (name) => ({ agentId }, ts) =>
        feed({ hook_event_name: name, agent_id: agentId, agent_type: "worker" }, ts);
      const startAt = subagentEvent("SubagentStart");
      // A worker's stop record is written by report-gate.mjs (delegation-state.mjs recordStop).
      const stopAt = ({ agentId }, ts) => recordStop({ session_id: "s1", agent_id: agentId, agent_type: "worker" }, stateDir, ts);
      const failAt = ({ toolUseId }, ts) =>
        feed({ hook_event_name: "PostToolUseFailure", tool_name: "Agent", tool_use_id: toolUseId, error: "boom" }, ts);
      const launchAt = (node, ts) => {
        const worker = attempt(node, { now: ts });
        assert.equal(worker.result, null, worker.result === null ? "" : reasonOf(worker.result));
        return worker;
      };
      const deniedAt = (node, ts) => {
        const { result } = attempt(node, { now: ts });
        assert.equal(verdictOf(result), "deny");
        return reasonOf(result);
      };
      const allowedAt = (node, ts) => assert.equal(attempt(node, { now: ts }).result, null);

      it("treats a background worker resumed after its stop as running again until the next stop", async () => {
        const first = launchAt({ id: "n1", writes: ["src/a.ts"] }, at());
        bindAt(first, "async_launched", at());
        startAt(first, at());
        stopAt(first, at());
        startAt(first, at());
        assert.ok(deniedAt({ id: "n2", writes: ["src/a.ts"] }, at()).includes("p1/n1"));
        stopAt(first, at());
        allowedAt({ id: "n2", writes: ["src/a.ts"] }, at());
      });

      it("treats a worker resumed after a completed bind (defence) as running again", async () => {
        const first = launchAt({ id: "n1", writes: ["src/a.ts"] }, at());
        startAt(first, at());
        bindAt(first, "completed", at());
        startAt(first, at());
        deniedAt({ id: "n2", writes: ["src/a.ts"] }, at());
        stopAt(first, at());
        allowedAt({ id: "n2", writes: ["src/a.ts"] }, at());
      });

      it("treats a start and a stop with the same timestamp as completed", async () => {
        const first = launchAt({ id: "n1", writes: ["src/a.ts"] }, at());
        bindAt(first, "async_launched", at());
        const ts = at();
        startAt(first, ts);
        stopAt(first, ts);
        allowedAt({ id: "n2", writes: ["src/a.ts"] }, at());
      });

      it("keeps a worker whose first start has the same timestamp as its async bind running", async () => {
        const first = launchAt({ id: "n1", writes: ["src/a.ts"] }, at());
        const ts = at();
        startAt(first, ts);
        bindAt(first, "async_launched", ts);
        deniedAt({ id: "n2", writes: ["src/a.ts"] }, at());
      });

      it("records a start only for a known agent type with an agent id", async () => {
        feed({ hook_event_name: "SubagentStart", agent_id: "r1", agent_type: "reviewer" }, at());
        feed({ hook_event_name: "SubagentStart", agent_id: "g1", agent_type: "" }, at());
        feed({ hook_event_name: "SubagentStart", agent_type: "worker" }, at());
        const records = readJsonl(sessionStatePath({ session_id: "s1" }, "delegation.jsonl", stateDir));
        assert.deepEqual(records.filter((record) => record.kind === "start").map((record) => record.agentId), ["r1"]);
      });

      it("keeps a launch running when nothing but a user prompt happens, until the TTL", async () => {
        launchAt({ id: "n1", writes: ["src/a.ts"] }, T0);
        feed({ hook_event_name: "UserPromptSubmit", prompt: "다음 요청" }, T0 + 1);
        deniedAt({ id: "n2", writes: ["src/a.ts"] }, T0 + 2);
        deniedAt({ id: "n2", writes: ["src/a.ts"] }, T0 + 2.9 * HOUR);
        allowedAt({ id: "n2", writes: ["src/a.ts"] }, T0 + 3.1 * HOUR);
        assert.ok(!readJsonl(sessionStatePath({ session_id: "s1" }, "delegation.jsonl", stateDir)).some((record) => record.kind === "prompt"));
      });

      it("treats a failed Agent call as completed", async () => {
        const first = launchAt({ id: "n1", writes: ["src/a.ts"] }, at());
        deniedAt({ id: "n2", writes: ["src/a.ts"] }, at());
        failAt(first, at());
        allowedAt({ id: "n2", writes: ["src/a.ts"] }, at());
      });

      it("ignores a failure that names another launch, and one without a tool_use_id", async () => {
        const first = launchAt({ id: "n1", writes: ["src/a.ts"] }, at());
        failAt({ toolUseId: "other" }, at());
        feed({ hook_event_name: "PostToolUseFailure", tool_name: "Agent", error: "boom" }, at());
        feed({ hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_use_id: first.toolUseId, error: "boom" }, at());
        deniedAt({ id: "n2", writes: ["src/a.ts"] }, at());
      });

      it("counts the TTL from the latest start of a resumed worker", async () => {
        const first = launchAt({ id: "n1", writes: ["src/a.ts"] }, T0);
        bindAt(first, "async_launched", T0 + 1);
        startAt(first, T0 + 1);
        stopAt(first, T0 + 2);
        startAt(first, T0 + 2.9 * HOUR);
        deniedAt({ id: "n2", writes: ["src/a.ts"] }, T0 + 3.5 * HOUR);
        allowedAt({ id: "n2", writes: ["src/a.ts"] }, T0 + 6 * HOUR);
      });

      it("records start and failure without any output", async () => {
        const first = launchAt({ id: "n1", writes: ["src/a.ts"] }, at());
        assert.equal(startAt(first, at()), null);
        assert.equal(failAt(first, at()), null);
      });
    });

    it("allows two parallel workers with disjoint writes and denies the one that overlaps", async () => {
      const a = launch({ id: "n1", writes: ["src/a.ts"] });
      startBackground(a);
      const b = launch({ id: "n2", writes: ["src/b.ts"] });
      startBackground(b);
      blocked({ id: "n3", writes: ["src/b.ts", "docs/x.md"] });
      allowed({ id: "n4", writes: ["docs/x.md"] });
    });

    it("lets a worker through when the overlapping one is complete but another is still running elsewhere", async () => {
      const a = launch({ id: "n1", writes: ["src/a.ts"] });
      launch({ id: "n2", writes: ["src/b.ts"] });
      await finish(a);
      allowed({ id: "n3", writes: ["src/a.ts"] });
    });

    it("reports every running node that overlaps", async () => {
      launch({ id: "n1", writes: ["src/a.ts"] });
      launch({ id: "n2", writes: ["src/b.ts"] });
      const reason = blocked({ id: "n3", writes: ["src/a.ts", "src/b.ts"] });
      assert.ok(reason.includes("p1/n1") && reason.includes("p1/n2"), reason);
    });

    it("denies any worker while an exclusive worker runs, and an exclusive worker while any worker runs", async () => {
      const exclusive = launch({ id: "x1", writes: [], exclusive: true });
      const reason = blocked({ id: "n2", writes: ["src/b.ts"] });
      assert.ok(reason.includes("p1/x1") && reason.includes("exclusive"), reason);
      await finish(exclusive);
      const plain = launch({ id: "n2", writes: ["src/b.ts"] });
      assert.ok(blocked({ id: "x2", writes: [], exclusive: true }).includes("p1/n2"));
      assert.ok(blocked({ id: "x3", writes: ["other.txt"], exclusive: true }).includes("exclusive"));
      await finish(plain);
      allowed({ id: "x2", writes: [], exclusive: true });
    });

    it("lets a running worker be replaced after the TTL, and not just before it", async () => {
      const start = Date.now();
      launch({ id: "n1", writes: ["src/a.ts"] }, { now: start });
      assert.equal(verdictOf(attempt({ id: "n2", writes: ["src/a.ts"] }, { now: start + 3 * HOUR - 1000 }).result), "deny");
      assert.equal(attempt({ id: "n2", writes: ["src/a.ts"] }, { now: start + 3 * HOUR + 1000 }).result, null);
    });

    it("treats the same plan and node launched again while it runs as a conflict", async () => {
      launch({ id: "n1", writes: ["src/a.ts"] });
      const reason = blocked({ id: "n1", writes: ["docs/other.md"] });
      assert.ok(reason.includes("p1/n1") && reason.includes("이미 실행 중"), reason);
    });

    it("allows the same node again after it completed, and the same id under another plan", async () => {
      const first = launch({ id: "n1", writes: ["src/a.ts"] });
      allowed({ plan: "p2", id: "n1", writes: ["docs/other.md"] });
      await finish(first);
      allowed({ id: "n1", writes: ["src/a.ts"] });
    });

    it("does not look at reviewers or researchers", async () => {
      launch({ id: "n1", writes: ["src/a.ts"] });
      assert.equal(run(launchInput("reviewer", requestPrompt(reviewerNode({ verifies: "other" })), { tool_use_id: "rv", cwd })), null);
      assert.equal(run(launchInput("researcher", requestPrompt(researcherNode()), { tool_use_id: "rs", cwd })), null);
    });

    const overlaps = [
      ["identical relative paths", ["src/a.ts"], ["src/a.ts"], true],
      ["a relative and an absolute path to the same file", ["src/a.ts"], [() => join(repo, "src/a.ts")], true],
      ["a directory and a file below it", ["src/**"], ["src/deep/a.ts"], true],
      ["a file and the directory above it", ["src/deep/a.ts"], ["src/**"], true],
      ["a directory and a directory below it", ["src/**"], ["src/deep/**"], true],
      ["a directory below and the directory above", ["src/deep/**"], ["src/**"], true],
      ["two identical directories", ["src/**"], ["src/**"], true],
      ["a directory and the file named like it", ["src/**"], ["src"], true],
      ["sibling files", ["src/a.ts"], ["src/b.ts"], false],
      ["a directory and a sibling with the same prefix", ["src/a/**"], ["src/ab/x.ts"], false],
      ["a directory and a file that starts with its name", ["src/a/**"], ["src/a.ts"], false],
      ["two different directories", ["src/**"], ["docs/**"], false],
      ["a file and a directory elsewhere", ["src/a.ts"], ["docs/**"], false],
    ];
    for (const [name, first, second, conflict] of overlaps) {
      it(`${conflict ? "denies" : "allows"} ${name}`, async () => {
        const resolveWrites = (writes) => writes.map((entry) => (typeof entry === "function" ? entry() : entry));
        launch({ id: "n1", writes: resolveWrites(first) });
        const { result } = attempt({ id: "n2", writes: resolveWrites(second) });
        assert.equal(verdictOf(result), conflict ? "deny" : "allow");
      });
    }

    it("resolves relative writes against the repository root, not the launch cwd", async () => {
      launch({ id: "n1", writes: ["src/a.ts"] }, { launchCwd: cwd });
      assert.equal(verdictOf(attempt({ id: "n2", writes: [join(repo, "src/a.ts")] }, { launchCwd: repo }).result), "deny");
      assert.equal(verdictOf(attempt({ id: "n3", writes: ["src/a.ts"] }, { launchCwd: join(repo, "sub") }).result), "deny");
      assert.equal(attempt({ id: "n4", writes: [join(repo, "sub/src/a.ts")] }, { launchCwd: repo }).result, null);
    });

    it("uses the recorded root of each running node", async () => {
      const other = realpathSync(mkdtempSync(join(tmpdir(), "hooks-repo-")));
      mkdirSync(join(other, ".git"));
      try {
        launch({ id: "n1", writes: ["src/a.ts"] }, { launchCwd: other });
        allowed({ id: "n2", writes: ["src/a.ts"] }, { launchCwd: repo });
        assert.equal(verdictOf(attempt({ id: "n3", writes: ["src/a.ts"] }, { launchCwd: other }).result), "deny");
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });

    it("falls back to the cwd when there is no repository", async () => {
      const plain = realpathSync(mkdtempSync(join(tmpdir(), "hooks-plain-")));
      try {
        launch({ id: "n1", writes: ["a.ts"] }, { launchCwd: plain });
        assert.equal(verdictOf(attempt({ id: "n2", writes: [join(plain, "a.ts")] }, { launchCwd: plain }).result), "deny");
      } finally {
        rmSync(plain, { recursive: true, force: true });
      }
    });

    it("sees through a symlinked directory", async () => {
      mkdirSync(join(repo, "real"));
      symlinkSync(join(repo, "real"), join(repo, "alias"));
      launch({ id: "n1", writes: ["real/a.ts"] });
      assert.equal(verdictOf(attempt({ id: "n2", writes: ["alias/a.ts"] }).result), "deny");
    });

    it("does not record a denied launch", async () => {
      launch({ id: "n1", writes: ["src/a.ts"] });
      blocked({ id: "n2", writes: ["src/a.ts"] });
      const launches = readJsonl(sessionStatePath({ session_id: "s1" }, "delegation.jsonl", stateDir)).filter((record) => record.kind === "launch");
      assert.deepEqual(launches.map((record) => record.id), ["n1"]);
      assert.equal(launches[0].root, repo);
    });

    it("keeps running workers per session", async () => {
      launch({ id: "n1", writes: ["src/a.ts"] });
      const input = launchInput("worker", requestPrompt(workerNode({ id: "n2", writes: ["src/a.ts"] })), { session_id: "s2", cwd });
      assert.equal(run(input), null);
    });
  });

  describe("worker edits outside writes", () => {
    let repo;
    let cwd;
    let projectDir;
    let scratch;
    let counter;

    beforeEach(() => {
      repo = realpathSync(mkdtempSync(join(tmpdir(), "hooks-repo-")));
      mkdirSync(join(repo, ".git"));
      mkdirSync(join(repo, "sub"));
      cwd = join(repo, "sub");
      projectDir = join(repo, "projects", "p");
      scratch = join(repo, "scratch");
      mkdirSync(projectDir, { recursive: true });
      counter = 0;
    });

    afterEach(() => {
      rmSync(repo, { recursive: true, force: true });
    });

    const transcriptFile = (agentId) => join(projectDir, "s1", "subagents", `agent-${agentId}.jsonl`);
    function writeTranscript(agentId, firstLine, extraLines = []) {
      mkdirSync(dirname(transcriptFile(agentId)), { recursive: true });
      writeFileSync(transcriptFile(agentId), [firstLine, ...extraLines].map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n");
    }
    const userLine = (content) => ({ type: "user", message: { role: "user", content } });
    const editInput = (tool, agentId, path, extra = {}) => ({
      session_id: "s1",
      hook_event_name: "PreToolUse",
      tool_name: tool,
      agent_id: agentId,
      agent_type: "worker",
      cwd,
      transcript_path: join(projectDir, "s1.jsonl"),
      scratchpad_dir: scratch,
      tool_input: tool === "NotebookEdit" ? { notebook_path: path, new_source: "x" } : { file_path: path, content: "x" },
      ...extra,
    });
    const edit = (tool, agentId, path, extra) => run(editInput(tool, agentId, path, extra));
    const inRepo = (path) => join(repo, path);

    // Launch a background worker for `node` and deliver its bind, so the bind path finds it.
    function bindWorker(node, agentId) {
      counter += 1;
      const toolUseId = `t${counter}`;
      assert.equal(run(launchInput("worker", requestPrompt(workerNode(node)), { tool_use_id: toolUseId, cwd })), null);
      run({
        session_id: "s1",
        hook_event_name: "PostToolUse",
        tool_name: "Agent",
        tool_use_id: toolUseId,
        tool_input: { subagent_type: "worker", prompt: "x" },
        tool_response: { status: "async_launched", agentId },
      });
    }

    describe("node from the bind", () => {
      it("allows an edit inside writes and denies one outside, naming the node and its writes", async () => {
        bindWorker({ id: "n7", writes: ["src/a.ts", "docs/**"] }, "wb1");
        assert.equal(edit("Write", "wb1", inRepo("src/a.ts")), null);
        assert.equal(edit("Edit", "wb1", inRepo("docs/deep/x.md")), null);
        const result = edit("Edit", "wb1", inRepo("src/b.ts"));
        assert.equal(verdictOf(result), "deny");
        const reason = reasonOf(result);
        assert.ok(reason.includes("n7") && reason.includes("writes 밖"), reason);
        assert.ok(reason.includes(inRepo("src/b.ts")), reason);
        assert.ok(reason.includes("보고에 적어 메인이 판단"), reason);
        assert.ok(reason.includes('"src/a.ts"') && reason.includes('"docs/**"'), reason);
      });

      it("matches relative file paths against the cwd and relative writes against the repository root", async () => {
        bindWorker({ id: "n7", writes: ["sub/a.ts"] }, "wb1");
        assert.equal(edit("Write", "wb1", "a.ts"), null);
        assert.equal(verdictOf(edit("Write", "wb1", "../a.ts")), "deny");
      });

      it("prefers the bind over a different node in the transcript", async () => {
        bindWorker({ id: "n7", writes: ["src/a.ts"] }, "wb1");
        writeTranscript("wb1", userLine(requestPrompt(workerNode({ id: "n8", writes: ["src/b.ts"] }))));
        assert.equal(edit("Write", "wb1", inRepo("src/a.ts")), null);
        assert.equal(verdictOf(edit("Write", "wb1", inRepo("src/b.ts"))), "deny");
      });

      it("takes the launch of the worker the agent was bound to, not the latest launch", async () => {
        bindWorker({ id: "n7", writes: ["src/a.ts"] }, "wb1");
        bindWorker({ id: "n8", writes: ["src/b.ts"] }, "wb2");
        assert.equal(verdictOf(edit("Write", "wb1", inRepo("src/b.ts"))), "deny");
        assert.equal(edit("Write", "wb2", inRepo("src/b.ts")), null);
      });
    });

    describe("node from the transcript", () => {
      it("reads the node from the first line when the worker is not bound yet (foreground)", async () => {
        writeTranscript("wf1", userLine(requestPrompt(workerNode({ id: "n5", writes: ["src/**"] }), "본문")));
        assert.equal(edit("Write", "wf1", inRepo("src/deep/a.ts")), null);
        const result = edit("Write", "wf1", inRepo("docs/a.md"));
        assert.equal(verdictOf(result), "deny");
        assert.ok(reasonOf(result).includes("n5"));
      });

      it("reads content given as text parts", async () => {
        writeTranscript("wf1", userLine([{ type: "text", text: requestPrompt(workerNode({ writes: ["src/a.ts"] })) }]));
        assert.equal(verdictOf(edit("Write", "wf1", inRepo("src/b.ts"))), "deny");
      });

      it("reads a request wrapped in a ``` fence", async () => {
        writeTranscript("wf1", userLine(`\`\`\`json\n${requestPrompt(workerNode({ writes: ["src/a.ts"] }))}\n\`\`\``));
        assert.equal(verdictOf(edit("Write", "wf1", inRepo("src/b.ts"))), "deny");
      });

      it("does not read a prompt with text around the request", async () => {
        writeTranscript("wf1", userLine(`설명\n${requestPrompt(workerNode({ writes: ["src/a.ts"] }))}`));
        assert.equal(edit("Write", "wf1", inRepo("src/b.ts")), null);
      });

      it("prefers agent_transcript_path when the input has one", async () => {
        const elsewhere = join(repo, "elsewhere.jsonl");
        writeFileSync(elsewhere, `${JSON.stringify(userLine(requestPrompt(workerNode({ writes: ["src/z.ts"] }))))}\n`);
        assert.equal(edit("Write", "wf1", inRepo("src/z.ts"), { agent_transcript_path: elsewhere }), null);
        assert.equal(verdictOf(edit("Write", "wf1", inRepo("src/a.ts"), { agent_transcript_path: elsewhere })), "deny");
      });

      it("reads a first line longer than one read chunk", async () => {
        const body = "x".repeat(200 * 1024);
        writeTranscript("wf1", userLine(requestPrompt(workerNode({ writes: ["src/a.ts"] }), body)), [userLine("second")]);
        assert.equal(edit("Write", "wf1", inRepo("src/a.ts")), null);
        assert.equal(verdictOf(edit("Write", "wf1", inRepo("src/b.ts"))), "deny");
      });
    });

    describe("agents started with the earlier plan-node block format", () => {
      const fenced = (node) => `\`\`\`plan-node\n${JSON.stringify(node)}\n\`\`\`\n\n본문`;

      it("judges a bound worker by its launch record, whatever its transcript starts with", async () => {
        bindWorker({ id: "n7", writes: ["src/a.ts"] }, "wb1");
        writeTranscript("wb1", userLine(fenced(workerNode({ id: "n7", writes: ["src/a.ts"] }))));
        assert.equal(edit("Write", "wb1", inRepo("src/a.ts")), null);
        assert.equal(verdictOf(edit("Write", "wb1", inRepo("src/b.ts"))), "deny");
      });

      it("judges a worker bound to a launch record without a stored request", async () => {
        const legacyLaunch = {
          kind: "launch",
          ts: Date.now(),
          toolUseId: "old1",
          agentType: "worker",
          plan: "p0",
          id: "old",
          verifies: null,
          writes: ["src/a.ts"],
          exclusive: false,
          root: repo,
        };
        appendJsonl(sessionStatePath({ session_id: "s1" }, "delegation.jsonl", stateDir), legacyLaunch);
        appendJsonl(sessionStatePath({ session_id: "s1" }, "delegation.jsonl", stateDir), { kind: "bind", ts: Date.now(), toolUseId: "old1", agentId: "wold", status: "async_launched" });
        assert.equal(edit("Write", "wold", inRepo("src/a.ts")), null);
        const result = edit("Write", "wold", inRepo("src/b.ts"));
        assert.equal(verdictOf(result), "deny");
        assert.ok(reasonOf(result).includes("old"), reasonOf(result));
      });

      it("passes an unbound worker whose transcript starts with a block (no request to enforce)", async () => {
        writeTranscript("wf1", userLine(fenced(workerNode({ writes: ["src/a.ts"] }))));
        assert.equal(edit("Write", "wf1", inRepo("src/b.ts")), null);
      });
    });

    describe("fail-open", () => {
      it("passes when neither a bind nor a transcript exists", async () => {
        assert.equal(edit("Write", "nobody", inRepo("anything.txt")), null);
      });

      it("passes when the transcript starts without a node block", async () => {
        writeTranscript("wf1", userLine("파일을 고쳐라"));
        assert.equal(edit("Write", "wf1", inRepo("anything.txt")), null);
      });

      it("passes when the first transcript line is not JSON or has no message", async () => {
        writeTranscript("wf1", "{not json");
        assert.equal(edit("Write", "wf1", inRepo("a.txt")), null);
        writeTranscript("wf2", { type: "summary" });
        assert.equal(edit("Write", "wf2", inRepo("a.txt")), null);
      });

      it("passes when the node block has no usable writes", async () => {
        writeTranscript("wf1", userLine(requestPrompt({ plan: "p1", id: "n1" })));
        assert.equal(edit("Write", "wf1", inRepo("a.txt")), null);
      });

      it("passes when there is no transcript_path to compute from", async () => {
        assert.equal(edit("Write", "wf1", inRepo("a.txt"), { transcript_path: undefined }), null);
      });
    });

    describe("exclusive node without writes", () => {
      it("denies every edit, from the transcript", async () => {
        writeTranscript("wx1", userLine(requestPrompt(workerNode({ id: "x1", writes: [], exclusive: true }))));
        const result = edit("Write", "wx1", inRepo("src/a.ts"));
        assert.equal(verdictOf(result), "deny");
        assert.ok(reasonOf(result).includes("x1") && reasonOf(result).includes("exclusive"), reasonOf(result));
        assert.equal(verdictOf(edit("Edit", "wx1", inRepo("any/other.txt"))), "deny");
      });

      it("denies every edit, from the bind", async () => {
        bindWorker({ id: "x1", writes: [], exclusive: true }, "wx2");
        assert.equal(verdictOf(edit("Write", "wx2", inRepo("src/a.ts"))), "deny");
      });

      it("still restricts an exclusive node that has writes to them", async () => {
        bindWorker({ id: "x2", writes: ["src/a.ts"], exclusive: true }, "wx3");
        assert.equal(edit("Write", "wx3", inRepo("src/a.ts")), null);
        assert.equal(verdictOf(edit("Write", "wx3", inRepo("src/b.ts"))), "deny");
      });
    });

    describe("tools", () => {
      it("checks MultiEdit by file_path", async () => {
        bindWorker({ id: "n7", writes: ["src/a.ts"] }, "wb1");
        assert.equal(edit("MultiEdit", "wb1", inRepo("src/a.ts")), null);
        assert.equal(verdictOf(edit("MultiEdit", "wb1", inRepo("src/b.ts"))), "deny");
      });

      it("checks NotebookEdit by notebook_path", async () => {
        bindWorker({ id: "n7", writes: ["nb/a.ipynb"] }, "wb1");
        assert.equal(edit("NotebookEdit", "wb1", inRepo("nb/a.ipynb")), null);
        assert.equal(verdictOf(edit("NotebookEdit", "wb1", inRepo("nb/b.ipynb"))), "deny");
      });

      it("passes an edit without a target path", async () => {
        bindWorker({ id: "n7", writes: ["src/a.ts"] }, "wb1");
        assert.equal(run({ ...editInput("Write", "wb1", inRepo("x")), tool_input: {} }), null);
      });

      it("ignores other tools", async () => {
        bindWorker({ id: "n7", writes: ["src/a.ts"] }, "wb1");
        assert.equal(run({ ...editInput("Write", "wb1", inRepo("src/b.ts")), tool_name: "Read" }), null);
      });
    });

    describe("who is checked", () => {
      beforeEach(() => {
        bindWorker({ id: "n7", writes: ["src/a.ts"] }, "wb1");
      });

      it("passes calls whose agent_type is not worker", async () => {
        for (const agentType of ["reviewer", "researcher", "general-purpose", undefined]) {
          assert.equal(edit("Write", "wb1", inRepo("src/b.ts"), { agent_type: agentType }), null, String(agentType));
        }
      });

      it("passes the main conversation (no agent_id)", async () => {
        assert.equal(edit("Write", undefined, inRepo("src/b.ts"), { agent_type: undefined }), null);
        assert.equal(edit("Write", undefined, inRepo("src/b.ts")), null);
      });

      it("checks only PreToolUse events", async () => {
        assert.equal(run({ ...editInput("Write", "wb1", inRepo("src/b.ts")), hook_event_name: "PostToolUse" }), null);
      });
    });

    describe("paths", () => {
      it("allows the scratchpad for any worker node", async () => {
        bindWorker({ id: "n7", writes: ["src/a.ts"] }, "wb1");
        assert.equal(edit("Write", "wb1", join(scratch, "tmp", "note.txt")), null);
        assert.equal(verdictOf(edit("Write", "wb1", `${scratch}-other/x`)), "deny");
        writeTranscript("wx1", userLine(requestPrompt(workerNode({ id: "x1", writes: [], exclusive: true }))));
        assert.equal(edit("Write", "wx1", join(scratch, "note.txt")), null);
      });

      it("treats a path through a symlink as the file it points to", async () => {
        mkdirSync(join(repo, "real"));
        symlinkSync(join(repo, "real"), join(repo, "alias"));
        bindWorker({ id: "n7", writes: ["real/**"] }, "wb1");
        assert.equal(edit("Write", "wb1", join(repo, "alias", "new.ts")), null);
        assert.equal(verdictOf(edit("Write", "wb1", join(repo, "alias2", "new.ts"))), "deny");
      });

      it("does not let .. leave the allowed directory", async () => {
        bindWorker({ id: "n7", writes: ["src/**"] }, "wb1");
        assert.equal(verdictOf(edit("Write", "wb1", inRepo("src/../docs/a.md"))), "deny");
      });

      it("allows absolute writes", async () => {
        bindWorker({ id: "n7", writes: [inRepo("src/a.ts")] }, "wb1");
        assert.equal(edit("Write", "wb1", inRepo("src/a.ts")), null);
      });
    });
  });
});

describe("project-tools session state", () => {
  let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hooks-state-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("appends and reads JSONL records, skipping malformed lines", () => {
    const path = sessionStatePath({ session_id: "../s 1" }, "x.jsonl", dir);
    assert.ok(path.startsWith(dir));
    appendJsonl(path, { a: 1 });
    appendFileSync(path, "{broken\n");
    appendJsonl(path, { a: 2 });
    assert.deepEqual(readJsonl(path), [{ a: 1 }, { a: 2 }]);
    assert.deepEqual(readJsonl(join(dir, "missing")), []);
  });

  it("finds the repository root from cwd, or falls back to cwd", () => {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "a", "b"), { recursive: true });
    assert.equal(findRepoRoot(join(repo, "a", "b")), repo);
    mkdirSync(join(dir, "plain"), { recursive: true });
    assert.equal(findRepoRoot(join(dir, "plain")), join(dir, "plain"));
  });

  it("normalizes the agent key", () => {
    assert.equal(agentKeyOf({ agent_id: "agent-abc" }), "abc");
    assert.equal(agentKeyOf({ agent_id: "abc" }), "abc");
    assert.equal(agentKeyOf({ agent_id: "../x/y" }), "___x_y");
    assert.equal(agentKeyOf({}), "main");
  });
});

describe("readonly-bash", () => {
  const run = (command, agentType = "researcher") =>
    decisionOf(readonly({ tool_name: "Bash", agent_type: agentType, tool_input: { command } }));
  const tmp = tmpdir();

  const allowed = [
    "ls -la",
    "git log --oneline -5",
    "git -C /repo diff HEAD~1 -- src",
    "git --no-pager show HEAD:README.md",
    "git blame -L 1,5 file.txt",
    "git status --short",
    "git grep -n foo -- '*.mjs'",
    "git ls-files",
    "git rev-parse --show-toplevel",
    "git cat-file -p HEAD",
    "git branch",
    "git branch -a",
    "git branch -vv --contains abc123",
    "git branch --list 'feature/*'",
    "git remote -v",
    "gh issue view 12 --repo a/b",
    "gh issue list --label bug",
    "gh pr view 3 --json title",
    "gh pr diff 3",
    "gh pr checks 3",
    "gh pr list --state open",
    "gh search issues foo",
    "gh repo view a/b",
    "gh release list",
    "gh run list -w ci.yml",
    "gh run view 123 --log",
    "gh api repos/a/b/issues --jq '.[].title'",
    "gh api repos/a/b/issues -H 'Accept: application/json'",
    "gh api repos/a/b/issues --paginate",
    `git clone https://github.com/a/b.git ${join(tmp, "clone-x")}`,
    "git clone --depth 1 https://github.com/a/b.git /private/tmp/b",
    "git clone --depth=1 -b main https://github.com/a/b.git /tmp/b",
    "git clone https://github.com/a/b.git $TMPDIR/b",
    'git clone https://github.com/a/b.git "${TMPDIR}/b"',
    "gh repo clone a/b /tmp/b",
    "rg -n --glob '*.mjs' foo src",
    "grep -rn 'a;b' .",
    "jq '.a | .b' file.json",
    "cat file | head -20 | wc -l",
    "tail -n 5 log.txt",
    "find . -name '*.mjs' -type f",
    "find . -name '*.md' | sort | uniq -c",
    "tree -L 2",
    "stat file",
    "file x",
    "which node",
    "pwd",
    "echo hello",
    "echo hi 2>&1",
    "ls missing 2>/dev/null",
    "ls missing >/dev/null 2>&1",
    "ls &> /dev/null",
    "cat < file.txt",
    "sort file | uniq",
    "uniq -f 1 file",
    "cut -d, -f1 data.csv",
    "tr a-z A-Z",
    "diff a b",
    "realpath .",
    "dirname /a/b",
    "basename /a/b",
    "date +%s",
    "date -u",
    "sed -n '10,20p' file",
    "sed 's/a/b/g' file",
    "sed -e 's/a/b/' -e '/x/d' file",
    "sed -n '/start/,/end/p' file",
    "sed '$d' file",
    "sed --expression='1!G;h;$!d' file",
    "ls; pwd && git status || echo no",
    "ls\npwd",
    "node --version",
    "git --version",
    "gh --help",
    "rg -h",
    "mise version",
    "help ls",
    "cd /repo && git status",
    "nl -ba file",
    "du -sh dir",
    "printf '%s\\n' x",
    "test -f x && echo yes",
    "[ -d src ] && ls src",
    "readlink -f link",
    "uname -a",
    "type rg",
    "command -v rg",
    "command -V rg",
    "ps aux",
    "shasum -a 256 file",
    "sha256sum file",
    "md5 file",
    "mise which node",
    "mise ls",
    "mise current",
    "mise where node",
    "awk '{print $1}' file",
    "awk -F, '{print $2}' file",
    "awk -v n=1 '$1 == n' file",
    "nix --version",
    "nix eval --help",
    "nix eval --read-only --no-write-lock-file .#packages.aarch64-darwin.x.name",
    "nix --extra-experimental-features 'nix-command flakes' eval --read-only --no-update-lock-file --raw .#x",
    "nix flake show --no-write-lock-file",
    "nix flake metadata --no-update-lock-file",
    "nix path-info --no-write-lock-file nixpkgs#hello",
    "nix search --no-write-lock-file nixpkgs hello",
    "gh api graphql -f query='{ viewer { login } }'",
    "gh api graphql -F query='query { viewer { login } }' --jq .data",
    "sed -n '/x/{p}' file",
    "sed '2{s/a/b/;p}' file",
    "sed '/x/{n;d}' file",
    "gh version",
    "git version",
    "nix eval --help",
    "make --help",
  ];
  for (const command of allowed) {
    it(`allows: ${JSON.stringify(command)}`, () => {
      assert.equal(run(command), "allow");
    });
  }

  const denied = [
    ["git log --output=/tmp/x", "git --output"],
    ["git log --output /tmp/x", "git --output without ="],
    ["git diff --ext-diff", "git --ext-diff"],
    ["git -c core.pager=sh log", "git -c"],
    ["git --exec-path=/x log", "git --exec-path"],
    ["git grep -Osh foo", "git grep -O"],
    ["git commit -m x", "git commit"],
    ["git push", "git push"],
    ["git checkout main", "git checkout"],
    ["git branch newbranch", "branch create"],
    ["git branch -D old", "branch delete"],
    ["git branch -m a b", "branch rename"],
    ["git remote add x url", "remote add"],
    ["git clone https://github.com/a/b.git", "clone without a path"],
    ["git clone https://github.com/a/b.git ~/x", "clone into home"],
    ["git clone https://github.com/a/b.git /Users/someone/x", "clone into a user folder"],
    ["git clone https://github.com/a/b.git relative/dir", "clone to a relative path"],
    ["git clone https://github.com/a/b.git /tmp/../etc/x", "clone path escaping with .."],
    ["git clone https://github.com/a/b.git /tmp", "clone onto the tmp root itself"],
    ["git clone https://github.com/a/b.git /tmpfoo/x", "clone into a sibling prefix"],
    ["git clone -c core.sshCommand=x https://github.com/a/b.git /tmp/b", "clone -c"],
    ["git clone --upload-pack=x https://github.com/a/b.git /tmp/b", "clone --upload-pack"],
    ["git clone ext::sh /tmp/b", "ext transport"],
    ["gh repo clone a/b", "gh clone without a path"],
    ["gh repo clone a/b ~/b", "gh clone into home"],
    ["gh repo clone a/b /tmp/b -- -c x=y", "gh clone with git flags"],
    ["gh api -X POST repos/a/b/issues", "gh api -X"],
    ["gh api -XPOST repos/a/b/issues", "gh api -XPOST"],
    ["gh api --method DELETE repos/a/b", "gh api --method"],
    ["gh api --method=GET repos/a/b", "gh api --method="],
    ["gh api repos/a/b/issues -f title=x", "gh api -f"],
    ["gh api repos/a/b/issues -F n=1", "gh api -F"],
    ["gh api repos/a/b/issues --field n=1", "gh api --field"],
    ["gh api repos/a/b/issues --raw-field a=b", "gh api --raw-field"],
    ["gh api repos/a/b/issues --input body.json", "gh api --input"],
    ["gh pr merge 1", "gh pr merge"],
    ["gh pr create", "gh pr create"],
    ["gh pr view 1 --web", "gh --web"],
    ["gh issue view 1 -w", "gh -w on issue"],
    ["gh issue comment 1 -b x", "gh issue comment"],
    ["gh repo delete a/b", "gh repo delete"],
    ["gh auth status", "gh auth"],
    ["rg --pre sh x", "rg --pre"],
    ["rg --pre=sh x", "rg --pre="],
    ["rg --pre-glob '*.gz' x", "rg --pre-glob"],
    ["rg -z x", "rg -z"],
    ["echo x > f", "write redirect"],
    ["echo x >> f", "append redirect"],
    ["echo x >f", "attached redirect"],
    ["echo x 1> f", "fd redirect"],
    ["echo x &> f", "&> redirect"],
    ["echo x >| f", "clobber redirect"],
    ["echo x >&f", "dup to a file"],
    ["cat a > /dev/tty", "redirect to a device other than null"],
    ["cat <<EOF", "heredoc"],
    ["cat <<< hi", "here-string"],
    ["cat $(echo f)", "command substitution"],
    ['cat "$(echo f)"', "substitution in double quotes"],
    ["`id`", "backticks"],
    ['echo "`id`"', "backticks in double quotes"],
    ["cat <(echo f)", "process substitution"],
    ["echo $'a'", "ANSI-C quote"],
    ["(ls)", "subshell"],
    ["eval ls", "eval"],
    ["exec ls", "exec"],
    ["source x.sh", "source"],
    [". x.sh", "dot"],
    ["bash -c ls", "bash -c"],
    ["sh -c 'ls'", "sh -c"],
    ["zsh -c ls", "zsh -c"],
    ["env ls", "env wrapper"],
    ["env FOO=1 ls", "env with assignment"],
    ["FOO=1 ls", "assignment prefix"],
    ["FOO=$(id) ls", "assignment with substitution"],
    ["xargs rm", "xargs"],
    ["ls | xargs rm", "piped xargs"],
    ["ls | tee out.txt", "tee"],
    ["find . -delete", "find -delete"],
    ["find . -exec rm {} ;", "find -exec"],
    ["find . -execdir rm {} +", "find -execdir"],
    ["find . -ok rm {} ;", "find -ok"],
    ["find . -fprint out.txt", "find -fprint"],
    ["find . -fls out.txt", "find -fls"],
    ["sed -i s/a/b/ f", "sed -i"],
    ["sed -i'' s/a/b/ f", "sed -i attached"],
    ["sed -ni 's/a/b/p' f", "sed -ni"],
    ["sed --in-place s/a/b/ f", "sed --in-place"],
    ["sed -f script.sed f", "sed -f"],
    ["sed 's/a/b/w out.txt' f", "sed s///w"],
    ["sed 's/a/b/e' f", "sed s///e"],
    ["sed -n '1p;w out.txt' f", "sed w command"],
    ["sed '1e echo hi' f", "sed e command"],
    ["sed '/x/w out' f", "sed address w"],
    ["sort -o f f", "sort -o"],
    ["sort --output=f f", "sort --output"],
    ["sort -uo f f", "sort cluster with o"],
    ["tree -o out.txt", "tree -o"],
    ["file -C -m x", "file -C"],
    ["uniq in out", "uniq output file"],
    ["date -s 12:00", "date -s"],
    ["date 110812002026", "date set form"],
    ["rm -rf x", "rm"],
    ["mv a b", "mv"],
    ["cp a b", "cp"],
    ["touch f", "touch"],
    ["mkdir d", "mkdir"],
    ["curl https://example.com", "curl"],
    ["node script.js", "node script"],
    ["npm install", "npm"],
    ["nix build .#x", "nix"],
    ["mise run x", "mise"],
    ["python3 -c 1", "python"],
    ["/bin/ls", "path to a command"],
    ["./run.sh", "relative command"],
    ["ls && rm x", "second command denied"],
    ["ls | rm x", "piped rm"],
    ["ls; rm x", "semicolon rm"],
    ["ls\nrm x", "newline rm"],
    ["ls & rm x", "background rm"],
    ["ls # ; rm x", "rm after a comment marker"],
    ['ls "unterminated', "unbalanced double quote"],
    ["ls 'unterminated", "unbalanced single quote"],
    ["echo x >", "redirect without a target"],
    ["gh api graphql -f query='mutation { addStar }'", "graphql mutation"],
    ["gh api graphql -f query='MUTATION { x }'", "graphql mutation in other case"],
    ["gh api graphql -f query='{ a }' -f owner=x", "graphql with a second field"],
    ["gh api graphql -f owner=x", "graphql without query"],
    ["gh api graphql -f query=@q.graphql", "graphql query from a file"],
    ["gh api graphql --input q.json", "graphql --input"],
    ["gh api repos/a/b/issues -f query='{ a }'", "query field on a REST endpoint"],
    ["gh api repos/a/b -H 'X-HTTP-Method-Override: DELETE'", "method override header"],
    ["gh api repos/a/b/issues -Ftitle=x", "gh api attached -F"],
    ["gh api repos/a/b/issues -fx=1", "gh api attached -f"],
    ["gh api repos/a/b/issues --raw-f title=x", "gh api abbreviated --raw-field"],
    ["gh api repos/a/b/issues --fiel title=x", "gh api abbreviated --field"],
    ["gh api repos/a/b --meth DELETE", "gh api abbreviated --method"],
    ["sort --compress-prog=sh f", "sort abbreviated --compress-program"],
    ["sort --outp=f f", "sort abbreviated --output"],
    ["git diff --ou=/tmp/x", "git abbreviated --output"],
    ["git cat-file --filters HEAD:x", "git --filters"],
    ["tree -Rao out", "tree -o in a cluster"],
    ["gh pr diff 1 -w", "gh -w on pr"],
    ["printf -v x '%s' y", "printf -v"],
    ["cd a b", "cd with two arguments"],
    ["command rm x", "command running something"],
    ["command", "bare command"],
    ["mise run build", "mise run"],
    ["mise install", "mise install"],
    ["awk 'BEGIN{system(\"rm x\")}'", "awk system"],
    ["awk '{print > \"out\"}' f", "awk output redirect"],
    ["awk '{print | \"sh\"}' f", "awk pipe"],
    ["awk 'BEGIN{\"date\" | getline x}'", "awk getline"],
    ["awk -f prog.awk f", "awk -f"],
    ["awk -i inplace '{print}' f", "awk -i"],
    ["awk", "awk without a program"],
    ["nix build .#x", "nix build"],
    ["nix run nixpkgs#hello", "nix run"],
    ["nix develop", "nix develop"],
    ["nix flake update", "nix flake update"],
    ["nix flake lock", "nix flake lock"],
    ["nix eval --read-only .#x", "nix eval without a lock guard"],
    ["nix eval --no-write-lock-file .#x", "nix eval without --read-only"],
    ["nix flake show .", "nix flake show without a lock guard"],
    ["nix eval --read-only --no-write-lock-file --write-to out .#x", "nix eval --write-to"],
    ["nix eval --read-only --no-write-lock-file --option sandbox false .#x", "nix --option"],
    ["nix-shell", "nix-shell"],
    ["sed '/x/{w out}' f", "sed w inside a group"],
    ["sed -n '/x/{p;w out\n}' f", "sed w inside a multi-line group"],
  ];
  for (const [command, label] of denied) {
    it(`denies ${label}: ${JSON.stringify(command)}`, () => {
      assert.equal(run(command), "deny");
    });
  }

  // Cases from review rounds n3r1/n3r2: [command, expected, reason].
  const regressions = [
    // Exact legitimate long options are not abbreviations of a forbidden one.
    ["git grep --text foo", "allow", "git --text is not --textconv"],
    ["git log -p --text", "allow", "git --text"],
    ["git log --filter=blob:none", "allow", "git --filter is not --filters"],
    ["git diff --textc", "deny", "abbreviation of --textconv"],
    ["git cat-file --filters HEAD:x", "deny", "git --filters"],
    // The value of a short option is not a cluster of options.
    ["date -Iseconds", "allow", "date -I with an attached format"],
    ["date -Iminutes", "allow", "date -I"],
    ["date -d 'yesterday' +%s", "allow", "date -d with a separate value"],
    ["date +%Y-%m-%dT%H:%M:%S", "allow", "date format"],
    ["date -s 12:00", "deny", "date -s"],
    ["date -us 12:00", "deny", "date -s in a cluster"],
    ["rg -g'*.zsh' foo", "allow", "rg -g glob with a z"],
    ["rg -ezsh .", "allow", "rg -e pattern with a z"],
    ["rg -e -z foo", "allow", "rg -e whose value looks like -z"],
    ["rg -nz foo", "deny", "rg -z in a cluster"],
    ["tree -L 2 -Inode_modules", "allow", "tree -I pattern with an o"],
    ["tree -Inode_modules", "allow", "tree -I"],
    ["tree -Ro out", "deny", "tree -o in a cluster"],
    ["gh api repos/o/r/pulls/1/files -q'.[].filename'", "allow", "gh api -q with an f"],
    ["gh api repos/o/r -H'Accept: application/vnd.github.diff'", "allow", "gh api -H with an f"],
    ["gh api repos/o/r -q .name", "allow", "gh api -q separate value"],
    ["gh api repos/o/r/issues -Ftitle=x", "deny", "gh api attached -F"],
    ["gh api repos/o/r/issues -fx=1", "deny", "gh api attached -f"],
    ["gh api repos/o/r -XPOST", "deny", "gh api attached -X"],
    ["gh api graphql -fquery='{viewer{login}}'", "allow", "graphql query by -f"],
    ["gh api graphql -f query='mutation{x}'", "deny", "graphql mutation"],
    ["gh api graphql -f 'query={a}' -XGET", "deny", "-X after a field"],
    ["gh issue list -lweb", "allow", "gh -l label whose value has a w"],
    ["gh issue view 1 -w", "deny", "gh -w"],
    // `version` is a subcommand only for the listed commands.
    ["make version", "deny", "make is not allowed"],
    ["touch version", "deny", "touch"],
    ["rm version", "deny", "rm"],
    ["npx version", "deny", "npx"],
    ["node version", "deny", "node"],
    ["mise version", "allow", "mise version"],
    ["command version", "deny", "command is checked"],
    ["node --version", "allow", "--version for any tool"],
    // awk: > and | only matter in print/printf.
    ["awk '$1 > 5' f", "allow", "comparison"],
    ["awk '/foo|bar/' f", "allow", "regex alternation"],
    ["awk 'NR==1 || NR==3' f", "allow", "logical or"],
    ["awk '{ if ($1 > 5) print $1 }' f", "allow", "comparison before print"],
    ["awk '{print $1, $2 || $3}' f", "allow", "|| inside print"],
    ["awk '{print \"a>b\"}' f", "allow", "> inside a string"],
    ["awk '{print $1} $2 > 3' f", "allow", "comparison after print"],
    ["awk '{print $1 > \"f\"}' f", "deny", "print redirect"],
    ["awk '{print $1 >> \"f\"}' f", "deny", "print append"],
    ["awk '{print | \"sh\"}' f", "deny", "print pipe"],
    ["awk '{printf \"%s\", $1 | \"sh\"}' f", "deny", "printf pipe"],
    ["awk 'BEGIN{print \"x\" > \"/tmp/f\"}'", "deny", "print redirect in BEGIN"],
    ["awk '{ \"date\" | getline d }'", "deny", "getline"],
    ["awk 'BEGIN{system(\"id\")}'", "deny", "system"],
    ["awk '{print $1 |& \"cmd\"}'", "deny", "coprocess"],
    ["awk '@include \"x\"'", "deny", "@include"],
    ["awk '{print \"unterminated}' f", "deny", "unreadable program"],
    // nix: flags are an allowlist.
    ["nix eval --read-only --no-write-lock-file --allow-unsafe-native-code-during-evaluation --expr 'builtins.exec [\"touch\" \"/tmp/p\"]'", "deny", "unsafe native code"],
    ["nix eval --read-only --no-write-lock-file --store /tmp/s nixpkgs#hello.name", "deny", "--store"],
    ["nix eval --read-only --no-write-lock-file --accept-flake-config github:o/r#x", "deny", "--accept-flake-config"],
    ["nix eval --read-only --no-write-lock-file --option sandbox false .#x", "deny", "--option"],
    ["nix eval --read-only --no-write-lock-file --expr '1'", "allow", "--expr"],
    ["nix eval --read-only --no-write-lock-file --impure --expr '1'", "allow", "--impure"],
    ["nix eval --read-only --no-write-lock-file --expr --store", "allow", "a flag-like expression is a value"],
    ["nix eval --read-only --no-write-lock-file --json --apply builtins.attrNames .#x", "allow", "--json --apply"],
    ["nix eval --read-only --no-write-lock-file -f default.nix hello", "allow", "-f file"],
    ["nix eval --read-only --no-write-lock-file --file default.nix hello", "allow", "--file"],
    ["nix eval --read-only --no-write-lock-file --arg x 1 --argstr y z .#x", "allow", "--arg --argstr"],
    ["nix eval --read-only --no-write-lock-file -I nixpkgs=/x .#x", "deny", "-I"],
    ["nix flake show --no-write-lock-file github:o/r", "allow", "flake show"],
    ["nix flake show --no-write-lock-file --all-systems --legacy .", "allow", "flake show options"],
    ["nix flake show .", "deny", "flake show without a lock guard"],
    ["nix flake info --no-write-lock-file", "allow", "flake info"],
    ["nix flake info", "deny", "flake info without a lock guard"],
    ["nix flake metadata --no-update-lock-file --json", "allow", "flake metadata"],
    ["nix path-info --no-write-lock-file nixpkgs#hello", "allow", "path-info"],
    ["nix path-info --no-write-lock-file -S --json-format 1 nixpkgs#hello", "allow", "path-info options"],
    ["nix search --no-write-lock-file nixpkgs hello", "allow", "search"],
    ["nix search --no-write-lock-file --json nixpkgs hello -e x", "allow", "search options"],
    ["nix build --no-write-lock-file .#x", "deny", "build"],
    ["nix --extra-experimental-features 'nix-command flakes' eval --read-only --no-write-lock-file .#x", "allow", "experimental features"],
    ["nix eval --no-write-lock-file .#x", "deny", "eval without --read-only"],
    ["nix --version", "allow", "version"],
    ["nix eval --help", "allow", "help"],
    ["nix eval --store /tmp/s --help", "deny", "a forbidden flag next to --help"],
    // Other cases from the review.
    ["sed -n '/x/{p;q}' f", "allow", "sed group with q"],
    ["sed -n '1{p}' f", "allow", "sed group"],
    ["gh api graphql -f query='query{viewer{login}}' -f owner=o", "deny", "graphql with a second field"],
    ["gh api graphql -F query=@q.graphql", "deny", "graphql query from a file"],
    ["gh api graphql --raw-field query='{a}' --method POST", "deny", "graphql --method"],
    ["mise ls", "allow", "mise ls"],
    ["mise use node@20", "deny", "mise use"],
    ["mise exec -- ls", "deny", "mise exec"],
    ["cd /tmp", "allow", "cd"],
    ["cd a b", "deny", "cd with two arguments"],
    ["printf -v x '%s' y", "deny", "printf -v"],
    ["test -f x -a -w x", "allow", "test"],
    ["ps -ef", "allow", "ps"],
    ["command -v rm; rm x", "deny", "rm after command -v"],
    ["awk -f prog.awk f", "deny", "awk -f"],
    ["awk -e 'BEGIN{}' f", "deny", "awk -e"],
  ];
  for (const [command, expected, label] of regressions) {
    it(`${expected}s ${label}: ${JSON.stringify(command)}`, () => {
      assert.equal(run(command), expected);
    });
  }

  it("names flake info in the nix refusal", () => {
    const result = readonly({ tool_name: "Bash", agent_type: "researcher", tool_input: { command: "nix build .#x" } });
    assert.ok(result.reason.includes("flake show|metadata|info"), result.reason);
  });

  it("gives the blocked command, the reason, and the delegation hint", () => {
    const result = readonly({ tool_name: "Bash", agent_type: "researcher", tool_input: { command: "git status && rm -rf x" } });
    assert.ok(result.reason.includes("`rm -rf x`"));
    assert.ok(result.reason.includes("허용 목록"));
    assert.ok(result.reason.includes("worker에 넘기게"));
  });

  it("names the actual agent type in the guidance", () => {
    const planner = readonly({ tool_name: "Bash", agent_type: "planner", tool_input: { command: "rm x" } });
    const researcher = readonly({ tool_name: "Bash", agent_type: "researcher", tool_input: { command: "rm x" } });
    assert.ok(planner.reason.startsWith("planner는 읽기 전용 명령만 쓴다"), planner.reason);
    assert.ok(researcher.reason.startsWith("researcher는 읽기 전용 명령만 쓴다"), researcher.reason);
    const lexer = readonly({ tool_name: "Bash", agent_type: "planner", tool_input: { command: "echo $(id)" } });
    assert.ok(lexer.reason.startsWith("planner는"), lexer.reason);
  });

  it("reports every blocked command", () => {
    const result = readonly({ tool_name: "Bash", agent_type: "planner", tool_input: { command: "rm a; mv b c" } });
    assert.equal(result.decision, "deny");
    assert.ok(result.reason.includes("`rm a`") && result.reason.includes("`mv b c`"));
  });

  it("restricts planner like researcher", () => {
    assert.equal(run("rm x", "planner"), "deny");
    assert.equal(run("ls", "planner"), "allow");
  });

  it("does not restrict other agents or the main conversation", () => {
    for (const agentType of ["worker", "reviewer", "general-purpose", undefined]) {
      const input = { tool_name: "Bash", agent_type: agentType, tool_input: { command: "rm -rf x > y" } };
      assert.equal(decisionOf(readonly(input)), "allow");
    }
  });

  it("ignores tools other than Bash", () => {
    assert.equal(decisionOf(readonly({ tool_name: "Read", agent_type: "researcher", tool_input: {} })), "allow");
  });
});

describe("hook invoked through a symlinked directory", () => {
  const hooksDir = fileURLToPath(new URL(".", import.meta.url));
  let tempDir;
  let linkDir;

  before(() => {
    tempDir = mkdtempSync(join(tmpdir(), "hooks-symlink-"));
    linkDir = join(tempDir, "link");
    symlinkSync(hooksDir, linkDir, "dir");
  });

  after(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function runRawThroughLink(script, input, env = {}) {
    const { stdout } = spawnSync(process.execPath, [join(linkDir, script)], {
      input: JSON.stringify(input),
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
    return stdout === "" ? null : JSON.parse(stdout);
  }

  function runThroughLink(script, input) {
    const output = runRawThroughLink(script, input);
    return output === null ? null : output.hookSpecificOutput.permissionDecision;
  }

  it("guard-dangerous still asks before git push", () => {
    const input = { tool_name: "Bash", tool_input: { command: "git push origin main" } };
    assert.equal(runThroughLink("guard-dangerous.mjs", input), "ask");
  });

  it("delegate-to-subagent still denies work tools in the main conversation", () => {
    assert.equal(runThroughLink("delegate-to-subagent.mjs", { tool_name: "Read", tool_input: {} }), "deny");
  });

  it("readonly-bash denies a write command for a researcher", () => {
    const input = { tool_name: "Bash", agent_type: "researcher", tool_input: { command: "rm -rf x" } };
    assert.equal(runThroughLink("readonly-bash.mjs", input), "deny");
  });

  it("readonly-bash prints nothing for an allowed command", () => {
    const input = { tool_name: "Bash", agent_type: "researcher", tool_input: { command: "git status" } };
    assert.equal(runRawThroughLink("readonly-bash.mjs", input), null);
  });

  it("delegation-guard denies a worker launch whose prompt is not a JSON request", () => {
    const input = {
      session_id: "s1",
      hook_event_name: "PreToolUse",
      tool_name: "Agent",
      tool_input: { subagent_type: "worker", prompt: "no block", run_in_background: true },
    };
    assert.equal(runThroughLink("delegation-guard.mjs", input), "deny");
  });

  it("report-gate records a verdict silently and delegation-guard then denies the node after three fails", () => {
    const stateDir = mkdtempSync(join(tmpdir(), "hooks-state-"));
    const env = { CLAUDE_HOOKS_STATE_DIR: stateDir };
    const block = (node) => JSON.stringify(node);
    const common = { plan: null, dependsOn: [], goal: "g", instructions: ["i"], acceptanceCriteria: ["x"] };
    const reviewer = { ...common, id: "r", agent: "reviewer", writes: [], verifies: "n1" };
    const worker = { ...common, id: "n1", agent: "worker", writes: ["a.txt"], verification: ["v"] };
    const report = JSON.stringify({
      agent: "reviewer",
      plan: null,
      id: "r",
      summary: "s",
      verifies: "n1",
      verdict: "fail",
      findings: [{ claim: "c", status: "confirmed", evidence: ["a.txt:1"] }],
    });
    try {
      for (let i = 0; i < 3; i++) {
        const launch = { session_id: "s1", hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { subagent_type: "reviewer", prompt: block(reviewer) } };
        assert.equal(runRawThroughLink("delegation-guard.mjs", launch, env), null);
        const done = {
          session_id: "s1",
          hook_event_name: "PostToolUse",
          tool_name: "SubagentHandback",
          agent_id: `r${i}`,
          agent_type: "reviewer",
          tool_input: { message: report },
        };
        // The report gate records the delivery and the verdict; the guard only reads them at the next launch.
        assert.equal(runRawThroughLink("report-gate.mjs", done, env), null);
      }
      const retry = { session_id: "s1", hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { subagent_type: "worker", prompt: block(worker), run_in_background: true } };
      assert.equal(runRawThroughLink("delegation-guard.mjs", retry, env).hookSpecificOutput.permissionDecision, "deny");
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  describe("notice-on-stop and report-gate", () => {
    let stateDir;
    let env;

    beforeEach(() => {
      stateDir = mkdtempSync(join(tmpdir(), "hooks-state-"));
      env = { CLAUDE_HOOKS_STATE_DIR: stateDir };
    });

    afterEach(() => {
      rmSync(stateDir, { recursive: true, force: true });
    });

    const handbackInput = (agent, message) => ({
      session_id: "s1",
      hook_event_name: "PreToolUse",
      tool_name: "SubagentHandback",
      tool_input: { message },
      ...agent,
    });
    const stopOf = (agent, message) => ({
      session_id: "s1",
      hook_event_name: "SubagentStop",
      last_assistant_message: message,
      ...agent,
    });

    it("notice-on-stop prints a waiting notice as Stop additionalContext once", () => {
      archiveInvalidReport({
        input: { session_id: "s1", agent_id: "agent-abc", agent_type: "worker" },
        stateDir,
        agentType: "worker",
        plan: null,
        id: "n1",
        source: "stop",
        reasons: ["status가 없다"],
        raw: "깨진 원문",
        n: 4,
        delivered: true,
      });
      const stop = { session_id: "s1", hook_event_name: "Stop", stop_hook_active: false };

      const first = runRawThroughLink("notice-on-stop.mjs", stop, env);
      const second = runRawThroughLink("notice-on-stop.mjs", stop, env);

      assert.equal(first.hookSpecificOutput.hookEventName, "Stop");
      assert.ok(first.hookSpecificOutput.additionalContext.includes("[report-gate]"));
      assert.ok(first.hookSpecificOutput.additionalContext.includes("깨진 원문"));
      assert.equal(second, null);
    });

    it("report-gate denies a worker's handback that is not JSON and blocks its SubagentStop through the link", () => {
      const denied = runRawThroughLink("report-gate.mjs", handbackInput({ agent_id: "agent-abc", agent_type: "worker" }, "NODE n1: done"), env);
      const stopped = runRawThroughLink("report-gate.mjs", stopOf({ agent_id: "agent-def", agent_type: "worker" }, "NODE n1: done"), env);

      assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
      assert.ok(denied.hookSpecificOutput.permissionDecisionReason.startsWith("보고 형식이 맞지 않는다."));
      assert.equal(stopped.decision, "block");
      assert.ok(stopped.reason.includes("형식 정의: ~/.claude/agents/worker.md의 보고 방식 절"));
    });

    it("report-gate prints nothing for an agent outside the four, at SubagentStop and SubagentHandback", () => {
      const agent = { agent_id: "agent-g1", agent_type: "general-purpose" };

      assert.equal(runRawThroughLink("report-gate.mjs", handbackInput(agent, "free text"), env), null);
      assert.equal(runRawThroughLink("report-gate.mjs", stopOf(agent, "free text"), env), null);
    });
  });
});
