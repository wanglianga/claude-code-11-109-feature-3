// 基准入口：npm run bench
// 打印 1000×1000 满版 C 的两种表示对比，以及连续挖空过程中
// 区域表示的实际区域数与逐格表示的实际着墨格数（非文件大小）。

import { runSpotBench } from '../src/domain/spotBench';

const result = runSpotBench();

const fmt = (n: number): string => n.toLocaleString('en-US');
const ms = (n: number): string => `${n.toFixed(2)}ms`;

console.log(`# 专色分版表示基准（${result.gridW}×${result.gridH} 整数网格）`);
console.log('');
console.log('| 步骤 | 操作 | 区域数（区域表示） | C 着墨格 | M 着墨格 | 区域耗时 | 逐格耗时 |');
console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: |');

const printRow = (r: {
  step: number;
  label: string;
  regionCount: number;
  inkedC: number;
  inkedM: number;
  regionMs: number;
  cellMs: number;
}): void => {
  console.log(
    `| ${r.step} | ${r.label} | ${fmt(r.regionCount)} | ${fmt(r.inkedC)} | ` +
      `${fmt(r.inkedM)} | ${ms(r.regionMs)} | ${ms(r.cellMs)} |`,
  );
};

printRow(result.base);
const every = Math.max(1, Math.floor(result.steps.length / 10));
for (const rec of result.steps) {
  if (rec.step % every === 0 || rec.step === result.steps.length) {
    printRow(rec);
  }
}

const last = result.steps[result.steps.length - 1];
console.log('');
console.log('## 汇总');
console.log(`- 满版打底：区域表示 ${result.base.regionCount} 个区域；` +
  `逐格表示 ${fmt(result.base.inkedC)} 个 C 颜色位置。`);
console.log(`- 连续 ${result.steps.length} 次挖空后：区域表示 ${fmt(last.regionCount)} 个区域；` +
  `逐格表示 C ${fmt(last.inkedC)} + M ${fmt(last.inkedM)} 个颜色位置。`);
console.log(`- 累计编辑耗时：区域表示 ${ms(result.totalRegionMs)}；` +
  `逐格表示 ${ms(result.totalCellMs)}。`);
console.log(`- 两种表示结束一致性（逐格比对）：${result.enginesAgree ? '通过' : '不一致！'}`);

if (!result.enginesAgree) {
  process.exitCode = 1;
}
