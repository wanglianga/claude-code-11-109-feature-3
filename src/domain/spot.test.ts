import { describe, expect, it } from 'vitest';
import {
  CellEngine,
  RegionEngine,
  SpotError,
  cellPlatesEqual,
  computeCellPlates,
  computeSeparations,
  countInked,
  createEmptySpotProof,
  explainCell,
  hitTest,
  inkBitsAt,
  normalizePrimitive,
  pseudoColorOf,
  rasterizeSeparations,
  spotPlateStatus,
  validateGridSize,
  workedExamplePrimitives,
  type SpotPrimitive,
} from './spot';
import { mulberry32 } from './spotBench';

const ids: [string, string] = ['prim_c', 'prim_m'];

function countsOf(prims: SpotPrimitive[], w = 4, h = 4) {
  const sep = computeSeparations(w, h, prims);
  const cells = rasterizeSeparations(sep);
  return { sep, cells, counts: countInked(cells) };
}

describe('题面 4×4 标准算例', () => {
  it('满铺 C 后 (1,1) 画 2×2 M：挖空 → C 12 格、M 4 格', () => {
    const { counts } = countsOf(workedExamplePrimitives('knockout', ids));
    expect(counts).toEqual({ C: 12, M: 4 });
  });

  it('同一构图：叠印 → C 16 格、M 4 格（下层 C 保留）', () => {
    const { counts } = countsOf(workedExamplePrimitives('overprint', ids));
    expect(counts).toEqual({ C: 16, M: 4 });
  });

  it('调换次序后满版挖空 C 清掉 M：C 16 格、M 0 格（旧墨版必须重算）', () => {
    const [fullC, mRect] = workedExamplePrimitives('overprint', ids);
    const swapped = [mRect, fullC];
    const { counts } = countsOf(swapped);
    expect(counts).toEqual({ C: 16, M: 0 });
  });

  it('区域表示紧凑：挖空算例 C 版 4 个区域、M 版 1 个区域', () => {
    const { sep } = countsOf(workedExamplePrimitives('knockout', ids));
    expect(sep.plates.C).toHaveLength(4);
    expect(sep.plates.M).toHaveLength(1);
    expect(sep.regionCount).toBe(5);
  });

  it('逐格与区域两种表示结果一致', () => {
    for (const mode of ['knockout', 'overprint'] as const) {
      const prims = workedExamplePrimitives(mode, ids);
      const sep = computeSeparations(4, 4, prims);
      const direct = computeCellPlates(4, 4, prims);
      expect(cellPlatesEqual(rasterizeSeparations(sep), direct)).toBe(true);
    }
  });
});

describe('边界：完全重叠、共边、连续挖空、跨纸边', () => {
  it('完全重叠：顶层挖空完全清掉下层再涂本色', () => {
    const prims: SpotPrimitive[] = [
      { id: 'a', ink: 'C', mode: 'knockout', x: 0, y: 0, w: 2, h: 2 },
      { id: 'b', ink: 'M', mode: 'knockout', x: 0, y: 0, w: 2, h: 2 },
    ];
    const { counts } = countsOf(prims);
    expect(counts).toEqual({ C: 0, M: 4 });
    // 再叠印 C：两墨同格共存
    const prims2 = [...prims, { id: 'c', ink: 'C', mode: 'overprint', x: 0, y: 0, w: 2, h: 2 } as SpotPrimitive];
    expect(countsOf(prims2).counts).toEqual({ C: 4, M: 4 });
  });

  it('共边不串墨：左闭右开，相邻矩形各占各的格', () => {
    const prims: SpotPrimitive[] = [
      { id: 'a', ink: 'C', mode: 'knockout', x: 0, y: 0, w: 2, h: 2 },
      { id: 'b', ink: 'M', mode: 'knockout', x: 2, y: 0, w: 2, h: 2 },
    ];
    const { cells } = countsOf(prims);
    expect(inkBitsAt(cells, 1, 0)).toEqual({ C: 1, M: 0 });
    expect(inkBitsAt(cells, 2, 0)).toEqual({ C: 0, M: 1 });
    expect(inkBitsAt(cells, 0, 1)).toEqual({ C: 1, M: 0 });
    expect(inkBitsAt(cells, 3, 1)).toEqual({ C: 0, M: 1 });
  });

  it('连续挖空：同一位置反复挖空，后涂的墨覆盖先涂的', () => {
    const prims: SpotPrimitive[] = [
      { id: 'a', ink: 'C', mode: 'knockout', x: 0, y: 0, w: 4, h: 4 },
      { id: 'b', ink: 'M', mode: 'knockout', x: 1, y: 1, w: 2, h: 2 },
      { id: 'c', ink: 'C', mode: 'knockout', x: 1, y: 1, w: 2, h: 2 },
      { id: 'd', ink: 'M', mode: 'knockout', x: 1, y: 1, w: 2, h: 2 },
    ];
    const { counts } = countsOf(prims);
    expect(counts).toEqual({ C: 12, M: 4 });
  });

  it('跨纸边：超出页面的部分裁去，页内墨位正确', () => {
    const prims: SpotPrimitive[] = [
      { id: 'a', ink: 'C', mode: 'knockout', x: -2, y: -2, w: 4, h: 4 },
      { id: 'b', ink: 'M', mode: 'overprint', x: 2, y: 2, w: 10, h: 10 },
    ];
    const { cells, counts } = countsOf(prims);
    expect(counts).toEqual({ C: 4, M: 4 });
    expect(inkBitsAt(cells, 0, 0)).toEqual({ C: 1, M: 0 });
    expect(inkBitsAt(cells, 3, 3)).toEqual({ C: 0, M: 1 });
    expect(inkBitsAt(cells, 2, 2)).toEqual({ C: 0, M: 1 });
  });

  it('上闭下开：矩形底边不含下一行', () => {
    const prims: SpotPrimitive[] = [
      { id: 'a', ink: 'C', mode: 'knockout', x: 0, y: 0, w: 4, h: 2 },
    ];
    const { cells } = countsOf(prims);
    expect(inkBitsAt(cells, 0, 1)).toEqual({ C: 1, M: 0 });
    expect(inkBitsAt(cells, 0, 2)).toEqual({ C: 0, M: 0 });
  });
});

describe('校验：非法色名 / 负尺寸 / 非整数 / 裁空 分别提示', () => {
  it('非法色名报 BAD_INK，明确不会默认按黑色处理', () => {
    try {
      normalizePrimitive({ ink: 'K', mode: 'knockout', x: 0, y: 0, w: 1, h: 1 }, 4, 4, 'p');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(SpotError);
      expect((err as SpotError).code).toBe('BAD_INK');
      expect((err as Error).message).toContain('非法色名');
      expect((err as Error).message).toContain('黑色');
    }
  });

  it('负尺寸与零尺寸报 BAD_SIZE', () => {
    expect(() =>
      normalizePrimitive({ ink: 'C', mode: 'knockout', x: 0, y: 0, w: -2, h: 1 }, 4, 4, 'p'),
    ).toThrow(/负尺寸/);
    expect(() =>
      normalizePrimitive({ ink: 'C', mode: 'knockout', x: 0, y: 0, w: 2, h: 0 }, 4, 4, 'p'),
    ).toThrow(/负尺寸/);
  });

  it('非整数坐标报 NON_INTEGER', () => {
    expect(() =>
      normalizePrimitive({ ink: 'C', mode: 'knockout', x: 0.5, y: 0, w: 1, h: 1 }, 4, 4, 'p'),
    ).toThrow(/整数/);
    expect(() =>
      normalizePrimitive({ ink: 'C', mode: 'knockout', x: 0, y: 0, w: Number('x'), h: 1 }, 4, 4, 'p'),
    ).toThrow(/整数/);
  });

  it('完全在页外报 CLIPPED_EMPTY（裁空）', () => {
    try {
      normalizePrimitive({ ink: 'M', mode: 'overprint', x: 10, y: 0, w: 2, h: 2 }, 4, 4, 'p');
      expect.unreachable();
    } catch (err) {
      expect((err as SpotError).code).toBe('CLIPPED_EMPTY');
      expect((err as Error).message).toContain('裁空');
    }
  });

  it('非法属性报 BAD_MODE', () => {
    expect(() =>
      normalizePrimitive({ ink: 'C', mode: 'trapping', x: 0, y: 0, w: 1, h: 1 }, 4, 4, 'p'),
    ).toThrow(/非法属性/);
  });

  it('网格尺寸校验：非整数、负值、超限分别拒绝', () => {
    expect(() => validateGridSize(0, 4)).toThrow(/网格/);
    expect(() => validateGridSize(4.5, 4)).toThrow(/整数/);
    expect(() => validateGridSize(1000, 4)).toThrow(/最大/);
    expect(() => validateGridSize(16, 16)).not.toThrow();
  });
});

describe('图元命中与顺序解释', () => {
  const prims = workedExamplePrimitives('knockout', ids);

  it('命中返回自顶向下的覆盖图元', () => {
    const hits = hitTest(prims, 4, 4, 1, 1);
    expect(hits.map((h) => h.prim.id)).toEqual(['prim_m', 'prim_c']);
    // 未被 M 覆盖的角格只命中底层 C
    expect(hitTest(prims, 4, 4, 0, 0).map((h) => h.prim.id)).toEqual(['prim_c']);
    // 空白格无命中
    expect(hitTest(prims, 4, 4, 3, 3).map((h) => h.prim.id)).toEqual(['prim_c']);
    expect(hitTest([], 4, 4, 0, 0)).toEqual([]);
  });

  it('顺序解释逐格重演墨位变化并给出来源', () => {
    const at11 = explainCell(prims, 4, 4, 1, 1);
    expect(at11.steps).toHaveLength(2);
    expect(at11.steps[0].action).toContain('挖空');
    expect(at11.steps[0].bitsAfter).toEqual({ C: 1, M: 0 });
    expect(at11.steps[1].bitsAfter).toEqual({ C: 0, M: 1 });
    expect(at11.finalBits).toEqual({ C: 0, M: 1 });
    expect(at11.sources).toEqual({ C: null, M: 'prim_m' });

    const at00 = explainCell(prims, 4, 4, 0, 0);
    expect(at00.finalBits).toEqual({ C: 1, M: 0 });
    expect(at00.sources).toEqual({ C: 'prim_c', M: null });
  });

  it('叠印格的解释保留两墨来源', () => {
    const over = workedExamplePrimitives('overprint', ids);
    const at = explainCell(over, 4, 4, 1, 1);
    expect(at.finalBits).toEqual({ C: 1, M: 1 });
    expect(at.sources).toEqual({ C: 'prim_c', M: 'prim_m' });
    expect(at.steps[1].action).toContain('叠印');
  });
});

describe('伪彩与墨版状态', () => {
  it('组合伪彩只作示意：C/M/叠印/纸色四态', () => {
    expect(pseudoColorOf({ C: 1, M: 0 })).not.toBe(pseudoColorOf({ C: 0, M: 1 }));
    expect(pseudoColorOf({ C: 1, M: 1 })).not.toBe(pseudoColorOf({ C: 1, M: 0 }));
    expect(pseudoColorOf({ C: 0, M: 0 })).toBe('#ffffff');
  });

  it('墨版状态由版本推导：确认后改版即待重审', () => {
    const proof = createEmptySpotProof('page_x');
    expect(spotPlateStatus(proof)).toBe('draft');
    const confirmed = { ...proof, reviewedVersion: 1, confirmedVersion: 1 };
    expect(spotPlateStatus(confirmed)).toBe('confirmed');
    const edited = { ...confirmed, version: 2 };
    expect(spotPlateStatus(edited)).toBe('pending-review');
    const reopened = { ...proof, lastConfirmed: { version: 3, at: 1 } };
    expect(spotPlateStatus(reopened)).toBe('pending-review');
  });
});

describe('两种表示在随机编辑负载下逐格一致', () => {
  it('区域引擎与逐格引擎对同一随机图元栈结果相同', () => {
    const rand = mulberry32(42);
    const prims: SpotPrimitive[] = [];
    for (let i = 0; i < 60; i += 1) {
      const w = 1 + Math.floor(rand() * 6);
      const h = 1 + Math.floor(rand() * 6);
      // 允许跨纸边（起点可为负），但保证至少一格在页内
      prims.push({
        id: `p${i}`,
        ink: rand() < 0.5 ? 'C' : 'M',
        mode: rand() < 0.5 ? 'knockout' : 'overprint',
        x: Math.floor(rand() * (20 + w - 1)) - (w - 1),
        y: Math.floor(rand() * (16 + h - 1)) - (h - 1),
        w,
        h,
      });
    }
    const sep = computeSeparations(20, 16, prims);
    const direct = computeCellPlates(20, 16, prims);
    expect(cellPlatesEqual(rasterizeSeparations(sep), direct)).toBe(true);
    // 区域表内不应有互交矩形（互不相交是区域表示的不变量）
    for (const ink of ['C', 'M'] as const) {
      const rects = sep.plates[ink];
      for (let i = 0; i < rects.length; i += 1) {
        for (let j = i + 1; j < rects.length; j += 1) {
          const a = rects[i];
          const b = rects[j];
          const overlap =
            a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
          expect(overlap).toBe(false);
        }
      }
    }
  });

  it('增量引擎与整体重算一致（RegionEngine/CellEngine apply 序列）', () => {
    const rand = mulberry32(7);
    const region = new RegionEngine(12, 10);
    const cell = new CellEngine(12, 10);
    const prims: SpotPrimitive[] = [];
    for (let i = 0; i < 30; i += 1) {
      const w = 1 + Math.floor(rand() * 5);
      const h = 1 + Math.floor(rand() * 5);
      const prim: SpotPrimitive = {
        id: `q${i}`,
        ink: i % 2 === 0 ? 'C' : 'M',
        mode: rand() < 0.6 ? 'knockout' : 'overprint',
        x: Math.floor(rand() * (12 + w - 1)) - (w - 1),
        y: Math.floor(rand() * (10 + h - 1)) - (h - 1),
        w,
        h,
      };
      prims.push(prim);
      region.apply(prim);
      cell.apply(prim);
    }
    const replay = computeSeparations(12, 10, prims);
    expect(region.regionCount()).toBe(replay.regionCount);
    const fromRegion = rasterizeSeparations({
      gridW: 12,
      gridH: 10,
      plates: region.plates,
      regionCount: region.regionCount(),
    });
    expect(cellPlatesEqual(fromRegion, { gridW: 12, gridH: 10, bits: cell.bits })).toBe(true);
  });
});
