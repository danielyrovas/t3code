/* oxlint-disable effecttsgo/global-date -- Pace fixtures use fixed dates in the viewer's time zone. */
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  collectLimitAccounts,
  collectLimitPools,
  paceOf,
  paceRemainingPercent,
} from "./usageLimits.ts";

const DAY = 24 * 60 * 60 * 1000;
const at = (day: number, hours = 0, minutes = 0) =>
  new Date(2026, 8, day, hours, minutes).getTime();

// Thursday 3 Sep 2026 12:00 to Thursday 10 Sep 12:00, local time.
const weekly: ServerProviderUsageWindow = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 30,
  windowDurationMins: 7 * 24 * 60,
  resetsAt: new Date(at(3, 12) + 7 * DAY).toISOString(),
};

describe("weekday pace", () => {
  it("holds steady from Saturday through Monday morning", () => {
    for (const now of [at(5), at(6), at(7)]) {
      expect(paceRemainingPercent(weekly, now, "weekdays")).toBe(70);
      expect(paceOf(weekly, now, "weekdays")).toBe("on");
    }
  });
});

describe("work hours pace", () => {
  // Work time: Thu 5.5h + Fri, Mon, Tue, Wed 9h each + Thu 3.5h = 45h.
  it("holds steady from Friday close until Monday 8:30", () => {
    for (const now of [at(4, 17, 30), at(4, 22), at(6, 12), at(7, 8, 30)]) {
      expect(paceRemainingPercent(weekly, now, "workHours")).toBe(68);
    }
  });

  it("advances only through working hours", () => {
    expect(paceRemainingPercent(weekly, at(4, 8), "workHours")).toBe(88);
    expect(paceRemainingPercent(weekly, at(7, 13), "workHours")).toBe(58);
    expect(paceRemainingPercent(weekly, at(10, 12), "workHours")).toBe(0);
  });

  it("leaves session windows on linear pace", () => {
    const session = {
      ...weekly,
      id: "five_hour",
      kind: "session" as const,
      windowDurationMins: 300,
      resetsAt: new Date(at(5, 17)).toISOString(),
    };
    const now = at(5, 15);
    expect(paceRemainingPercent(session, now, "workHours")).toBe(40);
    expect(paceRemainingPercent(session, now, "weekdays")).toBe(40);
  });

  it("applies to pooled windows", () => {
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: new Date(at(3, 12)).toISOString(),
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: { checkedAt: new Date(at(3, 12)).toISOString(), windows: [weekly] },
    };
    const accounts = collectLimitAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          { entry: { target: { label: "Laptop" } }, serverConfig: { providers: [provider] } },
        ],
      ]),
    );
    const now = at(7, 8);
    expect(collectLimitPools(accounts, now, "workHours")[0]?.windows[0]).toMatchObject({
      pace: "on",
    });
    expect(collectLimitPools(accounts, now)[0]?.windows[0]).toMatchObject({ pace: "under" });
  });
});
