#!/usr/bin/env node
// PreToolUse hook of delegated reviewers and advisors: allows read-only tool calls and denies the rest.
// Usage: node readonly-guard.mjs <claude|agy>
// Both CLIs let a call through when the hook crashes, so every failure in here must still print a deny and exit 0.
const host = process.argv[2] === 'agy' ? 'agy' : 'claude';

const finish = out => process.stdout.write(JSON.stringify(out), () => process.exit(0));
const failClosed = err => {
  const reason = `Shoal 只读守卫出错，已拦截：${err?.message ?? err}`;
  finish(host === 'agy'
    ? { decision: 'deny', reason }
    : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
};
process.on('uncaughtException', failClosed);
process.on('unhandledRejection', failClosed);

try {
  const { decide } = await import('./readonly-policy.mjs');
  const raw = await new Promise((resolve, reject) => {
    let data = '';
    const timer = setTimeout(() => reject(new Error('读取工具调用超时')), 3000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { data += chunk; });
    process.stdin.on('error', reject);
    process.stdin.on('end', () => { clearTimeout(timer); resolve(data); });
  });
  finish(decide(host, JSON.parse(raw)));
} catch (err) {
  failClosed(err);
}
