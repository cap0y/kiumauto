/**
 * 키움증권 REST API 서비스
 * 공식 가이드: https://openapi.kiwoom.com/guide/apiguide
 *
 * 키움 REST는 모든 조회/주문이 POST + `api-id` 헤더로 TR을 구분한다.
 *   /oauth2/token        접근토큰 발급
 *   /api/dostk/stkinfo   ka10001 종목기본정보(현재가)
 *   /api/dostk/chart     ka10079 틱 / ka10080 분봉 / ka10081 일봉
 *   /api/dostk/rkinfo    ka10023·ka10027·ka10030·ka10031·ka10032 순위정보
 *   /api/dostk/acnt      ka00001 계좌 / kt00001 예수금 / kt00018 잔고 / kt00007 주문내역
 *   /api/dostk/ordr      kt10000 매수 / kt10001 매도
 *
 * 주의: 주문·잔고·차트는 계좌번호를 파라미터로 받지 않는다(토큰 계좌 기준).
 *       모의투자(mockapi)는 KRX만 지원하므로 dmst_stex_tp/stex_tp는 KRX로 고정한다.
 */
import axios, { AxiosInstance } from 'axios'
import { KiwoomWebSocketService } from './kiwoomWebSocketService'

interface KiwoomConfig {
  host: string // 실전: https://api.kiwoom.com, 모의: https://mockapi.kiwoom.com
  appkey: string
  secretkey: string
}

interface AccessToken {
  token: string
  expires_at: number
}

interface OrderRequest {
  code: string
  quantity: number
  price: number
  order_type: string
  order_option: string // '00': 지정가, '03': 시장가
}

/** 시장 구분. 미국주식은 거래소(NASDAQ/NYSE/AMEX) 코드가 추가로 필요하다. */
export type Market = 'KR' | 'US'

// 미국주식 거래소구분 (stex_tp)
export const US_EXCHANGES = ['ND', 'NY', 'NA'] as const
export type UsExchange = (typeof US_EXCHANGES)[number]

/** 미국주식 종목코드는 티커(AAPL 등)이므로 국내 6자리 숫자 규칙이 적용되지 않는다. */
export function isUsTicker(code: string): boolean {
  return /^[A-Z][A-Z0-9.\-]{0,11}$/.test(String(code || '').trim().toUpperCase())
}

/** 국내 종목코드(6자리 숫자)인지 */
export function isKrCode(code: string): boolean {
  return /^\d{6}$/.test(String(code || '').trim())
}

/**
 * 주문/조회 경로를 정한다.
 * 시장 선택값이 미국이어도 6자리 숫자 코드는 국내로 보낸다.
 * (시장만 보고 라우팅하면 국내 종목이 미국 API로 나가 '거래소를 찾을 수 없습니다' 오류가 난다)
 */
export function resolveMarket(code: string, marketFlag?: string): Market {
  const value = String(code || '').trim()
  if (isKrCode(value)) return 'KR'
  if (isUsTicker(value)) return 'US'
  // 판별 불가하면 선택값을 따른다 (기본 국내)
  return String(marketFlag || '').toUpperCase() === 'US' ? 'US' : 'KR'
}

// 차트 TR: URL은 같고 api-id와 응답 배열 키만 다르다
const CHART_TR: Record<string, { trId: string; key: string; timeField: string }> = {
  tick: { trId: 'ka10079', key: 'stk_tic_chart_qry', timeField: 'cntr_tm' },
  min: { trId: 'ka10080', key: 'stk_min_pole_chart_qry', timeField: 'cntr_tm' },
  day: { trId: 'ka10081', key: 'stk_dt_pole_chart_qry', timeField: 'dt' },
}

// 분봉 주기 (ka10080은 분 단위, ka10079는 틱 단위)
const MINUTE_SCOPE: Record<string, string> = {
  min: '1', '1': '1', '3': '3', '5': '5', '10': '10',
  '15': '15', '30': '30', '45': '45', '60': '60',
}

// 미국주식 차트 TR (분/일만 제공 — 틱은 usa06010이지만 분봉으로 갈음한다)
// 미국주식 차트 TR
// usa06011(분봉)은 tic_scope가 필수이고, 응답 시간 필드는 cntr_tm(ET, YYYYMMDDHHmmss).
// usa06012(일봉)는 dt(YYYYMMDD). 두 TR의 필드가 다르므로 분리한다.
const US_CHART_TR: Record<string, { trId: string; timeField: string; needsTicScope: boolean }> = {
  min: { trId: 'usa06011', timeField: 'cntr_tm', needsTicScope: true },
  tick: { trId: 'usa06011', timeField: 'cntr_tm', needsTicScope: true },
  day: { trId: 'usa06012', timeField: 'dt', needsTicScope: false },
}

// 미국주식 분봉 주기 (usa06011 tic_scope)
const US_MINUTE_SCOPE: Record<string, string> = {
  min: '1', '1': '1', '3': '3', '5': '5', '10': '10',
  '15': '15', '30': '30', '40': '40', '60': '60', '120': '120',
}

// 미국주식 순위정보 (usa20910 = 전일대비 등락률상위 주식/업종)
// 미국주식 순위정보
// 주의: 요청 stex_tp는 '0:전체,1:NYSE,2:NASDAQ,3:AMEX'(국내 코드와 다르다),
//       응답 배열 키는 TR마다 result_list / 개별 키로 갈린다.
const US_RANKING_TR: Record<string, { trId: string; keys: string[]; params: Record<string, string> }> = {
  changeRate: {
    trId: 'usa20910',
    keys: ['result_list', 'pred_pre_flu_rt_upper'],
    params: { stex_tp: '0', inds_cd: '', inds_cls_tp: '0', sort_tp: '1', stk_tp: '0', stk_cnd: '0', pric_cnd: '0', trde_prica_cnd: '0', trde_qty_tp: '' },
  },
  volume: {
    trId: 'usa20530',
    keys: ['result_list', 'tdy_trde_qty_upper'],
    params: { stex_tp: '0' },
  },
  tradeValue: {
    trId: 'usa20540',
    keys: ['result_list', 'tdy_trde_prica_upper'],
    params: { stex_tp: '0' },
  },
}

// 순위정보 TR별 필수 파라미터 (TR마다 요구 항목이 다르다)
const RANKING_PARAMS: Record<string, Record<string, string>> = {
  ka10020: { mrkt_tp: '001', sort_tp: '1', trde_qty_tp: '0000', stk_cnd: '0', crd_cnd: '0', stex_tp: '1' },
  ka10021: { mrkt_tp: '001', trde_tp: '1', sort_tp: '1', tm_tp: '30', trde_qty_tp: '1', stk_cnd: '0', stex_tp: '1' },
  ka10022: { mrkt_tp: '001', rt_tp: '1', tm_tp: '1', trde_qty_tp: '5', stk_cnd: '0', stex_tp: '1' },
  ka10023: { mrkt_tp: '000', sort_tp: '1', tm_tp: '2', trde_qty_tp: '5', tm: '', stk_cnd: '0', pric_tp: '0', stex_tp: '1' },
  ka10027: { mrkt_tp: '000', sort_tp: '1', trde_qty_cnd: '0000', stk_cnd: '0', crd_cnd: '0', updown_incls: '1', pric_cnd: '0', trde_prica_cnd: '0', stex_tp: '1' },
  ka10030: { mrkt_tp: '000', sort_tp: '1', mang_stk_incls: '0', crd_tp: '0', trde_qty_tp: '0', pric_tp: '0', trde_prica_tp: '0', mrkt_open_tp: '0', stex_tp: '1' },
  ka10031: { mrkt_tp: '000', qry_tp: '1', rank_strt: '0', rank_end: '50', stex_tp: '1' },
  ka10032: { mrkt_tp: '000', mang_stk_incls: '1', stex_tp: '1' },
}

export class KiwoomService {
  private config: KiwoomConfig | null = null
  private axiosInstance: AxiosInstance | null = null
  private accessToken: AccessToken | null = null
  private connected: boolean = false
  private cachedAccountList: string[] | null = null
  private accountListCacheTime: number = 0
  private webSocketService: KiwoomWebSocketService | null = null
  // 실시간 등록한 종목을 누적 추적한다. 매 등록마다 전체 목록을 다시 보내야
  // refresh='0'(기존 해지)으로 인해 이전 종목 시세가 끊기지 않는다.
  private registeredRealtimeCodes: Set<string> = new Set()
  // 미국 실시간 등록 종목 (경로·타입이 달라 국내와 분리)
  private registeredUsRealtimeCodes: Set<string> = new Set()
  // 미국주식 티커 → 거래소(ND/NY/NA) 캐시. 거래소를 틀리면 시세·주문이 거부된다.
  private usExchangeCache: Map<string, UsExchange> = new Map()
  // 현재 WebSocket 연결에서 시세 등록을 이미 올렸는지 (재연결 판별용)
  private wsRegisteredOnConnect: boolean = false
  // TR별 마지막 호출 시각과 큐. 모의투자는 ka10080 같은 TR의 유량이 1(초당 1회)이라
  // 같은 TR의 병렬 호출을 직렬화해야 429가 나지 않는다. 다른 TR은 서로 막지 않는다.
  private trLastCall: Map<string, number> = new Map()
  private trQueues: Map<string, Promise<any>> = new Map()

  // TR별 최소 호출 간격 (ms). 모의투자 기준값.
  private trInterval(trId: string): number {
    const isMock = this.isMockApi()
    // 차트 3종은 모의투자에서 유량 1로 확인됨 (429 응답: 유량=1, API ID=ka10080)
    if (trId === 'ka10079' || trId === 'ka10080' || trId === 'ka10081') {
      return isMock ? 1100 : 250
    }
    // 계좌 계열(kt00001/kt00018/kt00007/ka00001)은 문서상 초당 1회
    if (trId.startsWith('kt') || trId === 'ka00001') {
      return 1100
    }
    // 미국주식 시세·차트는 초당 5회(피크 3회), 종목리스트(usa10099)는 분당 5회로 매우 빡빡하다
    if (trId === 'usa10099') {
      return 12000
    }
    if (trId.startsWith('usa') || trId.startsWith('ust')) {
      return isMock ? 400 : 250
    }
    return isMock ? 400 : 220
  }
  // 잔고/예수금은 TR 호출 한도가 초당 1회라 잠시 캐시해서 중복 호출을 막는다
  private portfolioCache: { at: number; data: any } | null = null

  constructor() {}

  /** 키움 응답의 부호/0-padding 문자열을 숫자로 변환 ("+000000012345" → 12345) */
  private num(value: any): number {
    if (value === null || value === undefined || value === '') return 0
    const parsed = parseFloat(String(value).replace(/[,\s]/g, ''))
    return Number.isFinite(parsed) ? parsed : 0
  }

  private today(): string {
    const now = new Date()
    const month = String(now.getMonth() + 1).padStart(2, '0')
    const day = String(now.getDate()).padStart(2, '0')
    return `${now.getFullYear()}${month}${day}`
  }

  // ───────────────────────────── 연결 ─────────────────────────────

  async connect(host: string, appkey: string, secretkey: string): Promise<void> {
    this.config = { host: host.replace(/\/$/, ''), appkey, secretkey }

    this.axiosInstance = axios.create({
      baseURL: this.config.host,
      timeout: 30000,
      headers: { 'Content-Type': 'application/json;charset=UTF-8' },
    })

    try {
      await this.getAccessToken()
    } catch (error) {
      // 토큰 발급 실패 시 config를 남기면 identity()가 살아 있어
      // 다른 사용자가 같은 계정으로 연결하지 못한다 (유령 점유).
      this.config = null
      this.axiosInstance = null
      this.connected = false
      throw error
    }
    this.connected = true
  }

  /** 이 서비스가 어떤 appkey로 연결돼 있는지 (중복 연결 판별용) */
  getAppKey(): string | null {
    return this.config?.appkey?.trim() || null
  }

  /**
   * 어떤 계좌(host+appkey)에 연결돼 있는지 식별자 (미연결이면 null)
   *
   * config만 보고 판단한다. connected 플래그를 조건에 넣으면
   * WebSocket이 R10001로 끊긴 세션이 중복 검사에서 빠져
   * 같은 앱키로 두 번째 연결이 통과해 핑퐁이 시작된다.
   */
  identity(): string | null {
    if (!this.config?.appkey) return null
    return `${this.config.host}::${this.config.appkey.trim()}`
  }

  /** OAuth 2.0 접근토큰 발급 (POST /oauth2/token) */
  private async getAccessToken(): Promise<void> {
    if (!this.config) throw new Error('키움증권 API 설정이 없습니다')

    const appkey = String(this.config.appkey || '').trim()
    const secretkey = String(this.config.secretkey || '').trim()
    const host = this.config.host

    try {
      const response = await axios.post(
        `${host}/oauth2/token`,
        {
          grant_type: 'client_credentials',
          appkey,
          secretkey,
        },
        {
          headers: { 'Content-Type': 'application/json;charset=UTF-8' },
          timeout: 15000,
          validateStatus: () => true, // 키움은 오류도 200/본문 return_code로 주는 경우가 있다
        }
      )

      const data = response.data && typeof response.data === 'object' ? response.data : {}
      const returnCode = data.return_code
      const returnMsg = String(data.return_msg || data.message || data.error_description || '').trim()
      const token = String(data.token || data.access_token || '').trim()

      if (!token || (returnCode !== undefined && Number(returnCode) !== 0)) {
        console.error('[토큰 발급 실패]', {
          host,
          status: response.status,
          return_code: returnCode,
          return_msg: returnMsg,
          body: typeof response.data === 'string' ? String(response.data).slice(0, 300) : data,
          appkeyPrefix: appkey.slice(0, 4),
          isMock: host.includes('mockapi'),
        })
        const hint =
          Number(returnCode) === 8031
            ? ' (실전/모의 키·서버 불일치 — 모의키면 모의투자, 실전키면 실전투자 선택)'
            : Number(returnCode) === 8010
              ? ' (등록 IP와 현재 PC 공인 IP가 다름 — 키움 개발자센터에서 IP 재등록)'
              : Number(returnCode) === 8020
                ? ' (appkey/secretkey 누락 또는 오타)'
                : ''
        throw new Error(
          (returnMsg || `응답에 token 없음 (HTTP ${response.status})`) + hint
        )
      }

      // expires_dt: YYYYMMDDHHmmss
      const expiresDt = String(data.expires_dt || '')
      const expiresAt = expiresDt.length >= 14
        ? new Date(
            Number(expiresDt.slice(0, 4)),
            Number(expiresDt.slice(4, 6)) - 1,
            Number(expiresDt.slice(6, 8)),
            Number(expiresDt.slice(8, 10)),
            Number(expiresDt.slice(10, 12)),
            Number(expiresDt.slice(12, 14))
          ).getTime()
        : Date.now() + 12 * 60 * 60 * 1000

      this.accessToken = { token, expires_at: expiresAt }
      console.log('키움증권 접근토큰 발급 성공 (만료:', new Date(expiresAt).toLocaleString(), ')')
    } catch (error: any) {
      const detail =
        error.response?.data?.return_msg ||
        error.response?.data?.error_description ||
        error.message
      console.error('접근토큰 발급 오류:', detail)
      // 이미 "토큰 발급 실패:" 접두사가 있으면 중복 붙이지 않는다
      const msg = String(detail || '알 수 없는 오류')
      throw new Error(msg.startsWith('토큰 발급 실패') ? msg : `토큰 발급 실패: ${msg}`)
    }
  }

  isConnected(): boolean {
    return this.connected && this.axiosInstance !== null && this.accessToken !== null
  }

  isMockApi(): boolean {
    return this.config?.host?.includes('mockapi') || false
  }

  async disconnect(): Promise<void> {
    this.disconnectWebSocket()
    this.config = null
    this.axiosInstance = null
    this.accessToken = null
    this.connected = false
    this.cachedAccountList = null
    this.portfolioCache = null
    console.log('키움증권 API 연결 해제 완료')
  }

  // ───────────────────────────── 공통 요청 ─────────────────────────────

  /**
   * TR별 최소 호출 간격을 보장하며 요청을 직렬화한다.
   * 같은 TR은 순서대로, 간격을 지켜 실행하고 다른 TR은 서로 막지 않는다.
   */
  private async request(
    endpoint: string,
    trId: string,
    body: any = {},
    method: 'GET' | 'POST' = 'POST'
  ): Promise<any> {
    const minInterval = this.trInterval(trId)
    const run = async (): Promise<any> => {
      const last = this.trLastCall.get(trId) || 0
      const wait = minInterval - (Date.now() - last)
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
      this.trLastCall.set(trId, Date.now())

      return this.sendRequest(endpoint, trId, body, method)
    }

    const previous = this.trQueues.get(trId) || Promise.resolve()
    const queued = previous.then(run, run)
    // 실패해도 체인이 끊기지 않게
    this.trQueues.set(trId, queued.catch(() => undefined))
    return queued
  }

  private async sendRequest(
    endpoint: string,
    trId: string,
    body: any,
    method: 'GET' | 'POST'
  ): Promise<any> {
    if (!this.axiosInstance) throw new Error('키움증권 API에 연결되지 않았습니다')

    // 토큰 만료 임박 시 재발급 (30초 여유)
    if (!this.accessToken || this.accessToken.expires_at - 30000 < Date.now()) {
      await this.getAccessToken()
    }

    try {
      const response = await this.axiosInstance.request({
        method,
        url: endpoint,
        data: method === 'POST' ? body : undefined,
        params: method === 'GET' ? body : undefined,
        headers: {
          'api-id': trId,
          authorization: `Bearer ${this.accessToken!.token}`,
          'Content-Type': 'application/json;charset=UTF-8',
          'cont-yn': 'N',
          'next-key': '',
        },
      })

      const data = response.data
      // 키움은 업무 오류도 HTTP 200으로 내려준다 → return_code를 반드시 확인
      if (data && data.return_code !== undefined && data.return_code !== 0) {
        const error: any = new Error(data.return_msg || `API 오류 (return_code: ${data.return_code})`)
        error.return_code = data.return_code
        error.response = { data, status: 400 }
        throw error
      }
      return data
    } catch (error: any) {
      if (error.return_code === undefined && error.response?.status === 401) {
        await this.getAccessToken()
        throw new Error('토큰이 만료되었습니다. 다시 시도해주세요.')
      }
      // 429(요청 한도 초과)는 다음 호출이 밀리지 않도록 간격을 더 벌린다
      if (error.response?.status === 429) {
        this.trLastCall.set(trId, Date.now() + 1000)
        const rateError: any = new Error('키움 API 요청 한도를 초과했습니다. 잠시 후 다시 시도해주세요.')
        rateError.isRateLimit = true
        rateError.return_code = 5
        throw rateError
      }
      throw error
    }
  }

  // ───────────────────────────── 시세 ─────────────────────────────

  /**
   * 종목 리스트 조회 (전일대비등락률 상위, ka10027)
   * @param market '0': 코스피, '10': 코스닥, 그 외: 전체
   */
  async getStockList(market: string = '0'): Promise<any[]> {
    const mrktTp = market === '0' ? '001' : market === '10' ? '101' : '000'

    try {
      const data = await this.request('/api/dostk/rkinfo', 'ka10027', { ...RANKING_PARAMS.ka10027, mrkt_tp: mrktTp })
      const rows: any[] = data?.pred_pre_flu_rt_upper || []

      return rows.map((item: any) => ({
        code: String(item.stk_cd || '').trim(),
        name: item.stk_nm || '',
        price: Math.abs(this.num(item.cur_prc)),
        change: this.num(item.pred_pre),
        changePercent: this.num(item.flu_rt),
        volume: this.num(item.now_trde_qty),
      })).filter((s) => s.code)
    } catch (error: any) {
      console.error('[종목 리스트] 조회 실패:', error.message)
      return []
    }
  }

  /**
   * 종목명/코드 검색 (ka10099 주식종목정보 — 전종목 목록을 받아 필터)
   * 전종목 목록은 자주 바뀌지 않으므로 10분 캐시한다.
   */
  private stockMasterCache: { at: number; list: { code: string; name: string }[] } | null = null

  private async getStockMaster(): Promise<{ code: string; name: string }[]> {
    if (this.stockMasterCache && Date.now() - this.stockMasterCache.at < 10 * 60 * 1000) {
      return this.stockMasterCache.list
    }

    const list: { code: string; name: string }[] = []
    for (const mrkt of ['0', '10']) {
      try {
        const data = await this.request('/api/dostk/stkinfo', 'ka10099', { mrkt_tp: mrkt })
        const rows: any[] = data?.list || []
        for (const item of rows) {
          const code = String(item.stk_cd || item.code || '').trim()
          const name = String(item.stk_nm || item.name || '').trim()
          if (code && name) list.push({ code, name })
        }
      } catch (error: any) {
        console.error(`[종목 검색] 시장 ${mrkt} 목록 조회 실패:`, error.message)
      }
    }
    if (list.length > 0) this.stockMasterCache = { at: Date.now(), list }
    return list
  }

  async searchStocks(keyword: string, limit = 30): Promise<{ code: string; name: string }[]> {
    const q = keyword.trim().toUpperCase()
    if (!q) return []

    const source = await this.getStockMaster()
    return source
      .filter((s) => s.name.toUpperCase().includes(q) || s.code.includes(q))
      .slice(0, limit)
  }

  /** 종목 현재가 조회 (ka10001 주식기본정보) */
  async getCurrentPrice(code: string): Promise<any> {
    const data = await this.request('/api/dostk/stkinfo', 'ka10001', { stk_cd: code })

    return {
      code: data.stk_cd || code,
      name: data.stk_nm || '',
      price: Math.abs(this.num(data.cur_prc)),
      change: this.num(data.pred_pre),
      changePercent: this.num(data.flu_rt),
      volume: this.num(data.trde_qty),
      시가: Math.abs(this.num(data.open_pric)),
      고가: Math.abs(this.num(data.high_pric)),
      저가: Math.abs(this.num(data.low_pric)),
      상한가: Math.abs(this.num(data.upl_pric)),
      하한가: Math.abs(this.num(data.lst_pric)), // lst_pric은 하한가다 (last price 아님)
    }
  }

  /** 여러 종목 현재가 조회 (ka10095 배치 — 1회 호출로 최대 수십 종목) */
  async getMultipleCurrentPrices(codes: string[]): Promise<any[]> {
    if (!codes || codes.length === 0) return []

    const results: any[] = []
    // ka10095는 종목코드를 '|'로 구분해 한 번에 조회한다.
    // 종목별로 ka10001을 반복하면 큐 간격 때문에 수십 초가 걸려 타임아웃된다.
    const batchSize = 30
    for (let i = 0; i < codes.length; i += batchSize) {
      const batch = codes.slice(i, i + batchSize)
      try {
        const data = await this.request('/api/dostk/stkinfo', 'ka10095', {
          stk_cd: batch.join('|'),
        })
        const rows: any[] = data?.atn_stk_infr || []

        for (const item of rows) {
          const code = String(item.stk_cd || '').trim()
          if (!code) continue
          results.push({
            code,
            name: item.stk_nm || '',
            price: Math.abs(this.num(item.cur_prc)),
            change: this.num(item.pred_pre),
            changePercent: this.num(item.flu_rt),
            volume: this.num(item.trde_qty),
            시가: Math.abs(this.num(item.open_pric)),
            고가: Math.abs(this.num(item.high_pric)),
            저가: Math.abs(this.num(item.low_pric)),
            openPrice: Math.abs(this.num(item.open_pric)),
            highPrice: Math.abs(this.num(item.high_pric)),
            prevClose: Math.abs(this.num(item.cur_prc)) - this.num(item.pred_pre),
          })
        }
      } catch (error: any) {
        console.error(`[다종목 현재가] ${batch.length}개 조회 실패:`, error.message)
      }
    }
    return results
  }

  // ───────────────────────────── 미국주식 ─────────────────────────────

  /** 거래소 조회 (usa10099 종목리스트를 한 번 받아 티커→거래소 맵을 만든다) */
  private async loadUsExchangeMap(): Promise<void> {
    if (this.usExchangeCache.size > 0) return

    try {
      const data = await this.request('/api/us/stkinfo', 'usa10099', { stex_tp: '%' })
      const rows: any[] = data?.list || []
      for (const row of rows) {
        const ticker = String(row.stk_cd || '').trim().toUpperCase()
        const exchange = String(row.stex_tp || '').trim().toUpperCase() as UsExchange
        if (ticker && (US_EXCHANGES as readonly string[]).includes(exchange)) {
          this.usExchangeCache.set(ticker, exchange)
        }
      }
      console.log(`[미국주식] 거래소 맵 로드: ${this.usExchangeCache.size}종목`)
    } catch (error: any) {
      console.error('[미국주식] 거래소 맵 로드 실패:', error.message)
    }
  }

  /**
   * 티커의 거래소코드를 구한다 (ND/NY/NA).
   *
   * 주의: 순위정보에 실린 stex_tp는 실제 거래소와 다를 수 있다.
   * (워런트·신규상장·거래정지 종목에서 흔하다)
   * 그래서 캐시값도 '후보'로만 쓰고, 조회가 실패하면 다른 거래소를 재시도한다.
   */
  async resolveUsExchange(code: string): Promise<UsExchange> {
    const ticker = String(code || '').trim().toUpperCase()
    const cached = this.usExchangeCache.get(ticker)
    if (cached) return cached

    await this.loadUsExchangeMap()
    const found = this.usExchangeCache.get(ticker)
    if (found) return found

    const probed = await this.probeUsExchange(ticker)
    if (probed) return probed

    throw new Error(`미국주식 거래소를 찾을 수 없습니다: ${ticker} (NASDAQ/NYSE/AMEX 확인 필요)`)
  }

  /**
   * ND→NY→NA 순으로 실제 조회가 되는 거래소를 찾는다.
   * 캐시·순위정보의 거래소가 틀렸을 때의 복구 경로로도 쓴다.
   */
  private async probeUsExchange(ticker: string, skip?: UsExchange): Promise<UsExchange | null> {
    for (const exchange of US_EXCHANGES) {
      if (exchange === skip) continue
      try {
        const data = await this.request('/api/us/mrkcond', 'usa20100', { stex_tp: exchange, stk_cd: ticker })
        if (data && Math.abs(this.num(data.cur_prc)) > 0) {
          this.usExchangeCache.set(ticker, exchange)
          return exchange
        }
      } catch {
        // 다음 거래소 시도
      }
    }
    return null
  }

  /** 미국주식 현재가 (usa20100) */
  async getUsCurrentPrice(code: string, exchange?: UsExchange): Promise<any> {
    const ticker = String(code || '').trim().toUpperCase()
    let stexTp = exchange || (await this.resolveUsExchange(ticker))

    let data: any
    try {
      data = await this.request('/api/us/mrkcond', 'usa20100', { stex_tp: stexTp, stk_cd: ticker })
    } catch (error: any) {
      // 1903 = 거래소구분 불일치. 캐시·순위정보의 거래소가 틀렸을 수 있다.
      if (!String(error.message || '').includes('1903')) throw error
      const probed = await this.probeUsExchange(ticker, stexTp)
      if (!probed) throw error
      stexTp = probed
      data = await this.request('/api/us/mrkcond', 'usa20100', { stex_tp: stexTp, stk_cd: ticker })
    }

    return {
      code: data.stk_cd || ticker,
      name: data.stk_nm || '',
      price: Math.abs(this.num(data.cur_prc)),
      change: this.num(data.pred_pre),
      changePercent: this.num(data.flu_rt),
      volume: this.num(data.acc_trde_qty),
      exchange: stexTp,
      currency: 'USD',
      시가: Math.abs(this.num(data.open_pric)),
      고가: Math.abs(this.num(data.high_pric)),
      저가: Math.abs(this.num(data.low_pric)),
      전일종가: Math.abs(this.num(data.base_close_pric)),
      // 클라이언트(표·시가/고가 보강)가 쓰는 별칭.
      // usa20100은 장 시작 전이면 open/high가 빈 값이므로 0으로 두고
      // 전일종가(base_close_pric)로 대체 표시한다.
      openPrice: Math.abs(this.num(data.open_pric)),
      highPrice: Math.abs(this.num(data.high_pric)),
      prevClose: Math.abs(this.num(data.base_close_pric)),
    }
  }

  /** 미국주식 여러 종목 현재가 (배치 API 없음 — 거래소 캐시를 먼저 채워 호출 수를 줄인다) */
  async getUsMultipleCurrentPrices(codes: string[]): Promise<any[]> {
    if (!codes || codes.length === 0) return []

    // 거래소 맵을 먼저 한 번 로드한다.
    // 이게 없으면 종목마다 최대 3회씩 거래소를 탐색해 60초 타임아웃이 난다.
    await this.loadUsExchangeMap()

    const results: any[] = []
    // TR 한도(초당 5회)를 넘지 않도록 5개씩 나눠 병렬 조회
    const BATCH = 5
    for (let i = 0; i < codes.length; i += BATCH) {
      const batch = codes.slice(i, i + BATCH)
      const settled = await Promise.all(
        batch.map((code) => this.getUsCurrentPrice(code).catch(() => null))
      )
      settled.forEach((price) => {
        if (price && price.price > 0) results.push(price)
      })
    }
    return results
  }

  /** 미국주식 차트 (usa06011 분 / usa06012 일) */
  async getUsCandleData(code: string, period: string = 'min', start: string = ''): Promise<any[]> {
    const ticker = String(code || '').trim().toUpperCase()
    // 'day'만 일봉. 나머지(min, 5, 15, 30, 60 등)는 모두 분봉이다.
    const kind = period === 'day' ? 'day' : 'min'
    const spec = US_CHART_TR[kind]

    const buildBody = (exchange: UsExchange) => {
      const body: any = {
        stex_tp: exchange,
        stk_cd: ticker,
        upd_stkpc_tp: '1',
        exrt_appl_tp: '0',
      }
      // 분봉은 tic_scope가 필수. 빠지면 빈 응답이 온다.
      if (spec.needsTicScope) {
        body.tic_scope = US_MINUTE_SCOPE[period] || '1'
      }
      const startDt = String(start || '').replace(/[^0-9]/g, '').slice(0, 8)
      if (startDt) body.strt_dt = startDt
      return body
    }

    let exchange = await this.resolveUsExchange(ticker)

    let data: any
    try {
      data = await this.request('/api/us/chart', spec.trId, buildBody(exchange))
    } catch (error: any) {
      // 1903 = 종목 정보 없음(거래소구분 불일치). 순위정보의 거래소가 틀렸을 수 있다.
      // 다른 거래소로 재시도해 실제 거래소를 찾아낸다.
      if (!String(error.message || '').includes('1903')) throw error

      console.warn(`[미국주식 차트] ${ticker} 거래소(${exchange}) 불일치 → 다른 거래소 재시도`)
      const probed = await this.probeUsExchange(ticker, exchange)
      if (!probed) throw error

      exchange = probed
      data = await this.request('/api/us/chart', spec.trId, buildBody(exchange))
    }

    const rows: any[] = data?.result_list || []

    return rows
      .map((item: any) => {
        const close = Math.abs(this.num(item.cur_prc))
        const predPre = this.num(item.pred_pre)
        return {
          일자: String(item[spec.timeField] || ''),
          시가: Math.abs(this.num(item.open_pric)),
          고가: Math.abs(this.num(item.high_pric)),
          저가: Math.abs(this.num(item.low_pric)),
          종가: close,
          거래량: this.num(item.acc_trde_qty),
          전일종가: predPre !== 0 ? Math.abs(close - predPre) : 0,
        }
      })
      .filter((c) => c.일자 && c.종가 > 0)
  }

  /** 미국주식 잔고 (ust21070) — 원화 환산 합계도 함께 제공된다 */
  async getUsBalance(): Promise<any> {
    const data = await this.request('/api/us/acnt', 'ust21070', { stex_tp: '', stk_cd: '' })
    const rows: any[] = data?.result_list || []

    const holdings = rows
      .map((row: any) => {
        const code = String(row.stk_cd || '').trim().toUpperCase()
        const quantity = this.num(row.poss_qty)
        if (!code || quantity <= 0) return null

        const purchasePrice = this.num(row.frgn_stk_book_uv)
        const currentPrice = this.num(row.now_pric)
        return {
          code,
          name: row.frgn_stk_nm || code,
          quantity,
          sellableQuantity: this.num(row.sell_alowq),
          purchasePrice,
          avgPrice: purchasePrice,
          currentPrice,
          evaluation: this.num(row.evlt_amt),
          profit: this.num(row.pl_amt),
          profitPercent: this.num(row.pl_rt),
          exchange: this.usExchangeCache.get(code) || '',
          currency: row.crnc_code || 'USD',
        }
      })
      .filter(Boolean)

    return {
      stocks: holdings,
      totalPurchase: this.num(data.tot_prch_amt),
      totalStockValue: this.num(data.tot_evlt_amt),
      totalAsset: this.num(data.tot_evlt_amt),
      totalProfit: this.num(data.tot_pl_amt),
      totalProfitRate: this.num(data.tot_pl_rt),
      // 원화 환산 합계 (있으면 화면에서 원화로 표시)
      totalPurchaseKrw: this.num(data.tot_prch_amt_krw),
      totalStockValueKrw: this.num(data.tot_evlt_amt_krw),
      totalProfitKrw: this.num(data.tot_pl_amt_krw),
      currency: data.crnc_code || 'USD',
    }
  }

  /** 미국주식 주문 (ust20000 매수 / ust20001 매도) */
  async placeUsOrder(order: OrderRequest, exchange?: UsExchange): Promise<any> {
    const ticker = String(order.code || '').trim().toUpperCase()
    if (!isUsTicker(ticker)) {
      throw new Error(`미국주식 티커 형식이 아닙니다: ${ticker}`)
    }

    const quantity = Math.floor(Number(order.quantity))
    if (!quantity || quantity <= 0) {
      throw new Error('주문 수량은 1 이상이어야 합니다')
    }

    const stexTp = exchange || (await this.resolveUsExchange(ticker))
    const isLimit = order.order_option === '00'
    const price = Number(order.price) || 0
    if (isLimit && price <= 0) {
      throw new Error('지정가 주문 시 주문 가격이 필요합니다')
    }

    const trId = order.order_type === 'buy' ? 'ust20000' : 'ust20001'
    // 미국주식 단가 규칙: $1 미만 소수 4자리, $1 이상 소수 2자리 (1517 오류 방지)
    const formatUsOrdUv = (p: number) =>
      p < 1
        ? (Math.round(p * 10000) / 10000).toFixed(4)
        : (Math.round(p * 100) / 100).toFixed(2)
    // 미국주식 매매구분: 00 지정가, 03 시장가 (국내의 '0'/'3'과 다르다)
    const ordUv = isLimit ? formatUsOrdUv(price) : ''
    const body = {
      stex_tp: stexTp,
      stk_cd: ticker,
      ord_qty: String(quantity),
      ord_uv: ordUv,
      trde_tp: isLimit ? '00' : '03',
    }

    console.log(`[미국주식 주문] ${trId} ${ticker}(${stexTp}) ${quantity}주 ${isLimit ? `지정가 $${ordUv}` : '시장가'}`)

    try {
      const data = await this.request('/api/us/ordr', trId, body)
      const orderNumber = String(data?.ord_no || '')
      if (!orderNumber) {
        throw new Error(data?.return_msg || '주문번호를 받지 못했습니다')
      }

      return {
        orderNumber,
        orderTime: new Date().toLocaleTimeString('ko-KR'),
        success: true,
        message: data?.return_msg || '주문이 접수되었습니다',
        exchange: stexTp,
      }
    } catch (error: any) {
      const message = error.message || '미국주식 주문 전송 실패'
      console.error(`[미국주식 주문] 실패 - ${ticker}: ${message}`)

      const wrapped: any = new Error(message)
      wrapped.returnCode = error.return_code
      wrapped.stockCode = ticker
      wrapped.response = error.response
      wrapped.isRateLimit = error.isRateLimit
      throw wrapped
    }
  }

  /** 미국주식 종목 리스트 (usa10099) */
  async getUsStockList(exchange: string = '%'): Promise<any[]> {
    const data = await this.request('/api/us/stkinfo', 'usa10099', { stex_tp: exchange })
    const rows: any[] = data?.list || []

    return rows.map((row: any) => {
      const ticker = String(row.stk_cd || '').trim().toUpperCase()
      const stexTp = String(row.stex_tp || '').trim().toUpperCase() as UsExchange
      if (ticker && (US_EXCHANGES as readonly string[]).includes(stexTp)) {
        this.usExchangeCache.set(ticker, stexTp)
      }
      return {
        code: ticker,
        name: row.stk_nm || ticker,
        englishName: row.stk_enm || '',
        exchange: stexTp,
        market: row.mkgb || '',
        sector: row.upgb || '',
        isEtf: row.isEtf === 'Y',
      }
    }).filter((s: any) => s.code)
  }

  /** 미국주식 순위정보 (usa20910 등락률 / usa20530 거래량 / usa20540 거래대금) */
  async getUsRankingInfo(kind: keyof typeof US_RANKING_TR = 'changeRate'): Promise<any[]> {
    const spec = US_RANKING_TR[kind]
    if (!spec) throw new Error(`지원하지 않는 미국주식 순위입니다: ${kind}`)

    const data = await this.request('/api/us/rkinfo', spec.trId, spec.params)
    // 응답 배열 키가 TR·버전마다 다르므로 후보 키를 순서대로 확인한다
    let rows: any[] = []
    for (const key of spec.keys) {
      if (Array.isArray(data?.[key])) {
        rows = data[key]
        break
      }
    }
    if (rows.length === 0) {
      // 마지막 수단: 응답에서 첫 번째 배열을 사용
      const found = Object.values(data || {}).find((v) => Array.isArray(v))
      if (Array.isArray(found)) rows = found as any[]
    }

    return rows.map((row: any) => {
      const code = String(row.stk_cd || '').trim().toUpperCase()
      const stexTp = String(row.stex_tp || '').trim().toUpperCase() as UsExchange
      if (code && (US_EXCHANGES as readonly string[]).includes(stexTp)) {
        this.usExchangeCache.set(code, stexTp)
      }
      return {
        code,
        name: row.stk_nm || code,
        price: Math.abs(this.num(row.cur_prc)),
        change: this.num(row.pred_pre),
        changePercent: this.num(row.flu_rt),
        volume: this.num(row.trde_qty || row.acc_trde_qty),
        exchange: stexTp,
      }
    }).filter((s: any) => s.code && s.price > 0)
  }

  /**
   * 차트 데이터 조회
   * @param period 'day' | 'tick' | 'min' | '3' | '5' | '15' | '30' | '45' | '60'
   * @returns 최신 봉이 앞에 오는 배열 [{ 일자, 시가, 고가, 저가, 종가, 거래량 }]
   */
  async getCandleData(
    code: string,
    period: string = 'min',
    start: string = '',
    end: string = ''
  ): Promise<any[]> {
    const kind = period === 'day' ? 'day' : period === 'tick' ? 'tick' : 'min'
    const spec = CHART_TR[kind]

    const body: any = { stk_cd: code, upd_stkpc_tp: '1' }
    if (kind === 'tick') {
      body.tic_scope = '1'
    } else {
      if (kind === 'min') body.tic_scope = MINUTE_SCOPE[period] || '1'
      // 일봉은 base_dt 필수, 분봉은 선택
      const baseDt = String(end || start || '').replace(/[^0-9]/g, '').slice(0, 8) || this.today()
      body.base_dt = baseDt
    }

    // 호출 간격은 request()의 TR별 큐가 보장한다 (모의투자는 초당 1회)
    const data = await this.request('/api/dostk/chart', spec.trId, body)
    const rows: any[] = data?.[spec.key] || []

    // 키움은 최신 봉을 앞에 준다. 전략 함수들이 candles[0]을 최신 봉으로 쓰므로 이 순서를 유지한다.
    // 차트 렌더링 쪽에서만 reverse()로 과거→최신으로 뒤집는다.
    return rows
      .map((item: any) => {
        const close = Math.abs(this.num(item.cur_prc))
        // 분봉은 pred_pre(전일대비)로 전일종가를 역산한다 (툴팁 등락률 계산용)
        const predPre = this.num(item.pred_pre)
        return {
          일자: String(item[spec.timeField] || ''),
          시가: Math.abs(this.num(item.open_pric)),
          고가: Math.abs(this.num(item.high_pric)),
          저가: Math.abs(this.num(item.low_pric)),
          종가: close,
          거래량: this.num(item.trde_qty),
          전일종가: predPre !== 0 ? Math.abs(close - predPre) : 0,
        }
      })
      .filter((candle) => candle.일자 && candle.종가 > 0)
  }

  // ───────────────────────────── 계좌 ─────────────────────────────

  /** 계좌번호 조회 (ka00001) */
  async getAccountList(): Promise<string[]> {
    if (this.cachedAccountList && Date.now() - this.accountListCacheTime < 5 * 60 * 1000) {
      return this.cachedAccountList
    }

    try {
      const data = await this.request('/api/dostk/acnt', 'ka00001', {})
      const acctNo = String(data?.acctNo || '').trim()
      this.cachedAccountList = acctNo ? [acctNo] : []
      this.accountListCacheTime = Date.now()
      return this.cachedAccountList
    } catch (error: any) {
      console.error('[계좌번호 조회] 실패:', error.message)
      return []
    }
  }

  clearAccountListCache(): void {
    this.cachedAccountList = null
    this.accountListCacheTime = 0
  }

  /**
   * 예수금/잔고/보유종목을 한 번에 조회 (kt00001 + kt00018)
   * 두 TR 모두 초당 1회 제한이라 3초 캐시로 중복 호출을 막는다.
   */
  private async getPortfolio(): Promise<any> {
    if (this.portfolioCache && Date.now() - this.portfolioCache.at < 3000) {
      return this.portfolioCache.data
    }

    const [depositRes, balanceRes] = await Promise.all([
      this.request('/api/dostk/acnt', 'kt00001', { qry_tp: '3' }).catch((error: any) => {
        console.error('[예수금 조회] 실패:', error.message)
        return null
      }),
      this.request('/api/dostk/acnt', 'kt00018', { qry_tp: '1', dmst_stex_tp: 'KRX' }).catch((error: any) => {
        console.error('[잔고 조회] 실패:', error.message)
        return null
      }),
    ])

    const deposit = this.num(depositRes?.entr)
    const orderable = this.num(depositRes?.ord_alow_amt)
    const rawHoldings: any[] = balanceRes?.acnt_evlt_remn_indv_tot || []

    // 같은 종목이 신용구분별로 여러 줄로 올 수 있으므로 종목코드 기준으로 합산
    const merged = new Map<string, any>()
    for (const row of rawHoldings) {
      // 키움은 종목코드 앞에 시장 구분 문자를 붙여 내려준다 (A001527, A36328K ...).
      // 알파벳을 하나만 떼면 'K' 같은 잔여 문자가 남아 같은 종목이 다른 코드로 갈라진다.
      // 숫자 6자리만 남겨 정규화한다 (예: 'A001527' → '001527', 'A36328K' → '36328K')
      const rawCode = String(row.stk_cd || '').trim()
      const code = rawCode.replace(/^[A-Za-z]+/, '').replace(/\s/g, '')
      const quantity = this.num(row.rmnd_qty)
      if (!code || quantity <= 0) continue

      // trde_able_qty = 매도가능수량 (미체결 매도 주문이 잡아둔 수량은 제외된 값)
      const sellable = this.num(row.trde_able_qty)

      const purchaseAmount = this.num(row.pur_pric) * quantity
      const existing = merged.get(code)
      if (existing) {
        existing.quantity += quantity
        existing.sellableQuantity += sellable
        existing.purchaseAmount += purchaseAmount
        existing.evaluation += this.num(row.evlt_amt)
      } else {
        merged.set(code, {
          code,
          name: row.stk_nm || code,
          quantity,
          sellableQuantity: sellable,
          purchaseAmount,
          evaluation: this.num(row.evlt_amt),
          currentPrice: Math.abs(this.num(row.cur_prc)),
        })
      }
    }

    const holdings = Array.from(merged.values()).map((h: any) => {
      // 평균단가를 반올림하면 수량을 곱할 때 오차가 커진다.
      // 화면 표시용으로만 반올림하고, 매입금액은 원본 값을 그대로 함께 내려준다.
      const rawPurchasePrice = h.quantity > 0 ? h.purchaseAmount / h.quantity : 0
      const purchasePrice = Math.round(rawPurchasePrice)
      const profit = h.currentPrice * h.quantity - h.purchaseAmount
      return {
        code: h.code,
        name: h.name,
        quantity: h.quantity,
        // 매도가능수량: 미체결 매도 주문이 잡아둔 수량이 차감된 실제 주문 가능 수량.
        // 이 값으로 매도 수량을 제한하지 않으면 800033(매도가능수량 부족)으로 거부된다.
        sellableQuantity: h.sellableQuantity,
        purchasePrice,
        purchaseAmount: Math.round(h.purchaseAmount), // 정확한 매입금액 (합계 검증용)
        avgPrice: purchasePrice,
        currentPrice: h.currentPrice,
        evaluation: h.evaluation,
        profit: Math.round(profit),
        profitPercent: h.purchaseAmount > 0 ? Number(((profit / h.purchaseAmount) * 100).toFixed(2)) : 0,
      }
    })

    // 같은 종목이 코드만 다르게(신용/현금, 구코드/신코드) 내려오는 경우가 있어
    // 종목명 기준으로 한 번 더 병합한다. 표에 같은 이름이 여러 줄로 보이는 것을 막는다.
    const byName = new Map<string, any>()
    for (const h of holdings) {
      const key = (h.name || h.code).replace(/\s/g, '')
      const existing = byName.get(key)
      if (!existing) {
        byName.set(key, { ...h })
        continue
      }
      const totalQty = existing.quantity + h.quantity
      const totalPurchase = existing.purchaseAmount + h.purchaseAmount
      existing.quantity = totalQty
      existing.sellableQuantity += h.sellableQuantity
      existing.purchaseAmount = totalPurchase
      existing.evaluation += h.evaluation
      existing.purchasePrice = totalQty > 0 ? Math.round(totalPurchase / totalQty) : existing.purchasePrice
      existing.avgPrice = existing.purchasePrice
      existing.profit = existing.evaluation - totalPurchase
      existing.profitPercent = totalPurchase > 0
        ? Number(((existing.profit / totalPurchase) * 100).toFixed(2))
        : 0
    }
    const mergedByName = Array.from(byName.values())
    if (mergedByName.length !== holdings.length) {
      console.log(`[잔고] 같은 종목명 병합: ${holdings.length}개 → ${mergedByName.length}개`)
      // 어떤 코드가 하나로 합쳐졌는지 남긴다 (중복 원인 추적용)
      const codeGroups = new Map<string, string[]>()
      for (const h of holdings) {
        const nameKey = (h.name || h.code).replace(/\s/g, '')
        const list = codeGroups.get(nameKey) || []
        list.push(`${h.code}(${h.quantity}주)`)
        codeGroups.set(nameKey, list)
      }
      for (const [name, codes] of codeGroups) {
        if (codes.length > 1) console.log(`[잔고] 중복 병합 — ${name}: ${codes.join(' + ')}`)
      }
    }
    const finalHoldings = mergedByName

    // kt00018 응답에는 종목별 합계 필드가 없는 경우가 있다(모의투자).
    // 그럴 때는 방금 합산한 보유종목 값으로 계산해 화면 합계와 반드시 일치시킨다.
    const sumPurchaseAmount = finalHoldings.reduce((sum: number, h: any) => sum + (h.purchaseAmount || 0), 0)
    const sumEvaluation = finalHoldings.reduce((sum: number, h: any) => sum + (h.evaluation || 0), 0)
    const sumProfit = finalHoldings.reduce((sum: number, h: any) => sum + (h.profit || 0), 0)

    const apiPurchase = this.num(balanceRes?.tot_pur_amt)
    const apiStockValue = this.num(balanceRes?.tot_evlt_amt)

    const totalPurchase = apiPurchase > 0 ? apiPurchase : sumPurchaseAmount
    const totalStockValue = apiStockValue > 0 ? apiStockValue : sumEvaluation
    // 손익은 종목별 합계를 신뢰한다.
    // (kt00018의 tot_evlt_pl은 수수료·세금 반영 등으로 종목 합과 어긋나
    //  화면의 총매입금액·총평가금액과 앞뒤가 맞지 않게 된다)
    const totalProfit = sumProfit

    const data = {
      deposit,
      orderable,
      holdings: finalHoldings,
      totalPurchase,
      totalStockValue,
      totalAsset: deposit + totalStockValue,
      totalProfit,
      totalProfitRate: totalPurchase > 0 ? Number(((totalProfit / totalPurchase) * 100).toFixed(2)) : 0,
      depositError: depositRes ? undefined : '예수금 조회에 실패했습니다',
      balanceError: balanceRes ? undefined : '잔고 조회에 실패했습니다',
    }

    this.portfolioCache = { at: Date.now(), data }
    return data
  }

  /** 예수금 조회 */
  async getDeposit(): Promise<any> {
    const portfolio = await this.getPortfolio()
    return {
      deposit: portfolio.deposit,
      orderable: portfolio.orderable,
      error: portfolio.depositError,
    }
  }

  /** 계좌 정보 조회 (기존 응답 형식 유지) */
  async getAccountInfo(_accountNo?: string, _accountProductCode?: string): Promise<any> {
    const portfolio = await this.getPortfolio()

    return {
      output1: portfolio.holdings,
      output2: {
        DNCA_TOT_AMT: portfolio.deposit, // 예수금
        TOT_EVAL_AMT: portfolio.totalAsset, // 추정예탁자산
        EVAL_PNLS_AMT: portfolio.totalProfit, // 총평가손익
        EVAL_PNLS_RT: portfolio.totalProfitRate, // 총수익률
      },
      error: portfolio.depositError && portfolio.balanceError
        ? `${portfolio.depositError} / ${portfolio.balanceError}`
        : undefined,
    }
  }

  /** 보유 종목 조회 (kt00018) */
  async getBalance(): Promise<any> {
    const portfolio = await this.getPortfolio()
    if (portfolio.balanceError) {
      return { error: portfolio.balanceError, stocks: [] }
    }
    // 종목 목록 + 합계를 함께 반환한다.
    // 배열만 반환하면 라우트에서 totalPurchase/totalProfit 을 꺼낼 수 없어
    // 화면 합계가 0이 되거나 종목별 재계산과 어긋난다.
    return {
      stocks: portfolio.holdings,
      totalPurchase: portfolio.totalPurchase,
      totalStockValue: portfolio.totalStockValue,
      totalAsset: portfolio.totalAsset,
      totalProfit: portfolio.totalProfit,
      totalProfitRate: portfolio.totalProfitRate,
      deposit: portfolio.deposit,
      orderable: portfolio.orderable,
    }
  }

  // ───────────────────────────── 주문 ─────────────────────────────

  /**
   * 주문 전송 (kt10000 매수 / kt10001 매도)
   * 모의투자는 KRX만 지원하므로 dmst_stex_tp는 항상 KRX.
   * 지정가는 trde_tp='0' + ord_uv 가격, 시장가는 trde_tp='3' + ord_uv 빈값.
   */
  async placeOrder(order: OrderRequest, _accountNo?: string, _accountProductCode?: string): Promise<any> {
    const stockCode = String(order.code).trim()
    if (!/^\d{6}$/.test(stockCode)) {
      throw new Error(`지원하지 않는 종목코드 형식입니다: ${stockCode} (6자리 숫자만 지원)`)
    }

    const quantity = Math.floor(Number(order.quantity))
    if (!quantity || quantity <= 0) {
      throw new Error('주문 수량은 1 이상이어야 합니다')
    }

    const isLimit = order.order_option === '00'
    const price = Math.floor(Number(order.price) || 0)
    if (isLimit && price <= 0) {
      throw new Error('지정가 주문 시 주문 가격이 필요합니다')
    }

    const trId = order.order_type === 'buy' ? 'kt10000' : 'kt10001'
    const body = {
      dmst_stex_tp: 'KRX',
      stk_cd: stockCode,
      ord_qty: String(quantity),
      ord_uv: isLimit ? String(price) : '',
      trde_tp: isLimit ? '0' : '3', // 0: 보통(지정가), 3: 시장가
      cond_uv: '',
    }

    console.log(`[주문] ${trId} ${stockCode} ${quantity}주 ${isLimit ? `지정가 ${price}원` : '시장가'}`)

    try {
      const data = await this.request('/api/dostk/ordr', trId, body)
      const orderNumber = String(data?.ord_no || '')
      if (!orderNumber) {
        throw new Error(data?.return_msg || '주문번호를 받지 못했습니다')
      }

      console.log(`[주문] 접수 완료 - 주문번호: ${orderNumber}`)
      return {
        orderNumber,
        orderTime: new Date().toLocaleTimeString('ko-KR'),
        success: true,
        message: data?.return_msg || '주문이 접수되었습니다',
      }
    } catch (error: any) {
      const message = error.message || '주문 전송 실패'
      // 원인 파악이 가능하도록 Kiwoom 응답 코드/메시지를 그대로 남긴다
      console.error(`[주문] 실패 - ${stockCode}: ${message} (return_code=${error.return_code ?? 'N/A'})`)

      const wrapped: any = new Error(message)
      wrapped.returnCode = error.return_code
      wrapped.stockCode = stockCode
      // 원본 응답(상태코드/본문)을 보존해야 라우트가 500으로 뭉개지 않는다
      wrapped.response = error.response
      wrapped.status = error.status
      wrapped.isRateLimit = error.isRateLimit
      wrapped.isTradingRestricted = message.includes('매매제한') || message.includes('RC4007')
      if (wrapped.isTradingRestricted) {
        wrapped.isMockApiLimit = true
      }
      throw wrapped
    }
  }

  /**
   * 주문 취소 (kt10003)
   * @param orderNumber 원주문번호
   * @param stockCode 종목코드
   * @param quantity 취소수량 (원주문 수량)
   */
  async cancelOrder(orderNumber: string, stockCode: string, quantity: number): Promise<any> {
    const ordNo = String(orderNumber || '').trim()
    const code = String(stockCode || '').trim()
    if (!ordNo) throw new Error('취소할 원주문번호가 없습니다')
    if (!/^\d{6}$/.test(code)) throw new Error(`지원하지 않는 종목코드 형식입니다: ${code}`)
    const qty = Math.floor(Number(quantity) || 0)
    if (qty <= 0) throw new Error('취소 수량은 1 이상이어야 합니다')

    const body = {
      dmst_stex_tp: 'KRX',
      orig_ord_no: ordNo,
      stk_cd: code,
      cncl_qty: String(qty),
    }

    console.log(`[주문취소] kt10003 ${code} ${qty}주 (원주문: ${ordNo})`)

    try {
      const data = await this.request('/api/dostk/ordr', 'kt10003', body)
      const cancelNumber = String(data?.cncl_ord_no || data?.ord_no || '')
      if (!cancelNumber) {
        throw new Error(data?.return_msg || '취소주문번호를 받지 못했습니다')
      }
      console.log(`[주문취소] 접수 완료 - 취소주문번호: ${cancelNumber}`)
      return {
        success: true,
        cancelOrderNumber: cancelNumber,
        message: data?.return_msg || '취소 주문이 접수되었습니다',
      }
    } catch (error: any) {
      const message = error.message || '주문 취소 실패'
      console.error(`[주문취소] 실패 - ${code} (원주문 ${ordNo}): ${message} (return_code=${error.return_code ?? 'N/A'})`)
      const wrapped: any = new Error(message)
      wrapped.returnCode = error.return_code
      wrapped.stockCode = code
      wrapped.response = error.response
      throw wrapped
    }
  }

  /** 주문 내역 조회 (kt00007 계좌별주문체결내역상세) */
  async getOrderHistory(_accountNo?: string): Promise<any[]> {
    const body = {
      ord_dt: '',
      qry_tp: '2', // 2: 역순
      stk_bond_tp: '0', // 0: 전체
      sell_tp: '0', // 0: 전체
      stk_cd: '',
      fr_ord_no: '',
      dmst_stex_tp: '%', // 전체
    }

    try {
      const data = await this.request('/api/dostk/acnt', 'kt00007', body)
      const rows: any[] = data?.acnt_ord_cntr_prps_dtl || []
      const today = new Date().toLocaleDateString('ko-KR')

      // 실현손익 필드명 확인용 (첫 매도 체결 행의 원본 키를 한 번만 남긴다)
      if (!(globalThis as any).__kt00007Sampled && rows.length > 0) {
        const sellRow = rows.find((r: any) => String(r.io_tp_nm || '').includes('매도'))
        if (sellRow) {
          ;(globalThis as any).__kt00007Sampled = true
          console.log('[kt00007 필드]', Object.keys(sellRow).join(','))
          console.log('[kt00007 매도행]', JSON.stringify(sellRow))
        }
      }

      return rows.map((item: any, index: number) => {
        const quantity = this.num(item.ord_qty)
        const filled = this.num(item.cntr_qty)
        const remaining = this.num(item.ord_remnq)
        const mdfy = String(item.mdfy_cncl || '')
        // mdfy_cncl에는 '취소' 외에 '정정', '취소확인' 등이 올 수 있으므로 포함 여부로 판정
        const isCancelled = mdfy.includes('취소')

        // 체결 0 + 잔량 0 은 더 이상 취소할 수량이 없는 종료된 주문이다.
        // 이걸 '접수'로 두면 자동취소가 계속 RC4033(취소할 수량 없음)으로 실패한다.
        const status = isCancelled
          ? '취소'
          : filled > 0 && remaining === 0
            ? '체결'
            : filled > 0
              ? '부분체결'
              : remaining > 0
                ? '접수'
                : '종료'

        return {
          id: index + 1,
          date: today,
          time: item.ord_tm || '',
          type: status === '취소' ? 'cancel' : String(item.io_tp_nm || '').includes('매도') ? 'sell' : 'buy',
          stockName: item.stk_nm || '',
          stockCode: String(item.stk_cd || '').replace(/^[A-Za-z]+/, '').replace(/\s/g, ''),
          quantity,
          price: filled > 0 ? this.num(item.cntr_uv) : this.num(item.ord_uv),
          orderPrice: this.num(item.ord_uv),
          filledQuantity: filled,
          unfilledQuantity: remaining,
          status,
          isExecuted: status === '체결' || status === '부분체결',
          // 키움 실현손익 필드 (있으면 이게 가장 정확하다)
          // kt00007은 계좌별 주문체결 상세라 매도 체결 건에 실현손익이 함께 온다.
          realizedProfit: this.num(
            item.rlzt_pfls ?? item.rlzt_pfls_amt ?? item.실현손익 ?? item.realized_profit ?? 0
          ) || undefined,
          orderNumber: item.ord_no || '',
        }
      })
    } catch (error: any) {
      console.error('[주문 내역] 조회 실패:', error.message)
      return []
    }
  }

  // ───────────────────────────── 순위정보 (조건검색) ─────────────────────────────

  /**
   * 순위정보 조회
   * @param trId ka10023(거래량급증) / ka10027(등락률상위) / ka10030(당일거래량상위)
   *             / ka10031(전일거래량상위) / ka10032(거래대금상위)
   */
  async getRankingInfo(trId: string, params?: any): Promise<any> {
    const baseParams = RANKING_PARAMS[trId]
    if (!baseParams) {
      return { output: [], return_code: -1, return_msg: `지원하지 않는 TR입니다: ${trId}` }
    }

    try {
      const data = await this.request('/api/dostk/rkinfo', trId, { ...baseParams, ...(params || {}) })

      // TR마다 응답 배열 키가 다르므로 첫 번째 배열을 사용
      const rows: any[] = Object.values(data || {}).find((value) => Array.isArray(value)) || []

      const output = rows.map((item: any) => {
        const code = String(item.stk_cd || '').trim()
        const price = Math.abs(this.num(item.cur_prc))
        const change = this.num(item.pred_pre)
        // ka10020/21/22/31/32는 등락률(flu_rt)을 주지 않으므로 전일대비로 계산
        const prevPrice = price - change
        const changePercent = item.flu_rt !== undefined
          ? this.num(item.flu_rt)
          : prevPrice > 0
            ? Number(((change / prevPrice) * 100).toFixed(2))
            : 0
        const volume = this.num(item.now_trde_qty || item.trde_qty || item.now)

        return {
          stk_cd: code,
          stk_nm: item.stk_nm || '',
          // 기존 클라이언트가 참조하는 별칭 유지
          code,
          name: item.stk_nm || '',
          prc: String(price),
          price,
          pred_pre: change,
          prdy_chng_rt: String(changePercent),
          changePercent,
          acml_vol: String(volume),
          volume,
          // 시가/고가(없는 TR도 있어 클라이언트에서 보강한다)
          openPrice: item.open_pric !== undefined ? Math.abs(this.num(item.open_pric)) : undefined,
          highPrice: item.high_pric !== undefined ? Math.abs(this.num(item.high_pric)) : undefined,
          lowPrice: item.low_pric !== undefined ? Math.abs(this.num(item.low_pric)) : undefined,
        }
      }).filter((item) => item.stk_cd)

      return { output, return_code: 0, return_msg: data?.return_msg || '정상적으로 처리되었습니다' }
    } catch (error: any) {
      console.error(`[${trId}] 순위정보 조회 실패:`, error.message)
      return { output: [], return_code: -1, return_msg: error.message }
    }
  }

  // ───────────────────────────── 실시간 (WebSocket) ─────────────────────────────

  /** 현재 실시간 소켓이 국내인지 미국인지 (세션 1개 제약 때문에 하나만 유지) */
  private activeSocketMarket: 'KR' | 'US' | null = null

  /**
   * 실시간 WebSocket 연결.
   *
   * ⚠️ 키움은 **계좌(토큰)당 WebSocket 세션이 1개**뿐이다.
   *    국내(/api/dostk/websocket)와 미국(/api/us/websocket)은 경로가 다르지만
   *    같은 토큰으로 두 개를 동시에 열면 서로를 R10001로 끊어버린다.
   *    그래서 '현재 시장'에 해당하는 소켓 하나만 유지하고, 시장이 바뀌면 교체한다.
   */
  async connectWebSocket(market: 'KR' | 'US' = 'KR'): Promise<void> {
    if (!this.config) {
      throw new Error('키움증권 API에 연결되지 않았습니다')
    }

    // 재연결 시 만료된 토큰을 그대로 쓰면 로그인이 계속 실패한다
    if (!this.accessToken || this.accessToken.expires_at - 60000 < Date.now()) {
      await this.getAccessToken()
    }

    if (!this.webSocketService) {
      this.webSocketService = new KiwoomWebSocketService()
    }

    // 이미 같은 시장 소켓이 살아 있으면 그대로 쓴다
    const already =
      market === 'US'
        ? this.webSocketService.isUsConnected()
        : this.webSocketService.isConnected()
    if (already && this.activeSocketMarket === market) {
      return
    }

    if (market === 'US') {
      await this.connectUsWebSocket()
      // 반대편 소켓을 닫아 세션을 비켜준다 (키움은 세션 1개)
      this.webSocketService.disconnect()
      this.registeredRealtimeCodes.clear()
      this.activeSocketMarket = 'US'
      return
    }

    await this.connectKrWebSocket()
    // 반대편(미국) 소켓을 닫는다
    this.webSocketService.disconnectUs()
    this.registeredUsRealtimeCodes.clear()
    this.activeSocketMarket = 'KR'
  }

  /** 국내 실시간 소켓 연결 (/api/dostk/websocket) */
  private async connectKrWebSocket(): Promise<void> {
    const isMock = this.config!.host.includes('mockapi')
    const socketBase = isMock ? 'wss://mockapi.kiwoom.com:10000' : 'wss://api.kiwoom.com:10000'
    // 공식 가이드는 /api/websocket, 구버전 문서는 /api/dostk/websocket → 순차 시도
    const paths = ['/api/websocket', '/api/dostk/websocket']
    let lastError: any = null
    for (const path of paths) {
      try {
        await this.webSocketService!.connect(
          `${socketBase}${path}`,
          this.accessToken!.token,
          // 재연결 시 항상 유효한 토큰을 받도록 공급자 주입
          async () => {
            if (!this.accessToken || this.accessToken.expires_at - 60000 < Date.now()) {
              await this.getAccessToken()
            }
            return this.accessToken!.token
          }
        )
        // 새 연결이므로 서버 등록 상태가 비었다 → 다음 등록은 전체를 새로 올려야 한다
        this.wsRegisteredOnConnect = false
        this.registeredRealtimeCodes.clear()
        // 계좌 주문체결(00)은 종목코드 없이 계좌 전체 수신 (grp_no 9는 시세 그룹과 겹치지 않게)
        this.webSocketService!.registerRealTime([''], ['00'], '9', '0')
        this.activeSocketMarket = 'KR'
        return
      } catch (error: any) {
        lastError = error
      }
    }
    throw lastError
  }


  /**
   * 미국 실시간 소켓만 연결한다 (/api/us/websocket).
   * 국내와 경로가 달라 별도 소켓이 필요하다.
   */
  private async connectUsWebSocket(): Promise<void> {
    if (!this.config) throw new Error('키움증권 API에 연결되지 않았습니다')

    if (!this.accessToken || this.accessToken.expires_at - 60000 < Date.now()) {
      await this.getAccessToken()
    }

    const ws = this.webSocketService || (this.webSocketService = new KiwoomWebSocketService())
    if (ws.isUsConnected()) return

    const isMock = this.config.host.includes('mockapi')
    const socketBase = isMock ? 'wss://mockapi.kiwoom.com:10000' : 'wss://api.kiwoom.com:10000'

    await ws.connectUs(
      `${socketBase}/api/us/websocket`,
      this.accessToken!.token,
      async () => {
        if (!this.accessToken || this.accessToken.expires_at - 60000 < Date.now()) {
          await this.getAccessToken()
        }
        return this.accessToken!.token
      }
    )
    this.activeSocketMarket = 'US'
  }

  /** 중복 접속(R10001)으로 밀려났는지 */
  isWebSocketDisplaced(): boolean {
    return this.webSocketService?.isDisplaced() || false
  }

  /** 실시간 스트림이 중복 접속으로 끊겼을 때 알림을 받을 콜백 */
  onWebSocketDisplaced(callback: (message: string) => void): void {
    if (!this.webSocketService) {
      this.webSocketService = new KiwoomWebSocketService()
    }
    this.webSocketService.onDisplaced(callback)
  }

  /** 실시간 시세 등록
   *
   * ⚠️ 국내와 미국은 경로·타입·item 형식이 모두 다르다.
   *   국내: /api/dostk/websocket, type '0B', item ["005930"]
   *   미국: /api/us/websocket,    type 'FE', item [{jmcode:"NVDA", stex_tp:"ND"}]
   * 국내 경로에 미국 종목을 '0B'로 넣으면 등록은 성공(return_code=0)하지만
   * 데이터가 오지 않는다.
   *
   * 키움은 REG 요청 건수에 한도가 있어(초과 시 105110),
   * 이미 등록된 종목은 다시 보내지 않고 신규분만 refresh='1'(누적 추가)로 보낸다.
   */
  registerRealTimeStocks(codes: string[], reset = false): void {
    if (!this.webSocketService) {
      console.warn('[WebSocket] WebSocket이 연결되지 않았습니다.')
      return
    }

    const requested = codes.filter(Boolean)

    // 코드 형태로 시장을 나눈다 (경로·타입이 다름)
    const krCodes = requested.filter((c) => /^\d{6}$/.test(String(c)))
    const usCodes = requested
      .filter((c) => !/^\d{6}$/.test(String(c)))
      .map((c) => String(c).trim().toUpperCase())

    // 실제로 등록할 시장이 소켓과 다르면 그 시장으로 전환한다.
    // (키움은 세션 1개라 국내·미국 소켓을 동시에 둘 수 없다)
    const needUs = usCodes.length > 0
    const needKr = krCodes.length > 0
    const targetMarket: 'KR' | 'US' = needUs && !needKr ? 'US' : 'KR'

    if (this.activeSocketMarket !== targetMarket) {
      void this.connectWebSocket(targetMarket).catch((error: any) => {
        console.warn(`[WebSocket] ${targetMarket} 소켓 전환 실패:`, error.message)
      })
      return // 전환이 끝나면 다음 주기에 등록된다
    }

    if (reset) {
      // 연결 직후: 서버 등록 상태가 비어 있으므로 누적 목록을 새로 올린다
      this.registeredRealtimeCodes.clear()
      this.registeredUsRealtimeCodes.clear()
      this.wsRegisteredOnConnect = true
    }

    if (needKr) this.registerKrRealtime(krCodes, reset)
    if (needUs) void this.registerUsRealtime(usCodes, reset)
    this.wsRegisteredOnConnect = true
  }

  /** 국내 실시간 (0B) — /api/dostk/websocket */
  private registerKrRealtime(codes: string[], reset: boolean): void {
    const newCodes = codes.filter((code) => !this.registeredRealtimeCodes.has(code))
    if (newCodes.length === 0) return
    newCodes.forEach((code) => this.registeredRealtimeCodes.add(code))

    const all = Array.from(this.registeredRealtimeCodes)
    const MAX_TOTAL = 200
    while (all.length > MAX_TOTAL) {
      const oldest = all.shift()!
      this.registeredRealtimeCodes.delete(oldest)
    }

    const MAX_ITEMS_PER_GROUP = 100
    for (let i = 0; i < all.length; i += MAX_ITEMS_PER_GROUP) {
      const groupCodes = all.slice(i, i + MAX_ITEMS_PER_GROUP)
      const groupNo = String(Math.floor(i / MAX_ITEMS_PER_GROUP) + 1)
      const refresh = i === 0 && reset ? '0' : '1'
      this.webSocketService!.registerRealTime(groupCodes, ['0B'], groupNo, refresh)
    }
  }

  /**
   * 미국 실시간 (FE) — /api/us/websocket
   * item은 [{ jmcode, stex_tp }] 형식이어야 한다.
   */
  private async registerUsRealtime(codes: string[], reset: boolean): Promise<void> {
    const newCodes = codes.filter((code) => !this.registeredUsRealtimeCodes.has(code))
    if (newCodes.length === 0) return

    // 거래소구분이 필수이므로 맵을 확보한다
    await this.loadUsExchangeMap()

    // 거래소를 모르는 종목은 등록할 수 없다.
    // 기록에 남겨두면 다음 시도에서 '이미 등록됨'으로 건너뛰므로 즉시 제거한다.
    const resolvable = newCodes.filter((code) => this.usExchangeCache.has(code))
    newCodes
      .filter((code) => !this.usExchangeCache.has(code))
      .forEach((code) => this.registeredUsRealtimeCodes.delete(code))

    if (resolvable.length === 0) {
      console.warn('[WebSocket/US] 등록 가능한 종목이 없습니다 (거래소 미확인)')
      return
    }
    resolvable.forEach((code) => this.registeredUsRealtimeCodes.add(code))

    const items = Array.from(this.registeredUsRealtimeCodes)
      .map((code) => {
        const exchange = this.usExchangeCache.get(code)
        return exchange ? { jmcode: code, stex_tp: exchange } : null
      })
      .filter(Boolean) as Array<{ jmcode: string; stex_tp: string }>

    if (items.length === 0) return

    const MAX_ITEMS_PER_GROUP = 100
    for (let i = 0; i < items.length; i += MAX_ITEMS_PER_GROUP) {
      const chunk = items.slice(i, i + MAX_ITEMS_PER_GROUP)
      this.webSocketService!.registerUsRealTime(
        chunk,
        ['FE'],
        String(10 + Math.floor(i / MAX_ITEMS_PER_GROUP)), // 국내 그룹(1·9)과 겹치지 않게
        i === 0 && reset ? '0' : '1'
      )
    }
  }

  onRealTimeData(callback: (data: any) => void): () => void {
    if (!this.webSocketService) {
      this.webSocketService = new KiwoomWebSocketService()
    }
    return this.webSocketService.onRealTimeData(callback)
  }

  disconnectWebSocket(): void {
    this.webSocketService?.disconnect()
    // 끊기면 서버측 등록 상태도 초기화된다 (재연결 시 replay는 WS 서비스가 담당)
    this.registeredRealtimeCodes.clear()
  }

  isWebSocketConnected(): boolean {
    return this.webSocketService?.isConnected() || false
  }

  /** 어느 한쪽(국내/미국) 실시간 소켓이라도 살아 있으면 등록을 받는다 */
  isAnyWebSocketConnected(): boolean {
    const ws = this.webSocketService
    if (!ws) return false
    return ws.isConnected() || ws.isUsConnected()
  }
}
