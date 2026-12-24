--------------------------- MODULE BenchLifecycle ---------------------------
(***************************************************************************)
(* How the Sparkline console and its agents start and stop one benchmark  *)
(* run on two nodes.                                                        *)
(*                                                                          *)
(* Console: server/sparkline/console/bench.py (BenchManager, AgentBackend). *)
(* Agent:   server/sparkline/agent/bench/runner.py (BenchRunner, Job).      *)
(*                                                                          *)
(* Both sides are asyncio programs, so the Python between two awaits runs   *)
(* without interleaving. Each action below is one such stretch, and its     *)
(* comment names the function it comes from.                               *)
(*                                                                          *)
(* Rule checked (NoOrphan and its per-exit parts): an agent never keeps     *)
(* running a job of the run after the console has stopped tracking that     *)
(* node, unless the console has a cancel or a start reply on the way that  *)
(* will stop it.                                                            *)
(***************************************************************************)
EXTENDS Naturals

CONSTANTS
    N1, N2,               \* run.nodes[0] and run.nodes[1]
    StartReplyCanBeLost,  \* AgentBackend.start can fail AFTER the agent accepted the job:
                          \* httpx's 10 s read timeout (AgentBackend.open) while BenchRunner._start
                          \* is still in sweep() / env(fresh=True) / suite_hashes()
    CancelCanBeLost       \* AgentBackend.cancel can fail transiently (agent unreachable);
                          \* _ensure_cancel / _cancel_until_acked retries with backoff until acked

Nodes == {N1, N2}
Client == N1   \* rdma-bw-lat: `client, server = run.nodes` (_dispatch, _start_rdma_client)
Server == N2

Terminal == {"succeeded", "failed", "cancelled"}   \* bench.py TERMINAL

VARIABLES
    kind,           \* "none" before create; "together": _dispatch starts every node at once
                    \* (single-node benches, nccl-allreduce); "rdma": the server first, the client
                    \* once the server is ready
    active,         \* run.id in BenchManager.active
    step,           \* where the console's code for the run is: "idle", "dispatching" (create()
                    \* awaits _dispatch), "clientwait" (_start_rdma_client waits for the server),
                    \* "clientstart" (it awaits _start_node(client)), "loop" (the _supervise loop),
                    \* "over" (create() raised or returned with the run already finished)
    cancelTs,       \* act.cancel_ts is not None
    userCancel,     \* act.user_cancel
    dispatched,     \* n \in act.ever_dispatched (_start_node was initiated for n)
    seen,           \* run.node_states[n].status, "none" while absent
    seenReady,      \* run.node_states[Server].ready
    call,           \* the console's AgentBackend.start(n): "none", "pending", "ok", "err"
    req,            \* that POST /api/v1/bench/runs at the agent: "none", "inflight", "handled"
    reply,          \* the agent's answer to it: "none", "ok", "rejected"
    cancels,        \* deduplicated _ensure_cancel loop active for n (0 or 1)
    cancelRetried,  \* transient cancel failure observed for n (still retrying in _cancel_until_acked)
    agentCancelled, \* run_id \in BenchRunner._cancelled_pending on n (cancel arrived before/during start)
    job,            \* the agent's job for the run on n: "none", "running", "cancelling", or Terminal
    jobReady,       \* Job.state.ready on the server (the ib_write_bw port is listening)
    stoppedBy       \* history only: the console step that stopped tracking n ("-" until then)

vars == <<kind, active, step, cancelTs, userCancel, dispatched, seen, seenReady, call, req, reply,
          cancels, cancelRetried, agentCancelled, job, jobReady, stoppedBy>>

TypeOK ==
    /\ kind \in {"none", "together", "rdma"}
    /\ active \in BOOLEAN
    /\ step \in {"idle", "dispatching", "clientwait", "clientstart", "loop", "over"}
    /\ cancelTs \in BOOLEAN /\ userCancel \in BOOLEAN
    /\ dispatched \in [Nodes -> BOOLEAN]
    /\ seen \in [Nodes -> {"none", "running"} \cup Terminal]
    /\ seenReady \in BOOLEAN
    /\ call \in [Nodes -> {"none", "pending", "ok", "err"}]
    /\ req \in [Nodes -> {"none", "inflight", "handled"}]
    /\ reply \in [Nodes -> {"none", "ok", "rejected"}]
    /\ cancels \in [Nodes -> Nat]
    /\ cancelRetried \in [Nodes -> BOOLEAN]
    /\ agentCancelled \in [Nodes -> BOOLEAN]
    /\ job \in [Nodes -> {"none", "running", "cancelling"} \cup Terminal]
    /\ jobReady \in BOOLEAN
    /\ stoppedBy \in [Nodes -> STRING]

-----------------------------------------------------------------------------
(* The rule *)

\* The console still follows n for this run: the run is in self.active and n's state is not terminal.
Tracked(n) == active /\ seen[n] \notin Terminal

\* The console will still try to stop n: a cancel is on its way, or a start reply is still to come
\* (_start_node cancels a late success or ambiguous error).
WillStop(n) == cancels[n] > 0 \/ call[n] = "pending"

\* The job runs and nobody asked it to stop (a "cancelling" job is stopping already).
Orphan(n) == job[n] = "running" /\ ~Tracked(n) /\ ~WillStop(n)

NoOrphan == \A n \in Nodes : ~Orphan(n)

\* The same rule, split by the console step that stopped tracking the node, so that one known
\* break does not hide another.
NoOrphanAfter(why) == \A n \in Nodes : Orphan(n) => stoppedBy[n] # why
NoOrphan_StartFailed       == NoOrphanAfter("a start request failed")
NoOrphan_ServerNotReady    == NoOrphanAfter("the RDMA server was not ready in time")
NoOrphan_ServerEndedEarly  == NoOrphanAfter("the RDMA server ended before its client started")
NoOrphan_ClientStartFailed == NoOrphanAfter("the RDMA client start failed")
NoOrphan_CancelTimeout     == NoOrphanAfter("an agent did not confirm a cancel in time")
NoOrphan_NodeLost          == NoOrphanAfter("the console lost contact with a node")
NoOrphan_NodeReport        == NoOrphanAfter("a node reported a state")
NoOrphan_UserCancel        == NoOrphanAfter("the user cancelled")

-----------------------------------------------------------------------------
(* Console helpers *)

First == IF kind = "rdma" THEN {Server} ELSE Nodes   \* the nodes _dispatch starts

\* Deduplicated _ensure_cancel: ensures one retrying cancel task is active per (node, run_id).
QueueCancel(c, s) == [n \in Nodes |-> IF n \in s THEN 1 ELSE c[n]]

\* Store the console's new view s of the nodes, then BenchManager._recompute: when a node failed (or
\* when cancelNow, for BenchManager.cancel / RDMA ready timeout) and no cancel was sent yet,
\* _cancel_nodes marks only truly unstarted nodes (~dispatched) "cancelled" ("Not started") and calls
\* _ensure_cancel for every live OR start-in-flight node; when every node is terminal, _finalize drops
\* the run from self.active. Inference results and baseline eligibility are computed synchronously
\* after the drop and do not change tracking or cancellation. `extra`: cancels the caller spawns.
Settle(s, extra, cancelNow, why) ==
    LET cascade == (cancelNow \/ \E n \in Nodes : s[n] = "failed") /\ ~cancelTs
        s2 == IF cascade
              THEN [n \in Nodes |-> IF s[n] = "none" /\ ~dispatched[n] THEN "cancelled" ELSE s[n]]
              ELSE s
        sent == IF cascade
                THEN {n \in Nodes : (s[n] = "none" /\ dispatched[n]) \/ s[n] = "running"}
                ELSE {}
        done == \A n \in Nodes : s2[n] \in Terminal
    IN /\ seen' = s2
       /\ cancelTs' = (cancelTs \/ cascade)
       /\ cancels' = QueueCancel(cancels, extra \cup sent)
       /\ active' = (active /\ ~done)
       /\ stoppedBy' = [n \in Nodes |->
                          IF Tracked(n) /\ ~(active' /\ s2[n] \notin Terminal) THEN why
                          ELSE stoppedBy[n]]

-----------------------------------------------------------------------------
(* Console actions *)

Init ==
    /\ kind = "none" /\ active = FALSE /\ step = "idle"
    /\ cancelTs = FALSE /\ userCancel = FALSE
    /\ dispatched = [n \in Nodes |-> FALSE]
    /\ seen = [n \in Nodes |-> "none"] /\ seenReady = FALSE
    /\ call = [n \in Nodes |-> "none"] /\ req = [n \in Nodes |-> "none"]
    /\ reply = [n \in Nodes |-> "none"] /\ cancels = [n \in Nodes |-> 0]
    /\ cancelRetried = [n \in Nodes |-> FALSE]
    /\ agentCancelled = [n \in Nodes |-> FALSE]
    /\ job = [n \in Nodes |-> "none"] /\ jobReady = FALSE
    /\ stoppedBy = [n \in Nodes |-> "-"]

\* BenchManager.create: a client connection changed while reading its catalog, or
\* the prompt exceeds the limit of at least one selected benchmark client.
\* A refused request returns before reserving or dispatching even the compatible nodes.
CatalogRejected ==
    /\ step = "idle"
    /\ step' = "over"
    /\ UNCHANGED <<kind, active, cancelTs, userCancel, dispatched, seen, seenReady, call, req,
                   reply, cancels, cancelRetried, agentCancelled, job, jobReady, stoppedBy>>

\* BenchManager.create: the busy and per-client prompt checks, recipe metadata snapshot (read-only)
\* and `self.active[run.id] = act` have no await between them;
\* _dispatch then POSTs /runs to every node at once (asyncio.gather of _start_node), or for
\* rdma-bw-lat to the server only, recording each dispatched node in act.ever_dispatched.
YouStartARun ==
    /\ step = "idle"
    /\ \E k \in {"together", "rdma"} :
          LET first == IF k = "rdma" THEN {Server} ELSE Nodes IN
          /\ kind' = k
          /\ dispatched' = [n \in Nodes |-> n \in first]
          /\ call' = [n \in Nodes |-> IF n \in first THEN "pending" ELSE "none"]
          /\ req' = [n \in Nodes |-> IF n \in first THEN "inflight" ELSE "none"]
    /\ active' = TRUE
    /\ step' = "dispatching"
    /\ UNCHANGED <<cancelTs, userCancel, seen, seenReady, reply, cancels, cancelRetried,
                   agentCancelled, job, jobReady, stoppedBy>>

\* BenchManager._start_node after backend.start(n) returned 2xx: call _ensure_cancel(n) if the run was
\* cancelled or finished meanwhile, then on_node_state(n, the reply: status running or cancelled if the
\* agent already saw a cancel during _start).
StartReplyArrives(n) ==
    /\ call[n] = "pending" /\ reply[n] = "ok"
    /\ call' = [call EXCEPT ![n] = "ok"]
    /\ step' = IF step = "clientstart" THEN "loop" ELSE step
    /\ LET late == IF cancelTs \/ ~active THEN {n} ELSE {}
           st == IF job[n] = "cancelled" THEN "cancelled" ELSE "running" IN
       IF active /\ seen[n] \notin Terminal
       THEN /\ Settle([seen EXCEPT ![n] = st], late, FALSE, "a node reported a state")
            /\ seenReady' = IF n = Server THEN FALSE ELSE seenReady
       ELSE /\ cancels' = QueueCancel(cancels, late)
            /\ UNCHANGED <<seen, seenReady, cancelTs, active, stoppedBy>>
    /\ UNCHANGED <<kind, userCancel, dispatched, req, reply, cancelRetried, agentCancelled, job, jobReady>>

\* backend.start(n) raises: explicit agent refusal (409/422: reply="rejected"), or an ambiguous error
\* (timeout / 503: StartReplyCanBeLost). On any ambiguous error, _start_node immediately spawns
\* _ensure_cancel(n). In _dispatch the error waits for the gather; the RDMA client's error is handled
\* in _start_rdma_client: _node_terminal(client, "failed").
StartRequestFails(n) ==
    /\ call[n] = "pending"
    /\ reply[n] = "rejected" \/ StartReplyCanBeLost
    /\ call' = [call EXCEPT ![n] = "err"]
    /\ LET ambiguous == IF reply[n] # "rejected" THEN {n} ELSE {} IN
       IF step = "clientstart"
       THEN /\ step' = "loop"
            /\ IF active /\ seen[n] \notin Terminal
               THEN Settle([seen EXCEPT ![n] = "failed"], ambiguous, FALSE, "the RDMA client start failed")
               ELSE /\ cancels' = QueueCancel(cancels, ambiguous)
                    /\ UNCHANGED <<seen, cancelTs, active, stoppedBy>>
       ELSE /\ cancels' = QueueCancel(cancels, ambiguous)
            /\ UNCHANGED <<step, seen, cancelTs, active, stoppedBy>>
    /\ UNCHANGED <<kind, userCancel, dispatched, seenReady, req, reply, cancelRetried,
                   agentCancelled, job, jobReady>>

\* The rest of _dispatch and create(): on any start error, _ensure_cancel every node whose start
\* succeeded or failed ambiguously; if the run already finalized during dispatch, keep it finalized;
\* otherwise pop the run from self.active and raise. Otherwise the run is "running" and gets a
\* _supervise task (rdma-bw-lat: _start_rdma_client first), unless it already finished.
DispatchEnds ==
    /\ step = "dispatching"
    /\ \A n \in First : call[n] # "pending"
    /\ IF \E n \in First : call[n] = "err"
       THEN LET toCancel == {n \in First : call[n] = "ok" \/ (call[n] = "err" /\ reply[n] # "rejected")} IN
            /\ cancels' = QueueCancel(cancels, toCancel)
            /\ active' = FALSE
            /\ step' = "over"
            /\ stoppedBy' = [n \in Nodes |->
                               IF Tracked(n) THEN "a start request failed" ELSE stoppedBy[n]]
       ELSE /\ step' = IF ~active THEN "over" ELSE IF kind = "rdma" THEN "clientwait" ELSE "loop"
            /\ UNCHANGED <<cancels, active, stoppedBy>>
    /\ UNCHANGED <<kind, cancelTs, userCancel, dispatched, seen, seenReady, call, req, reply,
                   cancelRetried, agentCancelled, job, jobReady>>

\* The agent stream (NodeSource.got_bench) or a poll (_poll, and the 1 s backend.get fallback in
\* _start_rdma_client) hands on_node_state(n, st) the agent's current state of the run. It is
\* ignored once the run left self.active or n's stored state is terminal. A cancelling job still
\* reports status "running".
View(j) == IF j = "cancelling" THEN "running" ELSE j
NodeReports(n) ==
    /\ active /\ job[n] # "none" /\ seen[n] \notin Terminal
    /\ View(job[n]) # seen[n] \/ (n = Server /\ jobReady # seenReady)
    /\ Settle([seen EXCEPT ![n] = View(job[n])], {}, FALSE, "a node reported a state")
    /\ seenReady' = IF n = Server THEN (seenReady \/ jobReady) ELSE seenReady
    /\ UNCHANGED <<kind, step, userCancel, dispatched, call, req, reply, cancelRetried,
                   agentCancelled, job, jobReady>>

\* BenchManager.cancel (the browser's cancel button): once only; _cancel_nodes unless a cancel
\* was already sent.
YouCancel ==
    /\ active /\ ~userCancel
    /\ userCancel' = TRUE
    /\ Settle(seen, {}, TRUE, "the user cancelled")
    /\ UNCHANGED <<kind, step, dispatched, seenReady, call, req, reply, cancelRetried,
                   agentCancelled, job, jobReady>>

\* _start_rdma_client, one pass of its loop. It returns at once when the run left self.active or
\* a cancel was sent (the _supervise loop takes over).
ClientWaitGivesUp ==
    /\ step = "clientwait" /\ (~active \/ cancelTs)
    /\ step' = "loop"
    /\ UNCHANGED <<kind, active, cancelTs, userCancel, dispatched, seen, seenReady, call, req, reply,
                   cancels, cancelRetried, agentCancelled, job, jobReady, stoppedBy>>

\* ... the server's stored state says ready: _start_node(client) records dispatched[Client] = TRUE.
ClientStarts ==
    /\ step = "clientwait" /\ active /\ ~cancelTs /\ seenReady
    /\ step' = "clientstart"
    /\ dispatched' = [dispatched EXCEPT ![Client] = TRUE]
    /\ call' = [call EXCEPT ![Client] = "pending"]
    /\ req' = [req EXCEPT ![Client] = "inflight"]
    /\ UNCHANGED <<kind, active, cancelTs, userCancel, seen, seenReady, reply, cancels,
                   cancelRetried, agentCancelled, job, jobReady, stoppedBy>>

\* ... the server's stored state is terminal and was never ready: _node_terminal(client, "failed").
ServerEndsBeforeClient ==
    /\ step = "clientwait" /\ active /\ ~cancelTs /\ ~seenReady
    /\ seen[Server] \in Terminal
    /\ step' = "loop"
    /\ Settle([seen EXCEPT ![Client] = IF seen[Client] \in Terminal THEN seen[Client] ELSE "failed"],
              {}, FALSE, "the RDMA server ended before its client started")
    /\ UNCHANGED <<kind, userCancel, dispatched, seenReady, call, req, reply, cancelRetried,
                   agentCancelled, job, jobReady>>

\* ... READY_TIMEOUT_S (30 s) passed without a ready server: set force_fail and call _cancel_nodes
\* BEFORE marking the server terminal, so _ensure_cancel is sent to Server and Client is marked
\* "Not started".
ServerNotReadyInTime ==
    /\ step = "clientwait" /\ active /\ ~cancelTs /\ ~seenReady
    /\ seen[Server] \notin Terminal
    /\ step' = "loop"
    /\ Settle(seen, {}, TRUE, "the RDMA server was not ready in time")
    /\ UNCHANGED <<kind, userCancel, dispatched, seenReady, call, req, reply, cancelRetried,
                   agentCancelled, job, jobReady>>

\* _supervise loop, _check_lost: n's agent connection is offline or in error while its stored state
\* is live: _ensure_cancel(n), then _node_terminal(n, "failed").
ConsoleLosesNode(n) ==
    /\ step = "loop" /\ active
    /\ seen[n] = "running"
    /\ Settle([seen EXCEPT ![n] = "failed"], {n}, FALSE, "the console lost contact with a node")
    /\ UNCHANGED <<kind, step, userCancel, dispatched, seenReady, call, req, reply, cancelRetried,
                   agentCancelled, job, jobReady>>

\* _supervise loop: CANCEL_TIMEOUT_S (15 s) after cancel_ts, every node that is not terminal yet is
\* marked "cancelled" and the run finishes, while any pending _ensure_cancel task continues retrying.
CancelTimesOut ==
    /\ step = "loop" /\ active /\ cancelTs
    /\ Settle([n \in Nodes |-> IF seen[n] \in Terminal THEN seen[n] ELSE "cancelled"], {}, FALSE,
              "an agent did not confirm a cancel in time")
    /\ UNCHANGED <<kind, step, userCancel, dispatched, seenReady, call, req, reply, cancelRetried,
                   agentCancelled, job, jobReady>>

-----------------------------------------------------------------------------
(* Agent actions (node n) *)

\* BenchRunner.start / _start under _start_lock: 409 while self.current is set, 422 when the
\* environment check fails; if cancel already arrived during prep (agentCancelled), records "cancelled"
\* without launching the job; otherwise self.current = job and the reply is the job's first state.
AgentHandlesStart(n) ==
    /\ req[n] = "inflight"
    /\ req' = [req EXCEPT ![n] = "handled"]
    /\ \/ /\ agentCancelled[n]
          /\ job' = [job EXCEPT ![n] = "cancelled"]
          /\ reply' = [reply EXCEPT ![n] = "ok"]
       \/ /\ ~agentCancelled[n] /\ job[n] = "none"
          /\ job' = [job EXCEPT ![n] = "running"]
          /\ reply' = [reply EXCEPT ![n] = "ok"]
       \/ /\ reply' = [reply EXCEPT ![n] = "rejected"]
          /\ UNCHANGED job
    /\ UNCHANGED <<kind, active, step, cancelTs, userCancel, dispatched, seen, seenReady, call,
                   cancels, cancelRetried, agentCancelled, jobReady, stoppedBy>>

\* Job._watch_port: the RDMA server's ib_write_bw listens, Job.set_ready.
ServerGetsReady ==
    /\ kind = "rdma" /\ job[Server] = "running" /\ ~jobReady
    /\ jobReady' = TRUE
    /\ UNCHANGED <<kind, active, step, cancelTs, userCancel, dispatched, seen, seenReady, call, req,
                   reply, cancels, cancelRetried, agentCancelled, job, stoppedBy>>

\* BenchRunner._execute ends the job: the payload exits, fails, or hits the job's own timeout_s.
\* Cancel always dominates timeout.
AgentJobEnds(n) ==
    /\ job[n] \in {"running", "cancelling"}
    /\ \E s \in (IF job[n] = "cancelling" THEN Terminal ELSE {"succeeded", "failed"}) :
          job' = [job EXCEPT ![n] = s]
    /\ UNCHANGED <<kind, active, step, cancelTs, userCancel, dispatched, seen, seenReady, call, req,
                   reply, cancels, cancelRetried, agentCancelled, jobReady, stoppedBy>>

\* BenchRunner.cancel(run_id): records run_id in _cancelled_pending (blocking any in-flight _start)
\* and cancels any live job; _ensure_cancel completes once acknowledged.
AgentGetsCancel(n) ==
    /\ cancels[n] > 0
    /\ cancels' = [cancels EXCEPT ![n] = 0]
    /\ cancelRetried' = [cancelRetried EXCEPT ![n] = FALSE]
    /\ agentCancelled' = [agentCancelled EXCEPT ![n] = TRUE]
    /\ job' = IF job[n] = "running" THEN [job EXCEPT ![n] = "cancelling"] ELSE job
    /\ UNCHANGED <<kind, active, step, cancelTs, userCancel, dispatched, seen, seenReady, call, req,
                   reply, jobReady, stoppedBy>>

\* AgentBackend.cancel raises a transient BenchError; _cancel_until_acked catches it and keeps retrying
\* with exponential backoff until AgentGetsCancel succeeds.
CancelIsLost(n) ==
    /\ CancelCanBeLost /\ cancels[n] > 0 /\ ~cancelRetried[n]
    /\ cancelRetried' = [cancelRetried EXCEPT ![n] = TRUE]
    /\ UNCHANGED <<kind, active, step, cancelTs, userCancel, dispatched, seen, seenReady, call, req,
                   reply, cancels, agentCancelled, job, jobReady, stoppedBy>>

-----------------------------------------------------------------------------

\* Nothing left to happen: the console is done with the run and no message or job is in flight.
Finished ==
    /\ ~active /\ step \in {"loop", "over"}
    /\ \A n \in Nodes : call[n] # "pending" /\ req[n] # "inflight" /\ cancels[n] = 0
                        /\ job[n] \notin {"running", "cancelling"}
AllQuiet == Finished /\ UNCHANGED vars

Next ==
    \/ CatalogRejected \/ YouStartARun \/ YouCancel \/ DispatchEnds
    \/ ClientWaitGivesUp \/ ClientStarts \/ ServerEndsBeforeClient \/ ServerNotReadyInTime
    \/ CancelTimesOut \/ ServerGetsReady
    \/ \E n \in Nodes :
          \/ StartReplyArrives(n) \/ StartRequestFails(n) \/ NodeReports(n)
          \/ ConsoleLosesNode(n) \/ AgentHandlesStart(n) \/ AgentJobEnds(n)
          \/ AgentGetsCancel(n) \/ CancelIsLost(n)
    \/ AllQuiet

Spec == Init /\ [][Next]_vars
=============================================================================
