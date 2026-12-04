'use strict';

const { performance } = require('node:perf_hooks');
const { fixture } = require('../test-support/gitFixture');

async function main() {
  const cleanup = [];
  try {
    const f = await fixture({ after: callback => cleanup.push(callback) });
    const repo = await f.repo('history-benchmark', { bare: true });
    const lines = [];
    for (let i = 1; i <= 10000; i++) {
      const message = `${i % 1000 === 0 ? 'rare needle' : 'routine change'} ${i}\n`;
      lines.push('commit refs/heads/main', `mark :${i}`, `committer History Benchmark <fixture@example.invalid> ${1700000000 + i} +0000`,
        `data ${Buffer.byteLength(message)}`, message, ...(i > 1 ? [`from :${i - 1}`] : []), '');
    }
    await repo.client.text(['fast-import', '--quiet'], { write: true, input: lines.join('\n') });
    await repo.git('commit-graph', 'write', '--reachable');
    const tips = [await repo.head()];
    for (const [label, options] of [['first page', {}], ['no match', { filter: 'no such subject' }], ['sparse', { filter: 'rare needle', limit: 3 }]]) {
      let scan = 0;
      const times = [];
      for (let page = 0; page < (label === 'sparse' ? 4 : 1); page++) {
        const start = performance.now();
        const result = await repo.reads.historyPage({ tips, ...options, scan });
        times.push(`${Math.round(performance.now() - start)} ms (${result.commits.length} rows)`);
        scan = result.scanned;
      }
      console.log(`${label}: ${times.join(', ')}`);
    }
  } finally {
    for (const callback of cleanup.reverse()) await callback();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
