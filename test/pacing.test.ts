import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computePoolTimeline,
  computeStructuredPayload,
  createSnapshotFromCountdown,
  updateTimelineClock,
} from '../src/core/pacing.js';
import { DEFAULT_CONFIG } from '../src/core/store.js';
import type { UsageConfig } from '../src/core/types.js';
import { renderPoolCard } from '../src/ui/pool-cards.js';
import { RefreshStatus, bucketView } from '../src/ui/refresh-status.js';

describe('createSnapshotFromCountdown', () => {
  it('creates a snapshot with resetAt offset by days and hours', () => {
    const now = new Date(2026, 11, 7, 10, 0, 0); // Mon Dec 7, 2026 10:00 local
    const snap = createSnapshotFromCountdown('gemini', 'Gemini', 54, 3, 2, 100, now);
    assert.equal(snap.id, 'gemini');
    assert.equal(snap.name, 'Gemini');
    assert.equal(snap.weeklyLeft, 54);
    assert.equal(snap.fiveHourLeft, 100);
    const expectedReset = new Date(now.getTime() + (3 * 24 + 2) * 3600 * 1000).toISOString();
    assert.equal(snap.resetAt, expectedReset);
    assert.equal(snap.capturedAt, now.toISOString());
  });

  it('clamps percentages to [0, 100]', () => {
    const snap = createSnapshotFromCountdown('claude', 'Claude & GPT', 150, 1, 0, -10);
    assert.equal(snap.weeklyLeft, 100);
    assert.equal(snap.fiveHourLeft, 0);
  });
});

describe('computePoolTimeline', () => {
  it('computes 7-day cycle workdays, expected remaining, and delta', () => {
    // Wed Dec 9, 2026 12:00 local; reset on Fri Dec 11, 2026 16:00 local (2d 4h)
    const now = new Date(2026, 11, 9, 12, 0, 0);
    const resetAt = new Date(2026, 11, 11, 16, 0, 0);
    const pool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 60,
      resetAt: resetAt.toISOString(),
      fiveHourLeft: 100,
      capturedAt: now.toISOString(),
    };

    const timeline = computePoolTimeline(pool, DEFAULT_CONFIG, now);
    assert.ok(timeline);
    assert.equal(timeline.resetDaysLeft, 2);
    assert.equal(timeline.resetHoursLeft, 4);
    assert.equal(timeline.resetText, 'Fri 16:00');
    // 7-day cycle: Fri Dec 4 16:00 .. Fri Dec 11 16:00
    // Workdays (Mon-Fri): Fri Dec 4 (1/3, past), Mon (1, past), Tue (1, past), Wed (1, today), Thu (1), Fri Dec 11 (2/3)
    assert.equal(timeline.segmentCount, 6);
    assert.ok(Math.abs(timeline.totalWorkDayUnits - 5) < 1e-8);
    assert.ok(Math.abs(timeline.activeDays[0].dayFraction - (1 / 3)) < 1e-8);
    assert.ok(Math.abs(timeline.activeDays[5].dayFraction - (2 / 3)) < 1e-8);
    assert.ok(Math.abs(timeline.workDayUnitsLeft - (8 / 3)) < 1e-8);
    assert.ok(Math.abs(timeline.expectedRemainingPct - (160 / 3)) < 1e-8);
    assert.ok(Math.abs(timeline.expectedUsedPct - (140 / 3)) < 1e-8);
    assert.equal(timeline.usableLeft, 60);
    assert.ok(Math.abs(timeline.delta - (60 - 160 / 3)) < 1e-8);
    assert.ok(Math.abs(timeline.safePerWorkDay - 22.5) < 1e-8);
    assert.ok(Math.abs(timeline.todayBudget - 22.5) < 1e-8);
    assert.ok(Math.abs(timeline.startPositionPct - (100 / 9)) < 1e-8);
    assert.ok(Math.abs(timeline.todayPositionPct - (350 / 6)) < 1e-8);
    assert.ok(Math.abs(timeline.resetPositionPct - (850 / 9)) < 1e-8);
  });

  it('excludes holidays from active workdays', () => {
    const now = new Date(2026, 11, 9, 12, 0, 0); // Wed
    const resetAt = new Date(2026, 11, 11, 16, 0, 0); // Fri
    const pool = {
      id: 'claude' as const,
      name: 'Claude & GPT',
      weeklyLeft: 50,
      resetAt: resetAt.toISOString(),
      fiveHourLeft: 80,
      capturedAt: now.toISOString(),
    };
    const config: UsageConfig = {
      ...DEFAULT_CONFIG,
      holidays: ['2026-12-10'], // Thu is a holiday
    };

    const timeline = computePoolTimeline(pool, config, now);
    assert.ok(timeline);
    assert.equal(timeline.segmentCount, 5); // Fri Dec 4 (1/3), Mon, Tue, Wed, Fri Dec 11 (2/3)
    assert.ok(Math.abs(timeline.totalWorkDayUnits - 4) < 1e-8);
    assert.ok(Math.abs(timeline.workDayUnitsLeft - (5 / 3)) < 1e-8); // Wed (1), Fri (2/3)
    assert.ok(Math.abs(timeline.expectedRemainingPct - (125 / 3)) < 1e-8);
    assert.ok(Math.abs(timeline.safePerWorkDay - 30) < 1e-8);
  });

  it('prorates today when prorateToday is enabled', () => {
    // Wed Dec 9, 2026 13:30 local; workStartHour=9, workEndHour=18 (9h span, 4.5h left = 0.5)
    const now = new Date(2026, 11, 9, 13, 30, 0);
    const resetAt = new Date(2026, 11, 11, 16, 0, 0);
    const pool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 50,
      resetAt: resetAt.toISOString(),
      fiveHourLeft: 100,
      capturedAt: now.toISOString(),
    };
    const config: UsageConfig = {
      ...DEFAULT_CONFIG,
      prorateToday: true,
    };

    const timeline = computePoolTimeline(pool, config, now);
    assert.ok(timeline);
    assert.ok(Math.abs(timeline.workDayUnitsLeft - (13 / 6)) < 1e-8); // 0.5 (Wed) + 1 (Thu) + 2/3 (Fri)
    assert.ok(Math.abs(timeline.safePerWorkDay - (300 / 13)) < 1e-8); // 50 / (13/6)
    assert.ok(Math.abs(timeline.todayBudget - (150 / 13)) < 1e-8); // (300/13) * 0.5
  });

  it('subtracts reservePct from usableLeft', () => {
    const now = new Date(2026, 11, 9, 12, 0, 0);
    const resetAt = new Date(2026, 11, 11, 16, 0, 0);
    const pool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 40,
      resetAt: resetAt.toISOString(),
      fiveHourLeft: 100,
      capturedAt: now.toISOString(),
    };
    const config: UsageConfig = {
      ...DEFAULT_CONFIG,
      reservePct: 10,
    };

    const timeline = computePoolTimeline(pool, config, now);
    assert.ok(timeline);
    assert.equal(timeline.usableLeft, 30);
    assert.ok(Math.abs(timeline.safePerWorkDay - 11.25) < 1e-8);
  });

  it('computes structured payload for both pools', () => {
    const now = new Date(2026, 11, 9, 12, 0, 0);
    const payload = computeStructuredPayload(
      {
        config: DEFAULT_CONFIG,
        pools: {
          gemini: createSnapshotFromCountdown('gemini', 'Gemini', 54, 3, 1, 100, now),
          claude: createSnapshotFromCountdown('claude', 'Claude & GPT', 42, 4, 4, 100, now),
        },
      },
      [],
      now,
    );
    assert.equal(payload.now, now.toISOString());
    assert.equal(payload.timelines.gemini?.pool.weeklyLeft, 54);
    assert.equal(payload.timelines.claude?.pool.weeklyLeft, 42);
  });

  it('places excluded-day markers at workday boundaries', () => {
    const now = new Date(2026, 11, 12, 12, 0); // Saturday
    const reset = new Date(2026, 11, 13, 14, 22); // Sunday
    const pool = createSnapshotFromCountdown('gemini', 'Gemini', 50, 1, 0, 40, now);
    pool.resetAt = reset.toISOString();
    const timeline = computePoolTimeline(pool, DEFAULT_CONFIG, now);
    assert.ok(timeline);
    assert.equal(timeline.todayPositionPct, 100);
    assert.equal(timeline.resetPositionPct, 100);
    assert.equal(timeline.todayText, '12:00');
    assert.equal(timeline.resetText, 'Sun 14:22');
    const later = computePoolTimeline(pool, DEFAULT_CONFIG, new Date(2026, 11, 12, 21, 0));
    assert.equal(later?.todayPositionPct, timeline.todayPositionPct);
  });

  it('positions Now and Claude reset using the full local day', () => {
    const now = new Date(2026, 11, 10, 21, 33);
    const reset = new Date(2026, 11, 14, 17, 17);
    const pool = createSnapshotFromCountdown('claude', 'Claude & GPT', 42, 4, 0, 100, now);
    pool.resetAt = reset.toISOString();
    const config = { ...DEFAULT_CONFIG, workDays: [1, 2, 3, 4, 5, 6] };
    const timeline = computePoolTimeline(pool, config, now);
    assert.ok(timeline);
    assert.ok(Math.abs(timeline.startPositionPct - ((1037 / 1440) / 7 * 100)) < 1e-8);
    assert.ok(Math.abs(timeline.todayPositionPct - ((3 + 1293 / 1440) / 7 * 100)) < 1e-8);
    assert.ok(Math.abs(timeline.resetPositionPct - ((6 + 1037 / 1440) / 7 * 100)) < 1e-8);
    const later = computePoolTimeline(pool, config, new Date(2026, 11, 10, 22, 33));
    assert.ok(later);
    assert.ok(Math.abs(later.todayPositionPct - timeline.todayPositionPct - (100 / 168)) < 1e-8);
  });

  it('advances cached timeline clocks without changing quota or source', () => {
    const now = new Date(2026, 11, 9, 12, 0);
    const pool = createSnapshotFromCountdown('gemini', 'Gemini', 50, 2, 4, 70, now);
    const payload = {
      ...computeStructuredPayload({ config: DEFAULT_CONFIG, pools: { gemini: pool, claude: { ...pool, id: 'claude' } } }, [], now),
      source: 'cached' as const,
    };
    const updated = updateTimelineClock(payload, new Date(2026, 11, 9, 13, 0));
    assert.equal(updated.timelines.gemini?.todayText, '13:00');
    assert.ok(updated.timelines.gemini!.todayPositionPct > payload.timelines.gemini!.todayPositionPct);
    assert.equal(updated.pools.gemini.weeklyLeft, 50);
    assert.equal(updated.source, 'cached');
  });

  it('keeps chronological day order and marker positions in both remain and used modes', () => {
    const now = new Date(2026, 11, 9, 12, 0);
    const pool = createSnapshotFromCountdown('gemini', 'Gemini', 50, 2, 4, 70, now);
    const timeline = computePoolTimeline(pool, DEFAULT_CONFIG, now);
    assert.ok(timeline);
    const remaining = renderPoolCard('gemini', pool, timeline, 'remaining', { now: now.toISOString() });
    const used = renderPoolCard('gemini', pool, timeline, 'used', { now: now.toISOString() });
    const labels = (html: string) => [...html.matchAll(/class="week-day-label[^"]*"[^>]*>([^<]+)<\/span>/g)].map((match) => match[1]);
    assert.deepEqual(labels(remaining), ['Fri', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
    assert.deepEqual(labels(used), ['Fri', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
    assert.match(remaining, new RegExp(`class="time-tick today" style="left: ${timeline.todayPositionPct}%;"`));
    assert.match(remaining, new RegExp(`class="time-tick reset" style="left: ${timeline.resetPositionPct}%;"`));
    assert.match(used, new RegExp(`class="time-tick reset" style="left: ${timeline.resetPositionPct}%;"`));
    assert.ok(remaining.indexOf('today-badge') > remaining.indexOf('week-bar-wrap'));
    assert.ok(remaining.includes('<span class="tl-pill today">Now</span>'));
    assert.ok(!remaining.includes('tl-dot today'));
    assert.ok(remaining.includes('Reset Fri 16:00'));
  });

  it('limits weekly fill to the pre-reset interval in both display modes', () => {
    const now = new Date(2026, 11, 10, 21, 33);
    const pool = createSnapshotFromCountdown('claude', 'Claude & GPT', 50, 4, 0, 100, now);
    pool.resetAt = new Date(2026, 11, 14, 17, 17).toISOString();
    const timeline = computePoolTimeline(pool, { ...DEFAULT_CONFIG, workDays: [0, 1, 2, 3, 4, 5, 6] }, now);
    assert.ok(timeline);
    const activeWidth = timeline.resetPositionPct - timeline.startPositionPct;
    const clip = (html: string) => {
      const match = html.match(/class="week-bar-fill claude(?: is-critical)?" style="clip-path: inset\(0 ([\d.]+)% 0 ([\d.]+)%/);
      assert.ok(match);
      return { left: Number(match[2]), right: 100 - Number(match[1]) };
    };
    const usedClip = (html: string) => {
      const match = html.match(/class="week-bar-fill used" style="clip-path: inset\(0 ([\d.]+)% 0 ([\d.]+)%/);
      assert.ok(match);
      return { left: Number(match[2]), right: 100 - Number(match[1]) };
    };
    for (const left of [0, 50, 100]) {
      const current = { ...pool, weeklyLeft: left };
      const currentTimeline = computePoolTimeline(current, { ...DEFAULT_CONFIG, workDays: [0, 1, 2, 3, 4, 5, 6] }, now);
      assert.ok(currentTimeline);
      const remaining = clip(renderPoolCard('claude', current, currentTimeline, 'remaining', { now: now.toISOString() }));
      const usedHtml = renderPoolCard('claude', current, currentTimeline, 'used', { now: now.toISOString() });
      const used = clip(usedHtml);
      const usedBar = usedClip(usedHtml);
      const expectedLeft = timeline.startPositionPct + activeWidth * (100 - left) / 100;
      assert.ok(Math.abs(remaining.right - timeline.resetPositionPct) < 1e-8);
      assert.ok(Math.abs(remaining.left - expectedLeft) < 1e-8);
      assert.ok(Math.abs((remaining.right - remaining.left) - activeWidth * left / 100) < 1e-8);
      assert.ok(Math.abs(used.right - timeline.resetPositionPct) < 1e-8);
      assert.ok(Math.abs(used.left - expectedLeft) < 1e-8);
      assert.ok(Math.abs((used.right - used.left) - activeWidth * left / 100) < 1e-8);
      assert.ok(Math.abs(usedBar.left - timeline.startPositionPct) < 1e-8);
      assert.ok(Math.abs(usedBar.right - expectedLeft) < 1e-8);
    }
  });

  it('includes today on post-reset same-weekday cycles when today is a workday', () => {
    const now = new Date(2026, 11, 20, 14, 32); // Sun Dec 20
    const resetAt = new Date(2026, 11, 27, 14, 22); // Sun Dec 27 (resetDayOffset = 7)
    const pool = createSnapshotFromCountdown('gemini', 'Gemini', 100, 7, 0, 78, now);
    pool.resetAt = resetAt.toISOString();

    const allDays = computePoolTimeline(pool, { ...DEFAULT_CONFIG, workDays: [0, 1, 2, 3, 4, 5, 6] }, now);
    assert.ok(allDays);
    assert.deepEqual(allDays.activeDays.map((d) => d.label.slice(0, 3)), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    assert.equal(allDays.activeDays[0].isToday, true);
    assert.equal(allDays.activeDays[7].isResetDay, true);
    assert.ok(allDays.todayPositionPct > 0 && allDays.todayPositionPct < 12.5);
    assert.ok(allDays.resetPositionPct > 87.5 && allDays.resetPositionPct < 100);

    const rendered = renderPoolCard('gemini', pool, allDays, 'remaining', { now: now.toISOString() });
    const labels = [...rendered.matchAll(/class="week-day-label[^"]*"[^>]*>([^<]+)<\/span>/g)].map((match) => match[1]);
    assert.deepEqual(labels, ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);

    const weekdaysOnly = computePoolTimeline(pool, { ...DEFAULT_CONFIG, workDays: [1, 2, 3, 4, 5] }, now);
    assert.ok(weekdaysOnly);
    assert.deepEqual(weekdaysOnly.activeDays.map((d) => d.label.slice(0, 3)), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
  });

  it('renders full iOS card when weekly resetAt is missing on a fresh 100% pool', () => {
    const now = new Date(2026, 11, 21, 19, 56);
    const pool = {
      id: 'claude' as const,
      name: 'Claude & GPT',
      weeklyLeft: 100,
      resetAt: null,
      fiveHourLeft: 100,
      capturedAt: now.toISOString(),
    };
    const html = renderPoolCard('claude', pool, null, 'remaining', {
      now: now.toISOString(),
      source: 'live',
      poolSources: { gemini: 'live', claude: 'live' },
    });
    assert.ok(html.includes('avatar-ring claude'));
    assert.ok(html.includes('five-hour-track'));
    assert.ok(html.includes('weekly-pct-num">100%'));
    assert.ok(html.includes('week-bar-fill claude'));
    assert.ok(html.includes('Ready · starts on first use'));
    assert.ok(!html.includes('Reset unavailable'));
  });

  it('renders weekly and 5h reserve overlays and ticks when reserves are positive', () => {
    const now = new Date(2026, 11, 21, 14, 0);
    const pool = createSnapshotFromCountdown('gemini', 'Gemini', 70, 3, 0, 80, now);
    const timeline = computePoolTimeline(pool, { ...DEFAULT_CONFIG, reservePct: 20, fiveHourReservePct: 15 }, now);
    assert.ok(timeline);

    const timelineZero = computePoolTimeline(pool, { ...DEFAULT_CONFIG, reservePct: 0, fiveHourReservePct: 0 }, now);
    assert.ok(timelineZero);
    const htmlZero = renderPoolCard('gemini', pool, timelineZero, 'remaining', {
      now: now.toISOString(),
      source: 'live',
      poolSources: { gemini: 'live', claude: 'live' },
      config: { reservePct: 0, fiveHourReservePct: 0 },
    });
    assert.ok(!htmlZero.includes('week-bar-reserve'));
    assert.ok(!htmlZero.includes('reserve-tick'));
    assert.ok(!htmlZero.includes('five-hour-reserve'));

    const htmlReserved = renderPoolCard('gemini', pool, timeline, 'used', {
      now: now.toISOString(),
      source: 'live',
      poolSources: { gemini: 'live', claude: 'live' },
      config: { reservePct: 20, fiveHourReservePct: 15 },
    });
    assert.ok(htmlReserved.includes('week-bar-reserve'));
    assert.ok(htmlReserved.includes('reserve-tick'));
    assert.ok(htmlReserved.includes('five-hour-reserve'));
    assert.ok(htmlReserved.includes('five-hour-reserve-tick'));
    assert.ok(htmlReserved.includes('class="tl-pill reserve"'));
    assert.ok(htmlReserved.includes('>20/20%</span>'));
    assert.ok(!htmlReserved.includes('tl-dot reserve'));
    assert.ok(htmlReserved.includes('week-day-label is-reserve'));
    assert.ok(htmlReserved.includes('>Res</span>'));
    const resShare = Math.min(28, Math.max(16, 20 * 0.9));
    assert.ok(htmlReserved.includes(`class="week-bar-dividers" style="width: ${100 - resShare}%;"`));
    assert.ok(htmlReserved.includes(`class="reserve-tick" style="left: ${100 - resShare}%;"`));
  });

  it('places pace-tick at the end of today (between Mon and Tue on Monday)', () => {
    const now = new Date(2026, 11, 21, 22, 0); // Mon Dec 21, 2026
    const resetAt = new Date(2026, 11, 27, 14, 22); // Sun Dec 27, 2026
    const pool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 68,
      resetAt: resetAt.toISOString(),
      fiveHourLeft: 88,
      capturedAt: now.toISOString(),
    };
    const timeline = computePoolTimeline(pool, DEFAULT_CONFIG, now);
    assert.ok(timeline);
    assert.deepEqual(timeline.activeDays.map((d) => d.label.slice(0, 3)), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);

    const html = renderPoolCard('gemini', pool, timeline, 'used', {
      now: now.toISOString(),
      source: 'live',
      poolSources: { gemini: 'live', claude: 'live' },
    });
    assert.ok(html.includes('class="pace-tick" style="left: 20%;"'));
  });

  it('hides the 5h countdown timer when 5h quota is 100% full', () => {
    const now = new Date();
    const futureReset = new Date(now.getTime() + 4 * 3_600_000 + 59 * 60_000 + 54_000).toISOString();
    const fullPool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 80,
      resetAt: new Date(now.getTime() + 5 * 86_400_000).toISOString(),
      fiveHourLeft: 100,
      fiveHourResetAt: futureReset,
      capturedAt: now.toISOString(),
    };
    const status = {
      now: now.toISOString(),
      source: 'live' as const,
      poolSources: { gemini: 'live' as const, claude: 'live' as const },
    };

    const fullHtml = renderPoolCard('gemini', fullPool, null, 'remaining', status);
    assert.ok(fullHtml.includes('five-hour-timer is-empty'));
    assert.ok(!fullHtml.includes('data-five-hour-reset='));

    const usedHtml = renderPoolCard('gemini', { ...fullPool, fiveHourLeft: 95 }, null, 'remaining', status);
    assert.ok(usedHtml.includes(`data-five-hour-reset="${futureReset}"`));
  });

  it('keeps the 5h countdown timer visible when 5h quota reaches 100% used (0% left)', () => {
    const now = new Date();
    const futureReset = new Date(now.getTime() + 2 * 3_600_000 + 15 * 60_000).toISOString();
    const fiveHourHitPool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 65,
      resetAt: new Date(now.getTime() + 5 * 86_400_000).toISOString(),
      fiveHourLeft: 0,
      fiveHourResetAt: futureReset,
      capturedAt: now.toISOString(),
    };
    const status = {
      now: now.toISOString(),
      source: 'live' as const,
      poolSources: { gemini: 'live' as const, claude: 'live' as const },
    };

    const usedHtml = renderPoolCard('gemini', fiveHourHitPool, null, 'used', status);
    assert.ok(usedHtml.includes('five-hour-pct is-critical"'));
    assert.ok(usedHtml.includes('>100%'));
    assert.ok(usedHtml.includes(`data-five-hour-reset="${futureReset}"`));
    assert.ok(!usedHtml.includes('five-hour-timer is-empty'));
    assert.ok(!usedHtml.includes('five-hour-track is-exhausted'));

    const remainingHtml = renderPoolCard('gemini', fiveHourHitPool, null, 'remaining', status);
    assert.ok(remainingHtml.includes('five-hour-pct is-critical"'));
    assert.ok(remainingHtml.includes('>0%'));
    assert.ok(remainingHtml.includes(`data-five-hour-reset="${futureReset}"`));
    assert.ok(!remainingHtml.includes('five-hour-timer is-empty'));

    const weeklyExhaustedHtml = renderPoolCard('gemini', { ...fiveHourHitPool, weeklyLeft: 0 }, null, 'used', status);
    assert.ok(weeklyExhaustedHtml.includes('five-hour-track is-exhausted'));
    assert.ok(weeklyExhaustedHtml.includes('five-hour-timer is-empty'));
    assert.ok(!weeklyExhaustedHtml.includes('data-five-hour-reset='));
  });

  it('splits non-midnight working reset day across both days and divides quota proportionally', () => {
    const resetAt = new Date(2026, 11, 27, 14, 22, 0); // Sun Dec 27 14:22
    const resetFrac = (14 * 3600 + 22 * 60) / 86_400; // ~0.598611
    const startFrac = 1 - resetFrac; // ~0.401389
    const allDaysConfig = { ...DEFAULT_CONFIG, workDays: [0, 1, 2, 3, 4, 5, 6] };

    // On Sun #1 (after cycle start)
    const sun1Now = new Date(2026, 11, 20, 15, 0, 0);
    const sun1Pool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 100,
      resetAt: resetAt.toISOString(),
      fiveHourLeft: 90,
      capturedAt: sun1Now.toISOString(),
    };
    const sun1 = computePoolTimeline(sun1Pool, allDaysConfig, sun1Now);
    assert.ok(sun1);
    assert.deepEqual(sun1.activeDays.map((d) => d.label.slice(0, 3)), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    assert.ok(Math.abs(sun1.activeDays[0].dayFraction - startFrac) < 1e-8);
    assert.ok(Math.abs(sun1.activeDays[7].dayFraction - resetFrac) < 1e-8);
    assert.ok(Math.abs(sun1.totalWorkDayUnits - 7) < 1e-8);
    assert.ok(Math.abs(sun1.todayBudget - (100 / 7) * startFrac) < 1e-8);

    const sun1Html = renderPoolCard('gemini', sun1Pool, sun1, 'used', { now: sun1Now.toISOString() });
    assert.ok(sun1Html.includes('class="pace-tick" style="left: 12.5%;"'));
    assert.ok(sun1Html.includes(`class="week-bar-fill used" style="clip-path: inset(0 ${100 - sun1.startPositionPct}% 0 ${sun1.startPositionPct}%);"`));
    assert.ok(sun1Html.includes(`class="week-bar-fill gemini" style="clip-path: inset(0 ${100 - sun1.resetPositionPct}% 0 ${sun1.startPositionPct}%);"`));
    assert.ok(sun1Html.includes(`title="Sun 12/20 (${Math.round(startFrac * 100)}% of day)"`));
    assert.ok(sun1Html.includes(`title="Sun 12/27 (${Math.round(resetFrac * 100)}% of day)"`));

    // On Mon (spending exact Sun #1 budget yields delta == 0)
    const monNow = new Date(2026, 11, 21, 10, 0, 0);
    const monPool = { ...sun1Pool, weeklyLeft: 100 - sun1.todayBudget, capturedAt: monNow.toISOString() };
    const mon = computePoolTimeline(monPool, allDaysConfig, monNow);
    assert.ok(mon);
    assert.deepEqual(mon.activeDays.map((d) => d.label.slice(0, 3)), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    assert.ok(Math.abs(mon.delta) < 1e-8);

    // On Wed (both Suns remain visible)
    const wedNow = new Date(2026, 11, 23, 12, 0, 0);
    const wed = computePoolTimeline({ ...sun1Pool, capturedAt: wedNow.toISOString() }, allDaysConfig, wedNow);
    assert.ok(wed);
    assert.deepEqual(wed.activeDays.map((d) => d.label.slice(0, 3)), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);

    // On Sun #2 (before reset at 14:22)
    const sun2Now = new Date(2026, 11, 27, 9, 0, 0);
    const sun2BudgetExpected = (100 / 7) * resetFrac;
    const sun2Pool = { ...sun1Pool, weeklyLeft: sun2BudgetExpected, capturedAt: sun2Now.toISOString() };
    const sun2 = computePoolTimeline(sun2Pool, allDaysConfig, sun2Now);
    assert.ok(sun2);
    assert.deepEqual(sun2.activeDays.map((d) => d.label.slice(0, 3)), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
    assert.ok(Math.abs(sun2.todayBudget - sun2BudgetExpected) < 1e-8);
    assert.ok(Math.abs(sun2.delta) < 1e-8);

    const sun2Html = renderPoolCard('gemini', sun2Pool, sun2, 'remaining', { now: sun2Now.toISOString() });
    assert.ok(sun2Html.includes(`class="pace-tick" style="left: ${sun2.resetPositionPct}%;"`));
  });

  it('shows 7 full days on a clean 00:00 midnight reset cut and omits non-working reset days', () => {
    const midnightReset = new Date(2026, 11, 27, 0, 0, 0); // Sun Dec 27 00:00
    const allDaysConfig = { ...DEFAULT_CONFIG, workDays: [0, 1, 2, 3, 4, 5, 6] };
    const now = new Date(2026, 11, 22, 12, 0, 0);
    const midnightPool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 70,
      resetAt: midnightReset.toISOString(),
      fiveHourLeft: 90,
      capturedAt: now.toISOString(),
    };
    const midnight = computePoolTimeline(midnightPool, allDaysConfig, now);
    assert.ok(midnight);
    assert.deepEqual(midnight.activeDays.map((d) => d.label.slice(0, 3)), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
    assert.ok(midnight.activeDays.every((d) => d.dayFraction === 1));
    assert.equal(midnight.totalWorkDayUnits, 7);
    assert.equal(midnight.startPositionPct, 0);
    assert.equal(midnight.resetPositionPct, 100);

    // Non-working reset day (Sun 14:22 with Mon-Fri workdays)
    const sunReset = new Date(2026, 11, 27, 14, 22, 0);
    const weekdays = computePoolTimeline({ ...midnightPool, resetAt: sunReset.toISOString() }, DEFAULT_CONFIG, now);
    assert.ok(weekdays);
    assert.deepEqual(weekdays.activeDays.map((d) => d.label.slice(0, 3)), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
    assert.equal(weekdays.totalWorkDayUnits, 5);
    assert.equal(weekdays.startPositionPct, 0);
    assert.equal(weekdays.resetPositionPct, 100);
  });

  it('uses stateless reserve buffer math: overspend drains reserve first and underspend refills it', () => {
    const resetAt = new Date(2026, 11, 27, 14, 22, 0); // Sun Dec 27 14:22
    const resetFrac = (14 * 3600 + 22 * 60) / 86_400;
    const startFrac = 1 - resetFrac;
    const reserveCfg = { ...DEFAULT_CONFIG, workDays: [0, 1, 2, 3, 4, 5, 6], reservePct: 10 };
    const workPool = 90;
    const plannedThroughMon = workPool * ((startFrac + 1) / 7);
    const plannedThroughTue = workPool * ((startFrac + 2) / 7);
    const monNow = new Date(2026, 11, 21, 12, 0, 0);
    const tueNow = new Date(2026, 11, 22, 12, 0, 0);
    const makePool = (weeklyLeft: number, now: Date) => ({
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft,
      resetAt: resetAt.toISOString(),
      fiveHourLeft: 90,
      capturedAt: now.toISOString(),
    });

    // Fresh 100% pool with 10% reserve: buffer full, delta is positive (unused Sun #1), never negative (-10)
    const fresh = computePoolTimeline(makePool(100, monNow), reserveCfg, monNow);
    assert.ok(fresh);
    assert.equal(fresh.reserveRemainingPct, 10);
    assert.equal(fresh.reserveUsedPct, 0);
    assert.equal(fresh.workPoolUsedPct, 0);
    assert.equal(fresh.usableLeft, 90);
    const plannedSun1 = workPool * (startFrac / 7);
    assert.ok(Math.abs(fresh.delta - plannedSun1) < 1e-8);
    assert.ok(Math.abs(fresh.todayDeltaPct - plannedThroughMon) < 1e-8);
    const freshHtml = renderPoolCard('gemini', makePool(100, monNow), fresh, 'used', {
      now: monNow.toISOString(),
      config: { reservePct: 10 },
    });
    assert.ok(freshHtml.includes('>10/10%</span>'));
    assert.ok(freshHtml.includes('today-badge positive'));
    assert.ok(!freshHtml.includes('tl-dot today'));

    // Overspend by +6% over Mon goal -> drains reserve to 4/10%, future days intact
    const over = computePoolTimeline(makePool(100 - (plannedThroughMon + 6), monNow), reserveCfg, monNow);
    assert.ok(over);
    assert.ok(Math.abs(over.reserveUsedPct - 6) < 1e-8);
    assert.ok(Math.abs(over.reserveRemainingPct - 4) < 1e-8);
    assert.equal(over.futureDebtPct, 0);
    assert.ok(Math.abs(over.workPoolUsedPct - plannedThroughMon) < 1e-8);
    assert.ok(Math.abs(over.todayDeltaPct - (-6)) < 1e-8);
    const overHtml = renderPoolCard('gemini', makePool(100 - (plannedThroughMon + 6), monNow), over, 'used', {
      now: monNow.toISOString(),
      config: { reservePct: 10 },
    });
    assert.ok(overHtml.includes('tl-pill reserve is-breached'));
    assert.ok(overHtml.includes('>4/10%</span>'));
    assert.ok(overHtml.includes('today-badge negative'));
    assert.ok(overHtml.includes('Today -6%'));

    // Next day (Tue) underspend -> total used only +2% above Tue cumulative plan refills reserve to 8/10%
    const refill = computePoolTimeline(makePool(100 - (plannedThroughTue + 2), tueNow), reserveCfg, tueNow);
    assert.ok(refill);
    assert.ok(Math.abs(refill.reserveUsedPct - 2) < 1e-8);
    assert.ok(Math.abs(refill.reserveRemainingPct - 8) < 1e-8);
    assert.equal(refill.futureDebtPct, 0);
    const refillHtml = renderPoolCard('gemini', makePool(100 - (plannedThroughTue + 2), tueNow), refill, 'used', {
      now: tueNow.toISOString(),
      config: { reservePct: 10 },
    });
    assert.ok(refillHtml.includes('>8/10%</span>'));

    // Overspend past entire 10% reserve (+14% over Mon goal -> 10% reserve + 4% future debt)
    const empty = computePoolTimeline(makePool(100 - (plannedThroughMon + 14), monNow), reserveCfg, monNow);
    assert.ok(empty);
    assert.equal(empty.reserveRemainingPct, 0);
    assert.equal(empty.reserveUsedPct, 10);
    assert.ok(Math.abs(empty.futureDebtPct - 4) < 1e-8);
    assert.ok(Math.abs(empty.workPoolUsedPct - (plannedThroughMon + 4)) < 1e-8);
    const emptyHtml = renderPoolCard('gemini', makePool(100 - (plannedThroughMon + 14), monNow), empty, 'used', {
      now: monNow.toISOString(),
      config: { reservePct: 10 },
    });
    assert.ok(emptyHtml.includes('tl-pill reserve is-empty'));
    assert.ok(emptyHtml.includes('>0/10%</span>'));
    assert.ok(emptyHtml.includes('today-badge danger'));
    assert.ok(emptyHtml.includes('Today -14%'));
    assert.ok(emptyHtml.includes('class="tl-top-now-lane" style="right: max(16%, 56px);"'));
  });

  it('prorates split start and reset days proportionally across the clipped work window', () => {
    const resetAt = new Date(2026, 11, 27, 6, 0, 0); // Sun Dec 27 06:00 -> start day fraction = 0.75
    const cfg = { ...DEFAULT_CONFIG, workDays: [0, 1, 2, 3, 4, 5, 6], workStartHour: 9, workEndHour: 18, prorateToday: true };
    const make = (now: Date, reset = resetAt) =>
      computePoolTimeline({
        id: 'gemini',
        name: 'Gemini',
        weeklyLeft: 100,
        resetAt: reset.toISOString(),
        fiveHourLeft: 100,
        capturedAt: now.toISOString(),
      }, cfg, now);

    const w0900 = make(new Date(2026, 11, 20, 9, 0))?.activeDays[0].weight;
    const w1115 = make(new Date(2026, 11, 20, 11, 15))?.activeDays[0].weight;
    const w1330 = make(new Date(2026, 11, 20, 13, 30))?.activeDays[0].weight;
    const w1800 = make(new Date(2026, 11, 20, 18, 0))?.activeDays[0].weight;
    assert.ok(w0900 !== undefined && Math.abs(w0900 - 0.75) < 1e-8);
    assert.ok(w1115 !== undefined && Math.abs(w1115 - 0.5625) < 1e-8);
    assert.ok(w1330 !== undefined && Math.abs(w1330 - 0.375) < 1e-8);
    assert.ok(w1800 !== undefined && Math.abs(w1800 - 0) < 1e-8);

    const reset1400 = new Date(2026, 11, 27, 14, 0, 0); // active work window 09:00..14:00 (5h), dayFraction = 14/24
    const wResetMid = make(new Date(2026, 11, 27, 11, 30), reset1400)?.activeDays.at(-1)?.weight;
    assert.ok(wResetMid !== undefined && Math.abs(wResetMid - (14 / 24) * 0.5) < 1e-8);
  });

  it('renders reserve badge in fallback row when weekly resetAt is unavailable', () => {
    const now = new Date(2026, 11, 21, 19, 56);
    const pool = {
      id: 'claude' as const,
      name: 'Claude & GPT',
      weeklyLeft: 100,
      resetAt: null,
      fiveHourLeft: 100,
      capturedAt: now.toISOString(),
    };
    const html = renderPoolCard('claude', pool, null, 'remaining', {
      now: now.toISOString(),
      source: 'live',
      poolSources: { gemini: 'live', claude: 'live' },
      config: { reservePct: 10 },
    });
    assert.ok(html.includes('class="reserve-badge"'));
    assert.ok(html.includes('>10/10%</span>'));
    assert.ok(html.includes('Full'));
  });

  it('renders request-bound reset states and keeps saved pre-reset values muted', () => {
    const now = new Date('2026-12-30T14:00:00.000Z');
    const status = {
      now: now.toISOString(),
      source: 'live' as const,
      poolSources: { gemini: 'live' as const, claude: 'live' as const },
    };
    const basePool = {
      id: 'gemini' as const,
      name: 'Gemini',
      weeklyLeft: 65,
      resetAt: new Date(now.getTime() + 5 * 86_400_000).toISOString(),
      fiveHourLeft: 3,
      capturedAt: new Date(now.getTime() - 60_000).toISOString(),
    };

    // The clock alone never claims a request is running.
    const syncingHtml = renderPoolCard(
      'gemini',
      { ...basePool, fiveHourResetAt: new Date(now.getTime() - 10_000).toISOString() },
      null,
      'used',
      status,
    );
    assert.ok(syncingHtml.includes('Reset due · awaiting confirmation'));
    assert.ok(syncingHtml.includes('Before reset'));
    assert.ok(syncingHtml.includes('Saved'));
    assert.ok(syncingHtml.includes('five-hour-track is-reset-due'));
    assert.ok(!syncingHtml.includes('Checking reset…'));
    assert.ok(!syncingHtml.includes('data-five-hour-reset='));

    // Expiry of the former sync window must not remove the status.
    const staleHtml = renderPoolCard(
      'gemini',
      { ...basePool, fiveHourResetAt: new Date(now.getTime() - 5 * 60_000).toISOString(),
        capturedAt: new Date(now.getTime() - 6 * 60_000).toISOString() },
      null,
      'used',
      status,
      { resetRetryCount: 2, retryAtMs: now.getTime() + 5_000 },
    );
    assert.ok(staleHtml.includes('Not confirmed · retrying in 5s'));
    assert.ok(staleHtml.includes('Before reset'));
    assert.ok(!staleHtml.includes('data-five-hour-reset='));

    // Passed 10s ago but already 100% left -> —
    const fullHtml = renderPoolCard(
      'gemini',
      { ...basePool, fiveHourLeft: 100, fiveHourResetAt: new Date(now.getTime() - 10_000).toISOString() },
      null,
      'used',
      status,
    );
    assert.ok(fullHtml.includes('five-hour-timer is-empty'));
    assert.ok(fullHtml.includes('>—</span>'));
    assert.ok(!fullHtml.includes('Syncing…'));
    const due = { ...basePool, fiveHourResetAt: new Date(now.getTime() - 10_000).toISOString() };
    const checking = renderPoolCard('gemini', due, null, 'used', status, { checkingPools: ['gemini'] });
    assert.ok(checking.includes('Checking reset…'));
    const otherPool = renderPoolCard('gemini', due, null, 'used', status, { checkingPools: ['claude'] });
    assert.ok(!otherPool.includes('Checking reset…'));
    const exhausted = renderPoolCard('gemini', due, null, 'used', status, { resetRetryCount: 4, interactive: true });
    assert.ok(exhausted.includes('Reset unconfirmed · check now'));
    assert.match(exhausted, /data-retry-now>Check now/);
    const restored = renderPoolCard('gemini', { ...due, fiveHourLeft: 100 }, null, 'used', status, {
      restored: new Map([['gemini:fiveHour', now.getTime() + 4_000]]),
    });
    assert.ok(restored.includes('Quota restored'));
    assert.ok(!restored.includes('Before reset'));
  });

  it('canonicalizes Date.parse comment syntax before placing reset time in an HTML attribute', () => {
    const now = new Date('2026-12-30T10:00:00Z');
    const malicious = 'Wed, 30 Dec 2026 12:00:00 GMT ("><img src=x onerror=alert(1)>)';
    assert.ok(Number.isFinite(Date.parse(malicious)));
    const html = renderPoolCard('gemini', {
      id: 'gemini', name: 'Gemini', weeklyLeft: 80, resetAt: null, fiveHourLeft: 40,
      fiveHourResetAt: malicious, capturedAt: now.toISOString(),
    }, null, 'remaining', { now: now.toISOString() });
    assert.ok(html.includes(`data-five-hour-reset="${new Date(Date.parse(malicious)).toISOString()}"`));
    assert.ok(!html.includes('onerror'));
  });

  it('tracks confirmed captures, unchanged checks, partial/failure states, slow acknowledgement and exact retry deadlines', (t) => {
    let nowMs = Date.parse('2026-12-30T10:00:00Z');
    t.mock.method(Date, 'now', () => nowMs);
    const pool = {
      id: 'gemini' as const, name: 'Gemini', weeklyLeft: 80, resetAt: null, fiveHourLeft: 40,
      capturedAt: new Date(nowMs - 30_000).toISOString(),
    };
    const payload = computeStructuredPayload({
      config: DEFAULT_CONFIG, pools: { gemini: pool, claude: { ...pool, id: 'claude' } },
    }, [], new Date(nowMs));
    const ux = new RefreshStatus();
    assert.equal(ux.text(payload), 'Updated 30s ago');
    ux.begin(payload, false);
    ux.acknowledge();
    assert.equal(ux.text(payload), 'Checking quota…');
    nowMs += 1_201;
    assert.equal(ux.text(payload), 'Taking longer than usual…');
    ux.accept(payload, { ...payload, refreshOutcome: 'fresh-skip' });
    ux.finish();
    assert.equal(ux.text(payload), 'Checked · no change');
    nowMs += 3_001;
    assert.equal(ux.text(payload), 'Updated 34s ago');
    ux.accept(payload, { ...payload, refreshOutcome: 'partial' });
    assert.equal(ux.text(payload), 'Some limits not updated');
    ux.fail(new Error('Network unavailable'));
    ux.schedule(5_000, 'error', nowMs);
    assert.equal(ux.text(payload), "Couldn't update · retrying in 5s");
    nowMs += 1_001;
    assert.equal(ux.text(payload), "Couldn't update · retrying in 4s");
    assert.equal(ux.schedule(5_000, 'error', nowMs), 3_999);
    nowMs += 4_000;
    assert.equal(ux.text(payload), "Couldn't update · retrying in 0s");
    ux.nextCheckAtMs = 0;
    ux.schedule(60_000, 'normal', nowMs);
    assert.equal(ux.text(payload), "Couldn't update · showing saved quota");
    assert.ok(ux.render(payload).includes('Retry now'));
    assert.ok(ux.detail(payload).includes('Network unavailable'));
    assert.equal(ux.text({ ...payload, pools: {
      gemini: { ...pool, capturedAt: new Date(nowMs + 60_000).toISOString() },
      claude: { ...pool, id: 'claude', capturedAt: '' },
    } }), "Couldn't update · showing saved quota");
  });

  it('confirms rollovers and same-window deltas only from updated buckets', (t) => {
    const nowMs = Date.parse('2026-12-30T10:00:00Z');
    t.mock.method(Date, 'now', () => nowMs);
    const pool = {
      id: 'gemini' as const, name: 'Gemini', weeklyLeft: 80, resetAt: null, fiveHourLeft: 40,
      fiveHourResetAt: new Date(nowMs - 2_000).toISOString(),
      capturedAt: new Date(nowMs - 30_000).toISOString(),
    };
    const previous = computeStructuredPayload({
      config: DEFAULT_CONFIG, pools: { gemini: pool, claude: { ...pool, id: 'claude' } },
    }, [], new Date(nowMs));
    const next = { ...previous, refreshOutcome: 'partial' as const, freshBuckets: { gemini: ['weekly', 'fiveHour'] as Array<'weekly' | 'fiveHour'> },
      pools: { ...previous.pools, gemini: { ...pool, weeklyLeft: 76, fiveHourLeft: 100,
        fiveHourResetAt: new Date(nowMs + 3_600_000).toISOString(), capturedAt: new Date(nowMs).toISOString() } } };
    const ux = new RefreshStatus();
    ux.accept(previous, next);
    const html = renderPoolCard('gemini', next.pools.gemini, null, 'used', next, ux.ui(0));
    assert.ok(html.includes('Quota restored'));
    assert.ok(html.includes('+4% used'));
    assert.equal(bucketView(next.pools.gemini, 'fiveHour', next).expired, false);
    ux.accept(next, { ...next, freshBuckets: {}, pools: { ...next.pools, gemini: { ...next.pools.gemini, weeklyLeft: 10 } } });
    assert.equal(ux.deltas.get('gemini:weekly')?.left, -4);
  });
});
