import type { QuotaWindow } from '../core/quota-buckets.js';
import type { ColorMode, DedicatedPoolSnapshot, PoolId, PoolSnapshot, PoolTimeline, StructuredGaugePayload } from '../core/types.js';
import { CLAUDE_ICON, GEMINI_ICON } from './icons.js';
import { renderNanoBananaFooter } from './nano-banana-row.js';
import { bucketView, escapeAttribute, renderBucketQualifier, renderResetStatus, type QuotaUiStatus } from './refresh-status.js';

const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const CLOCK_SVG = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.2 1.4"/></svg>`;

export function formatFiveHourCountdown(resetAt: string | undefined, nowMs = Date.now()): string | null {
  if (!resetAt) return null;
  const targetMs = Date.parse(resetAt);
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) return null;
  const totalSec = Math.floor((targetMs - nowMs) / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatReservePct(n: number): string {
  return Number(n.toFixed(1)).toString();
}

function renderFiveHourTimer(resetAt: string | undefined, nowMs = Date.now()): string {
  if (!resetAt) {
    return `<span class="five-hour-timer is-empty">${CLOCK_SVG}<span>—</span></span>`;
  }
  const targetMs = Date.parse(resetAt);
  if (!Number.isFinite(targetMs)) {
    return `<span class="five-hour-timer is-empty">${CLOCK_SVG}<span>—</span></span>`;
  }
  if (targetMs <= nowMs) {
    return '';
  }
  const countdown = formatFiveHourCountdown(resetAt, nowMs);
  if (!countdown) {
    return `<span class="five-hour-timer is-empty">${CLOCK_SVG}<span>—</span></span>`;
  }
  return `<span class="five-hour-timer" data-five-hour-reset="${escapeAttribute(new Date(targetMs).toISOString())}" title="5h limit resets in ${countdown}">${CLOCK_SVG}<span class="five-hour-timer-text">${countdown}</span></span>`;
}
type QuotaStatus = Pick<StructuredGaugePayload, 'now' | 'source' | 'poolSources' | 'freshBuckets' | 'nanoBanana'> & {
  config?: Partial<Pick<StructuredGaugePayload['config'], 'reservePct' | 'fiveHourReservePct' | 'showNanoBanana'>>;
};

function bucketStatus(pool: PoolSnapshot | DedicatedPoolSnapshot, window: QuotaWindow, payload: QuotaStatus) {
  const weekly = window === 'weekly';
  const value = weekly ? pool.weeklyLeft : pool.fiveHourLeft;
  if (value === null) return { label: 'Unavailable', time: '', expired: false };
  const { expired, age } = bucketView(pool, window, payload);
  const sharedSource = pool.id === 'gemini' || pool.id === 'claude' ? payload.poolSources?.[pool.id] : payload.source;
  const live = !expired && (payload.freshBuckets?.[pool.id]?.includes(window) ??
    (!pool.bucketCapturedAt && sharedSource === 'live'));
  const time = ` · ${age}`;
  return { label: live ? 'Live' : 'Cached', time, expired };
}

export function renderPoolCard(id: PoolId, pool: PoolSnapshot, timeline: PoolTimeline | null, colorMode: ColorMode, payload: QuotaStatus, ui: QuotaUiStatus = {}): string {
  const isUsed = colorMode === 'used';
  const nowMs = Date.parse(payload.now) || Date.now();
  const icon = id === 'gemini' ? GEMINI_ICON : CLAUDE_ICON;
  const displayName = id === 'gemini' ? 'Gemini' : 'Claude & GPT';
  const weekly = bucketStatus(pool, 'weekly', payload);
  const fiveHour = bucketStatus(pool, 'fiveHour', payload);
  const hasTimeline = Boolean(timeline && pool.weeklyLeft !== null && !weekly.expired);
  const hasWeeklyPct = pool.weeklyLeft !== null;
  const weeklyLeft = pool.weeklyLeft === null ? 0 : Math.max(0, Math.min(100, Math.round(pool.weeklyLeft)));
  const weeklyPct = isUsed ? 100 - weeklyLeft : weeklyLeft;
  const weeklyCritical = hasWeeklyPct && weeklyLeft < 10;
  const fiveHourLeft = Math.max(0, Math.min(100, Math.round(pool.fiveHourLeft ?? 0)));
  const fiveHourPct = isUsed ? 100 - fiveHourLeft : fiveHourLeft;
  const weeklyExhausted = hasWeeklyPct && pool.weeklyLeft === 0;
  const fiveHourCritical = !weeklyExhausted && pool.fiveHourLeft !== null && fiveHourLeft < 10;

  const fiveHourColorClass = fiveHourCritical ? `${id} is-critical` : id;
  const reservePct = Math.max(0, Math.min(50, payload.config?.reservePct ?? 0));
  const fiveHourReservePct = Math.max(0, Math.min(50, payload.config?.fiveHourReservePct ?? 0));
  let fiveHourBarsHtml: string;
  if (isUsed) {
    const reserveBoundary = Math.max(0, 100 - fiveHourReservePct);
    const usableEnd = Math.max(fiveHourPct, reserveBoundary);
    const reserveHtml = fiveHourReservePct > 0
      ? `<div class="five-hour-reserve${fiveHourPct > reserveBoundary ? ' is-breached' : ''}" style="clip-path: inset(0 0 0 ${reserveBoundary}%);" title="5h usage reserve: ${fiveHourReservePct}%"></div>
         <div class="five-hour-reserve-tick" style="left: ${reserveBoundary}%;"></div>`
      : '';
    fiveHourBarsHtml = `
      <div class="five-hour-fill ${fiveHourColorClass}" style="clip-path: inset(0 ${100 - usableEnd}% 0 ${fiveHourPct}%);"></div>
      <div class="five-hour-fill used" style="clip-path: inset(0 ${100 - fiveHourPct}% 0 0);"></div>
      ${reserveHtml}
    `;
  } else {
    const usableLeft = Math.max(0, fiveHourLeft - fiveHourReservePct);
    const reserveHtml = fiveHourReservePct > 0 && fiveHourLeft > 0
      ? `<div class="five-hour-reserve${fiveHourLeft <= fiveHourReservePct ? ' is-breached' : ''}" style="clip-path: inset(0 ${100 - fiveHourLeft}% 0 ${usableLeft}%);" title="5h usage reserve: ${fiveHourReservePct}%"></div>
         ${usableLeft > 0 && usableLeft < fiveHourLeft ? `<div class="five-hour-reserve-tick" style="left: ${usableLeft}%;"></div>` : ''}`
      : '';
    fiveHourBarsHtml = `
      <div class="five-hour-fill ${fiveHourColorClass}" style="clip-path: inset(0 ${100 - usableLeft}% 0 0 round 9999px);"></div>
      ${reserveHtml}
    `;
  }

  const weeklyColorClass = weeklyCritical ? `${id} is-critical` : id;

  let weeklyInnerHtml: string;
  if (hasTimeline && timeline) {
    const timelineReservePct = Math.max(0, Math.min(50, timeline.reservePct ?? reservePct));
    const resShare = timelineReservePct > 0 ? Math.min(28, Math.max(16, timelineReservePct * 0.9)) : 0;
    const mainScale = (100 - resShare) / 100;
    const resStart = 100 - resShare;
    const resCenter = resStart + resShare / 2;

    const todayPosition = Math.max(0, Math.min(100, timeline.todayPositionPct));
    const startPosition = Math.max(0, Math.min(100, timeline.startPositionPct ?? 0));
    const resetPosition = Math.max(startPosition, Math.min(100, timeline.resetPositionPct));

    const sPct = startPosition * mainScale;
    const rPct = resetPosition * mainScale;
    const nPct = todayPosition * mainScale;
    const activeWidth = rPct - sPct;

    const workPool = Math.max(0, 100 - timelineReservePct);
    const usedFraction = workPool > 0 ? timeline.workPoolUsedPct / workPool : 1;
    const usedBoundary = Math.min(rPct, sPct + activeWidth * usedFraction);

    const dayCount = Math.max(1, timeline.activeDays.length);
    const todayIdx = timeline.activeDays.findIndex((d) => d.isToday);
    const paceBoundary =
      todayIdx >= 0
        ? ((todayIdx + 1) / dayCount) * 100
        : (timeline.activeDays.filter((d) => d.isPast).length / dayCount) * 100;
    const rawPacePct = Math.min(resetPosition, Math.max(startPosition, paceBoundary));
    const pPct = rawPacePct * mainScale;
    const rawActiveWidth = resetPosition - startPosition;
    const paceQuotaPct = rawActiveWidth > 0 ? Math.round(((rawPacePct - startPosition) / rawActiveWidth) * 100) : 0;

    const resBorrowing = timeline.reserveUsedPct > 0;
    const resEmpty = timelineReservePct > 0 && timeline.reserveRemainingPct === 0;
    const resStateClass = resEmpty ? ' is-empty' : resBorrowing ? ' is-breached' : '';
    const resLeftPct = timelineReservePct > 0 ? (timeline.reserveRemainingPct / timelineReservePct) * 100 : 0;
    const resUsedPct = 100 - resLeftPct;
    const resFillStart = resStart + (resShare * resUsedPct) / 100;
    const resFillEnd = resStart + (resShare * resLeftPct) / 100;
    const resRemainText = formatReservePct(timeline.reserveRemainingPct);

    const weeklyReserveHtml = timelineReservePct > 0
      ? isUsed
        ? `<div class="week-bar-reserve${resStateClass}" style="clip-path: inset(0 0% 0 ${resFillStart}%);" title="Weekly reserve buffer: ${resRemainText}/${timelineReservePct}%"></div>
           <div class="week-bar-fill used" style="clip-path: inset(0 ${100 - resFillStart}% 0 ${resStart}%);"></div>`
        : `<div class="week-bar-reserve${resStateClass}" style="clip-path: inset(0 ${100 - resFillEnd}% 0 ${resStart}%);" title="Weekly reserve buffer: ${resRemainText}/${timelineReservePct}%"></div>`
      : '';
    const weeklyReserveTickHtml = timelineReservePct > 0
      ? `<div class="reserve-tick${resStateClass}" style="left: ${resStart}%;" title="Weekly reserve (${resRemainText}/${timelineReservePct}%)"></div>`
      : '';

    const weeklyBarsHtml = isUsed
      ? `
        <div class="week-bar-fill ${weeklyColorClass}" style="clip-path: inset(0 ${100 - rPct}% 0 ${usedBoundary}%);"></div>
        <div class="week-bar-fill used" style="clip-path: inset(0 ${100 - usedBoundary}% 0 ${sPct}%);"></div>
        ${weeklyReserveHtml}
      `
      : `
        <div class="week-bar-fill ${weeklyColorClass}" style="clip-path: inset(0 ${100 - rPct}% 0 ${usedBoundary}% round 9999px);"></div>
        ${weeklyReserveHtml}
      `;

    const displayDays = timeline.activeDays;
    const dayLabelsHtml = displayDays
      .map((d) => {
        const short = DAY_SHORT[d.dow] ?? '';
        const pctOfDay = Math.round((d.dayFraction ?? 1) * 100);
        const title = pctOfDay < 100 ? `${d.label} (${pctOfDay}% of day)` : d.label;
        return `<span class="week-day-label${d.isToday ? ' is-today' : ''}" title="${title}">${short}</span>`;
      })
      .join('');

    const dayLabelsRowHtml = timelineReservePct > 0
      ? `<div class="week-days-row">
           <div class="week-days-main" style="width: ${100 - resShare}%;">${dayLabelsHtml}</div>
           <span class="week-day-label is-reserve${resStateClass}" style="width: ${resShare}%;" title="Weekly reserve (${resRemainText}/${timelineReservePct}%)">Res</span>
         </div>`
      : `<div class="week-days-row">${dayLabelsHtml}</div>`;

    const dividersHtml = timeline.activeDays
      .map(() => `<div class="week-bar-seg"></div>`)
      .join('');

    const todayDeltaRounded = Math.round(timeline.todayDeltaPct);
    const todayDeltaSign = todayDeltaRounded >= 0 ? '+' : '';
    const todayDeltaClass =
      timeline.futureDebtPct > 0
        ? 'danger'
        : timeline.reserveUsedPct > 0 || todayDeltaRounded < 0
          ? 'negative'
          : 'positive';

    const reserveTopPillHtml = timelineReservePct > 0
      ? `<span class="tl-pill-anchor tl-pill-reserve-anchor">
           <span class="tl-pill reserve${resStateClass}" title="Weekly reserve buffer: ${resRemainText}/${timelineReservePct}%">${resRemainText}/${timelineReservePct}%</span>
         </span>
         <span class="tl-stem-anchor tl-stem reserve${resStateClass}" style="left: ${resCenter}%;"></span>`
      : '';

    weeklyInnerHtml = `
      <div class="weekly-inner-card">
        <div class="tl-top-track">
          <div class="tl-top-now-lane"${timelineReservePct > 0 ? ` style="right: max(${resShare}%, 56px);"` : ''}>
            <span class="tl-pill-anchor" style="left: ${todayPosition}%; transform: translateX(-${todayPosition}%);">
              <span class="tl-pill today">Now</span>
            </span>
          </div>
          <span class="tl-stem-anchor tl-stem today" style="left: ${nPct}%;"></span>
          ${reserveTopPillHtml}
        </div>

        <div class="week-bar-wrap">
          <div class="week-bar-track">
            ${weeklyBarsHtml}
          </div>
          <div class="week-bar-dividers" style="width: ${100 - resShare}%;">${dividersHtml}</div>
          <div class="pace-tick" style="left: ${pPct}%;" title="Expected pace: ${paceQuotaPct}%"></div>
          ${weeklyReserveTickHtml}
          <div class="time-tick today" style="left: ${nPct}%;" title="Now ${timeline.todayText}"></div>
          <div class="time-tick reset" style="left: ${rPct}%;" title="Reset ${timeline.resetText}"></div>
        </div>

        ${dayLabelsRowHtml}

        <div class="tl-bottom-track">
          <span class="tl-stem-anchor tl-stem reset" style="left: ${rPct}%;"></span>
          <span class="tl-pill-anchor" style="left: ${rPct}%; transform: translateX(-${resetPosition}%);">
            <span class="tl-pill reset"><span class="tl-dot reset"></span>Reset ${timeline.resetText}</span>
          </span>
        </div>

        <div class="weekly-bottom-row">
          <span class="weekly-reset-text">Resets in ${timeline.resetDaysLeft}d ${timeline.resetHoursLeft}h</span>
          <span class="today-badge ${todayDeltaClass}">Today ${todayDeltaSign}${todayDeltaRounded}%</span>
        </div>
      </div>
    `;
  } else if (hasWeeklyPct) {
    const resShare = reservePct > 0 ? Math.min(28, Math.max(16, reservePct * 0.9)) : 0;
    const resStart = 100 - resShare;
    const workPool = Math.max(0, 100 - reservePct);
    const actualUsed = 100 - weeklyLeft;
    const workPoolUsed = Math.min(workPool, actualUsed);
    const reserveUsed = Math.max(0, Math.min(reservePct, actualUsed - workPool));
    const reserveRemaining = Math.max(0, reservePct - reserveUsed);
    const resStateClass = reservePct > 0 && reserveRemaining === 0 ? ' is-empty' : reserveUsed > 0 ? ' is-breached' : '';
    const usedBoundary = workPool > 0 ? (workPoolUsed / workPool) * resStart : resStart;
    const resLeftPct = reservePct > 0 ? (reserveRemaining / reservePct) * 100 : 0;
    const resFillStart = resStart + (resShare * (100 - resLeftPct)) / 100;
    const resFillEnd = resStart + (resShare * resLeftPct) / 100;
    const resRemainText = formatReservePct(reserveRemaining);
    const weeklyReserveHtml = reservePct > 0
      ? isUsed
        ? `<div class="week-bar-reserve${resStateClass}" style="clip-path: inset(0 0% 0 ${resFillStart}%);" title="Weekly reserve buffer: ${resRemainText}/${reservePct}%"></div>
           <div class="week-bar-fill used" style="clip-path: inset(0 ${100 - resFillStart}% 0 ${resStart}%);"></div>`
        : `<div class="week-bar-reserve${resStateClass}" style="clip-path: inset(0 ${100 - resFillEnd}% 0 ${resStart}%);" title="Weekly reserve buffer: ${resRemainText}/${reservePct}%"></div>`
      : '';
    const weeklyReserveTickHtml = reservePct > 0
      ? `<div class="reserve-tick${resStateClass}" style="left: ${resStart}%;" title="Weekly reserve (${resRemainText}/${reservePct}%)"></div>`
      : '';
    const weeklyBarsHtml = isUsed
      ? `
        <div class="week-bar-fill ${weeklyColorClass}" style="clip-path: inset(0 ${100 - resStart}% 0 ${usedBoundary}%);"></div>
        <div class="week-bar-fill used" style="clip-path: inset(0 ${100 - usedBoundary}% 0 0);"></div>
        ${weeklyReserveHtml}
      `
      : `
        <div class="week-bar-fill ${weeklyColorClass}" style="clip-path: inset(0 ${100 - resStart}% 0 ${usedBoundary}% round 9999px);"></div>
        ${weeklyReserveHtml}
      `;

    const statusText = weekly.expired ? 'Before reset' : weeklyLeft >= 100 ? 'Ready · starts on first use' : 'Reset time unavailable';
    const badgeClass = weeklyLeft >= 100 ? 'positive' : 'negative';
    const badgeText = weeklyLeft >= 100 ? 'Full' : weekly.label;
    const reserveBadgeHtml = reservePct > 0
      ? `<span class="reserve-badge${resStateClass}" title="Weekly reserve buffer: ${resRemainText}/${reservePct}%">${resRemainText}/${reservePct}%</span>`
      : '';

    weeklyInnerHtml = `
      <div class="weekly-inner-card">
        <div class="week-bar-wrap">
          <div class="week-bar-track">
            ${weeklyBarsHtml}
          </div>
          ${weeklyReserveTickHtml}
        </div>
        <div class="weekly-bottom-row">
          <span class="weekly-reset-text">${statusText}</span>
          <span class="weekly-badges">${reserveBadgeHtml}<span class="today-badge ${badgeClass}">${badgeText}</span></span>
        </div>
      </div>
    `;
  } else {
    const statusText = 'Weekly quota unavailable';
    weeklyInnerHtml = `
      <div class="weekly-inner-card">
        <div class="week-bar-wrap">
          <div class="week-bar-track"></div>
        </div>
        <div class="weekly-bottom-row">
          <span class="weekly-reset-text">${statusText}</span>
          <span class="today-badge negative">${weekly.label}</span>
        </div>
      </div>
    `;
  }

  return `
    <article class="pool-card${weekly.expired ? ' is-reset-due' : ''}">
      <div class="pool-header">
        <div class="pool-identity">
          <div class="avatar-ring ${id}">
            <img class="avatar-img" src="${icon}" alt="${displayName}" />
          </div>
          <div class="pool-title-col">
            <div class="pool-name">${displayName}</div>
            <div class="five-hour-row">
              <span class="five-hour-label">5h</span>
              ${pool.fiveHourLeft === null
                ? `<span class="five-hour-pct">Unavailable</span><span class="five-hour-timer is-empty">${CLOCK_SVG}<span>—</span></span>`
                : weeklyExhausted
                  ? `<div class="five-hour-track is-exhausted"></div>
                     <span class="five-hour-pct is-muted">—</span>
                     <span class="five-hour-timer is-empty">${CLOCK_SVG}<span>—</span></span>`
                  : `<div class="five-hour-track${fiveHour.expired ? ' is-reset-due' : ''}">${fiveHourBarsHtml}</div>
                     <span class="five-hour-pct${fiveHourCritical ? ' is-critical' : ''}" title="${escapeAttribute(fiveHour.label + fiveHour.time)}">${fiveHourPct}%</span>
                     ${renderBucketQualifier(pool, 'fiveHour', payload, ui, colorMode)}
                     ${renderFiveHourTimer(fiveHourLeft >= 100 || fiveHour.expired ? undefined : pool.fiveHourResetAt, nowMs)}
                     ${renderResetStatus(pool, 'fiveHour', payload, ui)}`}
            </div>
          </div>
        </div>
        <button type="button" class="pool-weekly-stat" data-toggle-mode title="Click to toggle Remain / Used" aria-label="Click to toggle Remain / Used">
          <span class="weekly-pct-num${weeklyCritical ? ' is-critical' : ''}">${pool.weeklyLeft === null ? '—' : `${weeklyPct}%`}</span>
          <span class="weekly-pct-unit">${pool.weeklyLeft === null ? 'n/a' : (isUsed ? 'used' : 'left')}</span>
          ${renderBucketQualifier(pool, 'weekly', payload, ui, colorMode)}
        </button>
      </div>

      ${weeklyInnerHtml}
      ${renderResetStatus(pool, 'weekly', payload, ui)}
      ${id === 'gemini' && payload.config?.showNanoBanana !== false ? renderNanoBananaFooter(payload.nanoBanana, Date.parse(payload.now) || Date.now()) : ''}
    </article>
  `;
}

export function renderDedicatedPool(pool: DedicatedPoolSnapshot, payload: QuotaStatus, colorMode: ColorMode, ui: QuotaUiStatus = {}): string {
  const name = pool.id === 'argon' ? 'Gemini Argon' : 'Gemini Carbon';
  const format = (value: number | null) => value === null ? 'unavailable' :
    `${Math.round((colorMode === 'used' ? 100 - value : value) * 10) / 10}% ${colorMode === 'used' ? 'used' : 'left'}`;
  const weekly = format(pool.weeklyLeft);
  const fiveHour = format(pool.fiveHourLeft);
  const weeklyStatus = bucketStatus(pool, 'weekly', payload);
  const fiveHourStatus = bucketStatus(pool, 'fiveHour', payload);
  const reset = pool.resetAt && Number.isFinite(Date.parse(pool.resetAt))
    ? ` · ${weeklyStatus.expired ? 'Reset passed' : 'Resets'} ${new Date(pool.resetAt).toLocaleString()}` : '';
  return `<article class="pool-card"><div class="pool-name">${name}</div>
    <div>Weekly ${weekly}${reset}${renderBucketQualifier(pool, 'weekly', payload, ui, colorMode)}${renderResetStatus(pool, 'weekly', payload, ui)}</div>
    <div>5h ${fiveHour}${renderBucketQualifier(pool, 'fiveHour', payload, ui, colorMode)}${renderResetStatus(pool, 'fiveHour', payload, ui)}</div></article>`;
}

