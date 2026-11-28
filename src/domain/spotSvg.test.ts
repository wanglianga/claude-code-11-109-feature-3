import { describe, expect, it } from 'vitest';
import {
  SpotError,
  computeSeparations,
  rasterizeSeparations,
  workedExamplePrimitives,
  type SpotPrimitive,
} from './spot';
import {
  cellsFromParsedPlate,
  parsePlateSvg,
  plateToSvg,
  separationsToSvgChannels,
  verifyPlateRoundTrip,
} from './spotSvg';

const ids: [string, string] = ['prim_c', 'prim_m'];

describe('分通道 SVG 导出与读回', () => {
  it('挖空算例两个通道读回后逐格相同', () => {
    const sep = computeSeparations(4, 4, workedExamplePrimitives('knockout', ids));
    const channels = separationsToSvgChannels(sep);
    for (const ink of ['C', 'M'] as const) {
      const result = verifyPlateRoundTrip(sep, ink, channels[ink]);
      expect(result.ok).toBe(true);
      expect(result.diffCells).toBe(0);
      expect(result.message).toContain('逐格相同');
    }
  });

  it('叠印算例与跨纸边裁剪后的读回同样逐格相同', () => {
    const prims: SpotPrimitive[] = [
      ...workedExamplePrimitives('overprint', ids),
      { id: 'prim_edge', ink: 'M', mode: 'knockout', x: -1, y: 3, w: 6, h: 3 },
    ];
    const sep = computeSeparations(4, 4, prims);
    for (const ink of ['C', 'M'] as const) {
      const svg = plateToSvg(ink, sep.plates[ink], 4, 4);
      const parsed = parsePlateSvg(svg);
      expect(parsed.ink).toBe(ink);
      expect(parsed.gridW).toBe(4);
      expect(parsed.gridH).toBe(4);
      const restored = cellsFromParsedPlate(parsed);
      const expected = rasterizeSeparations(sep);
      // 读回文件只含当前通道，逐格比对该通道
      expect(restored.bits[ink]).toEqual(expected.bits[ink]);
      expect(verifyPlateRoundTrip(sep, ink, svg).ok).toBe(true);
    }
  });

  it('空墨版导出为空矩形列表，读回仍逐格相同', () => {
    const sep = computeSeparations(4, 4, workedExamplePrimitives('knockout', ids));
    // 该算例两版均非空；构造一个 M 全被清掉的场景
    const cleared = computeSeparations(4, 4, [
      { id: 'm', ink: 'M', mode: 'knockout', x: 0, y: 0, w: 1, h: 1 },
      { id: 'c', ink: 'C', mode: 'knockout', x: 0, y: 0, w: 4, h: 4 },
    ]);
    const svg = plateToSvg('M', cleared.plates.M, 4, 4);
    expect(verifyPlateRoundTrip(cleared, 'M', svg).ok).toBe(true);
    expect(sep.plates.M.length).toBeGreaterThan(0);
  });

  it('导出的 SVG 带网格与色名标记，矩形保留整数坐标与来源', () => {
    const sep = computeSeparations(4, 4, workedExamplePrimitives('knockout', ids));
    const svg = plateToSvg('C', sep.plates.C, 4, 4);
    expect(svg).toContain('data-format="spot-plate"');
    expect(svg).toContain('data-ink="C"');
    expect(svg).toContain('data-grid-w="4"');
    expect(svg).toContain('data-src="prim_c"');
  });
});

describe('分版 SVG 读回的错误分类（不默认按黑色处理）', () => {
  const sep = computeSeparations(4, 4, workedExamplePrimitives('knockout', ids));

  it('非法色名', () => {
    const bad = '<svg data-format="spot-plate" data-ink="K" data-grid-w="4" data-grid-h="4"></svg>';
    expect(() => parsePlateSvg(bad)).toThrow(/非法色名/);
    try {
      parsePlateSvg(bad);
      expect.unreachable();
    } catch (err) {
      expect((err as SpotError).code).toBe('BAD_INK');
    }
  });

  it('负尺寸矩形', () => {
    const bad =
      '<svg data-format="spot-plate" data-ink="C" data-grid-w="4" data-grid-h="4">' +
      '<rect x="0" y="0" width="-2" height="1"/></svg>';
    expect(() => parsePlateSvg(bad)).toThrow(/负尺寸/);
  });

  it('完全在网格外（裁空）与部分越界分别报错', () => {
    const outside =
      '<svg data-format="spot-plate" data-ink="C" data-grid-w="4" data-grid-h="4">' +
      '<rect x="9" y="0" width="2" height="1"/></svg>';
    expect(() => parsePlateSvg(outside)).toThrow(/裁空/);
    const overflow =
      '<svg data-format="spot-plate" data-ink="C" data-grid-w="4" data-grid-h="4">' +
      '<rect x="3" y="0" width="2" height="1"/></svg>';
    expect(() => parsePlateSvg(overflow)).toThrow(/越界/);
  });

  it('非整数坐标与缺格式标记', () => {
    const nonInt =
      '<svg data-format="spot-plate" data-ink="C" data-grid-w="4" data-grid-h="4">' +
      '<rect x="0.5" y="0" width="2" height="1"/></svg>';
    expect(() => parsePlateSvg(nonInt)).toThrow(/整数/);
    expect(() => parsePlateSvg('<svg viewBox="0 0 4 4"></svg>')).toThrow(/不是本工作台/);
    expect(() => parsePlateSvg('not a svg')).toThrow(/不是本工作台/);
  });

  it('通道不符与网格不符', () => {
    const svgC = plateToSvg('C', sep.plates.C, 4, 4);
    expect(() => verifyPlateRoundTrip(sep, 'M', svgC)).toThrow(/通道不符/);
    const other = computeSeparations(8, 8, []);
    expect(() => verifyPlateRoundTrip(other, 'C', svgC)).toThrow(/网格不符/);
  });

  it('篡改一格后读回校验能发现差异', () => {
    const svgC = plateToSvg('C', sep.plates.C, 4, 4);
    // (1,1) 是被 M 挖掉的格，补回一个矩形即与当前分版不一致
    const tampered = svgC.replace('</svg>', '  <rect x="1" y="1" width="1" height="1"/>\n</svg>');
    const result = verifyPlateRoundTrip(sep, 'C', tampered);
    expect(result.ok).toBe(false);
    expect(result.diffCells).toBeGreaterThan(0);
  });
});
