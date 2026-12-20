import type { LiveRun, QuotaInfo, TrainBetweenEntry, TrainSchedule } from "../types";

export interface RailProvider {
  schedule(trainNumber: string): Promise<TrainSchedule>;
  /** `date` = day the run departs its source. Omit to get the run currently in progress. */
  live(trainNumber: string, date?: string): Promise<LiveRun>;
  /** Direct trains from `from` to `to` on `date`, the day the train is at `from` (the boarding date). */
  between(from: string, to: string, date: string): Promise<TrainBetweenEntry[]>;
  /** Every station, as [code, name] pairs (one request returns the whole list). */
  stations(): Promise<[string, string][]>;
}

export type QuotaListener = (q: QuotaInfo) => void | Promise<void>;
