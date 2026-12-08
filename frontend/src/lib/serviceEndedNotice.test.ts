import { describe, expect, it } from "vitest";
import { SERVICE_ENDED_NOTICE_MS, isServiceEndedNoticeActive, serviceEndedMessage } from "./serviceEndedNotice";

describe("service ended notice", () => {
  const notice = { routeId: "route_1", endedAt: 1_000 };

  it("is active for the route for the notice window only", () => {
    expect(isServiceEndedNoticeActive(notice, "route_1", 1_000)).toBe(true);
    expect(isServiceEndedNoticeActive(notice, "route_1", 1_000 + SERVICE_ENDED_NOTICE_MS - 1)).toBe(true);
    expect(isServiceEndedNoticeActive(notice, "route_1", 1_000 + SERVICE_ENDED_NOTICE_MS)).toBe(false);
  });

  it("is inactive for another route, no notice, or a clock before the end", () => {
    expect(isServiceEndedNoticeActive(notice, "route_2", 2_000)).toBe(false);
    expect(isServiceEndedNoticeActive(null, "route_1", 2_000)).toBe(false);
    expect(isServiceEndedNoticeActive(notice, "route_1", 500)).toBe(false);
  });

  it("names the next departure only when the start time is known", () => {
    expect(serviceEndedMessage("6:00 PM")).toBe("Service ended · next departure 6:00 PM");
    expect(serviceEndedMessage("  ")).toBe("Service ended");
    expect(serviceEndedMessage(undefined)).toBe("Service ended");
  });
});
