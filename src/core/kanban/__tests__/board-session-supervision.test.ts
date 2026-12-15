import { describe, expect, it } from "vitest";
import {
  getDefaultKanbanDevSessionSupervision,
  getKanbanCardRunGuard,
  getKanbanDevSessionSupervision,
  getKanbanLaneSessionWatchdog,
  setKanbanCardRunGuard,
  setKanbanDevSessionSupervision,
  setKanbanLaneSessionWatchdog,
} from "../board-session-supervision";

describe("board-session-supervision", () => {
  it("falls back to defaults for missing or invalid metadata", () => {
    expect(getKanbanDevSessionSupervision(undefined, "board-1")).toEqual(
      getDefaultKanbanDevSessionSupervision(),
    );
    expect(getKanbanDevSessionSupervision({
      "kanbanDevSessionSupervision:board-1": "{\"mode\":\"unknown\",\"inactivityTimeoutMinutes\":0}",
    }, "board-1")).toEqual({
      mode: "watchdog_retry",
      inactivityTimeoutMinutes: 1,
      maxRecoveryAttempts: 1,
      completionRequirement: "turn_complete",
    });
    expect(getKanbanDevSessionSupervision({
      "kanbanDevSessionSupervision:board-1": "not-json",
    }, "board-1")).toEqual(getDefaultKanbanDevSessionSupervision());
  });

  it("stores and reads normalized dev session supervision per board", () => {
    const metadata = setKanbanDevSessionSupervision(
      { unrelated: "value" },
      "board-1",
      {
        mode: "ralph_loop",
        inactivityTimeoutMinutes: 12.8,
        maxRecoveryAttempts: 2.9,
        completionRequirement: "completion_summary",
      },
    );

    expect(metadata.unrelated).toBe("value");
    expect(getKanbanDevSessionSupervision(metadata, "board-1")).toEqual({
      mode: "ralph_loop",
      inactivityTimeoutMinutes: 12,
      maxRecoveryAttempts: 2,
      completionRequirement: "completion_summary",
    });
    expect(getKanbanDevSessionSupervision(metadata, "board-2")).toEqual(
      getDefaultKanbanDevSessionSupervision(),
    );
  });

  it("defaults the lane watchdog outside Dev to 20 minutes and reads a board override", () => {
    expect(getKanbanLaneSessionWatchdog(undefined, "board-1")).toEqual({
      enabled: true,
      inactivityTimeoutMinutes: 20,
    });
    expect(getKanbanLaneSessionWatchdog({
      "kanbanLaneSessionWatchdog:board-1": "not-json",
    }, "board-1").inactivityTimeoutMinutes).toBe(20);

    const metadata = setKanbanLaneSessionWatchdog({ unrelated: "value" }, "board-1", {
      enabled: false,
      inactivityTimeoutMinutes: 999,
    });
    expect(metadata.unrelated).toBe("value");
    expect(getKanbanLaneSessionWatchdog(metadata, "board-1")).toEqual({
      enabled: false,
      inactivityTimeoutMinutes: 240,
    });
    expect(getKanbanLaneSessionWatchdog(metadata, "board-2").enabled).toBe(true);
  });

  it("defaults the card run guard and keeps old metadata backward compatible", () => {
    const defaults = {
      enabled: true,
      wallClockLimitMinutes: 120,
      maxDevReworkRounds: 2,
      largeCardWallClockLimitMinutes: 240,
      softWarningMinutes: 10,
      reviewGraceMinutes: 10,
    };
    expect(getKanbanCardRunGuard(undefined, "board-1")).toEqual(defaults);
    expect(getKanbanCardRunGuard({
      "kanbanCardRunGuard:board-1": "not-json",
    }, "board-1")).toEqual(defaults);
    // Legacy board metadata without the new optional fields still reads with defaults.
    expect(getKanbanCardRunGuard({
      "kanbanCardRunGuard:board-1": JSON.stringify({
        enabled: true,
        wallClockLimitMinutes: 90,
        maxDevReworkRounds: 3,
      }),
    }, "board-1")).toEqual({
      ...defaults,
      wallClockLimitMinutes: 90,
      maxDevReworkRounds: 3,
    });
  });

  it("normalizes board overrides for step/large-card/soft-warning/review-grace fields", () => {
    const metadata = setKanbanCardRunGuard({ unrelated: "value" }, "board-1", {
      enabled: false,
      wallClockLimitMinutes: 9999,
      maxDevReworkRounds: 0,
      largeCardWallClockLimitMinutes: 99999,
      softWarningMinutes: -3,
      reviewGraceMinutes: 500,
    });
    expect(metadata.unrelated).toBe("value");
    expect(getKanbanCardRunGuard(metadata, "board-1")).toEqual({
      enabled: false,
      wallClockLimitMinutes: 1440,
      maxDevReworkRounds: 1,
      largeCardWallClockLimitMinutes: 1440,
      softWarningMinutes: 0,
      reviewGraceMinutes: 120,
    });
    expect(getKanbanCardRunGuard(metadata, "board-2")).toEqual({
      enabled: true,
      wallClockLimitMinutes: 120,
      maxDevReworkRounds: 2,
      largeCardWallClockLimitMinutes: 240,
      softWarningMinutes: 10,
      reviewGraceMinutes: 10,
    });

    const custom = setKanbanCardRunGuard({}, "board-1", {
      enabled: true,
      wallClockLimitMinutes: 180,
      maxDevReworkRounds: 2,
      stepWallClockLimitMinutes: 30.9,
      largeCardWallClockLimitMinutes: 300,
      softWarningMinutes: 5,
      reviewGraceMinutes: 15,
    });
    expect(getKanbanCardRunGuard(custom, "board-1")).toEqual({
      enabled: true,
      wallClockLimitMinutes: 180,
      maxDevReworkRounds: 2,
      stepWallClockLimitMinutes: 30,
      largeCardWallClockLimitMinutes: 300,
      softWarningMinutes: 5,
      reviewGraceMinutes: 15,
    });

    const invalidStep = setKanbanCardRunGuard({}, "board-1", {
      enabled: true,
      wallClockLimitMinutes: 120,
      maxDevReworkRounds: 2,
      stepWallClockLimitMinutes: "bad" as unknown as number,
    });
    expect(getKanbanCardRunGuard(invalidStep, "board-1")).not.toHaveProperty("stepWallClockLimitMinutes");
  });
});
