import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, issueRecoveryActions, issueRelations, issueThreadInteractions, issues, type Db,
} from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import * as issuesModule from "../services/issues.js";
import * as blockerStallWakeups from "../services/recovery/blocker-stall-wakeups.js";
import { recoveryService } from "../services/recovery/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

type RecoveryWakeup = Parameters<typeof recoveryService>[1]["enqueueWakeup"];

/** What postgres.js throws when it cannot reach the database in time. */
const lostConnection = (label: string) => Object.assign(new Error(`write CONNECT_TIMEOUT (${label})`), { code: "CONNECT_TIMEOUT" });

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_RECOVERY_ACTION_TEST_DATABASE_URL");
const support = external ? { supported: true } : await getEmbeddedPostgresTestSupport();

// One item of a recovery pass that throws must not stop the items after it.
(support.supported ? describe : describe.skip)("recovery pass item isolation", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  beforeAll(async () => {
    if (!external) temporary = await startEmbeddedPostgresTestDatabase("recovery-item-isolation-");
    db = createDb(external ?? temporary!.connectionString);
    db.$client.options.onnotice = () => {};
  }, 30_000);
  afterEach(async () => { vi.restoreAllMocks(); await db.execute(sql`truncate companies cascade`); });
  afterAll(async () => { await db?.$client.end({ timeout: 1 }); await temporary?.cleanup(); });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Recovery", issuePrefix: `R${companyId.slice(0, 6)}` });
    return companyId;
  }
  async function seedAgent(companyId: string, name: string) {
    const [agent] = await db.insert(agents).values({ companyId, name, role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} }).returning();
    return agent.id;
  }
  /** A blocked task under a board-owned recovery action, with one open child task. */
  async function seedActionWithOpenChild(companyId: string, agentId: string, title: string) {
    const [parent] = await db.insert(issues).values({ companyId, title, status: "blocked", assigneeAgentId: agentId }).returning();
    const [action] = await db.insert(issueRecoveryActions).values({ companyId, sourceIssueId: parent.id,
      kind: "deliberate_wait_without_target", ownerType: "board", cause: "deliberate_wait_without_target",
      fingerprint: title, nextAction: "Decide", wakePolicy: { type: "bounded_recovery_owner" } }).returning();
    const [child] = await db.insert(issues).values({ companyId, title: `${title} child`, status: "todo",
      parentId: parent.id, assigneeAgentId: agentId }).returning();
    return { parent, action, child };
  }
  async function blockerIdsOf(issueId: string) {
    const rows = await db.select({ id: issueRelations.issueId }).from(issueRelations)
      .where(and(eq(issueRelations.relatedIssueId, issueId), eq(issueRelations.type, "blocks")));
    return rows.map(row => row.id);
  }
  /** A blocked task under a recovery action whose open child waits on a pending decision. */
  async function seedHealthyActionWithOpenChild(companyId: string, agentId: string, title: string) {
    const seeded = await seedActionWithOpenChild(companyId, agentId, title);
    await db.insert(issueThreadInteractions).values({ companyId, issueId: seeded.child.id,
      kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Child decision" } });
    return seeded;
  }
  /** A blocked task under a recovery action that would wait on its own blocked child: a blocking cycle. */
  async function seedCyclicAction(companyId: string, agentId: string, title: string) {
    const seeded = await seedActionWithOpenChild(companyId, agentId, title);
    await db.insert(issueRelations).values({ companyId, issueId: seeded.parent.id, relatedIssueId: seeded.child.id, type: "blocks" });
    return seeded;
  }
  async function actionById(id: string) {
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, id));
    return action;
  }

  // Two failing items and one healthy item: whatever order the pass reads them
  // in, a pass that stops at its first failure never reaches every item.
  it("still reconciles every other recovery action when one throws, logs each failure and reports them", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId, "Owner");
    const cyclic = [await seedCyclicAction(companyId, agentId, "Cyclic A"), await seedCyclicAction(companyId, agentId, "Cyclic B")];
    const healthy = await seedHealthyActionWithOpenChild(companyId, agentId, "Healthy");
    const errorLog = vi.spyOn(logger, "error");
    const enqueueWakeup = vi.fn<RecoveryWakeup>(async () => { throw new Error("Unexpected recovery wake"); });

    const error = await recoveryService(db, { enqueueWakeup }).reconcileActiveRecoveryActions({ companyId })
      .then(() => null, (thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([
      expect.objectContaining({ message: expect.stringMatching(/Blocking relations cannot contain cycles/) }),
      expect.objectContaining({ message: expect.stringMatching(/Blocking relations cannot contain cycles/) }),
    ]);
    expect(await actionById(healthy.action.id)).toMatchObject({ status: "resolved",
      resolutionNote: "durable_path_restored:healthy_child" });
    expect(await blockerIdsOf(healthy.parent.id)).toEqual([healthy.child.id]);
    for (const { parent, action } of cyclic) {
      expect(await actionById(action.id)).toMatchObject({ status: "active" });
      expect(await blockerIdsOf(parent.id)).toEqual([]);
      expect(errorLog).toHaveBeenCalledWith(
        expect.objectContaining({
          err: expect.objectContaining({ message: expect.stringMatching(/Blocking relations cannot contain cycles/) }),
          actionId: action.id,
          issueId: parent.id,
          companyId,
        }),
        expect.stringContaining("recovery action reconciliation failed"),
      );
    }
  });

  it("rethrows a single failing recovery action as itself once the other actions have run", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId, "Owner");
    await seedCyclicAction(companyId, agentId, "Cyclic");
    const healthy = await seedHealthyActionWithOpenChild(companyId, agentId, "Healthy");
    const enqueueWakeup = vi.fn<RecoveryWakeup>(async () => { throw new Error("Unexpected recovery wake"); });

    const error = await recoveryService(db, { enqueueWakeup }).reconcileActiveRecoveryActions({ companyId })
      .then(() => null, (caught: unknown) => caught);

    expect(error).not.toBeInstanceOf(AggregateError);
    expect(error).toMatchObject({ message: expect.stringMatching(/Blocking relations cannot contain cycles/) });
    expect(await actionById(healthy.action.id)).toMatchObject({ status: "resolved" });
  });

  it("still recovers every other stranded issue when one throws, logs each failure and reports them", async () => {
    const companyId = await seedCompany();
    const seeded = [];
    for (const title of ["Failing A", "Failing B", "Healthy"]) {
      const agentId = await seedAgent(companyId, title);
      const [issue] = await db.insert(issues).values({ companyId, title, status: "todo",
        assigneeAgentId: agentId, responsibleUserId: "responsible-user" }).returning();
      seeded.push({ agentId, issue });
    }
    const [failingA, failingB, healthy] = seeded;
    const failures = new Map([[failingA.issue.id, new Error("wake queue unavailable (A)")],
      [failingB.issue.id, new Error("wake queue unavailable (B)")]]);
    const enqueueWakeup = vi.fn<RecoveryWakeup>(async (_agentId, options) => {
      const failure = failures.get(String(options?.payload?.issueId));
      if (failure) throw failure;
      return { id: randomUUID() } as Awaited<ReturnType<RecoveryWakeup>>;
    });
    const errorLog = vi.spyOn(logger, "error");

    const error = await recoveryService(db, { enqueueWakeup }).reconcileStrandedAssignedIssues({ companyId })
      .then(() => null, (thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toHaveLength(2);
    expect((error as AggregateError).errors).toEqual(expect.arrayContaining([...failures.values()]));
    expect(enqueueWakeup).toHaveBeenCalledTimes(3);
    expect(enqueueWakeup).toHaveBeenCalledWith(healthy.agentId, expect.objectContaining({
      reason: "issue_assigned",
      payload: expect.objectContaining({ issueId: healthy.issue.id }),
    }));
    for (const [issueId, failure] of failures) {
      expect(errorLog).toHaveBeenCalledWith(
        expect.objectContaining({ err: failure, issueId, companyId }),
        expect.stringContaining("stranded issue recovery failed"),
      );
    }
  });

  // A lost database connection fails every item after it too: retrying it on
  // each remaining item multiplies the wait and the error logs.
  it("ends the recovery action pass at a lost database connection instead of trying every other action", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId, "Owner");
    for (const title of ["A", "B", "C"]) await seedHealthyActionWithOpenChild(companyId, agentId, title);
    const thrown: Error[] = [];
    const realIssueService = issuesModule.issueService;
    vi.spyOn(issuesModule, "issueService").mockImplementation((...args: Parameters<typeof realIssueService>) => ({
      ...realIssueService(...args),
      update: async () => { const error = lostConnection(String(thrown.length)); thrown.push(error); throw error; },
    }) as ReturnType<typeof realIssueService>);
    const enqueueWakeup = vi.fn<RecoveryWakeup>(async () => { throw new Error("Unexpected recovery wake"); });

    const error = await recoveryService(db, { enqueueWakeup }).reconcileActiveRecoveryActions({ companyId })
      .then(() => null, (caught: unknown) => caught);

    expect(thrown).toHaveLength(1);
    expect(error).toBe(thrown[0]);
  });

  it("ends the stranded issue pass at a lost database connection instead of trying every other issue", async () => {
    const companyId = await seedCompany();
    for (const title of ["A", "B", "C"]) {
      const agentId = await seedAgent(companyId, title);
      await db.insert(issues).values({ companyId, title, status: "todo", assigneeAgentId: agentId, responsibleUserId: "responsible-user" });
    }
    const thrown: Error[] = [];
    const enqueueWakeup = vi.fn<RecoveryWakeup>(async () => {
      const error = lostConnection(String(thrown.length)); thrown.push(error); throw error;
    });

    const error = await recoveryService(db, { enqueueWakeup }).reconcileStrandedAssignedIssues({ companyId, skipRelatedRecovery: true })
      .then(() => null, (caught: unknown) => caught);

    expect(enqueueWakeup).toHaveBeenCalledTimes(1);
    expect(error).toBe(thrown[0]);
  });

  it("reports the action failures together with a failure of the stall wakes that run after them", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId, "Owner");
    await seedCyclicAction(companyId, agentId, "Cyclic");
    const stallFailure = new Error("stall wake read failed");
    vi.spyOn(blockerStallWakeups, "wakeWaitersOfStalledIssues").mockRejectedValue(stallFailure);
    const enqueueWakeup = vi.fn<RecoveryWakeup>(async () => { throw new Error("Unexpected recovery wake"); });

    const error = await recoveryService(db, { enqueueWakeup }).reconcileActiveRecoveryActions({ companyId })
      .then(() => null, (caught: unknown) => caught);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([
      expect.objectContaining({ message: expect.stringMatching(/Blocking relations cannot contain cycles/) }),
      stallFailure,
    ]);
  });

  it("reports the stranded issue failures together with a failure of the related recovery that runs after them", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId, "Owner");
    // The related recovery after the stranded issues reconciles this action and throws.
    await seedCyclicAction(companyId, agentId, "Cyclic");
    const [failing] = await db.insert(issues).values({ companyId, title: "Failing", status: "todo",
      assigneeAgentId: await seedAgent(companyId, "Failing"), responsibleUserId: "responsible-user" }).returning();
    const strandedFailure = new Error("wake queue unavailable");
    const enqueueWakeup = vi.fn<RecoveryWakeup>(async (_agentId, options) => {
      if (options?.payload?.issueId === failing.id) throw strandedFailure;
      return { id: randomUUID() } as Awaited<ReturnType<RecoveryWakeup>>;
    });

    const error = await recoveryService(db, { enqueueWakeup }).reconcileStrandedAssignedIssues({ companyId })
      .then(() => null, (caught: unknown) => caught);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([
      strandedFailure,
      expect.objectContaining({ message: expect.stringMatching(/Blocking relations cannot contain cycles/) }),
    ]);
  });
});
