import { describe, expect, it } from 'vitest';
import { BENCH_GRID, BENCH_STEPS, runSpotBench } from './spotBench';

describe('分版表示基准：1000×1000 满版 C + 连续挖空', () => {
  it('满版打底：区域表示 1 个区域，逐格表示 1,000,000 个颜色位置', () => {
    const result = runSpotBench(0);
    expect(result.gridW).toBe(BENCH_GRID);
    expect(result.base.regionCount).toBe(1);
    expect(result.base.inkedC).toBe(1_000_000);
    expect(result.base.inkedM).toBe(0);
    expect(result.steps).toHaveLength(0);
    expect(result.enginesAgree).toBe(true);
  });

  it('连续 200 次挖空后记录到实际区域数与格数（确定性种子）', () => {
    const result = runSpotBench(BENCH_STEPS);
    expect(result.steps).toHaveLength(200);
    const last = result.steps[result.steps.length - 1];
    // 区域表示随交叠切分增长，但仍远小于逐格位置数
    expect(last.regionCount).toBe(689);
    expect(last.regionCount).toBeLessThan(1_000_000 / 100);
    // 逐格表示的实际着墨格数（种子固定，数值可复现）
    expect(last.inkedC).toBe(779_943);
    expect(last.inkedM).toBe(220_057);
    expect(last.inkedC + last.inkedM).toBe(1_000_000);
    // 每一步都记录了两种表示的实际计数，而不是文件大小
    for (const rec of result.steps) {
      expect(rec.regionCount).toBeGreaterThan(0);
      expect(rec.inkedC + rec.inkedM).toBe(1_000_000);
    }
    // 两种表示在负载结束时逐格一致
    expect(result.enginesAgree).toBe(true);
  });

  it('小负载下两种引擎同样一致（跨纸边挖空也计入）', () => {
    const result = runSpotBench(20, 99);
    expect(result.steps).toHaveLength(20);
    expect(result.enginesAgree).toBe(true);
    expect(result.steps[0].regionCount).toBeGreaterThan(1);
  });
});
