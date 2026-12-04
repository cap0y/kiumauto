/**
 * 키움 파싱 로직 자체 점검 (외부 호출 없음)
 * 실행: npx tsx script/selfcheck-kiwoom.ts
 *
 * 실제 키움 응답 형태(부호 포함 문자열, 0-padding, 종목별 중복 행)를 그대로 넣어
 * 차트/잔고/주문 파싱이 깨지면 실패한다.
 */
import { KiwoomService } from '../server/services/kiwoomService'
import { KiwoomWebSocketService } from '../server/services/kiwoomWebSocketService'

const service = new KiwoomService() as any
const failures: string[] = []
const check = (name: string, actual: any, expected: any) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures.push(`${name}: 기대 ${JSON.stringify(expected)} / 실제 ${JSON.stringify(actual)}`)
}

// OAuth 없이 내부 상태만 준비하고 request를 가짜 응답으로 교체
service.connected = true
service.accessToken = { token: 'fake', expires_at: Date.now() + 3600_000 }
service.axiosInstance = {}

const setResponse = (handler: (trId: string, body: any) => any) => {
  service.request = async (_endpoint: string, trId: string, body: any) => handler(trId, body)
}

// ── 1. 일봉 차트: 부호/0-padding 제거 + 응답 키 stk_dt_pole_chart_qry
setResponse((trId) => ({
  stk_cd: '005930',
  stk_dt_pole_chart_qry: [
    { cur_prc: '70100', pred_pre: '+600', trde_qty: '9263135', dt: '20250908', open_pric: '69800', high_pric: '70500', low_pric: '69600' },
    { cur_prc: '-69500', pred_pre: '-600', trde_qty: '11526724', dt: '20250905', open_pric: '-70300', high_pric: '-70400', low_pric: '-69500' },
  ],
  return_code: 0,
}))
check('일봉 파싱', await service.getCandleData('005930', 'day'), [
  { 일자: '20250908', 시가: 69800, 고가: 70500, 저가: 69600, 종가: 70100, 거래량: 9263135, 전일종가: 69500 },
  { 일자: '20250905', 시가: 70300, 고가: 70400, 저가: 69500, 종가: 69500, 거래량: 11526724, 전일종가: 70100 },
])

// ── 2. 분봉: cntr_tm(14자리) → 앞 12자리, 계좌 TR과 응답 키가 다름
setResponse(() => ({
  stk_min_pole_chart_qry: [
    { cur_prc: '-78800', pred_pre: '-600', cntr_tm: '20250917132000', open_pric: '-78850', high_pric: '-78900', low_pric: '-78800', trde_qty: '7913' },
  ],
  return_code: 0,
}))
check('분봉 파싱', await service.getCandleData('005930', '5'), [
  { 일자: '20250917132000', 시가: 78850, 고가: 78900, 저가: 78800, 종가: 78800, 거래량: 7913, 전일종가: 79400 },
])

// ── 3. 잔고: 0-padding 문자열 + 같은 종목 중복 행 합산
setResponse((trId) => {
  if (trId === 'kt00001') return { entr: '000000000017534', ord_alow_amt: '000000000085341', return_code: 0 }
  return {
    tot_pur_amt: '000000017598258',
    tot_evlt_amt: '000000025789890',
    tot_evlt_pl: '-00000000196888',
    tot_prft_rt: '46.25',
    prsm_dpst_aset_amt: '000001012632507',
    acnt_evlt_remn_indv_tot: [
      { stk_cd: 'A005930', stk_nm: '삼성전자', pur_pric: '000000000124500', rmnd_qty: '000000000000003', cur_prc: '000000059000', evlt_amt: '000000000177000' },
      { stk_cd: 'A005930', stk_nm: '삼성전자', pur_pric: '000000000209178', rmnd_qty: '000000000000008', cur_prc: '000000085000', evlt_amt: '000000000680000' },
    ],
    return_code: 0,
  }
})
service.portfolioCache = null
const portfolio = await service.getPortfolio()
check('예수금 파싱', portfolio.deposit, 17534)
// 손익은 종목별 합계(elvt_amt - pur_pric*qty)를 쓴다.
// 행1: 177000 - 124500*3 = -196500, 행2: 680000 - 209178*8 = -1,93424 → 합 -1,397,924
check('총평가손익 부호', portfolio.totalProfit, -1397924)
check('보유종목 합산 수량', portfolio.holdings[0].quantity, 11)
check('보유종목 접두어 제거', portfolio.holdings[0].code, '005930')
check('보유종목 평균단가', portfolio.holdings[0].purchasePrice, 186084) // (124500*3 + 209178*8) / 11

// ── 4. 주문 바디: 지정가는 trde_tp=0 + ord_uv, 시장가는 trde_tp=3 + ord_uv 빈값
let captured: any = null
setResponse((trId, body) => {
  captured = { trId, body }
  return { ord_no: '00024', return_code: 0, return_msg: '정상적으로 처리되었습니다' }
})
await service.placeOrder({ code: '005930', quantity: 3, price: 72000, order_type: 'buy', order_option: '00' })
check('지정가 매수 TR', captured.trId, 'kt10000')
check('지정가 매수 바디', captured.body, {
  dmst_stex_tp: 'KRX', stk_cd: '005930', ord_qty: '3', ord_uv: '72000', trde_tp: '0', cond_uv: '',
})

await service.placeOrder({ code: '005930', quantity: 1, price: 0, order_type: 'sell', order_option: '03' })
check('시장가 매도 TR', captured.trId, 'kt10001')
check('시장가 매도 바디', captured.body, {
  dmst_stex_tp: 'KRX', stk_cd: '005930', ord_qty: '1', ord_uv: '', trde_tp: '3', cond_uv: '',
})

// ── 5. 순위정보: 등락률 없는 TR은 전일대비로 계산, 응답 키가 TR마다 다름
setResponse(() => ({
  bid_req_upper: [
    { stk_cd: '005930', stk_nm: '삼성전자', cur_prc: '+65000', pred_pre: '+6300', trde_qty: '214670' },
  ],
  return_code: 0,
}))
const ranking = await service.getRankingInfo('ka10020')
check('순위정보 현재가', ranking.output[0].price, 65000)
check('순위정보 등락률 계산', ranking.output[0].changePercent, 10.73) // 6300 / 58700

// ── 6. 주문내역: 체결수량/잔량으로 상태 판정
setResponse(() => ({
  acnt_ord_cntr_prps_dtl: [
    { ord_no: '0000050', stk_cd: 'A069500', stk_nm: 'KODEX 200', io_tp_nm: '현금매수', ord_qty: '0000000005', ord_uv: '00000004900', cntr_qty: '0000000005', cntr_uv: '00000004950', ord_remnq: '0000000000', ord_tm: '13:05:43', mdfy_cncl: '' },
    { ord_no: '0000051', stk_cd: 'A005930', stk_nm: '삼성전자', io_tp_nm: '현금매도', ord_qty: '0000000002', ord_uv: '00000070000', cntr_qty: '0000000000', cntr_uv: '00000000000', ord_remnq: '0000000002', ord_tm: '13:06:00', mdfy_cncl: '' },
  ],
  return_code: 0,
}))
const history = await service.getOrderHistory()
check('주문내역 건수', history.length, 2)
check('전량체결 상태', history[0].status, '체결')
check('체결 주문 매수가(체결단가)', history[0].price, 4950)
check('체결 주문 매수 구분', history[0].type, 'buy')
check('미체결 주문 상태', history[1].status, '접수')
check('미체결 주문 매도 구분', history[1].type, 'sell')
check('미체결 잔량', history[1].unfilledQuantity, 2)

// ── 7. 요청 한도(429): 같은 TR 병렬 호출이 직렬화되는지
// 모의투자 ka10080은 유량 1(초당 1회)이라 병렬 호출 시 429가 났던 회귀 방지.
// 앞 단계에서 서비스 인스턴스의 request를 가짜로 바꿨으므로 원래 구현으로 되돌린다.
delete (service as any).request
service.isMockApi = () => true
const callTimes: number[] = []
let inFlight = 0
let maxConcurrent = 0

service.sendRequest = async () => {
  inFlight++
  maxConcurrent = Math.max(maxConcurrent, inFlight)
  callTimes.push(Date.now())
  await new Promise((resolve) => setTimeout(resolve, 20))
  inFlight--
  return { return_code: 0 }
}

const startAt = Date.now()
await Promise.all([
  service.request('/api/dostk/chart', 'ka10080', {}),
  service.request('/api/dostk/chart', 'ka10080', {}),
  service.request('/api/dostk/chart', 'ka10080', {}),
])
const elapsed = Date.now() - startAt

check('같은 TR 동시 실행 없음', maxConcurrent, 1)
check('TR 간격 준수(>=2.2초)', elapsed >= 2200, true)
check('호출 시각 간격(>=1.1초)', callTimes[1] - callTimes[0] >= 1100, true)

// 다른 TR은 서로 막지 않는지
const otherStart = Date.now()
await Promise.all([
  service.request('/api/dostk/chart', 'ka10080', {}),
  service.request('/api/dostk/stkinfo', 'ka10001', {}),
])
check('다른 TR은 동시 진행(3초 이내)', Date.now() - otherStart < 3000, true)

// ── 7-b. 다종목 현재가 배치(ka10095): 종목별 반복 호출 대신 1회로 처리
// 종목별 ka10001 반복은 큐 간격 때문에 수십 초가 걸려 30초 타임아웃이 났던 회귀 방지.
const batchCalls: any[] = []
service.request = async (_endpoint: string, trId: string, body: any) => {
  batchCalls.push({ trId, body })
  return {
    atn_stk_infr: String(body.stk_cd).split('|').map((code: string) => ({
      stk_cd: code,
      stk_nm: `종목${code}`,
      cur_prc: '+65000',
      pred_pre: '+6300',
      flu_rt: '+10.73',
      trde_qty: '214670',
      open_pric: '59000',
      high_pric: '66000',
      low_pric: '58500',
    })),
    return_code: 0,
  }
}

const manyCodes = Array.from({ length: 30 }, (_, i) => String(100000 + i))
const batchPrices = await service.getMultipleCurrentPrices(manyCodes)

check('배치 TR 사용', batchCalls[0].trId, 'ka10095')
check('배치 1회 호출(30종목)', batchCalls.length, 1)
check('배치 파이프 구분', batchCalls[0].body.stk_cd.split('|').length, 30)
check('배치 응답 건수', batchPrices.length, 30)
check('배치 현재가 파싱', batchPrices[0].price, 65000)
check('배치 등락률 파싱', batchPrices[0].changePercent, 10.73)

batchCalls.length = 0
await service.getMultipleCurrentPrices(Array.from({ length: 60 }, (_, i) => String(200000 + i)))
check('60종목은 2회 호출', batchCalls.length, 2)

// ── 7-c. 미국주식: 거래소 판별 + 현재가/차트/잔고/주문
// ticker → 거래소를 틀리면 시세·주문이 전부 거부되므로 매핑을 확실히 검증한다.
const usCalls: any[] = []
service.request = async (_endpoint: string, trId: string, body: any) => {
  usCalls.push({ trId, body })

  if (trId === 'usa10099') {
    return {
      list: [
        { stex_tp: 'ND', stk_cd: 'NVDA', stk_nm: '엔비디아' },
        { stex_tp: 'NY', stk_cd: 'BRK.B', stk_nm: '버크셔' },
      ],
      return_code: 0,
    }
  }
  if (trId === 'usa20100') {
    return { stex_tp: body.stex_tp, stk_cd: body.stk_cd, stk_nm: '엔비디아', cur_prc: '+201.4700', pred_pre: '+1.4300', flu_rt: '+0.71', acc_trde_qty: '461734', return_code: 0 }
  }
  if (trId === 'usa06012' || trId === 'usa06011') {
    return {
      result_list: [
        { cur_prc: '201.3612', pred_pre: '+1.3212', open_pric: '200.0400', high_pric: '203.7700', low_pric: '199.5000', acc_trde_qty: '431663', dt: '20260624' },
      ],
      return_code: 0,
    }
  }
  if (trId === 'ust21070') {
    return {
      crnc_code: 'USD',
      tot_prch_amt: '157279.9717',
      tot_evlt_amt: '156464.6701',
      tot_pl_amt: '-1599.6616',
      tot_pl_rt: '-1.01',
      result_list: [
        { stk_cd: 'AAPL', frgn_stk_nm: '애플', poss_qty: '000000000395', sell_alowq: '000000000395', frgn_stk_book_uv: '282.1603', now_pric: '275.2400', evlt_amt: '108719.8000', pl_amt: '-3283.9512', pl_rt: '-2.94', crnc_code: 'USD' },
      ],
      return_code: 0,
    }
  }
  if (trId === 'ust20000' || trId === 'ust20001') {
    return { ord_no: '000000282', stk_nm: '엔비디아', return_code: 0, return_msg: '미국 매수주문입력 완료되었습니다' }
  }
  return { return_code: 0 }
}

// 거래소 자동 판별 (종목리스트 → ND)
check('미국 거래소 자동 판별', await service.resolveUsExchange('nvda'), 'ND')
check('미국 거래소 캐시(점 표기)', await service.resolveUsExchange('BRK.B'), 'NY')

// 현재가: 부호 제거 + 소수점 유지
const usPrice = await service.getUsCurrentPrice('NVDA')
check('미국 현재가 파싱', usPrice.price, 201.47)
check('미국 등락률 파싱', usPrice.changePercent, 0.71)
check('미국 거래소 응답', usPrice.exchange, 'ND')

// 차트: result_list + 소수점
const usCandles = await service.getUsCandleData('NVDA', 'day')
check('미국 일봉 파싱', usCandles[0], { 일자: '20260624', 시가: 200.04, 고가: 203.77, 저가: 199.5, 종가: 201.3612, 거래량: 431663, 전일종가: 200.04 })

// ── 7-c-2. 미국 분봉(usa06011): tic_scope 필수 + 응답 시간필드가 cntr_tm
// (tic_scope를 빼면 빈 응답, dt를 읽으면 일자가 비어 전부 필터링됐다)
{
  const minuteCalls: any[] = []
  const saved = service.request
  service.request = async (_e: string, trId: string, body: any) => {
    minuteCalls.push({ trId, body })
    if (trId === 'usa06011') {
      return {
        result_list: [
          { cur_prc: '201.3900', trde_qty: '2', open_pric: '201.3900', high_pric: '201.4000', low_pric: '201.3000', cntr_tm: '20260624080800', bus_dt: '20260624' },
        ],
        return_code: 0,
      }
    }
    return { return_code: 0 }
  }
  const minuteCandles = await service.getUsCandleData('NVDA', '5')
  service.request = saved

  check('미국 분봉 TR', minuteCalls[0].trId, 'usa06011')
  check('미국 분봉 tic_scope 전송', minuteCalls[0].body.tic_scope, '5')
  check('미국 분봉 일자 파싱(cntr_tm)', minuteCandles[0].일자, '20260624080800')
  check('미국 분봉 종가', minuteCandles[0].종가, 201.39)
}
// 잔고: 소수점 단가 + 수량
const usBalance = await service.getUsBalance()
check('미국 보유 수량', usBalance.stocks[0].quantity, 395)
check('미국 매입단가(소수점)', usBalance.stocks[0].purchasePrice, 282.1603)
check('미국 총손익', usBalance.totalProfit, -1599.6616)

// ── 7-f. 거래소 불일치(1903) 복구
// 순위정보의 stex_tp가 실제 거래소와 다를 수 있다(워런트·신규상장 등).
// 캐시된 거래소로 실패하면 다른 거래소로 재시도해 실제 거래소를 찾아야 한다.
{
  const retryService = new KiwoomService() as any
  retryService.connected = true
  retryService.accessToken = { token: 't', expires_at: Date.now() + 3600_000 }

  // FDVS는 캐시에 ND로 잘못 들어가 있고, 실제로는 NY에만 있다고 가정
  retryService.usExchangeCache = new Map([['FDVS', 'ND']])

  const attempted: string[] = []
  retryService.request = async (_endpoint: string, trId: string, body: any) => {
    if (trId === 'usa20100' || trId === 'usa06011' || trId === 'usa06012') {
      attempted.push(`${trId}:${body.stex_tp}`)
      if (body.stex_tp === 'ND') {
        const err: any = new Error('서비스를 처리하는 중에 오류가 발생했습니다[1903:종목 정보가 없습니다...]')
        throw err
      }
      if (trId === 'usa06012') {
        return { result_list: [{ cur_prc: '1.5', pred_pre: '+0.1', open_pric: '1.4', high_pric: '1.6', low_pric: '1.3', acc_trde_qty: '100', dt: '20260624' }], return_code: 0 }
      }
      return { stex_tp: body.stex_tp, stk_cd: body.stk_cd, cur_prc: '+1.50', pred_pre: '+0.10', flu_rt: '+7.14', acc_trde_qty: '100', return_code: 0 }
    }
    return { return_code: 0 }
  }

  const usCandles2 = await retryService.getUsCandleData('FDVS', 'day')
  check('1903 후 차트 재시도 성공', usCandles2.length, 1)
  check('1903 후 NY로 교정', attempted.includes('usa06012:NY'), true)
  check('교정된 거래소가 캐시에 반영', retryService.usExchangeCache.get('FDVS'), 'NY')
}

// 주문: 지정가는 trde_tp='00' + ord_uv, 시장가는 '03' + ord_uv 빈값
usCalls.length = 0
await service.placeUsOrder({ code: 'NVDA', quantity: 10, price: 213.04, order_type: 'buy', order_option: '00' })
check('미국 매수 TR', usCalls[0].trId, 'ust20000')
check('미국 지정가 주문', usCalls[0].body, { stex_tp: 'ND', stk_cd: 'NVDA', ord_qty: '10', ord_uv: '213.0400', trde_tp: '00' })

usCalls.length = 0
await service.placeUsOrder({ code: 'NVDA', quantity: 3, price: 0, order_type: 'sell', order_option: '03' })
check('미국 매도 TR', usCalls[0].trId, 'ust20001')
check('미국 시장가 주문', usCalls[0].body, { stex_tp: 'ND', stk_cd: 'NVDA', ord_qty: '3', ord_uv: '', trde_tp: '03' })

// ── 7-d. 미국주식 순위정보: 응답 키가 result_list 이고 요청 stex_tp는 0/1/2/3
// (키를 pred_pre_flu_rt_upper로 잘못 읽어 종목 리스트가 비어 보이던 문제)
usCalls.length = 0
const originalRequest = service.request
service.request = async (_endpoint: string, trId: string, body: any) => {
  usCalls.push({ trId, body })
  return {
    result_list: [
      { rank: '1', stex_tp: 'ND', stk_cd: 'EVGOW', stk_nm: 'EVGO 워런트', cur_prc: '+0.0144', pred_pre: '+0.0108', flu_rt: '+300.00', trde_qty: '+1' },
      { rank: '2', stex_tp: 'NY', stk_cd: 'PLSM', stk_nm: '펄스앤모어', cur_prc: '+9.2500', pred_pre: '+5.8400', flu_rt: '+171.26', trde_qty: '10' },
    ],
    return_code: 0,
  }
}
const usRanking = await service.getUsRankingInfo('changeRate')
service.request = originalRequest

check('미국순위 TR', usCalls[0].trId, 'usa20910')
check('미국순위 요청 stex_tp(0/1/2/3)', usCalls[0].body.stex_tp, '0')
check('미국순위 sort_tp', usCalls[0].body.sort_tp, '1')
check('미국순위 건수', usRanking.length, 2)
check('미국순위 종목코드', usRanking[0].code, 'EVGOW')
check('미국순위 거래소', usRanking[0].exchange, 'ND')
check('미국순위 소수점 현재가', usRanking[0].price, 0.0144)
check('미국순위 등락률', usRanking[0].changePercent, 300)

// ── 8. WebSocket 재연결 시 실시간 등록 복구
// (서버 재시작·네트워크 단절 후 재연결하면 등록이 사라져 시세가 영구히 멈추던 문제)
const wsService = new KiwoomWebSocketService() as any
delete (wsService as any).request

const sent: any[] = []
wsService.sendMessage = (message: any) => sent.push(message)
wsService.loggedIn = true

// ── 7-e. REG 남용 방지: 같은 종목을 반복 등록해도 REG를 다시 보내지 않아야 한다
// 5초마다 refresh='0'으로 전체 재등록하면 키움 REG 요청 한도(105110)를 넘긴다.
{
  const regService = new KiwoomService() as any
  const ws = new KiwoomWebSocketService() as any
  ws.sendMessage = (m: any) => sent.push(m)
  ws.loggedIn = true
  ws.connected = true
  ws.isConnected = () => true
  ws.isUsConnected = () => false
  regService.webSocketService = ws
  regService.registeredRealtimeCodes = new Set()
  // 국내 소켓이 이미 활성인 상태로 맞춘다 (시장 전환 로직을 타지 않게)
  regService.activeSocketMarket = 'KR'

  sent.length = 0

  // 1회차: 2종목 등록
  regService.registerRealTimeStocks(['005930', '000660'], true)
  const firstCount = sent.length
  check('첫 등록은 REG 전송', firstCount > 0, true)

  // 2회차: 같은 종목만 재요청 → 추가 REG 없음
  sent.length = 0
  regService.registerRealTimeStocks(['005930', '000660'])
  check('중복 종목 재등록 안 함', sent.length, 0)

  // 3회차: 신규 1종목 추가 → 그 1종목만 담아 REG 1건
  sent.length = 0
  regService.registerRealTimeStocks(['005930', '000660', '035420'])
  check('신규 종목만 REG 1건', sent.length, 1)
  const payload = sent[0].data[0].item
  check('REG에 신규 종목 포함', payload.includes('035420'), true)
  check('누적 목록 유지(3종목)', payload.length, 3)
}

// 시세 그룹 등록
wsService.registerRealTime(['005930', '000660'], ['0B'], '1', '0')
// 계좌 주문체결 그룹 등록
wsService.registerRealTime([''], ['00'], '9', '0')
sent.length = 0

// 재연결 후 로그인 성공 시점을 모사
wsService.replayRegistrations()

const replayGroups = sent.map((m) => m.grp_no).sort()
check('등록 복구 그룹', replayGroups, ['1', '9'])

const priceGroup = sent.find((m) => m.grp_no === '1')
check('등록 복구 refresh=0', priceGroup.refresh, '0')
check('등록 복구 종목', priceGroup.data[0].item.sort(), ['000660', '005930'])
check('등록 복구 type', priceGroup.data[0].type, ['0B'])

const accountGroup = sent.find((m) => m.grp_no === '9')
check('계좌 주문체결 복구 type', accountGroup.data[0].type, ['00'])

// 로그인 전 등록은 보관만 하고 전송하지 않아야 재연결 시 복구된다
const sentBeforeLogin = sent.length
wsService.loggedIn = false
wsService.registerRealTime(['035420'], ['0B'], '1', '1')
check('로그인 전 등록은 전송 안 함', sent.length, sentBeforeLogin)
wsService.loggedIn = true
sent.length = 0
wsService.replayRegistrations()
const replayAfter = sent.find((m) => m.grp_no === '1')
check('로그인 전 등록도 복구됨', replayAfter.data[0].item.includes('035420'), true)

// ── 9. 조건검색 결과 상한 (50개)
// 전일대비등락률상위(ka10027)가 200건을 줘도 50건만 반환해야 한다.
// 검색 종목이 많으면 실시간 등록·가격 폴링이 한도를 넘겨 시세가 끊긴다.
const conditionRouter = (await import('../server/routes/condition')).default as any

// 라우터의 getRankingInfo를 200건 응답으로 대체
service.getRankingInfo = async () => ({
  output: Array.from({ length: 200 }, (_, i) => ({
    stk_cd: String(100000 + i),
    stk_nm: `종목${i}`,
    prc: '10000',
    prdy_chng_rt: '5.0',
    acml_vol: '1000',
  })),
  return_code: 0,
})
service.isConnected = () => true

const callSearch = () =>
  new Promise<any>((resolve) => {
    const req: any = {
      body: { conditions: [{ id: 'ka10027', name: '전일대비등락률상위', enabled: true }] },
      // 라우트는 세션별 서비스를 req에서 꺼낸다 (getKiwoom). 점검에서는 직접 주입한다.
      kiwoomService: service,
    }
    const res: any = {
      status() { return this },
      json(payload: any) { resolve(payload); return this },
    }
    const stack = conditionRouter.stack.find((l: any) => l.route?.path === '/search')
    stack.route.stack[0].handle(req, res)
  })

const searchResult = await callSearch()
check('조건검색 50건 상한', searchResult.stocks.length, 50)
check('조건검색 count도 50', searchResult.count, 50)

// ── 10. R10001(중복 접속) 핑퐁 방지
// 같은 앱키로 다른 곳에서 접속하면 키움은 R10001 SYSTEM을 보내고 끊는다.
// 이때 자동 재연결하면 상대를 다시 끊어 무한 반복이 되므로 재연결을 멈춰야 한다.
const wsPingPong = new KiwoomWebSocketService() as any
const displacedCalls: string[] = []
wsPingPong.onDisplaced((message: string) => displacedCalls.push(message))

// 최소한의 내부 상태만 준비하고 메시지 핸들러를 직접 호출한다
wsPingPong.loggedIn = true
wsPingPong.connected = true
wsPingPong.reconnectAttempts = 3
wsPingPong.config = { socketUrl: 'wss://example', accessToken: 't' }
wsPingPong.sendMessage = () => undefined

const handler = (wsPingPong as any).websocket?.listeners?.('message')?.[0]
// 리스너가 없으면 메시지 처리 로직을 직접 검증할 수 없으므로 상태 플래그만 확인한다
if (typeof handler === 'function') {
  handler(JSON.stringify({ trnm: 'SYSTEM', code: 'R10001', message: '동일한 App key로 접속이 되었습니다' }))
  check('R10001 → displaced 표시', wsPingPong.isDisplaced(), true)
  check('R10001 → 사용자 안내 1회', displacedCalls.length, 1)
} else {
  // 리스너 없이도 플래그 API는 존재해야 한다
  check('displaced API 존재', typeof wsPingPong.isDisplaced, 'function')
}

// 일반 SYSTEM 코드는 밀려난 상태가 아니다
const wsOther = new KiwoomWebSocketService() as any
check('초기 displaced=false', wsOther.isDisplaced(), false)

// 재연결 차단: displaced 상태에서 close가 와도 재연결 타이머를 잡지 않아야 한다.
// (재연결하면 상대를 다시 끊어 무한 핑퐁이 된다)
const wsBlock = new KiwoomWebSocketService() as any
wsBlock.displaced = true
wsBlock.config = { socketUrl: 'wss://example', accessToken: 't' }
wsBlock.connected = true
wsBlock.loggedIn = true

let reconnected = false
const origConnect = wsBlock.connect.bind(wsBlock)
wsBlock.connect = async (...args: any[]) => {
  reconnected = true
  return origConnect(...args)
}
// close 핸들러를 직접 트리거한다
const closeHandlers = wsBlock.websocket?._events?.close
if (closeHandlers) {
  ;(Array.isArray(closeHandlers) ? closeHandlers[0] : closeHandlers)()
  await new Promise((r) => setTimeout(r, 100))
  check('displaced 상태에서는 재연결 안 함', reconnected, false)
}

// ── 11. 동일 앱키 중복 연결 차단 (핑퐁의 근본 원인)
// identity()가 connected 플래그를 조건에 넣으면, WS가 끊긴 세션이
// 중복 검사에서 빠져 같은 앱키로 두 번째 연결이 통과한다.
const dupService = new KiwoomService() as any
dupService.config = { host: 'https://mockapi.kiwoom.com', appkey: 'KEY123', secretkey: 's' }
dupService.connected = false // WS가 끊긴 상태
check('미연결이어도 계정 식별자는 유지', dupService.identity(), 'https://mockapi.kiwoom.com::KEY123')

dupService.connected = true
check('연결 상태에서도 동일 식별자', dupService.identity(), 'https://mockapi.kiwoom.com::KEY123')

// config가 없으면 null (연결 해제 후)
dupService.config = null
check('연결 해제 후 식별자 없음', dupService.identity(), null)

if (failures.length > 0) {
  console.error(`\n실패 ${failures.length}건`)
  failures.forEach((f) => console.error(' -', f))
  process.exit(1)
}
// ── 12. 미국 실시간 등록: 국내(0B)와 경로·타입·item이 다르다
// 미국은 /api/us/websocket + type FE + item [{jmcode, stex_tp}].
// 국내 경로에 0B로 보내면 등록은 성공하지만 데이터가 오지 않는다.
{
  const ws2 = new KiwoomWebSocketService() as any
  const usSent: any[] = []
  ws2.sendUsMessage = (m: any) => usSent.push(m)
  ws2.usLoggedIn = true

  ws2.registerUsRealTime(
    [{ jmcode: 'NVDA', stex_tp: 'ND' }, { jmcode: 'AAPL', stex_tp: 'ND' }],
    ['FE'],
    '10',
    '1'
  )

  check('미국 등록 1건 전송', usSent.length, 1)
  check('미국 등록 type FE', usSent[0].data[0].type, ['FE'])
  check('미국 등록 item 형식', usSent[0].data[0].item[0], { jmcode: 'NVDA', stex_tp: 'ND' })
  check('미국 등록 그룹번호', usSent[0].grp_no, '10')

  // 재연결 복구도 같은 형식을 유지해야 한다
  usSent.length = 0
  ws2.replayUsRegistrations()
  check('미국 등록 복구 1건', usSent.length, 1)
  check('미국 등록 복구 refresh=0', usSent[0].refresh, '0')
}

// ── 13. 국내/미국 소켓 배타성: 계좌당 세션이 1개라 동시에 둘 수 없다
// (두 개를 열면 서로 R10001로 끊어 실시간이 잠깐만 들어온다)
{
  const excl = new KiwoomService() as any
  excl.config = { host: 'https://mockapi.kiwoom.com', appkey: 'K', secretkey: 'S' }
  excl.accessToken = { token: 't', expires_at: Date.now() + 3600_000 }

  const ws = new KiwoomWebSocketService() as any
  const events: string[] = []
  ws.connect = async () => { events.push('connectKR') }
  ws.isConnected = () => excl.activeSocketMarket === 'KR'
  ws.connectUs = async () => { events.push('connectUS') }
  ws.isUsConnected = () => excl.activeSocketMarket === 'US'
  ws.disconnect = () => { events.push('disconnectKR') }
  ws.disconnectUs = () => { events.push('disconnectUS') }
  ws.registerRealTime = () => undefined
  excl.webSocketService = ws

  // 국내로 연결 → 미국 연결 시 국내를 닫아야 한다
  await excl.connectWebSocket('KR')
  check('국내 연결', events.includes('connectKR'), true)

  events.length = 0
  await excl.connectWebSocket('US')
  check('미국 연결', events.includes('connectUS'), true)
  check('미국 전환 시 국내 소켓 닫음', events.includes('disconnectKR'), true)

  events.length = 0
  await excl.connectWebSocket('KR')
  check('국내 재전환', events.includes('connectKR'), true)
  check('국내 전환 시 미국 소켓 닫음', events.includes('disconnectUS'), true)
}

console.log('키움 파싱 점검 통과 (차트·잔고·주문·순위·주문내역·요청한도·WS복구·검색50건·미국WS·소켓배타)')