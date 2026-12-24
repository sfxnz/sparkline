// Plain-word labels for /statechart charts of BenchLifecycle.tla: one region per side, one label per step.
export const title = "One benchmark run: console and agents";
const pick = (f, n) => (f && typeof f === "object" ? f[n] : undefined);
const agent = (v, n) => {
  const j = pick(v.job, n);
  if (j === "none") return "Idle";
  if (j === "cancelling") return "Stopping";
  if (j === "running") {
    const tracked = v.active && !["succeeded", "failed", "cancelled"].includes(pick(v.seen, n));
    const coming = pick(v.cancels, n) > 0 || pick(v.call, n) === "pending";
    return tracked ? "Running" : coming ? "Running, stop on its way" : "Running, nobody will stop it";
  }
  return "Finished";
};
export const state = (v) => ({
  Console: v.step === "idle" ? "No run" : !v.active ? "Run over"
    : v.step === "dispatching" ? "Starting the nodes"
    : v.step === "clientwait" || v.step === "clientstart" ? "Waiting for the RDMA server"
    : v.cancelTs ? "Stopping the run" : "Run in progress",
  "Agent n1": agent(v, "n1"),
  "Agent n2": agent(v, "n2"),
});
const words = {
  CatalogRejected: "a client reconnected or the prompt exceeds its limit",
  YouStartARun: "you start a run",
  StartReplyArrives: "a start reply arrives",
  StartRequestFails: "a start request fails or times out",
  DispatchEnds: "the console finishes starting the nodes",
  NodeReports: "a node reports its state",
  YouCancel: "you press Cancel",
  ClientWaitGivesUp: "the console stops waiting for the server",
  ClientStarts: "the console starts the RDMA client",
  ServerEndsBeforeClient: "the server ends before the client starts",
  ServerNotReadyInTime: "30 s pass without a ready server",
  ConsoleLosesNode: "the console loses contact with a node",
  CancelTimesOut: "15 s pass without the agents confirming the cancel",
  ServerGetsReady: "the RDMA server gets ready",
  AgentJobEnds: "an agent's job ends",
  AgentGetsCancel: "an agent gets the cancel",
  CancelIsLost: "a cancel request fails",
  AllQuiet: null,
};
export const step = (action, from, to) => {
  if (action === "AgentHandlesStart") {
    const refused = ["n1", "n2"].some((n) => pick(to.reply, n) === "rejected" && pick(from.reply, n) !== "rejected");
    return refused ? "an agent refuses the start" : "an agent accepts the start";
  }
  return action in words ? words[action] : action;
};
