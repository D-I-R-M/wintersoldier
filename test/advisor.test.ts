import { describe, expect, it } from "vitest";
import { advise, makeCtx, recommend, ValidationError } from "../src/services/advisor";
import { BudgetedRail } from "../src/services/governor";
import { DataUnavailableError, SignalLoader } from "../src/services/signals";
import { MemoryDb } from "../src/store/db";
import { predictionsForDate } from "../src/store/repos";
import { addDays } from "../src/time";
import { ALL_DAYS, FakeRail, FakeWeather, NOW, TODAY, mkSchedule, mkDeps, seedQuota, testConfig, worldWithLateA, trainA, trainB, mkLive } from "./fixtures";

const TOMORROW = addDays(TODAY, 1);
const legs = (over: Partial<{ a: string; b: string }> = {}) => [
  { train: "12001", from: "XXX", to: "YYY", date: TOMORROW },
  { train: "22001", from: "YYY", to: "ZZZ", date: TOMORROW },
];

async function run(rail: FakeRail | null, weather = new FakeWeather(), opts = { logPredictions: false, alternatives: true }, input = legs(), db = new MemoryDb(() => NOW)) {
  await seedQuota(db);
  const loader = new SignalLoader(db, rail, weather, NOW);
  const ctx = await makeCtx(db, testConfig, rail, loader, NOW, opts);
  return { advice: await advise(ctx, { legs: input, minTransferMin: 20 }), db, loader };
}

describe("advise", () => {
  it("warns about the connection you will miss and recommends the next safe train", async () => {
    const rail = worldWithLateA();
    const { advice } = await run(rail);
    const c = advice.connections[0]!;
    expect(c.station.code).toBe("YYY");
    expect(["risky", "likely-miss"]).toContain(c.risk.class);
    expect(c.risk.pMiss).toBeGreaterThan(0.5);
    expect(c.recommendation?.train).toBe("22002");
    expect(c.recommendation!.pCatch).toBeGreaterThan(0.85);
    expect(c.reasons.join(" ")).toMatch(/Today's run of 12001/);
    expect(advice.overall).not.toBe("safe");
    expect(advice.legs[0]!.to.delayMin).toBeGreaterThan(30);
  });

  it("says the plan is safe when today's trains are on time", async () => {
    const rail = new FakeRail();
    const A = trainA();
    const B = trainB();
    [A, B].forEach((s) => rail.addSchedule(s));
    rail.addRun(mkLive(A, TODAY, [0, 0, 0], 3));
    rail.addRun(mkLive(B, TODAY, [0, 0, 0], 3));
    const hist = new MemoryDb(() => NOW);
    const { advice } = await run(rail, new FakeWeather(10000), { logPredictions: false, alternatives: true }, legs(), hist);
    expect(advice.connections[0]!.risk.class).toBe("safe");
    expect(advice.connections[0]!.recommendation).toBeNull();
  });

  it("increases risk when the fog forecast is worse than today", async () => {
    const mk = () => {
      const rail = new FakeRail();
      const A = trainA();
      const B = trainB();
      [A, B].forEach((s) => rail.addSchedule(s));
      rail.addRun(mkLive(A, TODAY, [25, 25, 25], 3));
      rail.addRun(mkLive(B, TODAY, [0, 0, 0], 3));
      return rail;
    };
    const tomorrowFoggy = (t: number) => (t >= new Date(TOMORROW + "T00:00:00+05:30").getTime() ? 80 : 9000);
    const clear = await run(mk(), new FakeWeather(9000));
    const fog = await run(mk(), new FakeWeather(tomorrowFoggy));
    expect(fog.advice.connections[0]!.risk.pMiss).toBeGreaterThan(clear.advice.connections[0]!.risk.pMiss);
    expect(fog.advice.connections[0]!.reasons.join(" ")).toMatch(/Fog forecast/);
  });

  it("is low confidence and says why when nothing is known", async () => {
    const rail = new FakeRail();
    [trainA(), trainB()].forEach((s) => rail.addSchedule(s));
    const { advice } = await run(rail);
    expect(advice.confidence).toBe("low");
    expect(advice.connections[0]!.reasons.join(" ")).toMatch(/no recent running data/i);
  });

  it("degrades to cached data and notes it when live refresh fails", async () => {
    const rail = worldWithLateA();
    const db = new MemoryDb(() => NOW);
    await run(rail, new FakeWeather(), { logPredictions: false, alternatives: false }, legs(), db); // warms the cache
    rail.failLive = true;
    const later = NOW + 3 * 3600_000;
    const loader = new SignalLoader(db, rail, new FakeWeather(), later);
    const ctx = await makeCtx(db, testConfig, rail, loader, later, { logPredictions: false, alternatives: false });
    const advice = await advise(ctx, { legs: legs(), minTransferMin: 20 });
    expect(advice.connections[0]!.risk.pMiss).toBeGreaterThan(0.4); // still informed by the cached run
    expect(advice.notes.join(" ")).toMatch(/could not be refreshed/);
  });

  it("rejects invalid journeys with helpful messages", async () => {
    const rail = worldWithLateA();
    await expect(run(rail, undefined, undefined, [{ train: "12001", from: "YYY", to: "XXX", date: TOMORROW }, legs()[1]!])).rejects.toThrow(/comes after/);
    await expect(run(rail, undefined, undefined, [legs()[0]!, { train: "22001", from: "NNN", to: "ZZZ", date: TOMORROW }])).rejects.toThrow(/one station/);
    await expect(run(rail, undefined, undefined, [legs()[0]!, { train: "22001", from: "YYY", to: "ZZZ", date: TODAY }])).rejects.toBeInstanceOf(ValidationError);
    await expect(run(rail, undefined, undefined, [legs()[0]!, { train: "22001", from: "YYY", to: "ZZZ", date: addDays(TODAY, 4) }])).rejects.toThrow(/more than 48 hours/);
    await expect(run(rail, undefined, undefined, [legs()[0]!, { train: "99999", from: "YYY", to: "ZZZ", date: TOMORROW }])).rejects.toThrow(/not found/);
  });

  it("rejects a date the train does not run", async () => {
    const rail = worldWithLateA();
    rail.schedules.set("12001", { ...trainA(), runDays: ["sat"] });
    await expect(run(rail)).rejects.toThrow(/does not start/);
  });

  it("fails clearly without a data provider instead of inventing numbers", async () => {
    await expect(run(null)).rejects.toBeInstanceOf(DataUnavailableError);
  });

  it("stores forecasts for later scoring", async () => {
    const rail = worldWithLateA();
    const { db } = await run(rail, new FakeWeather(), { logPredictions: true, alternatives: false });
    const preds = await predictionsForDate(db, TOMORROW);
    expect(preds.length).toBeGreaterThanOrEqual(4);
    expect(preds.find((p) => p.train === "12001" && p.station === "YYY")).toBeTruthy();
  });

  it("does not spend provider calls beyond the cached state on a second identical request", async () => {
    const rail = worldWithLateA();
    const db = new MemoryDb(() => NOW);
    await run(rail, new FakeWeather(), { logPredictions: false, alternatives: true }, legs(), db);
    const first = rail.calls.length;
    await run(rail, new FakeWeather(), { logPredictions: false, alternatives: true }, legs(), db);
    expect(rail.calls.length).toBe(first);
  });
});

describe("when the provider allowance runs out", () => {
  it("says the alternative search could not run instead of claiming there are none", async () => {
    const rail = worldWithLateA();
    const db = new MemoryDb(() => NOW);
    await seedQuota(db);
    // warm the caches so only the alternative search needs fresh provider calls
    await run(rail, new FakeWeather(), { logPredictions: false, alternatives: false }, legs(), db);
    const budgeted = new BudgetedRail(rail, db, "ondemand", 0, () => NOW);
    const loader = new SignalLoader(db, budgeted, new FakeWeather(), NOW);
    const ctx = await makeCtx(db, testConfig, budgeted, loader, NOW, { logPredictions: false, alternatives: true });
    const advice = await advise(ctx, { legs: legs(), minTransferMin: 20 });
    expect(advice.connections[0]!.alternatives).toHaveLength(0);
    expect(advice.notes.join(" ")).toMatch(/Alternative trains could not be searched/);
    expect(advice.notes.join(" ")).toMatch(/allowance/);
  });
});

describe("earlier first train alternative", () => {
  it("labels the final destination, which is what its arrival time refers to", async () => {
    const rail = worldWithLateA();
    rail.addSchedule(
      mkSchedule({
        number: "12003",
        name: "Early Bird",
        stops: [
          { code: "XXX", name: "Xville", dep: "23:30", km: 0, day: 1 },
          { code: "YYY", name: "Yburg Jn", arr: "04:30", km: 400, day: 2 },
        ],
      }),
    );
    rail.betweenMap.set(`XXX|YYY|${TODAY}`, [
      { trainNumber: "12003", trainName: "Early Bird", trainType: "Express", runDays: ALL_DAYS, depTime: "23:30", depDay: 1, arrTime: "04:30", arrDay: 2, durationMin: 300, startDateHint: null },
    ]);
    const { advice } = await run(rail);
    const early = advice.connections[0]!.alternatives.find((a) => a.kind === "earlier-first-leg");
    expect(early).toBeDefined();
    expect(early!.train).toBe("12003");
    expect(early!.boardStation.code).toBe("XXX");
    expect(early!.alightStation.code).toBe("ZZZ"); // not YYY: arrivalP50Ms is the arrival at the end of the journey
  });
});

describe("recommend", () => {
  const alt = { kind: "later-train", train: "T", pCatch: 0.95, arrivalP80Ms: 1 } as never;
  const risk = (c: string, p: number) => ({ riskClass: c, pMiss: p, pCatch: 1 - p }) as never;
  it("does not tell the rider to abandon a plan that is probably fine", () => {
    expect(recommend([alt], risk("watch", 0.25))).toBeNull();
    expect(recommend([alt], risk("safe", 0.02))).toBeNull();
  });
  it("recommends a solid alternative when the connection is at real risk", () => {
    expect(recommend([alt], risk("risky", 0.45))).toBe(alt);
    expect(recommend([alt], risk("likely-miss", 0.9))).toBe(alt);
  });
});

describe("deps helper", () => {
  it("builds", () => {
    expect(mkDeps(null).deps.cfg.topicArn).toBe("arn:test");
  });
});

describe("journeys in progress", () => {
  const todayLegs = [
    { train: "12001", from: "XXX", to: "YYY", date: TODAY },
    { train: "22001", from: "YYY", to: "ZZZ", date: TODAY },
  ];
  const at = async (now: number) => {
    const rail = worldWithLateA();
    const db = new MemoryDb(() => now);
    await seedQuota(db);
    const loader = new SignalLoader(db, rail, new FakeWeather(), now);
    const ctx = await makeCtx(db, testConfig, rail, loader, now, { logPredictions: false, alternatives: false });
    return advise(ctx, { legs: todayLegs, minTransferMin: 20 });
  };
  const HOUR = 3_600_000;
  const midnight = NOW - 20 * HOUR; // NOW is 20:00 IST

  it("keeps assessing after the first train has arrived while a later train is still ahead", async () => {
    // 14:00: train 1 was due at 10:00 (more than 3 h ago) but train 2 only arrives at 15:00.
    const advice = await at(midnight + 14 * HOUR);
    expect(advice.connections).toHaveLength(1);
    // train 1 actually arrived 90 min late, after train 2 had left: the miss is certain
    expect(advice.connections[0]!.risk.pMiss).toBeGreaterThan(0.9);
  });

  it("still rejects a journey that is completely over", async () => {
    await expect(at(NOW)).rejects.toBeInstanceOf(ValidationError); // 20:00: last train was due at 15:00
  });
});

describe("departure times", () => {
  it("measures the departing train's worst case from its departure, never earlier than scheduled", async () => {
    const { advice } = await run(worldWithLateA());
    const from = advice.legs[1]!.from;
    expect(from.p80Ms).toBeGreaterThanOrEqual(from.p50Ms);
    expect(from.p90Ms).toBeGreaterThanOrEqual(from.p80Ms);
    expect(from.p50Ms).toBeGreaterThanOrEqual(from.schedMs);
    expect(from.p80Ms - from.schedMs).toBe(from.delayP80Min * 60_000);
  });
});

describe("finished runs", () => {
  it("are not fetched again from the provider: a completed run cannot change", async () => {
    const rail = worldWithLateA();
    const db = new MemoryDb(() => NOW);
    const { putRun } = await import("../src/store/repos");
    const done = mkLive(trainA(), TODAY, [90, 90, 90], 3, NOW - 5 * 3_600_000); // fetched 5 h ago, all stops reached
    await putRun(db, done);
    const loader = new SignalLoader(db, rail, new FakeWeather(), NOW);
    const r = await loader.runFor("12001", TODAY);
    expect(r?.startDate).toBe(TODAY);
    expect(rail.calls.filter((c) => c.startsWith("live:12001"))).toEqual([]);
    // an unfinished run of the same age is refreshed
    await putRun(db, mkLive(trainA(), addDays(TODAY, -1), [30, 30, 30], 1, NOW - 5 * 3_600_000));
    rail.addRun(mkLive(trainA(), addDays(TODAY, -1), [30, 30, 30], 3), false);
    await loader.runFor("12001", addDays(TODAY, -1));
    expect(rail.calls).toContain(`live:12001:${addDays(TODAY, -1)}`);
  });
});

describe("a train that leaves later today", () => {
  it("is forecast from its latest started run, not shown as on time because today's run has not begun", async () => {
    const HOUR = 3_600_000;
    const early = NOW - 17 * HOUR; // 03:00 IST today; train 1 leaves at 06:00
    const rail = new FakeRail();
    const A = trainA();
    const B = trainB();
    [A, B].forEach((s) => rail.addSchedule(s));
    rail.addRun(mkLive(A, TODAY, [], 0, early)); // provider's "current" run: not started, no delay
    rail.addRun(mkLive(A, addDays(TODAY, -1), [90, 90, 90], 3, early), false); // yesterday it ran 90 min late
    rail.addRun(mkLive(B, TODAY, [], 0, early));
    const db = new MemoryDb(() => early);
    await seedQuota(db);
    const loader = new SignalLoader(db, rail, new FakeWeather(), early);
    const ctx = await makeCtx(db, testConfig, rail, loader, early, { logPredictions: false, alternatives: false });
    const advice = await advise(ctx, {
      legs: [
        { train: "12001", from: "XXX", to: "YYY", date: TODAY },
        { train: "22001", from: "YYY", to: "ZZZ", date: TODAY },
      ],
      minTransferMin: 20,
    });
    const leg = advice.legs[0]!;
    expect(leg.basis).toBe("forecast");
    expect(leg.to.delayMin).toBeGreaterThan(30); // it used to say 0 ("on time", high confidence)
    expect(advice.connections[0]!.risk.pMiss).toBeGreaterThan(0.5);
    expect(advice.connections[0]!.reasons.join(" ")).toMatch(/The latest run of 12001 \(started .*\) was about 90 min late/);
    expect(rail.calls).toContain(`live:12001:${addDays(TODAY, -1)}`);
  });
});

describe("evening trains checked for tomorrow", () => {
  it("use yesterday's run when today's has not started yet", async () => {
    const HOUR = 3_600_000;
    const afternoon = NOW - 5 * HOUR; // 15:00 IST
    const evening = mkSchedule({
      number: "13001",
      name: "Evening Mail",
      stops: [
        { code: "XXX", name: "Xville", dep: "20:00", km: 0 },
        { code: "YYY", name: "Yburg Jn", arr: "23:00", km: 300 },
      ],
    });
    const rail = new FakeRail();
    rail.addSchedule(evening);
    rail.addRun(mkLive(evening, TODAY, [], 0, afternoon)); // tonight's run: not started
    rail.addRun(mkLive(evening, addDays(TODAY, -1), [80, 80], 2, afternoon), false); // yesterday: 80 min late
    const db = new MemoryDb(() => afternoon);
    const loader = new SignalLoader(db, rail, new FakeWeather(), afternoon);
    const sig = await loader.signalsFor(evening, addDays(TODAY, 1));
    expect(sig.liveRun?.startDate).toBe(addDays(TODAY, -1));
    expect(rail.calls).toContain(`live:13001:${addDays(TODAY, -1)}`);
    // never asks the provider about a run that cannot have started (a future day)
    expect(rail.calls.some((c) => c === `live:13001:${addDays(TODAY, 1)}`)).toBe(false);
  });
});
