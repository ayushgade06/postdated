import { describe, expect, it } from "vitest";
import {
  addDays,
  clockChangeDays,
  DEFAULT_WINDOW_DAYS,
  isLeapYear,
  parseDay,
  riskyDays,
  riskyDaysOfYear,
  sweepOrder,
  windowDays,
} from "../src/calendar.js";

describe("parseDay", () => {
  it("accepts real days", () => {
    expect(parseDay("2028-02-29").toISOString()).toBe("2028-02-29T00:00:00.000Z");
  });

  it.each(["2027-02-29", "2100-02-29", "2027-13-01", "2027-04-31", "2027-1-1", "tomorrow", ""])("rejects %j", (day) => {
    expect(() => parseDay(day)).toThrow(RangeError);
  });
});

describe("isLeapYear", () => {
  it.each([
    [2024, true],
    [2026, false],
    [2028, true],
    [1900, false],
    [2000, true],
    [2100, false],
  ])("%i -> %s", (year, leap) => {
    expect(isLeapYear(year)).toBe(leap);
  });
});

describe("addDays", () => {
  it("crosses year ends and leap days", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(addDays("2027-02-28", 1)).toBe("2027-03-01");
    expect(addDays("2027-01-01", -1)).toBe("2026-12-31");
  });
});

describe("windowDays", () => {
  it("defaults to 375 consecutive days starting on the start day", () => {
    const days = windowDays("2026-12-21");
    expect(days).toHaveLength(DEFAULT_WINDOW_DAYS);
    expect(days[0]).toBe("2026-12-21");
    expect(days.at(-1)).toBe("2027-12-30");
    for (let i = 1; i < days.length; i++) expect(days[i]).toBe(addDays(days[i - 1] as string, 1));
  });

  it("includes 29 February only in leap years", () => {
    expect(windowDays("2027-01-01", 365)).not.toContain("2027-02-29");
    const leap = windowDays("2028-01-01", 366);
    expect(leap).toContain("2028-02-29");
    expect(leap.at(-1)).toBe("2028-12-31");
  });

  it("handles empty windows and rejects bad lengths", () => {
    expect(windowDays("2027-01-01", 0)).toEqual([]);
    expect(() => windowDays("2027-01-01", -1)).toThrow(RangeError);
    expect(() => windowDays("2027-01-01", 1.5)).toThrow(RangeError);
  });
});

describe("clockChangeDays", () => {
  it("matches the published 2027 dates", () => {
    expect(clockChangeDays(2027)).toEqual(["2027-03-14", "2027-03-28", "2027-10-31", "2027-11-07"]);
  });

  it("matches the published 2026 dates", () => {
    expect(clockChangeDays(2026)).toEqual(["2026-03-08", "2026-03-29", "2026-10-25", "2026-11-01"]);
  });
});

describe("riskyDaysOfYear", () => {
  it("lists new year, fiscal year, month ends and clock changes for 2027", () => {
    expect(riskyDaysOfYear(2027)).toEqual([
      "2027-01-01",
      "2027-01-31",
      "2027-02-28",
      "2027-03-14",
      "2027-03-28",
      "2027-03-31",
      "2027-04-01",
      "2027-04-30",
      "2027-05-31",
      "2027-06-30",
      "2027-07-31",
      "2027-08-31",
      "2027-09-30",
      "2027-10-31",
      "2027-11-07",
      "2027-11-30",
      "2027-12-31",
    ]);
  });

  it("adds 29 February in leap years, where it is also the month end", () => {
    const days = riskyDaysOfYear(2028);
    expect(days).toContain("2028-02-29");
    expect(days).not.toContain("2028-02-28");
    expect(new Set(days).size).toBe(days.length);
  });

  it("adds 2038-01-19 in 2038 only", () => {
    expect(riskyDaysOfYear(2038)).toContain("2038-01-19");
    expect(riskyDaysOfYear(2037)).not.toContain("2037-01-19");
  });

  it("returns days in strict chronological order, not insertion order", () => {
    for (const year of [2026, 2027, 2028, 2037, 2038, 2100]) {
      const days = riskyDaysOfYear(year);
      const times = days.map((day) => parseDay(day).getTime());
      for (let i = 1; i < times.length; i++) {
        expect(times[i]).toBeGreaterThan(times[i - 1] as number);
      }
    }
    // 1 April is added before the month ends, yet must follow 31 March.
    const days = riskyDaysOfYear(2027);
    expect(days.indexOf("2027-04-01")).toBe(days.indexOf("2027-03-31") + 1);
    // 2038-01-19 is added last, yet must sit between 1 and 31 January.
    expect(riskyDaysOfYear(2038).slice(0, 3)).toEqual(["2038-01-01", "2038-01-19", "2038-01-31"]);
  });
});

describe("riskyDays", () => {
  it("keeps only days inside the range, across years", () => {
    expect(riskyDays("2026-12-21", "2027-01-31")).toEqual(["2026-12-31", "2027-01-01", "2027-01-31"]);
  });

  it("includes both ends", () => {
    expect(riskyDays("2027-04-01", "2027-04-01")).toEqual(["2027-04-01"]);
  });

  it("reaches 2038-01-19", () => {
    expect(riskyDays("2038-01-01", "2038-01-31")).toEqual(["2038-01-01", "2038-01-19", "2038-01-31"]);
  });
});

describe("sweepOrder", () => {
  const start = "2026-12-21";
  const order = sweepOrder(start);
  const window = windowDays(start);
  const risky = riskyDays(start, window.at(-1) as string);

  it("covers every day of the window exactly once", () => {
    expect(order).toHaveLength(window.length);
    expect(new Set(order).size).toBe(order.length);
    expect([...order].sort()).toEqual(window);
  });

  it("puts risky days first, in date order", () => {
    expect(order.slice(0, risky.length)).toEqual(risky);
    expect(order[0]).toBe("2026-12-31");
    expect(order[1]).toBe("2027-01-01");
  });

  it("then every 7th day from the start, then the rest in date order", () => {
    const weekly = window.filter((_, i) => i % 7 === 0 && !risky.includes(window[i] as string));
    const second = order.slice(risky.length, risky.length + weekly.length);
    expect(second).toEqual(weekly);
    expect(second[0]).toBe("2026-12-21");
    const rest = order.slice(risky.length + weekly.length);
    expect(rest).toEqual([...rest].sort());
    expect(rest).not.toContain("2026-12-28");
  });

  it("does not repeat a risky day that is also a 7th day", () => {
    // 2027-01-31 is risky (month end) and 6 weeks after 2026-12-20.
    const days = sweepOrder("2026-12-20", 60);
    expect(days.filter((d) => d === "2027-01-31")).toHaveLength(1);
    expect(new Set(days).size).toBe(60);
  });

  it("works for a leap-year window and an empty window", () => {
    const leap = sweepOrder("2028-01-01", 366);
    expect(leap).toHaveLength(366);
    expect(leap.indexOf("2028-02-29")).toBeLessThan(20);
    expect(sweepOrder(start, 0)).toEqual([]);
  });
});
