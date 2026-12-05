import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { notifyByEmail } from "./notify";

// SES_FROM_EMAIL is unset in tests, so notifyByEmail takes its dev path and
// logs exactly who it would have sent to -- which is what's asserted here.
describe("notifyByEmail recipients", () => {
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    delete process.env.SES_FROM_EMAIL;
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => log.mockRestore());

  const line = () => String(log.mock.calls[0]?.[0] ?? "");

  it("sends to everyone in To and the hidden copies", async () => {
    await notifyByEmail(["a@x.com"], "S", "B", ["admin@x.com"]);
    expect(line()).toContain("to=a@x.com bcc=admin@x.com");
  });

  it("never copies someone who is already in To (no duplicate email)", async () => {
    await notifyByEmail(["a@x.com", "admin@x.com"], "S", "B", ["admin@x.com"]);
    expect(line()).toContain("to=a@x.com,admin@x.com bcc= ");
  });

  it("no To recipients means nothing is sent at all, copies included", async () => {
    await notifyByEmail([], "S", "B", ["admin@x.com"]);
    expect(log).not.toHaveBeenCalled();
  });
});
