import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCard, collectJobs, jobCardLines, jobCutDecision } from "../plan.js";

test("#253 PTC subagent spawn stays visible in L2 cards across subsequent cuts until settled", () => {
  const events = [
    { seq: 7, type: "turn/start", data: { turn: 1 } },
    { seq: 79, type: "tool/call", data: { turn: 1, callId: "call_ptc_1", name: "run_code", arguments: '{"code":"..."}' } },
    {
      seq: 80,
      type: "tool/ptc-dispatch-start",
      data: {
        rootCallId: "call_ptc_1",
        parentCallId: "call_ptc_1",
        subCallId: "call_ptc_1:ptc:1",
        name: "subagent",
        arguments: { name: "reviewer-a", description: "独立只读评审" },
      },
    },
    {
      seq: 81,
      type: "subagent/catalog",
      data: {
        version: 3,
        childId: "child-0001",
        childCreatedAt: 1798482597213,
        mode: "continuable",
        label: "独立只读评审",
        name: "reviewer-a",
      },
    },
    {
      seq: 82,
      type: "tool/ptc-dispatch",
      data: { rootCallId: "call_ptc_1", parentCallId: "call_ptc_1", subCallId: "call_ptc_1:ptc:1", name: "subagent", isError: false },
    },
    {
      seq: 86,
      type: "tool/result",
      data: { turn: 1, message: { role: "tool", toolCallId: "call_ptc_1", content: [{ type: "text", text: "started subagent reviewer-a" }] } },
    },
    { seq: 87, type: "step/end", data: { turn: 1, step: 5 } },
  ];

  const jobs = collectJobs(events);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].kind, "subagent");
  assert.equal(jobs[0].jobId, "child-0001");
  assert.equal(jobs[0].name, "reviewer-a");
  assert.equal(jobs[0].toolCallId, "call_ptc_1");
  assert.equal(jobs[0].open, true);
  assert.equal(jobs[0].startTurn, 1);
  assert.equal(jobs[0].startSeq, 81);
  assert.equal(jobCutDecision(jobs).cut, true);

  const card = buildCard(
    "started subagent reviewer-a",
    "",
    [{ role: "tool", name: "run_code", command: "run_code", toolCallId: "call_ptc_1", turn: 1, callSeq: 78, seq: 86, text: "started subagent reviewer-a" }],
    { midTurn: true, jobs },
  );
  assert.match(card.text, /子代理 reviewer-a \(child-0001\) 第 1 轮启动 `独立只读评审` 切时仍在运行，请勿重复拉起（可用 list_agents 查看状态） \[call_ptc_1\]/);
  assert.ok(!card.text.includes("后台任务:\n- (none)"));

  const laterCutLines = jobCardLines(jobs, { startTurn: 1, endTurn: 1, startSeq: 400, endSeq: 470 });
  assert.equal(laterCutLines.length, 1);
  assert.ok(laterCutLines[0].includes("reviewer-a"));
});

test("#253 subagent-settled marks the subagent closed and respects cut range filtering", () => {
  const events = [
    { seq: 10, type: "turn/start", data: { turn: 1 } },
    { seq: 20, type: "tool/call", data: { turn: 1, callId: "call_direct_1", name: "subagent", arguments: '{"name":"auditor"}' } },
    { seq: 21, type: "subagent/catalog", data: { version: 3, childId: "child-aaa", mode: "continuable", label: "代码审计", name: "auditor" } },
    { seq: 22, type: "tool/result", data: { turn: 1, message: { role: "tool", toolCallId: "call_direct_1", content: [{ type: "text", text: "started" }] } } },
    { seq: 90, type: "turn/start", data: { turn: 2 } },
    {
      seq: 120,
      type: "user/message",
      data: {
        role: "user",
        content: [{ type: "text", text: "Background subagent auditor finished" }],
        source: { kind: "subagent-settled", form: "notice", stopReason: "completed", senderSessionId: "child-aaa" },
      },
    },
  ];

  const jobs = collectJobs(events);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].open, false);
  assert.equal(jobs[0].startTurn, 1);
  assert.equal(jobs[0].endTurn, 2);
  assert.equal(jobs[0].endSeq, 120);
  assert.equal(jobs[0].status, "completed");

  assert.equal(jobCardLines(jobs, { startTurn: 1, endTurn: 1, startSeq: 40, endSeq: 80 }).length, 0);
  const coverStart = jobCardLines(jobs, { startTurn: 1, endTurn: 1, startSeq: 15, endSeq: 30 });
  assert.equal(coverStart.length, 1);
  assert.ok(coverStart[0].includes("第 1 轮启动，第 2 轮结束（completed）"));
  assert.equal(jobCardLines(jobs, { startTurn: 2, endTurn: 2, startSeq: 100, endSeq: 130 }).length, 1);
});

test("#253 send_message reopens settled continuable subagents and ignores errors, lead, and one-shot", () => {
  const baseEvents = [
    { seq: 1, type: "turn/start", data: { turn: 1 } },
    { seq: 10, type: "subagent/catalog", data: { version: 3, childId: "child-cont", mode: "continuable", label: "持续评审", name: "reviewer" } },
    { seq: 11, type: "subagent/catalog", data: { version: 3, childId: "child-once", mode: "one-shot", label: "一次性检查", name: "oneshot" } },
    { seq: 20, type: "user/message", data: { source: { kind: "subagent-settled", senderSessionId: "child-cont", stopReason: "completed" } } },
    { seq: 21, type: "user/message", data: { source: { kind: "subagent-settled", senderSessionId: "child-once", stopReason: "completed" } } },
    { seq: 30, type: "tool/ptc-dispatch", data: { rootCallId: "call_fail", name: "send_message", arguments: { target: "reviewer", message: "ping" }, isError: true } },
    { seq: 31, type: "tool/ptc-dispatch", data: { rootCallId: "call_lead", name: "send_message", arguments: { target: "lead", message: "hi" }, isError: false } },
    { seq: 32, type: "tool/ptc-dispatch", data: { rootCallId: "call_once", name: "send_message", arguments: { target: "oneshot", message: "again" }, isError: false } },
  ];

  let jobs = collectJobs(baseEvents);
  assert.equal(jobs.find((j) => j.jobId === "child-cont").open, false);
  assert.equal(jobs.find((j) => j.jobId === "child-once").open, false);

  const ptcReopened = [
    ...baseEvents,
    { seq: 40, type: "tool/ptc-dispatch", data: { rootCallId: "call_wake_ptc", name: "send_message", arguments: { target: "reviewer", message: "补充检查" }, isError: false } },
  ];
  jobs = collectJobs(ptcReopened);
  assert.equal(jobs.find((j) => j.jobId === "child-cont").open, true);
  assert.equal(jobs.find((j) => j.jobId === "child-cont").toolCallId, "call_wake_ptc");

  const directReopened = [
    ...ptcReopened,
    { seq: 50, type: "user/message", data: { source: { kind: "subagent-settled", senderSessionId: "child-cont", stopReason: "error" } } },
    { seq: 60, type: "tool/call", data: { turn: 2, callId: "call_wake_direct", name: "send_message", arguments: '{"target":"child-cont","message":"retry"}' } },
    { seq: 61, type: "tool/result", data: { turn: 2, message: { role: "tool", toolCallId: "call_wake_direct", content: [{ type: "text", text: "sent" }] } } },
  ];
  jobs = collectJobs(directReopened);
  assert.equal(jobs.find((j) => j.jobId === "child-cont").open, true);
  assert.equal(jobs.find((j) => j.jobId === "child-cont").toolCallId, "call_wake_direct");
});

test("#253 subagent tracking coexists with shell jobs, legacy v0 catalogs, and parallel PTC spawns", () => {
  const events = [
    { seq: 1, type: "turn/start", data: { turn: 1 } },
    { seq: 5, type: "job/registered", data: { jobId: "job_1", label: "npm test", toolCall: { callId: "call_sh_1" } } },
    { seq: 10, type: "tool/ptc-dispatch-start", data: { rootCallId: "call_par", name: "subagent" } },
    { seq: 11, type: "tool/ptc-dispatch-start", data: { rootCallId: "call_par", name: "subagent" } },
    { seq: 12, type: "subagent/catalog", data: { version: 0, childId: "legacy-uuid-1", mode: "continuable", label: "旧版无name子代理" } },
    { seq: 13, type: "subagent/catalog", data: { version: 3, childId: "v3-uuid-2", mode: "continuable", label: "并发子代理2", name: "worker-2" } },
    { seq: 14, type: "tool/ptc-dispatch", data: { rootCallId: "call_par", name: "subagent", isError: false } },
    { seq: 15, type: "tool/ptc-dispatch", data: { rootCallId: "call_par", name: "subagent", isError: false } },
  ];

  const jobs = collectJobs(events);
  assert.equal(jobs.length, 3);
  const lines = jobCardLines(jobs);
  assert.ok(lines.some((l) => l.startsWith("后台任务 job_1 第 1 轮启动 `npm test` 切时未结束")));
  assert.ok(lines.some((l) => l.includes("子代理 legacy-uuid-1 第 1 轮启动 `旧版无name子代理` 切时仍在运行") && l.includes("[call_par]")));
  assert.ok(lines.some((l) => l.includes("子代理 worker-2 (v3-uuid-2) 第 1 轮启动 `并发子代理2` 切时仍在运行") && l.includes("[call_par]")));
});
