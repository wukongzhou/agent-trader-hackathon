// bars.ts — load the published dev window (make.fun BTC 24h race kit dataset).
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { SimBar } from "./sim.ts";

export const DEV_BARS_PATH =
  "/home/hatch/workspace/makefun-watch/btc-race-24h-20261201-1800/kit/dataset/bars/CBBTC.ndjson.gz";

export function loadDevBars(path = DEV_BARS_PATH): SimBar[] {
  const text = gunzipSync(readFileSync(path)).toString("utf8");
  const bars: SimBar[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const b = JSON.parse(line);
    bars.push({
      t: b.t,
      o: Number(b.o) / 1e5,
      h: Number(b.h) / 1e5,
      l: Number(b.l) / 1e5,
      c: Number(b.c) / 1e5,
      od: Number(b.o_depth[0]) / 1e6,
      cd: Number(b.c_depth[0]) / 1e6,
    });
  }
  return bars;
}
