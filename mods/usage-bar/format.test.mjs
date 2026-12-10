import test from 'node:test';
import assert from 'node:assert/strict';
import { pctColorRole, formatReset, formatCouponExpiry, formatBytes, pickAccounts, layoutMode, cellWidth, labelWidth, hudCommand, hasCouponCell, barOrder, systemWidth, REPORT_WIDTH } from './format.js';
test('HUD commands route arguments to the selected machine', () => {
  const args = ['usage', '--selected', 'a b'];
  assert.deepEqual(hudCommand('', args), ['sh', ['-c', 'exec "$HOME/.local/bin/herdr-hud" "$@"', 'hud', ...args], { on: undefined }]);
  assert.deepEqual(hudCommand('workstation', args), ['sh', ['-c', 'exec "$HOME/.local/bin/herdr-hud" "$@"', 'hud', ...args], { on: 'workstation' }]);
});
const couponText = iso => { const d = new Date(iso); return `~${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

process.env.TZ = 'Asia/Seoul';
const now = new Date('2026-11-03T13:00:00+09:00');
test('percentage color boundaries', () => {
  for (const [pct, expected] of [[0, 'ok'], [49.9, 'ok'], [50, 'warn'], [79.9, 'warn'], [80, 'crit'], [100, 'crit']]) {
    assert.equal(pctColorRole(pct), expected);
  }
});
test('reset labels use local weekday and 24-hour time', () => {
  for (const [iso, expected] of [
    ['2026-11-03T12:59:00+09:00', 'soon'],
    ['2026-11-03T13:00:00+09:00', 'soon'],
    ['2026-11-03T13:42:00+09:00', '11/3 13:42'],
    ['2026-11-04T15:37:06+09:00', '11/4 15:37'],
    ['2026-11-08T01:05:00+09:00', '11/8 01:05'],
    ['2026-11-10T10:59:59+09:00', '11/10 10:59'],
  ]) assert.equal(formatReset(iso, now), expected);
  assert.equal(formatReset(null, now), '');
  assert.equal(formatReset('invalid', now), '');
});
test('calendar and coupon dates use local time in a non-KST timezone', () => {
  const original = process.env.TZ;
  try {
    process.env.TZ = 'America/Los_Angeles';
    assert.equal(formatReset('2026-11-10T01:59:00Z', now), '11/9 17:59');
    assert.deepEqual(formatCouponExpiry('2026-12-01T00:00:00Z', now), { text: couponText('2026-12-01T00:00:00Z'), urgent: false });
    // Calendar days stay consecutive across the spring DST change.
    const beforeDST = new Date('2027-03-13T12:00:00-08:00');
    assert.equal(formatCouponExpiry('2027-03-15T12:00:00-07:00', beforeDST).urgent, true);
  } finally { process.env.TZ = original; }
});
test('coupon expiry handles urgency and absent coupons', () => {
  for (const [iso, expected] of [
    ['2026-12-01T00:00:00+09:00', { text: couponText('2026-12-01T00:00:00+09:00'), urgent: false }],
    ['2026-11-05T00:00:00+09:00', { text: couponText('2026-11-05T00:00:00+09:00'), urgent: true }],
    ['2026-11-06T13:00:00+09:00', { text: couponText('2026-11-06T13:00:00+09:00'), urgent: true }],
    ['2026-11-06T13:00:01+09:00', { text: couponText('2026-11-06T13:00:01+09:00'), urgent: false }],
    ['2026-11-02T00:00:00+09:00', { text: couponText('2026-11-02T00:00:00+09:00'), urgent: true }],
    [null, { text: '—', urgent: false }], ['invalid', { text: '—', urgent: false }],
  ]) assert.deepEqual(formatCouponExpiry(iso, now), expected);
});
test('memory uses binary gigabytes', () => {
  assert.equal(formatBytes(22.1 * 1024 ** 3), '22.1G');
  assert.equal(formatBytes(36 * 1024 ** 3), '36G');
  assert.equal(formatBytes(0), '0G');
  assert.equal(formatBytes(-1), '—');
  assert.equal(formatBytes(undefined), '—');
});
const codex = { provider: 'codex', home: '/work', id: 'work', label: 'work@example.invalid', terminals: ['t1'], five_hour: null, coupons: { available: 0 } };
const claude = { provider: 'claude', home: '', id: 'default', label: 'me', terminals: ['t2'] };
const gemini = { provider: 'gemini', id: 'agy', label: '', five_hour: { used_pct: 12 }, weekly: { used_pct: 34 } };
test('selected response supplies one account per provider in fixed order', () => {
  const picked = pickAccounts({ accounts: [claude, gemini, codex] });
  assert.deepEqual(picked.map(account => account.provider), ['codex', 'claude', 'gemini']);
  assert.equal(picked[0].label, 'work');
  assert.equal(picked[0].five_hour, null);
  assert.equal(picked[0].coupons.available, 0);
  assert.equal(picked[2].label, '');
  assert.equal(pickAccounts({ accounts: [{ ...gemini, label: 'gem@example.invalid' }] })[2].label, 'gem');
  assert.equal(codex.label, 'work@example.invalid');
});
test('missing providers yield placeholders', () => {
  const picked = pickAccounts({ accounts: [claude] });
  assert.deepEqual(picked.map(account => account.provider), ['codex', 'claude', 'gemini']);
  assert.equal(picked[0].label, '');
  assert.equal(picked[0].five_hour, undefined);
  assert.equal(picked[1].label, 'me');
  assert.equal(picked[2].label, '');
});

test('layout hides system detail, account lines, then bars at compact widths', () => {
  const accounts = ['codex', 'claude', 'gemini'].map(provider => ({ provider }));
  const fullWidth = 24 + 50 + 38 + 110 + REPORT_WIDTH + 178 +
    accounts.length * (labelWidth(true) + cellWidth('weekly') + 16 + 2 + 8) + 20 + 2 * (cellWidth('coupon') + 8);
  assert.deepEqual(layoutMode(fullWidth, accounts), { bars: true, accountLine: true });
  assert.deepEqual(layoutMode(fullWidth - 1, accounts), { bars: true, accountLine: true, compactSystem: true });
  assert.deepEqual(layoutMode(fullWidth - 61, accounts), { bars: true, accountLine: false, compactSystem: true });
  assert.deepEqual(layoutMode(fullWidth - 60 - 3 * 48 - 1, accounts), { bars: false, accountLine: false, compactSystem: true });
  assert.deepEqual(layoutMode(fullWidth, pickAccounts(null)), { bars: true, accountLine: true });
});

test('Claude reserves the same coupon cell width as Codex, including placeholders', () => {
  assert.equal(hasCouponCell('codex'), true);
  assert.equal(hasCouponCell('claude'), true);
  assert.equal(hasCouponCell('gemini'), false);
  const baseWidth = 24 + 50 + 38 + 110 + REPORT_WIDTH + 178 + labelWidth(true) + cellWidth('weekly') + 16 + 2 + 8;
  const couponWidth = cellWidth('coupon') + 8;
  for (const provider of ['codex', 'claude']) {
    assert.deepEqual(layoutMode(baseWidth + couponWidth, [{ provider }]), { bars: true, accountLine: true });
    assert.deepEqual(layoutMode(baseWidth + couponWidth - 1, [{ provider }]), { bars: true, accountLine: true, compactSystem: true });
    assert.deepEqual(layoutMode(baseWidth + couponWidth - 61, [{ provider }]), { bars: true, accountLine: false, compactSystem: true });
  }
  assert.deepEqual(layoutMode(baseWidth, [{ provider: 'gemini' }]), { bars: true, accountLine: true });
});

test('layout excludes hidden provider, Linear and system cards from its thresholds', () => {
  const visible = { codex: false, claude: true, gemini: false, linear: false, system: true };
  const usage = { accounts: [claude, gemini, codex] };
  assert.deepEqual(pickAccounts(usage, visible).map(account => account.provider), ['claude']);
  const mixed = 24 + 40 + 38 + REPORT_WIDTH + 178 + 96 + 96 + 52 + 8 + 16 + 2 + 8;
  const accounts = pickAccounts(usage);
  assert.deepEqual(layoutMode(mixed, accounts, visible), { bars: true, accountLine: true });
  assert.deepEqual(layoutMode(mixed - 1, accounts, visible), { bars: true, accountLine: true, compactSystem: true });
  assert.deepEqual(layoutMode(mixed - 60, accounts, visible), { bars: true, accountLine: true, compactSystem: true });
  assert.deepEqual(layoutMode(mixed - 61, accounts, visible), { bars: true, accountLine: false, compactSystem: true });
  const withoutSystem = mixed - 178 - 10;
  assert.deepEqual(layoutMode(withoutSystem - 1, accounts, { ...visible, system: false }), { bars: true, accountLine: false });
  assert.deepEqual(layoutMode(withoutSystem - 49, accounts, { ...visible, system: false }), { bars: false, accountLine: false });
  // The always-visible Report button takes 92 px plus a gap, so 320 px no longer fits the account line.
  assert.deepEqual(layoutMode(320, accounts, { ...visible, system: false }), { bars: false, accountLine: false });
  assert.deepEqual(layoutMode(320, accounts), { bars: false, accountLine: false, compactSystem: true });
  const allHidden = { codex: false, claude: false, gemini: false, linear: false, system: false };
  assert.deepEqual(pickAccounts(usage, allHidden), []);
  assert.deepEqual(layoutMode(320, accounts, allHidden), { bars: true, accountLine: true });
});

test('bar order puts Report right after Linear and closes the gap when Linear is hidden', () => {
  assert.deepEqual(barOrder(), ['groups', 'spacer', 'linear', 'report', 'system', 'gear']);
  assert.deepEqual(barOrder({ linear: false }), ['groups', 'spacer', 'report', 'system', 'gear']);
  assert.deepEqual(barOrder({ groups: false, linear: false, system: false }), ['spacer', 'report', 'gear']);
});

test('layoutMode counts only a Linear card that is actually shown and shrinks the system card first', () => {
  const accounts = [{ provider: 'codex' }];
  const base = { codex: true, claude: true, gemini: true, system: true };
  // 640 px: counting Linear requires more compression than hiding it.
  const withLinear = layoutMode(640, accounts, { ...base, linear: true });
  const withoutLinear = layoutMode(640, accounts, { ...base, linear: false });
  assert.equal(withLinear.compactSystem, true);
  assert.equal(withoutLinear.accountLine, true);
  // 320 px: right-hand cards (Linear, Report, system, gear) do not fit with a full system card.
  const narrow = layoutMode(320, accounts, { ...base, linear: true });
  assert.deepEqual(narrow, { bars: false, accountLine: false, compactSystem: true });
  assert.equal(systemWidth(false, true), systemWidth(false) - 60);
  // A hidden system card is never compacted.
  assert.equal(layoutMode(320, accounts, { ...base, linear: true, system: false }).compactSystem, undefined);
  // Generous widths leave every flag alone.
  assert.deepEqual(layoutMode(1400, accounts, { ...base, linear: true }), { bars: true, accountLine: true });
});

test('shouldDim follows the fixed usage dim rule', async () => {
  const { shouldDim, STALE_DIM_MS } = await import('./format.js');
  assert.equal(STALE_DIM_MS, 15 * 60 * 1000);
  const at = now.getTime();
  const read = (minutes, extra = {}) => ({ provider: 'claude', weekly: { used_pct: 40 },
    checked_at: new Date(at - minutes * 60000).toISOString(), ...extra });
  assert.equal(shouldDim({ provider: 'claude' }, { now }), true);
  assert.equal(shouldDim(read(0, { weekly: { used_pct: null } }), { now }), true);
  assert.equal(shouldDim(read(0), { now }), false);
  assert.equal(shouldDim(read(0, { error: 'x', error_kind: 'login' }), { now }), true);
  assert.equal(shouldDim(read(0, { error: 'x', error_kind: 'rejected' }), { now }), true);
  assert.equal(shouldDim(read(5, { error: 'HTTP 500' }), { now }), false);
  assert.equal(shouldDim(read(20, { error: 'HTTP 500' }), { now }), true);
  assert.equal(shouldDim(read(5, { stale: true, error_kind: 'rate_limited', error: 'HTTP 429' }), { now }), false);
  assert.equal(shouldDim(read(20, { stale: true }), { now }), true);
  assert.equal(shouldDim(read(5), { now, machineFailed: true }), false);
  assert.equal(shouldDim(read(20), { now, machineFailed: true }), true);
  assert.equal(shouldDim(read(0, { stale: true, checked_at: 'bad' }), { now }), true);
  assert.equal(shouldDim(read(0, { stale: true, checked_at: '0001-01-01T00:00:00Z' }), { now }), true);
  assert.equal(shouldDim(read(0, { stale: true, checked_at: undefined }), { now }), true);
  assert.equal(shouldDim(read(20), { now }), false); // an old but healthy reading is not dimmed
});

test('failureReason explains a failure in one line', async () => {
  const { failureReason } = await import('./format.js');
  const checked_at = '2026-11-03T12:41:00+09:00';
  const base = { provider: 'claude', weekly: { used_pct: 40 }, checked_at };
  assert.equal(failureReason(base, {}), null);
  for (const [kind, label] of [['expired', 'Login token expired'], ['login', 'Login required'],
    ['rejected', 'Credentials rejected'], ['rate_limited', 'Rate limited'], ['timeout', 'Timed out'],
    ['http', 'Service error'], ['bad_response', 'Unexpected response']]) {
    assert.equal(failureReason({ ...base, error: 'raw', error_kind: kind }, {}), `${label} · updated 12:41`);
  }
  assert.equal(failureReason({ ...base, error: 'x'.repeat(100) }, {}), `${'x'.repeat(80)} · updated 12:41`);
  assert.equal(failureReason({ ...base, error: 'boom', error_kind: 'new_kind' }, {}), 'boom · updated 12:41');
  assert.equal(failureReason(base, { machineFailed: true }), 'Helper unavailable · updated 12:41');
  assert.equal(failureReason({ provider: 'claude' }, { machineFailed: true }), 'Helper unavailable');
  assert.equal(failureReason({ ...base, error: 'x', error_kind: 'timeout' }, { machineFailed: true }), 'Timed out · updated 12:41');
  assert.equal(failureReason(base, { warning: 'w'.repeat(90) }), null);
  assert.equal(failureReason({ ...base, error: 'x', error_kind: 'http' }, { warning: 'w'.repeat(90) }),
    `Service error · updated 12:41 · ${'w'.repeat(80)}`);
  assert.equal(failureReason({ ...base, stale: true }, {}), 'Stale reading · updated 12:41');
});
