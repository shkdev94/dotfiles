// Stop: hand the main conversation the [report-gate] notices still waiting (delegation-state.mjs takeNotices),
// so a notice is not lost when no Agent call follows to carry it. SubagentStop and
// PreToolUse(SubagentHandback) are report-gate.mjs's.
//
// takeNotices records noticeTaken before the output goes out, so a notice is sent once: a Stop that carries
// notices continues the conversation once (additionalContext), and the next Stop finds none and outputs null,
// even when stop_hook_active is true. Nothing waiting means no output, so there is no loop; Claude Code's cap
// of consecutive Stop continuations is a further safety net. A failure of takeNotices must not fail the Stop
// hook, so it counts as no notices.
import { takeNotices } from "./delegation-state.mjs";
import { runJsonHook } from "./run-hook.mjs";

export function evaluate(input, { stateDir } = {}) {
  if (input.hook_event_name !== "Stop" || (input.agent_id !== undefined && input.agent_id !== null)) {
    return null;
  }
  let notices = [];
  try {
    notices = takeNotices(input, stateDir);
  } catch {
    // Notices are best effort here.
  }
  if (notices.length === 0) {
    return null;
  }
  return { hookSpecificOutput: { hookEventName: "Stop", additionalContext: notices.join("\n") } };
}

runJsonHook((input) => evaluate(input), import.meta.url);
