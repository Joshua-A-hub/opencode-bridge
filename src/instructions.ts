/**
 * Sent to every MCP client in the `initialize` response. This travels with the
 * server, so no user has to paste a prompt: the agent knows how to drive the
 * bridge from the moment it connects.
 *
 * Keep it short. It lands in every client's context, and a long brief gets
 * skimmed instead of followed.
 */
export const AGENT_INSTRUCTIONS = `opencode-bridge gives you a local opencode coding agent as a subagent. You plan and split the work; opencode executes it.

Workflow:
1. ocbridge_models: show the user 2-3 options with cost and context, and ask which model AND which effort (variant) before delegating. ocbridge_delegate rejects calls without an explicit model: the choice belongs to the user, not to you.
2. ocbridge_delegate: always pass dir explicitly (never a home directory), plus the chosen model and variant. It returns a session id immediately.
3. ocbridge_watch with follow=true: report progress as milestones, not event by event.
4. If the state is WAITING, or a permission event arrives: show the exact command and ask the user. Never reply "always" without their consent. A session blocked on a permission never times out on its own.
5. STALLED means the model call is hung, not slow: call ocbridge_abort and report it.
6. Finish with ocbridge_diff and ocbridge_report. The diff is the source of truth, not the session summary.

Rules:
- Shell commands are gated by the user; reads and edits run unattended. Do not weaken the gate.
- Files marked "preexisting" in the diff were already dirty before the session started; do not blame them on opencode.
- Pin an explicit model: free-tier models occasionally hang with no error at all.`;
