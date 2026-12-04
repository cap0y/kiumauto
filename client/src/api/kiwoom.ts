import apiClient from './client'

export interface KiwoomConfig {
  host: string
  appkey: string
  secretkey: string
}

export interface Stock {
  code: string
  name: string
  price: number
  change: number
  changePercent: number
}

export interface TradingSettings {
  기본매수?: any
  장시작급등주?: any
  볼린저밴드?: any
  장마감종가배팅?: any
  스캘핑매수?: any
  돌파매수?: any
}

export interface OrderRequest {
  code: string
  quantity: number
  price: number
  order_type: 'buy' | 'sell'
  order_option: string
  accountNo?: string
  accountProductCode?: string
  market?: 'KR' | 'US' // 미국주식이면 'US'
  exchange?: string // ND/NY/NA (미국주식 거래소, 생략 시 서버가 판별)
}

export const kiwoomApi = {
  // 연결
  connect: async (config: KiwoomConfig) => {
    const response = await apiClient.post('/connect', config)
    return response.data
  },

  // 상태 확인
  getStatus: async () => {
    const response = await apiClient.get('/kiwoom/status')
    return response.data
  },

  // 종목 리스트
  getStocks: async (market: string = '0') => {
    const response = await apiClient.get('/stocks', {
      params: { market }
    })
    return response.data.stocks || []
  },

  // 종목 현재가
  getStockPrice: async (code: string) => {
    const response = await apiClient.get(`/stocks/${code}/price`)
    return response.data
  },

  // 종목명/코드 검색
  searchStocks: async (keyword: string) => {
    const response = await apiClient.get('/stocks/search', {
      params: { q: keyword }
    })
    return response.data.stocks || []
  },

  // 차트 데이터
  getCandle: async (code: string, period: string = 'min', start: string = '', end: string = '', market?: string) => {
    const response = await apiClient.get(`/stocks/${code}/candle`, {
      params: { period, start, end, ...(market ? { market } : {}) }
    })
    return response.data.candles || []
  },

  // 계좌 정보
  getAccounts: async (accountNo?: string, accountProductCode?: string) => {
    const response = await apiClient.get('/accounts', {
      params: {
        accountNo: accountNo || '',
        accountProductCode: accountProductCode || '01',
      }
    })
    return response.data
  },

  // 보유 종목 (배열) — 기존 호출부 호환
  getBalance: async (accountNo?: string, accountProductCode?: string) => {
    const response = await apiClient.get('/accounts/balance', {
      params: {
        accountNo: accountNo || '',
        accountProductCode: accountProductCode || '01',
      }
    })
    if (response.data?.error) return response.data
    return response.data?.stocks || []
  },

  // 보유 종목 + 서버 합계 (총매입금액/총평가금액/손익/수익률)
  // 합계를 잃어버리면 클라이언트가 추정치로 계산해 값이 흔들린다.
  getBalanceSummary: async (accountNo?: string, accountProductCode?: string, market?: string) => {
    const response = await apiClient.get('/accounts/balance', {
      params: {
        accountNo: accountNo || '',
        accountProductCode: accountProductCode || '01',
        ...(market ? { market } : {}),
      }
    })
    return response.data
  },

  // 주문
  placeOrder: async (order: OrderRequest) => {
    const response = await apiClient.post('/orders', {
      ...order,
      accountNo: order.accountNo || '',
      accountProductCode: order.accountProductCode || '01',
    })
    return response.data
  },

  // 주문 취소
  cancelOrder: async (orderNumber: string, stockCode: string, quantity: number) => {
    const response = await apiClient.post('/orders/cancel', {
      orderNumber,
      stockCode,
      quantity,
    })
    return response.data
  },

  // 설정 조회
  getSettings: async () => {
    const response = await apiClient.get('/settings')
    return response.data
  },

  // 설정 저장
  saveSettings: async (settings: TradingSettings) => {
    const response = await apiClient.post('/settings', settings)
    return response.data
  },

  // 조건식 목록 조회 (웹 기반)
  getConditions: async () => {
    const response = await apiClient.get('/conditions')
    return response.data
  },

  // 조건식 검색 실행 (웹 기반)
  searchCondition: async (conditions: any[], market?: string) => {
    const response = await apiClient.post('/conditions/search', {
      conditions,
      ...(market ? { market } : {}),
    })
    return response.data
  },

  // 실시간 급등주 조회
  getSurgeStocks: async (market?: string) => {
    const response = await apiClient.get('/conditions/surge', {
      params: market ? { market } : {},
    })
    return response.data
  },

  // 미국주식 순위정보 (changeRate | volume | tradeValue)
  getUsRanking: async (kind: string = 'changeRate') => {
    const response = await apiClient.get('/conditions/us/ranking', {
      params: { kind },
    })
    return response.data
  },

  // 주식 상세 정보 조회
  getStockDetail: async (code: string) => {
    const response = await apiClient.get(`/conditions/stock/${code}`)
    return response.data
  },

  // 주문 내역 조회
  getOrderHistory: async (accountNo?: string) => {
    console.log(`[주문 내역 조회] 요청 시작 - 계좌번호: ${accountNo}`)
    try {
      const response = await apiClient.get('/orders/history', {
        params: {
          accountNo: accountNo || '',
        }
      })
      const orders = response.data.orders || []
      console.log(`[주문 내역 조회] 응답 수신 - 주문 개수: ${orders.length}`)
      if (orders.length > 0) {
        console.log(`[주문 내역 조회] 첫 번째 주문:`, orders[0])
      }
      return orders
    } catch (error: any) {
      console.error(`[주문 내역 조회] 에러 발생:`, error.response?.data || error.message)
      throw error
    }
  },

  // 여러 종목의 현재가 일괄 조회
  getMultipleStockPrices: async (codes: string[], market?: string) => {
    const response = await apiClient.post('/stocks/prices/batch', {
      codes,
      ...(market ? { market } : {}),
    })
    return response.data.prices || []
  },

  // WebSocket 실시간 시세 연결
  // 키움은 계좌당 세션 1개라 시장을 지정해야 올바른 소켓(국내/미국)으로 붙는다
  connectWebSocket: async (market?: string) => {
    const response = await apiClient.post('/kiwoom/websocket/connect', {
      ...(market ? { market } : {}),
    })
    return response.data
  },

  // WebSocket 실시간 시세 등록
  // reset=true면 서버가 보관한 등록을 비우고 이 목록으로 새로 올린다 (재연결 직후 사용)
  registerRealTimeStocks: async (codes: string[], reset = false) => {
    const response = await apiClient.post('/kiwoom/websocket/register', {
      codes,
      ...(reset ? { reset: true } : {}),
    })
    return response.data
  },

  // WebSocket 연결 해제
  disconnectWebSocket: async () => {
    const response = await apiClient.post('/kiwoom/websocket/disconnect')
    return response.data
  },
}

