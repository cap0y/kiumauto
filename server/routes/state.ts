/**
 * 사용자 상태 저장 라우터 (오늘 실현손익, 체결 주문 내역 등)
 *
 * 실현손익은 반드시 계좌(account:...) 기준으로만 저장한다.
 * 라이선스 키로 저장하면 PC/모바일이 서로 다른 값을 보게 된다.
 */
import { Router, Request, Response } from 'express'
import userStateService from '../services/userStateService'
import { getUserKey } from '../middleware/auth'

const router = Router()

const ALLOWED_NAMES = new Set([
  'today_realized_profit',
  'trading_state',
  'watchlist',
])

const isValidName = (name: string) => ALLOWED_NAMES.has(name)

const resolveAccountKey = (req: Request): string | null => {
  const account = String((req.query.account as string) || (req.body?.account as string) || '').trim()
  if (!account) return null
  const digits = account.split('-')[0].replace(/[^0-9]/g, '')
  return digits ? `account:${digits}` : null
}

const resolveStateKey = (req: Request, name: string): string | null => {
  const accountKey = resolveAccountKey(req)
  if (accountKey) return accountKey
  if (name === 'today_realized_profit') return null
  return getUserKey(req)
}

const todaySeoul = () =>
  new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' })

/** 같은 세션의 라이선스 키로 쌓인 실현손익을 지워 기기 불일치를 막는다 */
const purgeLicenseRealized = async (req: Request) => {
  try {
    const licenseKey = getUserKey(req)
    if (licenseKey && !licenseKey.startsWith('account:')) {
      await userStateService.removeName(licenseKey, 'today_realized_profit')
    }
  } catch {
    // 세션 없으면 무시
  }
}

// 상태 조회
router.get('/:name', async (req: Request, res: Response) => {
  try {
    const name = String(req.params.name)
    if (!isValidName(name)) {
      return res.status(400).json({ success: false, error: '지원하지 않는 상태 이름입니다' })
    }

    const key = resolveStateKey(req, name)
    if (!key) {
      return res.status(400).json({
        success: false,
        error: 'account 파라미터가 필요합니다 (계좌 기준으로만 조회)',
      })
    }

    if (name === 'today_realized_profit') {
      await purgeLicenseRealized(req)
    }

    const value = await userStateService.get(key, name)
    res.json({ success: true, name, value, key })
  } catch (error: any) {
    console.error('[상태 조회] 오류:', error.message)
    res.status(500).json({ success: false, error: '상태 조회 실패', detail: error.message })
  }
})

export const MAX_ABS_REALIZED_PROFIT = 1_000_000_000

export const validateRealizedProfit = (value: any): string | null => {
  if (!value || typeof value !== 'object') return 'value는 객체여야 합니다'
  const amount = Number(value.amount)
  if (!Number.isFinite(amount)) return 'amount가 숫자가 아닙니다'
  if (Math.abs(amount) > MAX_ABS_REALIZED_PROFIT) {
    return `amount가 비정상적으로 큽니다 (${amount.toLocaleString()})`
  }
  if (typeof value.date !== 'string' || !value.date) return 'date가 필요합니다'
  return null
}

// 상태 저장 (덮어쓰기)
router.put('/:name', async (req: Request, res: Response) => {
  try {
    const name = String(req.params.name)
    if (!isValidName(name)) {
      return res.status(400).json({ success: false, error: '지원하지 않는 상태 이름입니다' })
    }
    if (req.body?.value === undefined) {
      return res.status(400).json({ success: false, error: 'value가 필요합니다' })
    }

    const key = resolveStateKey(req, name)
    if (!key) {
      return res.status(400).json({
        success: false,
        error: 'account가 필요합니다 (계좌 기준으로만 저장)',
      })
    }

    if (name === 'today_realized_profit') {
      const invalid = validateRealizedProfit(req.body.value)
      if (invalid) {
        console.warn(`[상태 저장 거부] ${name}: ${invalid}`, req.body.value)
        return res.status(400).json({ success: false, error: invalid })
      }
      await purgeLicenseRealized(req)
    }

    await userStateService.set(key, name, req.body.value)
    res.json({ success: true, key })
  } catch (error: any) {
    console.error('[상태 저장] 오류:', error.message)
    res.status(500).json({ success: false, error: '상태 저장 실패', detail: error.message })
  }
})

/**
 * 오늘 실현손익 증분 반영 (주문키 중복 방지)
 * POST /api/state/today_realized_profit/add
 * Body: { delta: number, date?: string, account: string, orderKeys?: string[] }
 */
router.post('/today_realized_profit/add', async (req: Request, res: Response) => {
  try {
    const key = resolveAccountKey(req)
    if (!key) {
      return res.status(400).json({ success: false, error: 'account가 필요합니다' })
    }
    const delta = Number(req.body?.delta)
    if (!Number.isFinite(delta)) {
      return res.status(400).json({ success: false, error: 'delta가 숫자가 아닙니다' })
    }
    if (Math.abs(delta) > MAX_ABS_REALIZED_PROFIT) {
      return res.status(400).json({ success: false, error: 'delta가 비정상적으로 큽니다' })
    }

    const today = String(req.body?.date || todaySeoul())
    const orderKeys: string[] = Array.isArray(req.body?.orderKeys)
      ? req.body.orderKeys.map((k: any) => String(k)).filter(Boolean).slice(0, 50)
      : []

    await purgeLicenseRealized(req)

    const prev = await userStateService.get(key, 'today_realized_profit')
    let amount = 0
    let orders: string[] = []
    if (prev && typeof prev === 'object') {
      const savedDigits = String(prev.date || '').replace(/[^0-9]/g, '')
      const todayDigits = today.replace(/[^0-9]/g, '')
      if (savedDigits && savedDigits === todayDigits) {
        const n = Number(prev.amount)
        if (Number.isFinite(n)) amount = n
        if (Array.isArray(prev.orders)) {
          orders = prev.orders.map((k: any) => String(k)).filter(Boolean)
        }
      }
    }

    // 이미 집계된 주문이면 증분을 무시 (PC·모바일이 같은 체결을 두 번 더하는 것 방지)
    const newKeys = orderKeys.filter((k) => !orders.includes(k))
    if (orderKeys.length > 0 && newKeys.length === 0) {
      return res.json({
        success: true,
        value: { amount, date: today, orders },
        key,
        skipped: true,
      })
    }

    amount += delta
    if (newKeys.length > 0) {
      orders = [...orders, ...newKeys].slice(-500)
    }

    const value = { amount, date: today, orders }
    const invalid = validateRealizedProfit(value)
    if (invalid) {
      return res.status(400).json({ success: false, error: invalid })
    }
    await userStateService.set(key, 'today_realized_profit', value)
    res.json({ success: true, value, key })
  } catch (error: any) {
    console.error('[실현손익 증분] 오류:', error.message)
    res.status(500).json({ success: false, error: '실현손익 증분 실패', detail: error.message })
  }
})

export default router
