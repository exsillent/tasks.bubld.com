import { describe, it, expect, beforeEach, vi } from "vitest";
import { prisma } from "@/lib/db";
import { createSession } from "@/lib/auth";
import { resetDb, createTestUser } from "@/test-helpers/db";
import { __clearTestCookies } from "../../../vitest.setup";
import { PIPELINE_LABELS } from "@/lib/labels";

// Capture every email instead of sending (or dev-logging) it, so each test
// can assert exactly who would have been emailed and with what.
const { notifyByEmail } = vi.hoisted(() => ({ notifyByEmail: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notifyByEmail }));

import {
  createTask,
  updateTaskFields,
  updateTaskQuote,
  assignTask,
  setPipeline,
  approveTask,
  archiveAllDeployed,
  deleteTask,
  publishTask,
  addComment,
} from "./actions";

type User = Awaited<ReturnType<typeof createTestUser>>;

async function loginAs(user: User) {
  __clearTestCookies();
  await createSession({ sub: user.id, name: user.name, email: user.email, role: user.role });
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

let nextNumber = 1;
async function makeTask(createdBy: User, assignee: User | null, extra: Record<string, unknown> = {}) {
  return prisma.task.create({
    data: {
      number: nextNumber++,
      title: "Fix the thing",
      description: "It's broken.",
      appAreaId: "customer_app",
      priority: "MEDIUM",
      type: "ERROR",
      createdById: createdBy.id,
      assigneeId: assignee?.id ?? null,
      ...extra,
    },
  });
}

/** Every [recipients, subject, body, bcc] the code tried to send, in order. */
function sent(): Array<{ to: string[]; subject: string; body: string; bcc: string[] }> {
  return notifyByEmail.mock.calls.map(([to, subject, body, bcc]) => ({ to, subject, body, bcc: bcc ?? [] }));
}
function recipientsOf(subjectStart: string): string[] {
  return sent()
    .filter((e) => e.subject.startsWith(subjectStart))
    .flatMap((e) => e.to)
    .sort();
}

describe("email notifications (standard on every task)", () => {
  let yasir: User;
  let roland: User;
  let techaliance: User;
  let homi: User;

  beforeEach(async () => {
    await resetDb();
    nextNumber = 1;
    notifyByEmail.mockReset();
    yasir = await createTestUser({ name: "Yasir", role: "ADMIN", email: "yasir@example.com" });
    roland = await createTestUser({ name: "Roland", role: "APPROVER", email: "roland@example.com" });
    techaliance = await createTestUser({ name: "Techaliance", role: "CONTRACTOR", email: "tech@example.com" });
    homi = await createTestUser({ name: "Homi", role: "EXTERNAL", email: "homi@example.com" });
  });

  it("new task: emails the assignee, never the creator who made it", async () => {
    await loginAs(roland);
    await createTask(
      null,
      form({ title: "T", description: "D", appAreaId: "customer_app", priority: "LOW", type: "IDEA", assigneeId: techaliance.id }),
    ).catch(() => {});
    expect(recipientsOf("New task assigned")).toEqual(["tech@example.com"]);
  });

  it("drafts never email anyone, and publishing one emails its assignee", async () => {
    await loginAs(yasir);
    await createTask(
      null,
      form({ title: "T", description: "D", appAreaId: "customer_app", priority: "LOW", type: "IDEA", assigneeId: techaliance.id, isDraft: "on" }),
    ).catch(() => {});
    expect(sent()).toEqual([]);

    const draft = await prisma.task.findFirstOrThrow();
    await publishTask(draft.id);
    expect(recipientsOf("New task assigned")).toEqual(["tech@example.com"]);
  });

  it("field edits email both parties with a readable summary of what changed", async () => {
    const task = await makeTask(roland, techaliance);
    await loginAs(yasir);
    await updateTaskFields(
      task.id,
      form({ title: "Fix the thing", description: "It's broken.", appAreaId: "customer_app", priority: "HIGH", type: "ERROR", dueDate: "2026-12-20" }),
    );
    const [email] = sent();
    expect(email.to.sort()).toEqual(["roland@example.com", "tech@example.com"]);
    expect(email.subject).toBe("Updated: Fix the thing");
    expect(email.body).toContain("Priority: Medium -> High");
    expect(email.body).toContain("Due date: none -> 2026-12-20");
    expect(email.body).toContain(`/tasks/${task.id}`);
  });

  it("an edit that changes nothing sends nothing", async () => {
    const task = await makeTask(roland, techaliance);
    await loginAs(yasir);
    await updateTaskFields(
      task.id,
      form({ title: "Fix the thing", description: "It's broken.", appAreaId: "customer_app", priority: "MEDIUM", type: "ERROR", dueDate: "" }),
    );
    expect(sent()).toEqual([]);
  });

  it("any board move emails the other party, not the person who moved it", async () => {
    const task = await makeTask(roland, techaliance);
    await loginAs(techaliance);
    await setPipeline(task.id, "IN_PROGRESS");
    expect(recipientsOf("Moved to")).toEqual(["roland@example.com"]);
    expect(sent()[0].body).toContain(`from ${PIPELINE_LABELS.BACKLOG} to ${PIPELINE_LABELS.IN_PROGRESS}`);
  });

  it("respects the per-user Email switch and never emails deactivated users", async () => {
    await prisma.user.update({ where: { id: roland.id }, data: { emailNotificationsEnabled: false } });
    const task = await makeTask(roland, techaliance);
    await loginAs(yasir);
    await setPipeline(task.id, "IN_PROGRESS");
    expect(recipientsOf("Moved to")).toEqual(["tech@example.com"]);

    notifyByEmail.mockReset();
    await prisma.user.update({ where: { id: techaliance.id }, data: { isActive: false } });
    await setPipeline(task.id, "BACKLOG");
    expect(sent()).toEqual([]);
  });

  it("private notes never email; public comments email both parties with the text", async () => {
    const task = await makeTask(roland, techaliance);
    await loginAs(yasir);
    await addComment(task.id, form({ body: "secret technical note", isPrivate: "on" }));
    expect(sent()).toEqual([]);

    await addComment(task.id, form({ body: "Design attached." }));
    const [email] = sent();
    expect(email.to.sort()).toEqual(["roland@example.com", "tech@example.com"]);
    expect(email.body).toContain("Design attached.");
    expect(email.body).not.toContain("secret technical note");
  });

  it("reassigning: new assignee gets 'assigned to you', creator and old assignee get who it moved to", async () => {
    const task = await makeTask(roland, techaliance);
    await loginAs(yasir);
    await assignTask(task.id, homi.id);
    expect(recipientsOf("Task assigned to you")).toEqual(["homi@example.com"]);
    expect(recipientsOf("Reassigned")).toEqual(["roland@example.com", "tech@example.com"]);
    expect(sent().find((e) => e.subject.startsWith("Reassigned"))!.body).toContain("to Homi");
  });

  it("re-saving the same assignee sends nothing", async () => {
    const task = await makeTask(roland, techaliance);
    await loginAs(yasir);
    await assignTask(task.id, techaliance.id);
    expect(sent()).toEqual([]);
  });

  it("approve (which hands the task back to Yasir) also tells the previous assignee", async () => {
    const task = await makeTask(yasir, techaliance, { pipeline: "IN_REVIEW" });
    await loginAs(roland);
    await approveTask(task.id);
    expect(recipientsOf("Approved")).toEqual(["tech@example.com", "yasir@example.com"]);
  });

  it("quote changes email both parties; an unchanged quote sends nothing", async () => {
    const task = await makeTask(yasir, techaliance);
    await loginAs(roland);
    await updateTaskQuote(task.id, form({ quotedHours: "6", approvedBy: "Roland" }));
    const [email] = sent();
    expect(email.to.sort()).toEqual(["tech@example.com", "yasir@example.com"]);
    expect(email.body).toContain("Quoted hours: none -> 6 hrs");

    notifyByEmail.mockReset();
    await updateTaskQuote(task.id, form({ quotedHours: "6", approvedBy: "Roland" }));
    expect(sent()).toEqual([]);
  });

  it("delete emails both parties, without a link to the now-missing task", async () => {
    const task = await makeTask(roland, techaliance);
    await loginAs(yasir);
    await deleteTask(task.id);
    const [email] = sent();
    expect(email.to.sort()).toEqual(["roland@example.com", "tech@example.com"]);
    expect(email.subject).toBe(`Deleted: #${task.number} Fix the thing`);
    expect(email.body).not.toContain("/tasks/");
  });

  describe("admin copies (BCC on every email sent)", () => {
    it("an admin gets a hidden copy of emails caused by someone else", async () => {
      const task = await makeTask(roland, techaliance);
      await loginAs(roland);
      await setPipeline(task.id, "IN_PROGRESS");
      const [email] = sent();
      expect(email.to).toEqual(["tech@example.com"]);
      expect(email.bcc).toEqual(["yasir@example.com"]);
    });

    it("...and of emails caused by the admin's own change", async () => {
      const task = await makeTask(roland, techaliance);
      await loginAs(yasir);
      await addComment(task.id, form({ body: "Design attached." }));
      const [email] = sent();
      expect(email.to.sort()).toEqual(["roland@example.com", "tech@example.com"]);
      expect(email.bcc).toEqual(["yasir@example.com"]);
    });

    it("every email of a reassignment and of a bulk change carries the copy", async () => {
      const task = await makeTask(roland, techaliance);
      await loginAs(yasir);
      await assignTask(task.id, homi.id);
      expect(sent().length).toBe(2); // "assigned to you" + "Reassigned"
      expect(sent().every((e) => e.bcc.includes("yasir@example.com"))).toBe(true);

      notifyByEmail.mockReset();
      await makeTask(roland, techaliance, { pipeline: "DEPLOYED" });
      await archiveAllDeployed();
      expect(sent().length).toBeGreaterThan(0);
      expect(sent().every((e) => e.bcc.includes("yasir@example.com"))).toBe(true);
    });

    it("no copies when the admin's Email switch is off, or for non-admins", async () => {
      await prisma.user.update({ where: { id: yasir.id }, data: { emailNotificationsEnabled: false } });
      const task = await makeTask(roland, techaliance);
      await loginAs(roland);
      await setPipeline(task.id, "IN_PROGRESS");
      expect(sent()[0].bcc).toEqual([]);
    });

    it("no email to anyone means no copy either", async () => {
      const task = await makeTask(yasir, yasir);
      await loginAs(yasir);
      await setPipeline(task.id, "IN_PROGRESS");
      expect(sent()).toEqual([]);
    });
  });

  it("bulk archive sends each person ONE email listing their tasks", async () => {
    const a = await makeTask(roland, techaliance, { pipeline: "DEPLOYED" });
    const b = await makeTask(roland, techaliance, { pipeline: "DEPLOYED" });
    const c = await makeTask(roland, homi, { pipeline: "DEPLOYED" });
    await loginAs(yasir);
    await archiveAllDeployed();
    const byRecipient = Object.fromEntries(sent().map((e) => [e.to.join(","), e.body]));
    expect(Object.keys(byRecipient).sort()).toEqual(["homi@example.com", "roland@example.com", "tech@example.com"]);
    expect(byRecipient["roland@example.com"]).toContain(`#${a.number}`);
    expect(byRecipient["roland@example.com"]).toContain(`#${b.number}`);
    expect(byRecipient["roland@example.com"]).toContain(`#${c.number}`);
    expect(byRecipient["tech@example.com"]).not.toContain(`#${c.number}`);
    expect(sent().every((e) => e.to.length === 1)).toBe(true);
  });
});
