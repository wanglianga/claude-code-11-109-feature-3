// 分版表示基准（题面要求的实际工作量对比，不拿标签文件大小冒充）：
// 1000×1000 满版 C —— 区域表示只有 1 个区域，逐格表示是 1,000,000 个颜色位置；
// 随后连续加挖空矩形，逐步记录两种表示的实际区域数 / 着墨格数与耗时。
// 运行：npm run bench

import {
  CellEngine,
  RegionEngine,
  countInked,
  type SpotPrimitive,
} from './spot';

export const BENCH_GRID = 1000;
export const BENCH_STEPS = 200;
export const BENCH_SEED = 20261128;

export interface BenchStepRecord {
  /** 0 表示满版打底，1..N 为第几个挖空矩形 */
  step: number;
  label: string;
  /** 区域表示：全部墨版的区域总数 */
  regionCount: number;
  /** 逐格表示：各墨着墨格数 */
  inkedC: number;
  inkedM: number;
  /** 本步两种表示各自的编辑耗时（毫秒） */
  regionMs: number;
  cellMs: number;
}

export interface BenchResult {
  gridW: number;
  gridH: number;
  base: BenchStepRecord;
  steps: BenchStepRecord[];
  totalRegionMs: number;
  totalCellMs: number;
  /** 基准结束时区域引擎与逐格引擎的墨位是否一致 */
  enginesAgree: boolean;
}

/** 确定性伪随机（mulberry32）：同一 seed 下基准完全可复现 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function snapshotCounts(region: RegionEngine, cell: CellEngine) {
  const counts = countInked({ gridW: cell.gridW, gridH: cell.gridH, bits: cell.bits });
  return { regionCount: region.regionCount(), inkedC: counts.C, inkedM: counts.M };
}

/**
 * 工作负载：满版 C 打底后，连续加 `steps` 个挖空矩形（C/M 交替，
 * 位置允许跨纸边以触发裁剪，但保证至少覆盖一格）。
 */
export function runSpotBench(
  steps: number = BENCH_STEPS,
  seed: number = BENCH_SEED,
): BenchResult {
  const rand = mulberry32(seed);
  const region = new RegionEngine(BENCH_GRID, BENCH_GRID);
  const cell = new CellEngine(BENCH_GRID, BENCH_GRID);
  const now = (): number => performance.now();

  const applyBoth = (prim: SpotPrimitive): { regionMs: number; cellMs: number } => {
    const t0 = now();
    region.apply(prim);
    const t1 = now();
    cell.apply(prim);
    const t2 = now();
    return { regionMs: t1 - t0, cellMs: t2 - t1 };
  };

  const basePrim: SpotPrimitive = {
    id: 'bench_base',
    ink: 'C',
    mode: 'knockout',
    x: 0,
    y: 0,
    w: BENCH_GRID,
    h: BENCH_GRID,
  };
  const baseMs = applyBoth(basePrim);
  const baseCounts = snapshotCounts(region, cell);
  const base: BenchStepRecord = {
    step: 0,
    label: `满版 C 挖空打底（${BENCH_GRID}×${BENCH_GRID}）`,
    regionCount: baseCounts.regionCount,
    inkedC: baseCounts.inkedC,
    inkedM: baseCounts.inkedM,
    regionMs: baseMs.regionMs,
    cellMs: baseMs.cellMs,
  };

  const records: BenchStepRecord[] = [];
  let totalRegionMs = baseMs.regionMs;
  let totalCellMs = baseMs.cellMs;
  for (let i = 1; i <= steps; i += 1) {
    const w = 8 + Math.floor(rand() * 113); // 8..120
    const h = 8 + Math.floor(rand() * 113);
    // 允许跨纸边：起点落在 [-(w-1), W-1]，保证至少一格在页内
    const x = Math.floor(rand() * (BENCH_GRID + w - 1)) - (w - 1);
    const y = Math.floor(rand() * (BENCH_GRID + h - 1)) - (h - 1);
    const ink = i % 2 === 0 ? 'M' : 'C';
    const prim: SpotPrimitive = {
      id: `bench_ko_${i}`,
      ink,
      mode: 'knockout',
      x,
      y,
      w,
      h,
    };
    const ms = applyBoth(prim);
    totalRegionMs += ms.regionMs;
    totalCellMs += ms.cellMs;
    const counts = snapshotCounts(region, cell);
    records.push({
      step: i,
      label: `挖空 ${ink} (${x},${y}) ${w}×${h}`,
      regionCount: counts.regionCount,
      inkedC: counts.inkedC,
      inkedM: counts.inkedM,
      regionMs: ms.regionMs,
      cellMs: ms.cellMs,
    });
  }

  // 结束一致性核对：区域表示栅格化后必须与逐格表示逐格相同
  const raster = {
    C: new Uint8Array(BENCH_GRID * BENCH_GRID),
    M: new Uint8Array(BENCH_GRID * BENCH_GRID),
  };
  for (const inkName of ['C', 'M'] as const) {
    for (const r of region.plates[inkName]) {
      for (let y = r.y; y < r.y + r.h; y += 1) {
        const row = y * BENCH_GRID;
        raster[inkName].fill(1, row + r.x, row + r.x + r.w);
      }
    }
  }
  let enginesAgree = true;
  for (const inkName of ['C', 'M'] as const) {
    const a = raster[inkName];
    const b = cell.bits[inkName];
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) {
        enginesAgree = false;
        break;
      }
    }
  }

  return {
    gridW: BENCH_GRID,
    gridH: BENCH_GRID,
    base,
    steps: records,
    totalRegionMs,
    totalCellMs,
    enginesAgree,
  };
}
