import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, companies, createDb, issueRecoveryActions, issueRelations, issueThreadInteractions, issues, type Db,
} from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { recoveryService } from "../services/recovery/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

type RecoveryWakeup = Parameters<typeof recoveryService>[1]["enqueueWakeup"];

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
  async function actionById(id: string) {
    const [action] = await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, id));
    return action;
  }

  // Two failing items and one healthy item: whatever order the pass reads them
  // in, a pass that stops at its first failure never reaches every item.
  it("still reconciles every other recovery action when one throws, logs each failure and reports them", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId, "Owner");
    // Each cyclic parent already blocks its open child, so waiting on that
    // child would close a blocking cycle and the dependency write throws.
    const cyclic = [];
    for (const title of ["Cyclic A", "Cyclic B"]) {
      const seeded = await seedActionWithOpenChild(companyId, agentId, title);
      await db.insert(issueRelations).values({ companyId, issueId: seeded.parent.id, relatedIssueId: seeded.child.id, type: "blocks" });
      cyclic.push(seeded);
    }
    const healthy = await seedActionWithOpenChild(companyId, agentId, "Healthy");
    await db.insert(issueThreadInteractions).values({ companyId, issueId: healthy.child.id,
      kind: "request_confirmation", status: "pending", payload: { version: 1, prompt: "Child decision" } });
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
});
