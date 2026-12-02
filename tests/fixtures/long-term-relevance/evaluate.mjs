import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildDeepTalkContext } from '../../../js/deeptalk-context.js';

const read = name => JSON.parse(readFileSync(new URL(name + '.json', import.meta.url), 'utf8'));
const memories = read('memories').map((row, index) => ({ ...row, status: 'active', injection_mode: 'normal',
  updated_at: Date.UTC(2026, 10, index + 1) }));
const zeroCarry = new Set(['D03', 'D09', 'D11', 'D16', 'D17', 'D18', 'D20', 'H02', 'H06', 'H07', 'H10']);

export function evaluate(split, build = buildDeepTalkContext) {
  if (split !== 'development' && split !== 'holdout') throw new Error('Use development or holdout.');
  const rows = read(split).map(sample => {
    const context = build({ text: sample.text, memory: { longTerm: memories }, prepareOnly: true });
    const picked = context.used.filter(ref => ref.longTerm).map(ref => ref.key.slice('memory/'.length));
    return { ...sample, picked, extra: picked.filter(id => !sample.expected.includes(id)),
      missed: sample.expected.filter(id => !picked.includes(id)) };
  });
  const positives = rows.reduce((sum, row) => sum + row.expected.length, 0);
  const negatives = rows.length * memories.length - positives;
  const falsePositives = rows.reduce((sum, row) => sum + row.extra.length, 0);
  const falseNegatives = rows.reduce((sum, row) => sum + row.missed.length, 0);
  const falsePositiveRate = falsePositives / negatives;
  const falseNegativeRate = falseNegatives / positives;
  const zeroCarryFailures = rows.filter(row => zeroCarry.has(row.id) && row.picked.length).map(row => row.id);
  return { rows, positives, negatives, falsePositives, falseNegatives, falsePositiveRate, falseNegativeRate,
    zeroCarryFailures, passed: falsePositiveRate <= 0.01 && falseNegativeRate <= 0.20 && !zeroCarryFailures.length };
}

function format(result, baseline) {
  const ids = list => list.length === memories.length ? `全部 ${memories.length} 条` : list.join('、') || '—';
  const stats = (name, run) => `| ${name} | ${run.falsePositives}/${run.negatives} (${(100 * run.falsePositiveRate).toFixed(2)}%) | ${run.falseNegatives}/${run.positives} (${(100 * run.falseNegativeRate).toFixed(2)}%) | ${run.zeroCarryFailures.join('、') || '—'} | ${run.passed ? '通过' : '未通过'} |`;
  return [
    '| 版本 | 误带入率 | 漏召回率 | 零带入未通过项 | 合格线 |',
    '|---|---:|---:|---|---|',
    ...(baseline ? [stats('.69', baseline)] : []), stats('第 2 步', result), '',
    '| 测试项 | 用户发言 | 预期 | .69 改前 | 改后 | 是否正确 |',
    '|---|---|---|---|---|---|',
    ...result.rows.map((row, index) => `| ${row.id} | ${row.text} | ${ids(row.expected)} | ${baseline ? ids(baseline.rows[index].picked) : '—'} | ${ids(row.picked)} | ${row.extra.length || row.missed.length ? '否' : '是'} |`),
  ].join('\n');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [split, directory] = process.argv.slice(2);
  const before = directory ? await import(pathToFileURL(resolve(directory, 'js/deeptalk-context.js'))) : null;
  const result = evaluate(split);
  console.log(format(result, before && evaluate(split, before.buildDeepTalkContext)));
  if (!result.passed) process.exitCode = 1;
}
