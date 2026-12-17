import { describe, expect, it, vi } from "vitest";
import { EventLog } from "./event-log";

describe("EventLog", () => {
  it("keeps the newest entries first, up to its limit, and passes each line to the host log", () => {
    const sink = { info: vi.fn(), warn: vi.fn() };
    let now = 0;
    const log = new EventLog(sink, 2, () => new Date(Date.UTC(2026, 11, 17, 12, 0, now++)));
    log.info("first");
    log.warn("second");
    log.warn("third");
    expect(log.entries()).toEqual([
      { time: "2026-12-17T12:00:02.000Z", level: "warn", message: "third" },
      { time: "2026-12-17T12:00:01.000Z", level: "warn", message: "second" },
    ]);
    expect(sink.info).toHaveBeenCalledWith("first");
    expect(sink.warn).toHaveBeenCalledWith("third");
  });

  it("caps a long message, so one line cannot fill the panel", () => {
    const log = new EventLog({ info: vi.fn(), warn: vi.fn() });
    log.warn("x".repeat(2000));
    expect(log.entries()[0].message).toHaveLength(500);
  });
});
