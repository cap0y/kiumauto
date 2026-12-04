// 매매시간/단계별 익절 순수 로직 (UI와 분리해 검증 가능하게 유지)

export const hmsToSec = (h: number, m: number, s = 0) => h * 3600 + m * 60 + s

// 자정을 넘는 구간(from > to)도 지원
export const secInRange = (sec: number, from: number, to: number) =>
  from <= to ? sec >= from && sec < to : sec >= from || sec < to

export const pad2 = (n: number) => String(n).padStart(2, '0')

/**
 * 시장별 매매 시간 프리셋.
 * 미국 정규장은 한국시간 밤 22:30 ~ 다음날 05:00 이라 자정을 넘는다.
 * (secInRange가 from > to 구간을 처리하므로 그대로 쓸 수 있다)
 */
export interface TradingTimeRange {
  startHour: number
  startMinute: number
  endHour: number
  endMinute: number
  endSecond: number
  // 매수 일시정지 구간 (없으면 null)
  pause: { startHour: number; startMinute: number; endHour: number; endMinute: number } | null
  // 목표시간 전량매도 시각
  dropSellHour: number
  dropSellMinute: number
  // 장시작 급등주 매수 감시 구간 (개장 직후 몇 분)
  openBuy: { startHour: number; startMinute: number; endHour: number; endMinute: number }
}

export const MARKET_TIME_PRESETS: Record<'KR' | 'US', TradingTimeRange> = {
  // 국내 정규장 09:00 ~ 15:30 (기존 기본값 유지)
  KR: {
    startHour: 9,
    startMinute: 0,
    endHour: 15,
    endMinute: 19,
    endSecond: 59,
    pause: { startHour: 10, startMinute: 0, endHour: 14, endMinute: 0 },
    dropSellHour: 12,
    dropSellMinute: 0,
    openBuy: { startHour: 9, startMinute: 0, endHour: 9, endMinute: 5 },
  },
  // 미국(프리마켓 포함) 한국시간 18:00 ~ 06:45 (KIS 설정과 동일, 자정 넘김)
  // 종료 5분 전(06:40)부터 매수 정지·청산.
  US: {
    startHour: 18,
    startMinute: 0,
    endHour: 6,
    endMinute: 45,
    endSecond: 0,
    pause: { startHour: 6, startMinute: 40, endHour: 6, endMinute: 45 },
    dropSellHour: 6,
    dropSellMinute: 40,
    openBuy: { startHour: 18, startMinute: 0, endHour: 18, endMinute: 30 },
  },
}

/** 종료 시각 기준 N분 전 ~ 유예(분) 후인지 (자정 넘김 대응) */
export function isNearSessionEnd(
  nowSec: number,
  endHour: number,
  endMinute: number,
  endSecond = 0,
  preMinutes = 5,
  graceMinutes = 30
): boolean {
  const endSec = hmsToSec(endHour, endMinute, endSecond)
  let diffSec = endSec - nowSec
  if (diffSec > 12 * 3600) diffSec -= 86400
  if (diffSec < -12 * 3600) diffSec += 86400
  const mins = diffSec / 60
  return mins <= preMinutes && mins >= -graceMinutes
}

export interface StepThresholds {
  익절1: number
  익절2: number
  익절3: number
  익절4: number
  손절: number
}

// C# 키움데이터수신처리.cs 단계별 익절 로직 이식
// - 손절: 전량 매도
// - 각 단계: 현재 잔량 대비 10% → 44.45% → 20% → 50% (최초 물량 기준 10/40/60/잔량에 해당)
// - 이미 지나간 단계는 다시 발동하지 않음
export function stepSellTier(
  profitPercent: number,
  t: StepThresholds,
  doneStep: number
): { step: number; ratio: number; reason: string } | null {
  if (profitPercent <= t.손절) return { step: 4, ratio: 1, reason: '단계별손절' }

  const tiers: Array<[number, number, number]> = [
    [4, t.익절4, 0.5],
    [3, t.익절3, 0.2],
    [2, t.익절2, 0.4445],
    [1, t.익절1, 0.1],
  ]
  for (const [step, trigger, ratio] of tiers) {
    if (doneStep < step && profitPercent >= trigger) {
      return { step, ratio, reason: `단계별익절${step}` }
    }
  }
  return null
}
