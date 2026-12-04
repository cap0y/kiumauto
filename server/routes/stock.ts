/**
 * 종목 관련 라우터
 */
import { Router, Request, Response } from 'express'
import { getKiwoom } from '../middleware/auth'
import { isUsTicker as isUsTickerForRoute, resolveMarket as resolveMarketForRoute } from '../services/kiwoomService'

const router = Router()

// 종목 리스트 조회
router.get('/', async (req: Request, res: Response) => {
  try {
    const kiwoomService = getKiwoom(req)
    if (!kiwoomService.isConnected()) {
      return res.status(400).json({
        error: '키움증권 API에 연결되지 않았습니다'
      })
    }

    const market = req.query.market as string || '0'

    // market=US 이면 미국주식 종목리스트(usa10099)를 반환한다
    if (market === 'US') {
      const stocks = await kiwoomService.getUsStockList()
      return res.json({ stocks })
    }

    const stocks = await kiwoomService.getStockList(market)
    res.json({ stocks })
  } catch (error: any) {
    console.error('종목 리스트 조회 오류:', error)
    res.status(500).json({
      error: '종목 리스트 조회 실패',
      detail: error.message
    })
  }
})

// 종목 검색 (종목명 또는 종목코드)
router.get('/search', async (req: Request, res: Response) => {
  try {
    const kiwoomService = getKiwoom(req)
    if (!kiwoomService.isConnected()) {
      return res.status(400).json({
        error: '키움증권 API에 연결되지 않았습니다'
      })
    }

    const keyword = String(req.query.q || '').trim()
    if (!keyword) {
      return res.json({ stocks: [] })
    }

    const stocks = await kiwoomService.searchStocks(keyword)
    res.json({ stocks })
  } catch (error: any) {
    console.error('종목 검색 오류:', error)
    res.status(500).json({
      error: '종목 검색 실패',
      detail: error.message
    })
  }
})

// 종목 현재가 조회
router.get('/:code/price', async (req: Request, res: Response) => {
  try {
    const kiwoomService = getKiwoom(req)
    if (!kiwoomService.isConnected()) {
      return res.status(400).json({
        error: '키움증권 API에 연결되지 않았습니다'
      })
    }

    const { code } = req.params
    // 국내 6자리 코드는 시장 선택과 무관하게 국내 API로 보낸다
    const routeMarket = resolveMarketForRoute(code, req.query.market as string)
    const priceData = routeMarket === 'US'
      ? await kiwoomService.getUsCurrentPrice(code)
      : await kiwoomService.getCurrentPrice(code)
    
    // 빈 객체가 아닌 경우에만 정상 응답
    if (priceData && Object.keys(priceData).length > 0) {
      res.json(priceData)
    } else {
      // 빈 객체인 경우에도 200 응답 (클라이언트에서 처리할 수 있도록)
      // 500 에러로 인한 재시도 실패 시 빈 객체가 반환됨
      res.json(priceData || {})
    }
  } catch (error: any) {
    // 요청 제한 에러는 특별 처리
    if (error.isRateLimit) {
      return res.status(429).json({
        error: 'API 요청 제한 초과',
        detail: error.message,
        isRateLimit: true
      })
    }
    
    // 500 에러는 이미 서비스에서 빈 객체로 처리되므로 여기서는 다른 에러만 처리
    const status = error.response?.status || 500
    if (status === 500 || error.response?.data?.error === 'INTERNAL_SERVER_ERROR') {
      // 500 에러는 빈 객체 반환 (서비스에서 이미 처리됨)
      return res.json({})
    }
    
    console.error('현재가 조회 오류:', error)
    res.status(status).json({
      error: '현재가 조회 실패',
      detail: error.message
    })
  }
})

// 여러 종목의 현재가 일괄 조회
router.post('/prices/batch', async (req: Request, res: Response) => {
  try {
    const kiwoomService = getKiwoom(req)
    if (!kiwoomService.isConnected()) {
      return res.status(400).json({
        error: '키움증권 API에 연결되지 않았습니다'
      })
    }

    const { codes } = req.body
    
    if (!Array.isArray(codes) || codes.length === 0) {
      return res.status(400).json({
        error: '종목코드 배열이 필요합니다'
      })
    }

    // 최대 100개까지만 처리 (ka10095 배치로 종목당 지연 없음)
    const limitedCodes = codes.slice(0, 100)
    // 6자리 숫자가 아닌 티커가 섞였을 때만 미국주식으로 조회한다
    // (시장 선택값만 믿으면 국내 종목이 미국 API로 나가 실패한다)
    const nonKrCodes = limitedCodes.filter((c: string) => !/^\d{6}$/.test(String(c).trim()))
    const isUs = nonKrCodes.length > 0 && nonKrCodes.every((c: string) => isUsTickerForRoute(c))

    const prices = isUs
      ? await kiwoomService.getUsMultipleCurrentPrices(limitedCodes)
      : await kiwoomService.getMultipleCurrentPrices(limitedCodes)
    
    res.json({ prices })
  } catch (error: any) {
    console.error('현재가 일괄 조회 오류:', error)
    res.status(500).json({
      error: '현재가 일괄 조회 실패',
      detail: error.message
    })
  }
})

// 차트 데이터 조회
router.get('/:code/candle', async (req: Request, res: Response) => {
  try {
    const kiwoomService = getKiwoom(req)
    if (!kiwoomService.isConnected()) {
      return res.status(400).json({
        error: '키움증권 API에 연결되지 않았습니다'
      })
    }

    const { code } = req.params
    const period = req.query.period as string || 'min'
    const start = req.query.start as string || ''
    const end = req.query.end as string || ''

    // 국내 6자리 코드는 시장 선택과 무관하게 국내 차트 API로 보낸다
    const routeMarket = resolveMarketForRoute(code, req.query.market as string)
    const candles = routeMarket === 'US'
      ? await kiwoomService.getUsCandleData(code, period, start)
      : await kiwoomService.getCandleData(code, period, start, end)
    res.json({ candles })
  } catch (error: any) {
    // 요청 한도 초과는 429로 그대로 알려야 클라이언트가 재시도/백오프를 판단할 수 있다
    if (error.isRateLimit) {
      return res.status(429).json({
        error: 'API 요청 한도 초과',
        detail: error.message,
      })
    }
    console.error('차트 데이터 조회 오류:', error.message)
    res.status(500).json({
      error: '차트 데이터 조회 실패',
      detail: error.message
    })
  }
})

export default router

